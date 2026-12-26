import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import {
    BLOCKED_REF,
    createCore,
    createInitialState,
    defaultConfig,
    estimateMessageMediaMass,
    hasUnrecoverableMediaPayload,
    type CompressionBlock,
    type CoreMessage,
} from "acp-kernel";
import { imagePlaceholders, stripLargeMediaSidecars } from "../src/image-note.ts";
import { buildIncomingImageIndexFromCores, pruneRetrieveImgExports, restoreExportDir } from "../src/image-restore.ts";
import { buildRescaleNote } from "../src/image-rescale.ts";
import { adoptContentStore, executeRetrieve, retrievalExportDir, storeEffectiveCcr } from "../src/store.ts";
import { createSession, getSession } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { splitMediaContent } from "../src/storage/identity.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { SessionRepository } from "../src/storage/session-repository.ts";
import { SessionStore } from "../src/persist.ts";
import { egressBlockContentsFromReplay, rebuildEgressKstateOverlay, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { egressMaterializeState, EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import { egressAuthorityProbe, stampEgressRids } from "../src/server/egress-lane-io.ts";
import { createSseFramer, readSseFrames } from "../src/sse-util.ts";
import { createOpenaiAdapter } from "../src/loop/adapter-openai.ts";
import { parseJsonBuffer, serializeJsonToBuffer } from "../src/large-json.ts";
import { applyForkAdoption, planForkAdoption, reconcileDerivedLineage } from "../src/fork-adoption.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.BILI_PERSIST = "0";

// Minimal valid 1x1 PNG base64
const PNG_1X1_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const LARGE_B64_A = "A".repeat(6000);
const LARGE_B64_B = "B".repeat(6000);

test("B2-1: stripLargeMediaSidecars preserves redacted_thinking and retains media mass/notes", () => {
    const redacted: CoreMessage = {
        id: "m_rt",
        role: "assistant",
        contentType: "reasoning",
        text: "",
        rawAnthropicBlock: { type: "redacted_thinking", data: "X".repeat(8000) },
    } as CoreMessage;
    const bigImg: CoreMessage = {
        id: "m_img",
        role: "user",
        contentType: "text",
        text: "[image]",
        rawAnthropicBlock: {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: PNG_1X1_B64 + "A".repeat(5000) },
        },
    } as CoreMessage;
    const stripped = stripLargeMediaSidecars([redacted, bigImg]);
    assert.equal(stripped[0], redacted, "redacted_thinking block must NEVER be stripped");
    const sImg = stripped[1] as unknown as Record<string, unknown>;
    assert.equal(sImg.rawAnthropicBlock, undefined, "large image sidecar should be stripped");
    const mass = sImg.strippedMediaMass as { count: number; tokens: number } | undefined;
    assert.ok(mass && mass.count > 0 && mass.tokens > 0, "strippedMediaMass retained");
    assert.ok(estimateMessageMediaMass(stripped[1]!).tokens > 0, "kernel estimateMessageMediaMass uses strippedMediaMass fallback");
    assert.ok(imagePlaceholders(stripped[1]!).length > 0, "imagePlaceholders uses strippedImageNotes fallback");
    assert.equal(hasUnrecoverableMediaPayload(stripped[1]!), false);
});

test("B2-2: image-restore rejects BLOCKED_REF, enforces prune maxFiles, and buildRescaleNote emits 1-based index", () => {
    const state = createInitialState();
    state.messageRefs.byRaw["raw_blocked"] = BLOCKED_REF;
    const msg: CoreMessage = {
        id: "raw_blocked",
        role: "user",
        contentType: "text",
        text: "[image]",
        imageBase64: PNG_1X1_B64,
        imageMediaType: "image/png",
    } as CoreMessage;
    const idx = buildIncomingImageIndexFromCores([msg], state, "sess-blocked-test");
    assert.equal(idx.size, 0, "BLOCKED_REF must never be indexed");

    const note1 = buildRescaleNote({
        ref: "m00042",
        index: 1,
        toolArmed: true,
        width: 800,
        height: 600,
        kb: 40,
        origWidth: 2000,
        origHeight: 1500,
        origKb: 400,
        ratio: 10,
    });
    assert.ok(note1.includes('acp_read_original_image("m00042")'));
    assert.ok(!note1.includes("index="));
    const note2 = buildRescaleNote({
        ref: "m00042",
        index: 2,
        toolArmed: true,
        width: 800,
        height: 600,
        kb: 40,
        origWidth: 2000,
        origHeight: 1500,
        origKb: 400,
        ratio: 10,
    });
    assert.ok(note2.includes('acp_read_original_image("m00042", index=2)'));

    const sid = `b2-prune-${Date.now()}`;
    const dir = restoreExportDir(sid);
    mkdirSync(dir, { recursive: true });
    try {
        for (let i = 0; i < 6; i++) {
            writeFileSync(path.join(dir, `m0000${i}-deadbeef.png`), Buffer.alloc(128, i));
        }
        const removed = pruneRetrieveImgExports(sid, 7 * 24 * 3600 * 1000, 3, 256 * 1024 * 1024);
        assert.equal(removed, 3);
        assert.equal(readdirSync(dir).length, 3);
    } finally {
        rmrf(dir);
    }
});

test("B2-3: CCR retrievalExportDir is session-scoped and executeRetrieve honors retrieveInlineTokens", () => {
    const dirA = retrievalExportDir("sess-alpha-ccr");
    const dirB = retrievalExportDir("sess-beta-ccr");
    assert.notEqual(dirA, dirB, "distinct sessions must not share a flat retrieve export directory");

    const session = getSession(`b2-ccr-${Math.random().toString(36).slice(2)}`);
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 5 });
    const body = "word ".repeat(40);
    adoptContentStore(session, {
        version: 1,
        byHash: { h1: body },
        byRef: { m00001: { hash: "h1", rawId: "r1", kind: "text", tokens: 30, chars: body.length, head: body.slice(0, 32) } },
    });
    try {
        const res = executeRetrieve({ ref: "m00001" }, session);
        assert.equal(res.outcome, "success");
        assert.ok(res.text.includes(dirA.split(path.sep).slice(0, -1).join(path.sep)), "should export to retrieve dir when tokens >= retrieveInlineTokens");
        assert.ok(res.text.includes(session.id), "exported path must include session scope");
    } finally {
        rmrf(retrievalExportDir(session.id));
    }
});

