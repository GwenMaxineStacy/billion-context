import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createInitialState, type CompressionBlock } from "acp-kernel";
import { createSession, snapshotMessages } from "../src/session.ts";
import { SessionStore } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { SessionRepository } from "../src/storage/session-repository.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { reconcileFoldCoverage, positionalFingerprint } from "../src/fold-reconcile.ts";
import { METADATA_ANCHORS, METADATA_ORDER, METADATA_POSITIONS, METADATA_CLEAN_PASS, METADATA_ABSENT_COVERED } from "../src/fold-reconcile-keys.ts";
import { createOpenaiAdapter } from "../src/loop/adapter-openai.ts";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import { estimateJsonBytesBounded } from "../src/large-json.ts";
import { claimStartingMarker } from "../src/instance.ts";
import { acquireSpawnLease } from "../src/supervisor/proxy-lease.ts";
import { planNativeOpencode } from "../src/agent/opencode-native.ts";
import { readClaudeSettings, parseOmpYaml } from "../src/client-config.ts";
import { getHostDriver } from "../src/hosts/registry.ts";
import { v1UnwrapStream } from "../src/v1internal.ts";
import { imageRescaleMaxDim } from "../src/knobs.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.BILI_PERSIST = "0";

const PNG_1X1_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const LARGE_IMG_B64 = PNG_1X1_B64 + "A".repeat(6000);

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(frames.join(""));
    return new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(bytes);
            c.close();
        },
    });
}

test("B3-1: pure-SQLite ingestRowsNow strips media in place without setting lastMessagesFolded mid-turn", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b3-1-"));
    const prevPersist = process.env.BILI_PERSIST;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_PERSIST = "1";
    delete process.env.BILI_STORAGE_UNIFIED;
    delete process.env.BILI_STORAGE_JSON_WRITER;
    let store: SessionStore | undefined;
    try {
        store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        const session = createSession("b3-1-sess");
        session.inFlight = 1;
        const m0: CoreMessage = { id: "u1", role: "user", contentType: "text", text: "first turn" };
        const m1: CoreMessage = {
            id: "u2",
            role: "user",
            contentType: "text",
            text: "[image]",
            rawAnthropicBlock: {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: LARGE_IMG_B64 },
            },
        } as CoreMessage;
        snapshotMessages(session, [m0, m1]);
        store.ingestRowsNow(session);

        assert.equal(session.lastMessagesFolded, false, "must NOT set lastMessagesFolded mid-turn");
        assert.equal(session.lastMessagesMediaSpilled, true, "must mark lastMessagesMediaSpilled");
        assert.equal(session.lastMessages?.length, 2, "unpruned message sequence must remain intact for handoffReply");
        assert.equal(
            (session.lastMessages?.[1] as unknown as Record<string, unknown>)?.rawAnthropicBlock,
            undefined,
            "large inline media sidecar must be stripped from resident lastMessages",
        );

        // A second mid-turn ingest (e.g. tool-loop compress) must preserve full raw media in SQLite.
        store.ingestRowsNow(session);
        const reopened = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const rows = reopened.getMessages("b3-1-sess");
            assert.equal(rows.length, 2, "SQLite keeps 2 raw messages");
            const storedImg = JSON.parse(rows[1]!.content) as { rawAnthropicBlock?: { source?: { data?: string } } };
            assert.equal(storedImg.rawAnthropicBlock?.source?.data, LARGE_IMG_B64, "SQLite retains full raw base64");
        } finally {
            reopened.close();
        }
    } finally {
        store?.closeQuietly();
        if (prevPersist === undefined) delete process.env.BILI_PERSIST;
        else process.env.BILI_PERSIST = prevPersist;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
        rmrf(dir);
    }
});

