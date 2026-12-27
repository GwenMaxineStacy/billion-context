process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_PERSIST_ZSTD = "0";

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { WebSocket } from "ws";
import { splitMediaContent, identityOfStoredContent } from "../src/storage/identity.ts";
import { UnifiedStore, sha256Hex } from "../src/storage/store.ts";
import { planIngest, planIngestDelta, type LegacySessionLike } from "../src/storage/ingest.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession, snapshotMessages } from "../src/session.ts";
import { buildIncomingImageIndexFromCores, refreshIncomingImageIndexFromCores } from "../src/image-restore.ts";
import { effectiveTokenCount } from "../src/server.ts";
import { codexResponsesCodec, ResponsesWsHistory, ResponsesWsSession } from "../src/responses-ws.ts";
import { buildAnchoredView, wsTailSignature, setWsCommitTailSig, SnapshotAnchorFallbackError, wsAnchoredPayload } from "../src/server/snapshot-render.ts";

function mkTempDb(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deep-live-"));
    return { dir, dbPath: path.join(dir, "index.db") };
}

function mkLegacy(id: string, msgs: CoreMessage[]): LegacySessionLike {
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    msgs.forEach((m, i) => {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        byRaw[m.id] = ref;
        byRef[ref] = m.id;
    });
    return {
        id,
        createdAt: 1_700_000_000_000,
        lastSeen: 1_700_000_001_000,
        meta: { protocol: "responses" },
        stats: { requests: 1, compressions: 0 },
        metadata: {},
        state: {
            blocks: [],
            messageRefs: { byRaw, byRef },
            deadRefs: [],
            nextBlockId: 1,
            nextRunId: 1,
        },
        blockContents: new Map(),
        lastMessages: msgs,
        lastMessagesFolded: false,
    };
}