test("B2-4: nested SQLite savepoint rollback releases savepoint cleanly", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b2-sp-"));
    try {
        const { db } = openSqliteDatabase(path.join(dir, "sp.db"));
        try {
            db.exec("CREATE TABLE t (k INTEGER PRIMARY KEY, v TEXT)");
            db.transaction(() => {
                db.prepare("INSERT INTO t (k, v) VALUES (?, ?)").run(1, "outer");
                assert.throws(() => {
                    db.transaction(() => {
                        db.prepare("INSERT INTO t (k, v) VALUES (?, ?)").run(2, "inner");
                        throw new Error("boom-inner");
                    });
                }, /boom-inner/);
                // Second nested savepoint after rollback must succeed cleanly.
                db.transaction(() => {
                    db.prepare("INSERT INTO t (k, v) VALUES (?, ?)").run(3, "inner2");
                });
            });
            const rows = db.prepare("SELECT k, v FROM t ORDER BY k").all() as Array<{ k: number; v: string }>;
            assert.deepEqual(rows.map((r) => [r.k, r.v]), [[1, "outer"], [3, "inner2"]]);
        } finally {
            db.close();
        }
    } finally {
        rmrf(dir);
    }
});

test("B2-5: splitMediaContent splits bare Anthropic & Google base64 sidecars into CAS", () => {
    const anth = JSON.stringify({
        id: "m1",
        role: "user",
        contentType: "text",
        text: "[image]",
        rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: LARGE_B64_A } },
    });
    const resAnth = splitMediaContent(anth);
    assert.equal(resAnth.media.length, 1);
    assert.ok(!resAnth.content.includes(LARGE_B64_A));
    assert.ok(resAnth.content.includes("$media"));

    const goog = JSON.stringify({
        id: "m2",
        role: "user",
        contentType: "text",
        text: "[image]",
        rawGoogleParts: [{ inlineData: { mimeType: "image/jpeg", data: LARGE_B64_B } }],
    });
    const resGoog = splitMediaContent(goog);
    assert.equal(resGoog.media.length, 1);
    assert.ok(!resGoog.content.includes(LARGE_B64_B));
    assert.ok(resGoog.content.includes("$media"));
});