test("B3-2: stampEgressRids skips active covered raw messages so post-fold tail rids do not jump by +K", () => {
    const prevGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        const view: EgressViewRow[] = [
            { rid: 1, msgid: "acp_summary_b1", partNum: undefined, tokens: 10, type: "text", bytes: JSON.stringify({ id: "acp_summary_b1", role: "user", contentType: "text", text: "sum" }) },
            { rid: 2, msgid: "m4", partNum: undefined, tokens: 10, type: "text", bytes: JSON.stringify({ id: "m4", role: "user", contentType: "text", text: "kept" }) },
        ];
        const fakeStore = {
            egressStateView: () => view,
            egressStateMaxRid: () => 5,
            egressFlowEmpty: () => false,
            egressStateRead: () => view,
            egressAppend: () => 3,
            egressBlockAppend: () => 0,
            egressBlockMaxSeq: () => 0,
            egressBlockReplay: () => ({ blocks: new Map(), nextBlockId: 1 }),
            egressBlockIdFloor: () => 1,
            egressUsageAppend: () => 0,
            egressUsageLatest: () => null,
        } as unknown as Parameters<typeof stampEgressRids>[0];

        const msgs: CoreMessage[] = [
            { id: "m1", role: "user", contentType: "text", text: "covered 1" },
            { id: "m2", role: "assistant", contentType: "text", text: "covered 2" },
            { id: "m3", role: "user", contentType: "text", text: "covered 3" },
            { id: "m4", role: "user", contentType: "text", text: "kept" },
            { id: "m5", role: "assistant", contentType: "text", text: "brand new tail" },
        ];
        const state = {
            blocks: [{ active: true, effectiveMessageIds: ["m1", "m2", "m3"] }],
        };
        const stamped = stampEgressRids(fakeStore, "sess-b3-2", msgs, undefined, state);
        assert.equal((stamped[0] as { ledgerSeq?: number }).ledgerSeq, undefined, "covered m1 must not consume nextRid");
        assert.equal((stamped[1] as { ledgerSeq?: number }).ledgerSeq, undefined, "covered m2 must not consume nextRid");
        assert.equal((stamped[2] as { ledgerSeq?: number }).ledgerSeq, undefined, "covered m3 must not consume nextRid");
        assert.equal((stamped[3] as { ledgerSeq?: number }).ledgerSeq, 2, "kept m4 keeps view rid 2");
        assert.equal((stamped[4] as { ledgerSeq?: number }).ledgerSeq, 6, "brand new m5 must receive frontier + 1 = 6, not 9");
    } finally {
        if (prevGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevGate;
    }
});

test("B3-3: Storage v2 SessionRepository.saveSession preserves stored raw messages when lastMessagesFolded is true", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b3-3-"));
    let repo: SessionRepository | undefined;
    try {
        repo = SessionRepository.open(dir);
        const session = createSession("b3-3-sess");
        session.lastMessages = [
            { id: "m1", role: "user", contentType: "text", text: "raw turn 1" },
            { id: "m2", role: "assistant", contentType: "text", text: "raw turn 2" },
            { id: "m3", role: "user", contentType: "text", text: "raw turn 3" },
        ];
        session.lastMessagesFolded = false;
        repo.saveSession(session);

        // Simulate idle spill folding resident tail to 1 summary snapshot
        session.lastMessages = [{ id: "sum", role: "user", contentType: "text", text: "folded" }];
        session.lastMessagesFolded = true;
        session.stats.requests = 2;
        repo.saveSession(session);

        const loaded = repo.loadSession("b3-3-sess");
        assert.ok(loaded, "session must load");
        assert.equal(loaded.stats.requests, 2, "metadata/stats saved");
        assert.equal(loaded.lastMessages?.length, 3, "raw stored messages must NOT be wiped by retireAfterRid");
        assert.equal(loaded.lastMessages?.[0]?.id, "m1");
        assert.equal(loaded.lastMessages?.[2]?.id, "m3");
        assert.notEqual(loaded.lastMessagesFolded, true, "raw rows must remain writable on the next turn");
    } finally {
        repo?.close();
        rmrf(dir);
    }
});

test("B3-4: reconcileFoldCoverage clean-resend fast path evicts stale anchors in O(N) time without stalling past MAX_ANCHORS", () => {
    const session = createSession("b3-4-sess");
    const m = (i: number): CoreMessage => ({ id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: `msg ${i}` });
    const prev = Array.from({ length: 12 }, (_, i) => m(i));
    const ids = prev.map((x) => x.id);
    session.state = createInitialState();
    session.state.blocks.push({
        blockId: "b1",
        runId: "r1",
        summary: "sum",
        directMessageIds: ["m0", "m1"],
        effectiveMessageIds: ["m0", "m1"],
        directBlockIds: [],
        active: true,
        tier: 1,
        createdAt: Date.now(),
        compressedTokens: 100,
        survivedCount: 0,
        generation: "young",
    } as CompressionBlock);
    const staleAnchors: Record<string, unknown> = {};
    for (let i = 0; i < 17_000; i++) {
        staleAnchors[`stale_${i}`] = { role: "user", hash: `h${i}` };
    }
    session.metadata[METADATA_ORDER] = ids;
    session.metadata[METADATA_POSITIONS] = { ids, canon: prev.map((x) => positionalFingerprint(x)) };
    session.metadata[METADATA_ANCHORS] = staleAnchors;
    session.metadata[METADATA_CLEAN_PASS] = true;
    session.metadata[METADATA_ABSENT_COVERED] = [];

    const t0 = performance.now();
    const res = reconcileFoldCoverage(session, [...prev, m(12), m(13)]);
    const elapsedMs = performance.now() - t0;
    assert.equal(res.kind, "resend");
    assert.ok(Object.keys(session.metadata[METADATA_ANCHORS] as Record<string, unknown>).length <= 16384, "evicted down to MAX_ANCHORS");
    assert.ok(elapsedMs < 500, `O(N) anchor eviction must finish quickly, took ${elapsedMs.toFixed(1)}ms`);
});

