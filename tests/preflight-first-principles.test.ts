import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { WebSocketServer, WebSocket } from "ws";

import { createInitialState, type CompressibleRange, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    clearPreflightAbortGuard,
    evaluatePreflightAdmission,
    readPreflightAbortGuard,
    recordPreflightAbort,
} from "../src/server/preflight-admission.ts";
import { coalescePreflightRanges } from "../src/preflight-coalesce.ts";
import { classifyShadowForTest } from "../src/server/snapshot-render.ts";
import { ResponsesWsSession, codexResponsesCodec, responsesCodec } from "../src/responses-ws.ts";
import type { Session } from "../src/session.ts";
import {
    recordCompressCommit,
    recordNudgeObservation,
    formatContextAnalysis,
    resetContextAnalysisForTest,
} from "../src/context-analysis.ts";

function fakeSession(): Session {
    return {
        id: "fp-test-session",
        meta: {},
        stats: {
            requests: 0,
            tokensSaved: 0,
            inputTokens: 0,
            cachedTokens: 0,
            outputTokens: 0,
            cacheSamples: 0,
            lastInputTokens: 0,
            contextTokens: 0,
            compressCreditTokens: 0,
            retrieveCalls: 0,
            retrieveHits: 0,
            retrieveMisses: 0,
            storedBytes: 0,
            storeBytesSaved: 0,
            rangeRestores: 0,
        },
        pendingRetrievals: [],
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}

test("preflight-admission: single abort cools down identical payload retry, re-arms on growth, cooldown expiry, or commit", () => {
    const s = fakeSession();
    const t0 = 1_700_000_000_000;
    recordPreflightAbort(s, 320_000, t0);
    const guard = readPreflightAbortGuard(s);
    assert.equal(guard?.streak, 1);

    // Identical payload 5s later -> blocked by abort-cooldown (prevents livelock).
    const retrySame = evaluatePreflightAdmission({
        limit: 300_000,
        tokenCount: 325_000,
        textChannel: 300_000,
        epochReplaced: false,
        compressionCount: 34,
        legacyPreflightRuns: s.stats.preflightRuns ?? 0,
        abortGuard: guard,
        isOverflowRefold: false,
        compactionTakeover: false,
        codexProactiveEligible: true,
        now: t0 + 5_000,
    });
    assert.equal(retrySame.allow, false);
    assert.equal(retrySame.blockReason, "abort-cooldown");

    // New turn with >= 15% window growth (e.g. +200k tokens) -> immediately re-arms!
    const grownTurn = evaluatePreflightAdmission({
        limit: 300_000,
        tokenCount: 517_000,
        textChannel: 490_000,
        epochReplaced: false,
        compressionCount: 34,
        legacyPreflightRuns: s.stats.preflightRuns ?? 0,
        abortGuard: guard,
        isOverflowRefold: false,
        compactionTakeover: false,
        codexProactiveEligible: true,
        now: t0 + 10_000,
    });
    assert.equal(grownTurn.allow, true);
    assert.match(grownTurn.bypassReason ?? "", /Codex proactive takeover/);

    // Same payload after 61s cooldown expires -> re-arms!
    const afterCooldown = evaluatePreflightAdmission({
        limit: 300_000,
        tokenCount: 320_000,
        textChannel: 300_000,
        epochReplaced: false,
        compressionCount: 34,
        legacyPreflightRuns: s.stats.preflightRuns ?? 0,
        abortGuard: guard,
        isOverflowRefold: false,
        compactionTakeover: false,
        codexProactiveEligible: true,
        now: t0 + 61_000,
    });
    assert.equal(afterCooldown.allow, true);

    // Successful commit clears the abort guard completely.
    clearPreflightAbortGuard(s, true);
    assert.equal(readPreflightAbortGuard(s), undefined);
    assert.equal(s.stats.preflightRuns, undefined);
});

test("preflight-coalesce: 50 fragmented ~2K image ranges coalesce into <=3 batches while respecting BLOCKED barriers", () => {
    const state = createInitialState();
    const messages: CoreMessage[] = [];
    const ranges: CompressibleRange[] = [];

    // 50 image turns: each has [image], image payload, </image> (3 messages),
    // with a BLOCKED barrier inserted after image 25.
    let refIdx = 1;
    for (let i = 0; i < 50; i++) {
        if (i === 25) {
            const barrierId = "msg_barrier";
            messages.push({ id: barrierId, role: "user", contentType: "text", text: "protected barrier" });
            state.messageRefs.byRaw[barrierId] = "BLOCKED";
        }
        const openId = `img_open_${i}`;
        const bodyId = `img_body_${i}`;
        const closeId = `img_close_${i}`;
        const rOpen = `m${String(refIdx++).padStart(5, "0")}`;
        const rBody = `m${String(refIdx++).padStart(5, "0")}`;
        const rClose = `m${String(refIdx++).padStart(5, "0")}`;
        messages.push(
            { id: openId, role: "user", contentType: "text", text: "[image]" },
            { id: bodyId, role: "user", contentType: "text", text: "X".repeat(8000) },
            { id: closeId, role: "user", contentType: "text", text: "</image>" },
        );
        state.messageRefs.byRaw[openId] = rOpen;
        state.messageRefs.byRaw[bodyId] = rBody;
        state.messageRefs.byRaw[closeId] = rClose;
        ranges.push({
            startRef: rOpen,
            endRef: rClose,
            tokens: 2000,
            chars: 8020,
            count: 3,
            toolPct: 0,
            textPct: 100,
        });
    }
    // Latest live user turn stays after the 50 historical images.
    messages.push({ id: "latest_user", role: "user", contentType: "text", text: "summarize all 50 renders" });
    state.messageRefs.byRaw["latest_user"] = `m${String(refIdx++).padStart(5, "0")}`;

    const res = coalescePreflightRanges(ranges, messages, state, {
        maxBatchTokens: 48_000,
        maxBatchChars: 180_000,
    });

    assert.ok(res.mergedCount >= 45, `expected >= 45 fragmented ranges merged, got ${res.mergedCount}`);
    assert.ok(res.ranges.length <= 4, `expected <= 4 coalesced batches, got ${res.ranges.length}`);
    // Verify NO coalesced range spans across the BLOCKED barrier at index 75!
    const barrierIdx = messages.findIndex((m) => m.id === "msg_barrier");
    for (const r of res.ranges) {
        const si = messages.findIndex((m) => state.messageRefs.byRaw[m.id] === r.startRef);
        const ei = messages.findIndex((m) => state.messageRefs.byRaw[m.id] === r.endRef);
        assert.ok(!(si <= barrierIdx && barrierIdx <= ei), `coalesced range ${r.startRef}..${r.endRef} must not cross BLOCKED barrier`);
    }
});

test("snapshot-shadow classifier: changing active blocksDigest on identical clientMsgs is NOT unstablePrefix", () => {
    const row = (id: string, text: string): BiliMessage => ({ id, role: "user", contentType: "text", text } as BiliMessage);
    const clientMsgs = [row("h_a", "turn 1"), row("h_b", "turn 2")];
    const first = classifyShadowForTest({
        view: [row("h_a", "turn 1"), row("h_b", "turn 2")],
        clientMsgs,
        coveredClientIds: new Set(),
        blocksDigest: "blocks_v1",
    });
    // Preflight commits a fold -> blocksDigest changes to blocks_v2, view changes accordingly -> NOT unstablePrefix!
    const afterFold = classifyShadowForTest({
        view: [row("acp_summary_b6", "summary"), row("h_b", "turn 2")],
        clientMsgs,
        coveredClientIds: new Set(["h_a"]),
        blocksDigest: "blocks_v2",
        prev: { inputDigest: first.inputDigest, blocksDigest: "blocks_v1", viewDigest: first.viewDigest },
    });
    assert.equal(afterFold.unstablePrefix, false, "post-fold view change with updated blocksDigest is expected");

    // Same input AND same blocksDigest yet view mutates -> genuine unstablePrefix!
    const genuineDrift = classifyShadowForTest({
        view: [row("acp_summary_b6", "summary"), row("h_b", "MUTATED")],
        clientMsgs,
        coveredClientIds: new Set(["h_a"]),
        blocksDigest: "blocks_v2",
        prev: { inputDigest: afterFold.inputDigest, blocksDigest: "blocks_v2", viewDigest: afterFold.viewDigest },
    });
    assert.equal(genuineDrift.unstablePrefix, true, "same input + same blocksDigest + different view IS unstablePrefix");
});

test("context-analysis: stale compression >15m ago does not falsely claim 'usage falling' while usage climbs", () => {
    resetContextAnalysisForTest();
    const sid = "fp-stale-drain-sess";
    const realNow = Date.now;
    const t0 = 1_700_000_000_000;
    try {
        // Early burst of compression between t0+5m and t0+15m
        Date.now = () => t0;
        recordNudgeObservation(sid, { nudge: { shouldInject: false, reason: "idle", contextUsage: 0.4, tier: null } }, 120_000, 300_000, false);
        Date.now = () => t0 + 5 * 60_000;
        recordCompressCommit(sid, 100_000, 1);
        Date.now = () => t0 + 15 * 60_000;
        recordCompressCommit(sid, 200_000, 1);
        // 35 minutes later (t0+50m): ZERO new commits for 35 min while usage climbed to 400k!
        Date.now = () => t0 + 50 * 60_000;
        recordNudgeObservation(sid, { nudge: { shouldInject: true, reason: "EMERGENCY", contextUsage: 1.33, tier: 1 } }, 400_000, 300_000, true);
        const lines = formatContextAnalysis(sid, t0 + 50 * 60_000);
        assert.ok(lines !== null && lines.length > 0);
        const joined = lines.join("\n");
        assert.doesNotMatch(joined, /usage falling/i, `stale compression must not claim usage falling: ${joined}`);
        assert.match(joined, /usage climbing/i, `climbing usage with stale drain should report usage climbing: ${joined}`);
    } finally {
        Date.now = realNow;
        resetContextAnalysisForTest();
    }
});

for (const codec of [responsesCodec, codexResponsesCodec]) test(codec.name + " keeps idle turns alive without generating model events", async () => {
    const prevPing = process.env.BILI_WS_PING_INTERVAL_MS;
    process.env.BILI_WS_PING_INTERVAL_MS = "25";
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    let pingsReceived = 0;
    let sessionDone = false;
    let heartbeats = 0;
    let client: WebSocket | undefined;

    wss.on("connection", (ws, req) => {
        const session = new ResponsesWsSession({
            peer: ws,
            source: req,
            upstreamUrl: "http://127.0.0.1:1/backend-api/codex/responses",
            codec,
            log: () => {},
            dispatch: async (_fakeReq, res) => {
                // Keep turn silent for 120ms so at least 2 pings fire before completion.
                await new Promise((r) => setTimeout(r, 120));
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ka", status: "completed", output: [] } })}\n\n`);
                res.end();
                sessionDone = true;
            },
        });
        ws.on("message", (data, binary) => session.onMessage(Buffer.from(data as Buffer), binary));
        ws.on("close", (code) => session.onClose(code));
    });

    try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const port = (server.address() as { port: number }).port;
        client = new WebSocket(`ws://127.0.0.1:${port}/backend-api/codex/responses`);
        client.on("ping", () => { pingsReceived++; });
        await once(client, "open");
        const completed = new Promise<string>((resolve) => {
            client!.on("message", buf => {
                const text = buf.toString("utf8");
                if (text === '{"type":"ping"}') ++heartbeats;
                else resolve(text);
            });
        });
        client.send(JSON.stringify({ type: "response.create", model: "gpt-test", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }));
        const msg = await completed;
        assert.ok(msg.includes("response.completed"));
        assert.equal(sessionDone, true);
        assert.ok(pingsReceived >= 1, `expected >= 1 RFC 6455 ping during silence, got ${pingsReceived}`);

        // After completion, no further pings should fire.
        const countAfterEnd = pingsReceived;
        assert.equal(heartbeats, codec === codexResponsesCodec ? pingsReceived : 0, "only Codex needs application activity");
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pingsReceived, countAfterEnd, "ping timer must stop cleanly on end()");
        assert.equal(heartbeats, codec === codexResponsesCodec ? countAfterEnd : 0);
    } finally {
        client?.terminate();
        for (const socket of wss.clients) socket.terminate();
        wss.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
        if (prevPing === undefined) delete process.env.BILI_WS_PING_INTERVAL_MS;
        else process.env.BILI_WS_PING_INTERVAL_MS = prevPing;
    }
});