test("B2-6: Storage v2 SessionRepository removes deleted blocks/refs/messages and hydrates resident fields", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b2-v2-"));
    const prevPersist = process.env.BILI_PERSIST;
    process.env.BILI_PERSIST = "1";
    try {
        const repo = SessionRepository.open(dir, { autoMigrateFromV1: false });
        try {
            const s = createSession("v2-sess-1");
            s.state.blocks.push({
                blockId: "b1",
                runId: "r1",
                tier: 1,
                summary: "sum1",
                directMessageIds: ["m1"],
                effectiveMessageIds: ["m1"],
                directBlockIds: [],
                compressedTokens: 100,
                createdAt: Date.now(),
                survivedCount: 0,
                generation: "young",
                active: true,
                startSeq: 7,
                endSeq: 12,
                startRef: "m00001",
                endRef: "m00002",
            } as unknown as CompressionBlock);
            s.blockContents.set("b1", { one: { text: "one1", count: 1 }, full: { text: "full1", count: 1 } });
            s.state.messageRefs = { byRaw: { rawA: "m00001", rawB: "m00002" }, byRef: { m00001: "rawA", m00002: "rawB" } };
            s.lastMessages = [
                { id: "rawA", role: "user", contentType: "text", text: "a" },
                { id: "rawB", role: "assistant", contentType: "text", text: "b" },
            ];
            s.metadata.customFlag = "yes";
            repo.saveSession(s);

            const rf = repo.readResidentFields("v2-sess-1", { metadata: true, blockContents: true });
            assert.equal(rf?.metadata?.customFlag, "yes");
            assert.equal(rf?.blockContents?.b1?.full.text, "full1");

            // Now clear blocks, shift refs (delete rawA so rawB moves to ord=0), and shrink lastMessages
            s.state.blocks = [];
            s.blockContents.clear();
            s.state.messageRefs = { byRaw: { rawB: "m00002", rawC: "m00003" }, byRef: { m00002: "rawB", m00003: "rawC" } };
            s.lastMessages = [{ id: "rawB", role: "assistant", contentType: "text", text: "b" }];
            repo.saveSession(s);

            const loaded = repo.loadSession("v2-sess-1");
            assert.ok(loaded);
            assert.equal(loaded!.state.blocks.length, 0, "cleared blocks must not resurrect");
            assert.equal(loaded!.lastMessages?.length, 1, "shrunk tail must not keep stale rows");
            assert.equal(loaded!.state.messageRefs.byRaw.rawA, undefined, "deleted ref must not survive");
            assert.equal(loaded!.state.messageRefs.byRaw.rawC, "m00003");
        } finally {
            repo.close();
        }

        // Verify SessionStore v2 wiring (flushSync, boot, unifiedActiveSessionIds, removeSession)
        const store = new SessionStore({ dir, enabled: true, v2: true, debounceMs: 0 });
        try {
            assert.ok(store.unifiedActiveSessionIds().includes("v2-sess-1"));
            const booted = await store.boot();
            assert.ok(booted.has("v2-sess-1"));
            const rm = await store.removeSession("v2-sess-1");
            assert.equal(rm.unifiedHadRows, true);
            assert.ok(!store.unifiedActiveSessionIds().includes("v2-sess-1"));
        } finally {
            store.closeQuietly();
        }
    } finally {
        process.env.BILI_PERSIST = prevPersist;
        rmrf(dir);
    }
});