test("P4.1: splitMediaContent handles 12 MiB+ inline base64 data URLs in O(N) without V8 regex stack overflow and round-trips through SQLite", () => {
    const hugeB64 = Buffer.alloc(9 * 1024 * 1024, 0x5a).toString("base64"); // ~12 MiB base64
    const smallB64 = Buffer.alloc(100, 0x41).toString("base64"); // < 2048 B, stays inline
    const secondB64 = Buffer.alloc(4096, 0x33).toString("base64");
    const rawMsg = JSON.stringify({
        id: "img_huge_1",
        role: "tool",
        contentType: "tool_result",
        text: "[image]",
        rawResponsesItem: {
            type: "custom_tool_call_output",
            call_id: "call_big",
            output: [
                { type: "input_image", image_url: `data:image/png;base64,${hugeB64}` },
                { type: "input_image", image_url: `data:image/png;base64,${smallB64}` },
                { type: "input_image", image_url: `data:image/jpeg;base64,${secondB64}` },
            ],
        },
    });

    const t0 = performance.now();
    const res = splitMediaContent(rawMsg);
    const ms = performance.now() - t0;

    assert.equal(res.media.length, 2, "must split the 2 payloads >= 2048 bytes and leave the 100B payload inline");
    assert.ok(res.content.includes(`data:image/png;base64,{$media:${sha256Hex(hugeB64)}}`));
    assert.ok(res.content.includes(`data:image/jpeg;base64,{$media:${sha256Hex(secondB64)}}`));
    assert.ok(res.content.includes(`data:image/png;base64,${smallB64}`), "small <2048B payload must stay inline");
    assert.ok(res.content.length < 4096, `split content should be compact, got ${res.content.length}`);
    assert.ok(ms < 2000, `expected fast O(N) split (<2000ms), took ${Math.round(ms)}ms`);

    // Round-trip through SQLite UnifiedStore ingest + hydrate
    const { dir, dbPath } = mkTempDb();
    const store = UnifiedStore.open(dbPath);
    try {
        const msgObj = JSON.parse(rawMsg) as CoreMessage;
        const legacy = mkLegacy("huge-media-split-sess", [msgObj]);
        assert.equal(store.ingestSession(planIngest(legacy), undefined, { completeLog: true }), true);
        const rows = store.getMessages("huge-media-split-sess");
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.content, rawMsg, "hydrated row must match 12 MiB original byte-for-byte");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P4.2: remapPlanToAbsolute and delta enforce UNIQUE(session_id, msg_id, content_hash) so shifted-identity rows self-heal with zero missing tailSeqs", () => {
    const { dir, dbPath } = mkTempDb();
    const store = UnifiedStore.open(dbPath);
    try {
        const msgs: CoreMessage[] = [
            { id: "m1", role: "user", contentType: "text", text: "first" },
            { id: "m2", role: "assistant", contentType: "text", text: "second" },
            { id: "m3", role: "user", contentType: "text", text: "third" },
        ];
        const legacy1 = mkLegacy("unique-heal-sess", msgs);
        assert.equal(store.ingestSession(planIngest(legacy1), undefined, { completeLog: true }), true);

        // Simulate a historical row whose stored `identity` column drifted from
        // `identityOfStoredContent` (the exact 01a29c37 / 01a2930e production trigger!).
        const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void; all: (...args: unknown[]) => unknown[] } } }).db;
        rawDb.prepare("UPDATE messages SET identity = ? WHERE session_id = ? AND msg_id = ?").run("stale_old_identity_hash", "unique-heal-sess", "m2");

        // Full re-ingest with an extra message m4 MUST reuse m2's existing seq (1),
        // sync its identity in place, and leave ZERO missing tailSeqs pointers!
        const msgs2: CoreMessage[] = [
            ...msgs,
            { id: "m4", role: "assistant", contentType: "text", text: "fourth" },
        ];
        const legacy2 = mkLegacy("unique-heal-sess", msgs2);
        assert.equal(store.ingestSession(planIngest(legacy2), undefined, { completeLog: true }), true);

        const tailSeqs = store.tailSeqs("unique-heal-sess");
        assert.ok(tailSeqs && tailSeqs.length === 4, `expected 4 tailSeqs, got ${JSON.stringify(tailSeqs)}`);
        const liveRows = store.getMessages("unique-heal-sess", { seqs: tailSeqs });
        assert.equal(liveRows.length, 4, "every tailSeqs pointer MUST resolve to an existing live row (zero missing pointers!)");
        assert.deepEqual(liveRows.map((r) => r.msgId), ["m1", "m2", "m3", "m4"]);

        // Delta ingest with an intra-batch duplicate (msg_id, content_hash) must
        // refuse delta (return false) rather than writing a dangling tailSeqs slot.
        const mark = store.ingestWatermark("unique-heal-sess")!;
        const boundary = store.probeIngestBoundary("unique-heal-sess", mark.seq)!;
        const dupMsgs: CoreMessage[] = [
            ...msgs2,
            { id: "m_dup", role: "user", contentType: "text", text: "same" },
            { id: "m_dup", role: "user", contentType: "text", text: "same" },
        ];
        const legacyDup = mkLegacy("unique-heal-sess", dupMsgs);
        const deltaPlan = planIngestDelta(legacyDup, mark.seq, mark.tailSeqs, { msgId: boundary.msgId, contentHash: boundary.contentHash, identity: boundary.identity }, true);
        if (deltaPlan) {
            const deltaApplied = store.ingestSession(deltaPlan, {
                trustedSeq: mark.seq,
                boundaryMsgId: boundary.msgId,
                boundaryHash: boundary.contentHash,
                boundaryIdentity: boundary.identity,
                trustedTailSeqs: mark.tailSeqs,
            });
            assert.equal(deltaApplied, false, "intra-batch duplicate (msg_id, content_hash) must refuse delta and fall back to full ingest");
        }
        // Full ingest handles the duplicate cleanly with zero dangling pointers
        assert.equal(store.ingestSession(planIngest(legacyDup), undefined, { completeLog: true }), true);
        const tailSeqsDup = store.tailSeqs("unique-heal-sess")!;
        const uniqueLive = store.getMessages("unique-heal-sess", { seqs: [...new Set(tailSeqsDup)] });
        assert.equal(uniqueLive.length, new Set(tailSeqsDup).size, "zero dangling tailSeqs after duplicate ingest");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P4.3: oversize anchor-only WS checkpoint enables multi-turn #4804 anchored delta continuation with O(1) RAM and propagates SnapshotAnchorFallbackError", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ws-anchor-only-"));
    const ss = new SessionStore({ enabled: true, dir });
    _setStoreForTest(ss);
    try {
        // 1. Unit check on ResponsesWsHistory anchorOnly mode
        const hist = new ResponsesWsHistory(512);
        const bigInput = [{ type: "message", role: "user", content: "A".repeat(2048) }];
        // Without tailSig, over-budget still clears (#4804 contract preserved)
        hist.commit({ model: "gpt-6.3-astra", input: bigInput }, { id: "r_drop", status: "completed", output: [] });
        assert.equal(hist.current(), undefined);

        // With tailSig, over-budget pins a tiny anchor-only checkpoint without `input`
        hist.commit(
            { model: "gpt-6.3-astra", input: bigInput },
            { id: "r_1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok1" }] }] },
            { tailSig: "sig_1" },
        );
        const cp1 = hist.current();
        assert.ok(cp1 && cp1.anchorOnly === true);
        assert.equal(cp1.request.input, undefined, "anchor-only checkpoint must strip giant input array from RAM");
        assert.equal(cp1.tailSig, "sig_1");
        assert.throws(() => hist.expand({ type: "response.create", previous_response_id: "r_1", input: [] }), /previous_response_not_found/);

        // Subsequent chained commit onto an anchor-only checkpoint stays anchor-only with O(1) depth (no base chain)
        hist.commit(
            { model: "gpt-6.3-astra", input: [{ type: "message", role: "user", content: "delta2" }] },
            { id: "r_2", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok2" }] }] },
            { continuedId: "r_1", tailSig: "sig_2" },
        );
        const cp2 = hist.current();
        assert.ok(cp2 && cp2.anchorOnly === true && cp2.base === undefined && cp2.id === "r_2" && cp2.tailSig === "sig_2");

        // 2. End-to-end Session + SQLite ingestAnchoredDelta across folded resident tail
        const sess = getSession("ws-anchor-e2e");
        const turn1Msgs: BiliMessage[] = [
            { id: "t1_u1", role: "user", contentType: "text", text: "hello world" },
            { id: "t1_a1", role: "assistant", contentType: "text", text: "hi there" },
            { id: "t1_u2", role: "user", contentType: "text", text: "build the yacht" },
        ];
        snapshotMessages(sess, turn1Msgs);
        ss.ingestRowsNow(sess);
        const firstKey = ss.committedTranscript(turn1Msgs);
        assert.ok(firstKey);
        assert.equal(ss.readTranscript(sess.id, firstKey, () => "ready"), "ready");
        assert.equal(ss.readTranscript(sess.id + "-other", firstKey, () => "wrong session"), undefined);
        const sig1 = wsTailSignature(turn1Msgs[turn1Msgs.length - 1]!);

        // Simulate inter-turn foldResidentTail dropping raw tail from RAM
        sess.lastMessages = turn1Msgs.slice(-1);
        sess.lastMessagesFolded = true;

        const turn2Delta: BiliMessage[] = [
            { id: "t2_a2", role: "assistant", contentType: "text", text: "built deck" },
            { id: "t2_u3", role: "user", contentType: "text", text: "now add sails" },
        ];
        const anchoredView = buildAnchoredView(sess, turn2Delta, sig1);
        assert.equal(anchoredView.ok, true, "buildAnchoredView must verify sig1 against SQLite");
        if (anchoredView.ok) {
            assert.deepEqual(anchoredView.view.map((m) => m.id), ["t1_u1", "t1_a1", "t1_u2", "t2_a2", "t2_u3"]);
        }

        // Replace the beginning after the verified read. The last row is
        // still valid, so a boundary-only append would splice two histories.
        const changed = [{ ...turn1Msgs[0]!, text: "other question" }, ...turn1Msgs.slice(1)];
        snapshotMessages(sess, changed);
        ss.ingestRowsNow(sess);
        const changedKey = ss.committedTranscript(changed);
        assert.ok(changedKey && changedKey !== firstKey);
        assert.equal(ss.readTranscript(sess.id, firstKey, () => "wrong transcript"), undefined);
        const verify = (raw: string) => wsTailSignature(JSON.parse(raw) as BiliMessage) === sig1;
        assert.equal(ss.ingestAnchoredDelta(sess, turn2Delta, verify, firstKey), false);
        assert.equal(ss.committedTranscript(turn2Delta), undefined);
        assert.equal(ss.readTranscript(sess.id, changedKey, () => "unchanged"), "unchanged");
        sess.lastMessages = changed.slice(-1);
        sess.lastMessagesFolded = true;
        const landed = ss.ingestAnchoredDelta(sess, turn2Delta, verify, changedKey);
        assert.equal(landed, true, "ingestAnchoredDelta must append ONLY the 2 new rows atomically");
        const appendedKey = ss.committedTranscript(turn2Delta);
        assert.ok(appendedKey && appendedKey !== changedKey);
        assert.equal(ss.readTranscript(sess.id, appendedKey, () => 1), 1);
        assert.equal(ss.readTranscript(sess.id, changedKey, () => 2), undefined);

        // Turn 3 must verify sig2 against the appended SQLite transcript!
        const sig2 = wsTailSignature(turn2Delta[turn2Delta.length - 1]!);
        const turn3Delta: BiliMessage[] = [
            { id: "t3_a3", role: "assistant", contentType: "text", text: "added sails" },
            { id: "t3_u4", role: "user", contentType: "text", text: "ship it" },
        ];
        const anchoredView3 = buildAnchoredView(sess, turn3Delta, sig2);
        assert.equal(anchoredView3.ok, true, "Turn 3 must chain directly off Turn 2's appended SQLite transcript");
        if (anchoredView3.ok) {
            assert.deepEqual(anchoredView3.view.map((m) => m.id), ["t1_u1", "t1_a1", "t1_u2", "t2_a2", "t2_u3", "t3_a3", "t3_u4"]);
        }

        // 3. ResponsesWsSession uses stamped tailSig + anchorOnly even when wsDeltaContinuation flag is OFF
        const prevRollout = process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION;
        process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = "0";
        const prevCap = process.env.BILI_WS_CHECKPOINT_BYTES;
        process.env.BILI_WS_CHECKPOINT_BYTES = "4096";
        try {
            const clientFrames: string[] = [];
            const dispatchedAnchored: (string | undefined)[] = [];
            const fakePeer = {
                readyState: WebSocket.OPEN,
                send: (msg: string) => clientFrames.push(msg),
                close: () => {},
            } as unknown as WebSocket;

            let turnNo = 0;
            const wsSess = new ResponsesWsSession({
                codec: codexResponsesCodec,
                peer: fakePeer,
                source: {
                    url: "/bili/http://127.0.0.1:9999/v1/responses",
                    headers: { "session-id": "ws-anchor-e2e" },
                    socket: new http.IncomingMessage(null as never).socket,
                } as unknown as http.IncomingMessage,
                upstreamUrl: "http://127.0.0.1:9999/v1/responses",
                dispatch: async (req, res) => {
                    turnNo++;
                    dispatchedAnchored.push(wsAnchoredPayload(req)?.tailSig);
                    if (turnNo === 3) throw new SnapshotAnchorFallbackError("anchor-mismatch");
                    setWsCommitTailSig(req, turnNo === 1 ? sig1 : sig2, { sessionId: sess.id, key: appendedKey });
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${turnNo}`, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `ok-${turnNo}` }] }] } })}\n\n`);
                },
                log: () => {},
            });

            // Turn 1: oversize (>4096B) commits anchorOnly checkpoint
            wsSess.onMessage(Buffer.from(JSON.stringify({
                type: "response.create",
                model: "gpt-6.3-astra",
                stream: true,
                input: [{ type: "message", role: "user", content: "X".repeat(8192) }],
            }), "utf8"), false);
            await new Promise((r) => setTimeout(r, 40));

            // Turn 2: delta continuation with previous_response_id=resp_1 MUST NOT 400!
            wsSess.onMessage(Buffer.from(JSON.stringify({
                type: "response.create",
                model: "gpt-6.3-astra",
                stream: true,
                previous_response_id: "resp_1",
                input: [{ type: "message", role: "user", content: "tiny delta 2" }],
            }), "utf8"), false);
            await new Promise((r) => setTimeout(r, 40));

            assert.equal(dispatchedAnchored[0], undefined);
            assert.equal(dispatchedAnchored[1], sig1, "Turn 2 MUST short-circuit via anchorOnly checkpoint without previous_response_not_found");
            assert.equal(clientFrames.some((f) => f.includes("previous_response_not_found")), false);

            // Turn 3: SnapshotAnchorFallbackError cleanly emits previous_response_not_found for lossless full replay
            wsSess.onMessage(Buffer.from(JSON.stringify({
                type: "response.create",
                model: "gpt-6.3-astra",
                stream: true,
                previous_response_id: "resp_2",
                input: [{ type: "message", role: "user", content: "tiny delta 3" }],
            }), "utf8"), false);
            await new Promise((r) => setTimeout(r, 40));
            assert.equal(clientFrames.some((f) => f.includes("previous_response_not_found")), true, "SnapshotAnchorFallbackError must trigger clean full-replay recovery");
        } finally {
            if (prevRollout === undefined) delete process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION;
            else process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = prevRollout;
            if (prevCap === undefined) delete process.env.BILI_WS_CHECKPOINT_BYTES;
            else process.env.BILI_WS_CHECKPOINT_BYTES = prevCap;
        }
    } finally {
        (ss as unknown as { shadow?: { close?: () => void } }).shadow?.close?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P4.4: buildIncomingImageIndexFromCores verifies cached images and repairs truncated spills on disk", () => {
    const imgB64 = Buffer.alloc(64 * 1024, 0xab).toString("base64");
    const msgs: BiliMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `img_core_${i}`,
        role: "user",
        contentType: "text",
        text: "[image]",
        imagePart: true,
        imageBase64: imgB64,
        imageMediaType: "image/png",
    }));
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    msgs.forEach((m, i) => {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        byRaw[m.id] = ref;
        byRef[ref] = m.id;
    });
    const state = {
        blocks: [],
        messageRefs: { byRaw, byRef },
        nextBlockId: 1,
        nextRunId: 1,
    } as never;
    const sid = `spill-cache-test-${Date.now()}`;

    const idx1 = buildIncomingImageIndexFromCores(msgs, state, sid);
    assert.equal(idx1.size, 12);
    const firstPath = idx1.get("m00001")![0]!.path;
    assert.equal(fs.statSync(firstPath).size, 64 * 1024);

    // Truncate m00001 spill to 0 bytes on disk — cache hit MUST verify statSync.size and repair it!
    fs.writeFileSync(firstPath, Buffer.alloc(0));
    assert.equal(fs.statSync(firstPath).size, 0);

    const idx2 = refreshIncomingImageIndexFromCores(msgs, state, sid, undefined);
    assert.equal(idx2.size, 12);
    assert.equal(fs.statSync(firstPath).size, 64 * 1024, "truncated 0-byte spill must be detected and repaired despite cache");
});