test("B3-5: adapter-openai mixed reasoning+content and coalesced tool_calls+prose mark rawHandled properly", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt-test", messages: [] });
    const mixedChunk = JSON.stringify({
        id: "cmpl-1",
        choices: [{ index: 0, delta: { reasoning_content: "think", content: "answer" }, finish_reason: null }],
    });
    const toolChunk = JSON.stringify({
        id: "cmpl-1",
        choices: [{
            index: 0,
            delta: {
                content: "calling tool",
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "real_tool", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
        }],
    });
    const stream = sseStream([
        `data: ${mixedChunk}\n\n`,
        `data: ${toolChunk}\n\n`,
        `data: [DONE]\n\n`,
    ]);
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of adapter.parseStream(stream, 2)) {
        events.push(ev as unknown as Record<string, unknown>);
    }
    const mixedReasoning = events.find((e) => e.kind === "reasoning" && e.delta === "think");
    const mixedText = events.find((e) => e.kind === "text" && e.delta === "answer");
    assert.ok(mixedReasoning && mixedReasoning.rawHandled === true, "mixed reasoning event must carry rawHandled=true");
    assert.ok(mixedText && Buffer.isBuffer(mixedText.raw), "mixed text event must carry raw buffer so forwardedVisible tracks");

    const toolProse = events.find((e) => e.kind === "text" && e.delta === "calling tool");
    assert.ok(toolProse && toolProse.rawHandled === true, "coalesced tool_calls prose must carry rawHandled=true");
});

test("B3-6: adapter-responses extracts usage and thinking flag on response.incomplete", async () => {
    const adapter = createResponsesAdapter();
    const stream = sseStream([
        `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "deep thought" })}\n\n`,
        `event: response.incomplete\ndata: ${JSON.stringify({
            type: "response.incomplete",
            response: {
                id: "resp_inc",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                usage: { input_tokens: 12345, output_tokens: 4096, input_tokens_details: { cached_tokens: 8000 } },
            },
        })}\n\n`,
    ]);
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of adapter.parseStream(stream, 1)) {
        events.push(ev as unknown as Record<string, unknown>);
    }
    const usageEv = events.find((e) => e.kind === "usage");
    const doneEv = events.find((e) => e.kind === "done");
    assert.ok(usageEv, "response.incomplete must emit usage event");
    assert.equal(usageEv.inputTokens, 12345);
    assert.equal(usageEv.outputTokens, 4096);
    assert.equal(usageEv.cachedTokens, 8000);
    assert.equal(doneEv?.finishReason, "incomplete");
    assert.equal(doneEv?.thinking, true);
});

test("B3-7: estimateJsonBytesBounded unwraps toJSON() at most once (no infinite loop on self-returning toJSON)", () => {
    const selfJson: Record<string, unknown> = { a: "hello" };
    selfJson.toJSON = () => selfJson;
    const est = estimateJsonBytesBounded(selfJson, 1024);
    assert.ok(est > 0 && est < 1024, `expected finite byte estimate, got ${est}`);
});

test("B3-8: claimStartingMarker closes OS file descriptor on success (immediate unlink succeeds on Windows)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b3-8-"));
    try {
        const file = path.join(dir, "proxy-starting");
        const ok = claimStartingMarker({ token: "t1", pid: process.pid, host: "127.0.0.1", port: 18999, startedAt: Date.now() }, file);
        assert.equal(ok, true);
        // On Windows, an unclosed handle causes subsequent re-create after unlink to fail with EPERM (DELETE_PENDING).
        unlinkSync(file);
        assert.equal(existsSync(file), false);
        const ok2 = claimStartingMarker({ token: "t2", pid: process.pid, host: "127.0.0.1", port: 18999, startedAt: Date.now() }, file);
        assert.equal(ok2, true, "second claim after unlink must succeed immediately without EPERM");
        assert.ok(readFileSync(file, "utf8").includes('"t2"'));
    } finally {
        rmrf(dir);
    }
});