test("B2-7: egress kstate rebuild preserves nextBlockId floor, blockContents, rid=0 re-insert, and duplicate-msgid probe", () => {
    const snapMap = new Map<string, EgressBlockSnapshot>([
        [
            "b5",
            {
                tier: 1,
                startMsgid: "m1",
                startSeq: 1,
                endMsgid: "m2",
                endSeq: 2,
                active: true,
                reaped: false,
                one: JSON.stringify({ text: "brief", count: 1 }),
                full: JSON.stringify({ text: "full-body", count: 2 }),
                summaryText: "sum-5",
                runId: "r3",
                effectiveMessageIds: ["m1", "m2"],
                directMessageIds: ["m1", "m2"],
                directBlockIds: [],
                compressedTokens: 50,
                createdAt: 1000,
                survivedCount: 0,
                generation: "young",
                expanded: false,
                supersedesBlockId: null,
            },
        ],
    ]);
    const overlay = rebuildEgressKstateOverlay({ blocks: snapMap, kstate: null }, [], { maxBlockNum: 12, maxRunNum: 4 });
    assert.equal(overlay.nextBlockId, 13, "nextBlockId floor must surpass historical max including reaped blocks");
    assert.equal(overlay.nextRunId, 5, "nextRunId floor must surpass historical max");
    const bc = egressBlockContentsFromReplay(snapMap);
    assert.equal(bc.get("b5")?.full.text, "full-body");
    assert.equal(bc.get("b5")?.one?.text, "brief");

    // Duplicate msgid order probe
    const base = [
        { id: "dup", role: "user", contentType: "text", text: "first" },
        { id: "mid", role: "assistant", contentType: "text", text: "mid" },
        { id: "dup", role: "user", contentType: "text", text: "second" },
    ] as CoreMessage[];
    assert.equal(egressAuthorityProbe(base, base, "s1", () => {}), true);

    // rid=0 duplicate I in egressMaterializeState must be allowed
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b2-eg0-"));
    try {
        const st = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const db = (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
            db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', 0, ?, NULL, '{}', 'sys1', 1)").run("eg0", 1, EGRESS_SYSTEM_MSGID);
            db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'D', NULL, NULL, NULL, '{\"start\":0,\"end\":0}', NULL, 2)").run("eg0", 2);
            db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', 0, ?, NULL, '{}', 'sys2', 3)").run("eg0", 3, EGRESS_SYSTEM_MSGID);
            assert.doesNotThrow(() => {
                egressMaterializeState(db, "eg0", [{ rid: 0, msgid: EGRESS_SYSTEM_MSGID, tokens: 1, type: "system", bytes: "sys2" }], 4);
            });

            // stampEgressRids on empty view allocates 1..N from frontier
            const prevGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
            process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
            try {
                const msgs: CoreMessage[] = [
                    { id: "u1", role: "user", contentType: "text", text: "hi" },
                    { id: "a1", role: "assistant", contentType: "text", text: "yo" },
                ];
                const stamped = stampEgressRids(st, "eg-fresh", msgs, "sys");
                assert.equal(stamped[0]?.ledgerSeq, 1);
                assert.equal(stamped[1]?.ledgerSeq, 2);
            } finally {
                if (prevGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
                else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevGate;
            }
        } finally {
            st.close();
        }
    } finally {
        rmrf(dir);
    }
});

test("B2-8: readSseFrames skips blank gaps, flushes trailing bytes at EOF, and cancels on early break", async () => {
    const framer = createSseFramer();
    const out = [...framer.push("data: a\n\n\n\ndata: b\r\n\r\n"), ...framer.finish()].filter((f) => f.trim().length > 0);
    assert.deepEqual(out, ["data: a", "data: b"]);

    // Trailing UTF-8 multi-byte sequence + frame without trailing blank line at EOF
    const utf8Bytes = new TextEncoder().encode("data: 你好");
    const eofStream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(utf8Bytes.subarray(0, 7));
            c.enqueue(utf8Bytes.subarray(7));
            c.close();
        },
    });
    const eofFrames: string[] = [];
    for await (const frame of readSseFrames(eofStream)) eofFrames.push(frame);
    assert.deepEqual(eofFrames, ["data: 你好"]);

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode("data: 1\n\ndata: 2\n\n"));
        },
        cancel() {
            cancelled = true;
        },
    });
    const seen: string[] = [];
    for await (const frame of readSseFrames(stream)) {
        seen.push(frame);
        break;
    }
    assert.deepEqual(seen, ["data: 1"]);
    assert.equal(cancelled, true, "early break must cancel upstream reader");
});