test("P4.5: effectiveTokenCount excludes already-covered folded messages so heavily-folded sessions do not trip anchorImpossible or report 465% phantom usage", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sess = getSession(`folded-meter-${Date.now()}`);
    const foldedMsgs: CoreMessage[] = Array.from({ length: 400 }, (_, i) => ({
        id: `old_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: "X".repeat(8_000), // 3.2M chars raw (~1M+ upper-bound tokens!)
    }));
    const liveMsgs: CoreMessage[] = Array.from({ length: 10 }, (_, i) => ({
        id: `live_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: "short recent turn " + i,
    }));
    sess.state.blocks = [{
        blockId: "b1",
        tier: 1,
        active: true,
        summary: "Compact summary of 400 turns (~100 tokens).",
        coveredIds: foldedMsgs.map((m) => m.id),
        effectiveMessageIds: foldedMsgs.map((m) => m.id),
        startRef: "m00001",
        endRef: "m00400",
        originalTokens: 800_000,
        summaryTokens: 100,
        createdAt: Date.now(),
    }] as never;
    // Honest usage-grade anchor from last turn (~110k tokens)
    sess.stats.lastInputTokens = 110_000;
    sess.stats.lastInputTokensSource = "usage";
    sess.stats.lastUsageGradeTokens = 110_000;
    sess.stats.lastUsagePayloadUpper = 120_000;

    const allMsgs = [...foldedMsgs, ...liveMsgs];
    const meter = effectiveTokenCount(sess, allMsgs, 500_000);
    assert.equal(meter.source, "usage", "heavily-folded history must NOT trip anchorImpossible and demote honest usage anchor");
    assert.equal(meter.tokens, 110_000);

    // Even when usage anchor is cleared (cold estimate), estimate must reflect uncovered+summary, NOT 1M+ unfolded raw!
    sess.stats.lastInputTokens = 0;
    sess.stats.lastInputTokensSource = undefined;
    sess.stats.lastUsageGradeTokens = undefined;
    sess.stats.localInputEstimate = 115_000;
    const estMeter = effectiveTokenCount(sess, allMsgs, 500_000);
    assert.ok(estMeter.tokens < 200_000, `folded estimate must stay bounded (<200k), got ${estMeter.tokens}`);
    void defaultConfig;
    void identityOfStoredContent;
});