test("B3-9: acquireSpawnLease does not steal a freshly created empty lockfile within creation grace window", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b3-9-"));
    try {
        const lockPath = path.join(dir, "spawn-lease-testlane.lock");
        writeFileSync(lockPath, ""); // Simulate concurrent claimant between open("wx") and write
        const lease = acquireSpawnLease(dir, "testlane");
        assert.equal(lease, null, "fresh empty lockfile must be treated as busy, not stolen");
    } finally {
        rmrf(dir);
    }
});

test("B3-10: planNativeOpencode trims and lowercases BILI_OPENCODE_INLINE", () => {
    assert.equal(planNativeOpencode({ BILI_OPENCODE_INLINE: "FALSE" }, true).mode, "spawn");
    assert.equal(planNativeOpencode({ BILI_OPENCODE_INLINE: "0 " }, true).mode, "spawn");
    assert.equal(planNativeOpencode({ BILI_OPENCODE_INLINE: "OFF" }, true).mode, "spawn");
    assert.equal(planNativeOpencode({ BILI_OPENCODE_INLINE: "" }, true).mode, "spawn");
    assert.equal(planNativeOpencode({ BILI_OPENCODE_INLINE: "1" }, false).mode, "inline");
});

test("B3-11: readClaudeSettings honors CLAUDE_CONFIG_DIR, parseOmpYaml unquotes scalars, and HOST_DRIVERS aligns with launcher", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b3-11-"));
    try {
        const customClaude = path.join(dir, "custom-claude");
        mkdirSync(customClaude, { recursive: true });
        writeFileSync(path.join(customClaude, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://custom.example/v1" } }));
        const cfg = readClaudeSettings(dir, dir, { CLAUDE_CONFIG_DIR: customClaude });
        assert.equal(cfg.anthropicBaseUrl, "https://custom.example/v1");

        const omp = parseOmpYaml([
            "providers:",
            "  myprov:",
            '    baseUrl: "https://omp.example/v1"',
            "    models:",
            '      - id: "my-model-1"',
            "        contextWindow: 200000",
        ].join("\n"));
        assert.equal(omp.providers?.myprov?.baseUrl, "https://omp.example/v1");
        assert.equal(omp.providers?.myprov?.models?.[0]?.id, "my-model-1");

        assert.deepEqual(getHostDriver("copilot")?.caEnvVars, ["SSL_CERT_FILE"]);
        assert.deepEqual(getHostDriver("amp")?.caEnvVars, ["SSL_CERT_FILE"]);
        assert.deepEqual(getHostDriver("kiro")?.caEnvVars, ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]);
        assert.deepEqual(getHostDriver("qoder")?.caEnvVars, ["NODE_EXTRA_CA_CERTS"]);
        assert.deepEqual(getHostDriver("trae")?.caEnvVars, ["SSL_CERT_FILE"]);
        assert.deepEqual(getHostDriver("claude")?.caEnvVars, []);
        assert.equal(getHostDriver("gemini")?.transport, "base-url");
        assert.equal(getHostDriver("codex")?.supportsPluginInstall, true);
        assert.equal(getHostDriver("hermes")?.supportsPluginInstall, true);
    } finally {
        rmrf(dir);
    }
});

test("B3-12: v1UnwrapStream appends trailing \\n\\n on final flushed SSE frame and imageRescaleMaxDim clamps upper bound", async () => {
    const encoder = new TextEncoder();
    const raw = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(encoder.encode('data: {"response":{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}}\n\ndata: {"response":{"candidates":[{"finishReason":"STOP"}]}}'));
            c.close();
        },
    });
    const unwrapped = v1UnwrapStream(raw);
    const text = await new Response(unwrapped).text();
    assert.ok(text.endsWith("\n\n"), `expected trailing \\n\\n on final SSE frame, got ${JSON.stringify(text)}`);

    const prev = process.env.BILI_IMAGE_RESCALE_MAX_DIM;
    try {
        process.env.BILI_IMAGE_RESCALE_MAX_DIM = "9999999999";
        assert.equal(imageRescaleMaxDim(), 16384);
    } finally {
        if (prev === undefined) delete process.env.BILI_IMAGE_RESCALE_MAX_DIM;
        else process.env.BILI_IMAGE_RESCALE_MAX_DIM = prev;
    }
});