test("B2-9: adapter-openai delivers coalesced final chunk delta text before finish_reason", async () => {
    const adapter = createOpenaiAdapter({ model: "test", messages: [] });
    const sse =
        `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "hello " }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "world!" }, finish_reason: "length" }] })}\n\n` +
        `data: [DONE]\n\n`;
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode(sse));
            c.close();
        },
    });
    let text = "";
    let doneCount = 0;
    let lastReason: string | undefined;
    for await (const ev of adapter.parseStream(stream, 1)) {
        if (ev.kind === "text") text += ev.delta;
        if (ev.kind === "done") {
            doneCount++;
            lastReason = ev.finishReason;
        }
    }
    assert.equal(text, "hello world!", "trailing delta in finish_reason chunk must not be dropped");
    assert.equal(doneCount, 1, "trailing [DONE] must not emit a duplicate done event");
    assert.equal(lastReason, "length", "trailing [DONE] must not overwrite finish_reason=length with stop");
});

test("B2-10: large-json preserves __proto__ safely and unwraps .toJSON() values", () => {
    const raw = Buffer.from('{"__proto__":{"polluted":true},"a":1}', "utf8");
    const parsed = parseJsonBuffer(raw, 4) as Record<string, unknown>;
    assert.equal(({} as Record<string, unknown>).polluted, undefined, "Object.prototype must not be polluted");
    assert.deepEqual(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value, { polluted: true });

    const d = new Date("2026-12-26T00:00:00.000Z");
    const custom = { toJSON: () => ({ ok: 42 }) };
    const buf = serializeJsonToBuffer({ d, custom, big: "x".repeat(20) }, 1);
    assert.deepEqual(JSON.parse(buf.toString("utf8")), {
        d: "2026-12-26T00:00:00.000Z",
        custom: { ok: 42 },
        big: "x".repeat(20),
    });
});

test("B2-11: applyForkAdoption deduplicates blocks, preserves bijection, carries deadRefs, and reconcileDerivedLineage resolves multi-hop", async () => {
    const parent = createSession("p-hop");
    parent.state.messageRefs = { byRaw: { r1: "m00001", r2: "m00002" }, byRef: { m00001: "r1", m00002: "r2" } };
    parent.state.deadRefs = ["m00009"];
    parent.state.blocks.push({
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "parent summary",
        directMessageIds: ["r1"],
        effectiveMessageIds: ["r1"],
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1000,
        survivedCount: 0,
        generation: "young",
        active: true,
    });

    const child = createSession("c-hop");
    child.metadata.derivedFromSessionId = "p-hop";
    child.state.messageRefs = { byRaw: { r1: "m00001", r2: "m00002" }, byRef: { m00001: "r1", m00002: "r2" } };

    const grand = createSession("g-hop");
    grand.metadata.derivedFromSessionId = "c-hop";
    grand.state.messageRefs = { byRaw: { r1: "m00001", r2: "m00002" }, byRef: { m00001: "r1", m00002: "r2" } };

    // Reverse order [grand, child, parent]: single boot call must converge both hops!
    const adopted = await reconcileDerivedLineage([grand, child, parent], { log: () => {}, adoptionEnabled: true });
    assert.equal(adopted, 2, "multi-hop P->C->G must converge in a single reconcileDerivedLineage call");
    assert.equal(child.state.blocks.length, 1);
    assert.equal(grand.state.blocks.length, 1);
    assert.ok(grand.state.deadRefs?.includes("m00009"), "deadRefs must propagate across fork adoption");

    // Re-applying plan must not duplicate b1
    const plan = planForkAdoption(parent, new Set(["r1", "r2"]), { seedAllRefs: true });
    applyForkAdoption(child, plan, parent);
    assert.equal(child.state.blocks.length, 1, "applyForkAdoption must deduplicate by blockId");
});

test("B2-12: T2->T3 distillation stays T3 even with intervening active T1 block", () => {
    const core = createCore();
    const cfg = defaultConfig(200_000);
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 30; i++) {
        msgs.push({ id: `m_${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: `msg ${i} ` + "x".repeat(400) });
    }
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config: cfg, tokenCount: 5000, renderTags: "text-only" });
    const st = turn.state;
    // Construct two active T2 blocks [0..3] and [8..11] with an intervening active T1 block [4..7]
    const mkBlock = (id: string, tier: 1 | 2, from: number, to: number): CompressionBlock => {
        const ids = msgs.slice(from, to + 1).map((m) => m.id);
        return {
            blockId: id,
            runId: `r_${id}`,
            tier,
            summary: `summary ${id}`,
            directMessageIds: ids,
            effectiveMessageIds: ids,
            directBlockIds: [],
            compressedTokens: 200,
            createdAt: 1000 + from,
            survivedCount: 0,
            generation: "young",
            active: true,
        };
    };
    st.blocks = [
        mkBlock("b1", 2, 0, 3),
        mkBlock("b2", 1, 4, 7),
        mkBlock("b3", 2, 8, 11),
    ];
    st.nextBlockId = 4;
    const res = core.applyCompression({
        messages: msgs,
        state: st,
        config: cfg,
        ranges: [{ startRef: "b1", endRef: "b3", summary: "Distilled tier-3 architectural summary covering blocks b1 and b3 while leaving intervening tier-1 block b2 intact.", topic: "arch" }],
    });
    const created = res.state.blocks.find((b) => b.blockId === "b4");
    assert.ok(created, "b4 created");
    assert.equal(created!.tier, 3, "distilling b1(T2)..b3(T2) must create T3, not get hijacked to T2 by intervening T1 b2");
    const b2After = res.state.blocks.find((b) => b.blockId === "b2");
    assert.equal(b2After?.active, true, "intervening lower-tier T1 block b2 must remain active");
    const b1After = res.state.blocks.find((b) => b.blockId === "b1");
    const b3After = res.state.blocks.find((b) => b.blockId === "b3");
    assert.equal(b1After?.active, false);
    assert.equal(b3After?.active, false);
});

test("B2-13: pure-SQLite ingestRowsNow strips large resident media sidecars from lastMessages while preserving full SQLite CAS blobs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-b2-13-"));
    const prevPersist = process.env.BILI_PERSIST;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_PERSIST = "1";
    delete process.env.BILI_STORAGE_UNIFIED;
    delete process.env.BILI_STORAGE_JSON_WRITER;
    try {
        const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
        try {
            const s = createSession("b2-13-media-spill");
            s.inFlight = 1; // simulate mid-turn before upstream stream begins
            const bigPng = PNG_1X1_B64 + "A".repeat(40_000);
            s.lastMessages = [
                {
                    id: "u_img_1",
                    role: "user",
                    contentType: "text",
                    text: "[image]",
                    imageBase64: bigPng,
                    imageMediaType: "image/png",
                } as CoreMessage,
                {
                    id: "a_reply_1",
                    role: "assistant",
                    contentType: "text",
                    text: "saw it",
                },
            ];
            s.lastMessagesFolded = false;
            store.ingestRowsNow(s);
            assert.equal(s.lastMessagesMediaSpilled, true, "pure-SQLite ingestRowsNow must mark lastMessagesMediaSpilled");
            assert.equal(s.lastMessagesFolded, false, "pure-SQLite ingestRowsNow must keep lastMessagesFolded=false mid-turn for #6947/#6780");
            const firstResident = s.lastMessages?.[0] as unknown as Record<string, unknown> | undefined;
            assert.equal(firstResident?.imageBase64, undefined, "resident lastMessages must not retain large base64 payloads mid-turn");

            // Verify SQLite retained the full raw payload intact!
            const reopened = UnifiedStore.open(path.join(dir, "index.db"));
            try {
                const rows = reopened.getMessages("b2-13-media-spill");
                assert.equal(rows.length, 2);
                const parsedFirst = JSON.parse(rows[0]!.content) as Record<string, unknown>;
                assert.equal(parsedFirst.imageBase64, bigPng, "SQLite CAS must retain full original image bytes");
            } finally {
                reopened.close();
            }
        } finally {
            store.closeQuietly();
        }
    } finally {
        if (prevPersist === undefined) delete process.env.BILI_PERSIST;
        else process.env.BILI_PERSIST = prevPersist;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        rmrf(dir);
    }
});

// Keep http import check clean
void http;
void existsSync;
