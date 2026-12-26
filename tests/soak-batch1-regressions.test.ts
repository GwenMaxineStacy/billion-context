import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { type CompressionBlock, type CoreMessage } from "acp-kernel";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { createSession, _resetSessionsForTest } from "../src/session.ts";
import {
    ingestCalibrationPair,
    learnedImageReserve,
    settleImageLearningFromFacts,
} from "../src/accounting/calibration.ts";
import { applyEstimateCalibration } from "../src/util.ts";
import {
    judgeInboundOutbound,
    maybeRunInvariantJudge,
    _setInvariantJudgeForTest,
} from "../src/invariant-judge.ts";
import {
    boundForgeSummaries,
    normalizeForgedSummaries,
    renderForgedSummary,
} from "../src/codex-compact.ts";
import { snapshotShadowStatusWire } from "../src/server/snapshot-render.ts";
import { installWebSocketBridge, wsBridgeActiveCount } from "../src/ws-bridge.ts";
import { ResponsesWsHistory } from "../src/responses-ws.ts";
import { estimateJsonBytesBounded } from "../src/large-json.ts";
import { estimateRawBodyBreakdown } from "../src/core-estimate.ts";

test("Batch 1: calibration isolates learned image costs per model on shared host, decays on observed<=0, guards uncalibrated pixel spikes, and learns delta k̂_text", () => {
    const s = createSession("b1-calib-1");
    const host = "127.0.0.1:3425";
    const origin = "http://127.0.0.1:3425";

    // 1. Uncalibrated large-text (>= 8K) pixel-mode turn with huge spike (> 4K/img) is rejected
    settleImageLearningFromFacts(
        s,
        { host, fp: "pixels:openai", nImages: 2, textSide: 12_000, model: "gpt-5.4" },
        50_000, // observed=38,000 => 19,000/img
        origin,
    );
    assert.equal(learnedImageReserve(s, host, 2, "pixels:openai", 0, undefined, "gpt-5.4"), undefined);

    // 2. Adjacent-turn delta k̂_text calibration works when imageTokens > 0 is constant across turns
    //    (ring requires >= 2 consistent samples before publishing calibratedEstimate).
    ingestCalibrationPair(s, 30_000, origin, {
        estimate: 10_000,
        imageTokens: 3_000,
        origin,
        model: "gpt-5.4",
    });
    assert.equal(s.stats.calibratedEstimate, undefined, "first image-bearing turn only establishes delta baseline");
    ingestCalibrationPair(s, 45_000, origin, {
        estimate: 15_000,
        imageTokens: 3_000,
        origin,
        model: "gpt-5.4",
    });
    ingestCalibrationPair(s, 60_000, origin, {
        estimate: 20_000,
        imageTokens: 3_000,
        origin,
        model: "gpt-5.4",
    });
    // deltaBilled = 15,000, deltaText = 5,000 across two adjacent deltas => k = 3.0
    assert.equal(s.stats.calibratedEstimate, 3);
    assert.equal(applyEstimateCalibration(1001, 1.3333, origin, origin), 1335, "applyEstimateCalibration returns integer");

    // 3. Model-scoped isolation behind shared relay host
    settleImageLearningFromFacts(
        s,
        { host, fp: "pixels:openai", nImages: 2, textSide: 1_000, model: "gpt-5.4" },
        7_000, // calibratedTextSide=3,000, observed=4,000 => 2,000/img
        origin,
    );
    assert.equal(learnedImageReserve(s, host, 3, "pixels:openai", 0, undefined, "gpt-5.4"), 6_000);
    // Different model on the SAME relay host must NOT inherit gpt-5.4's cost!
    assert.equal(learnedImageReserve(s, host, 3, "pixels:openai", 0, undefined, "deepseek-v3"), undefined);

    // 4. observed <= 0 decays stale EMA down instead of holding a 24h one-way ratchet
    settleImageLearningFromFacts(
        s,
        { host, fp: "pixels:openai", nImages: 2, textSide: 1_000, model: "gpt-5.4" },
        2_500, // <= calibratedTextSide (3,000)
        origin,
    );
    const decayed = learnedImageReserve(s, host, 1, "pixels:openai", 0, undefined, "gpt-5.4");
    assert.ok(typeof decayed === "number" && decayed < 2_000 && Number.isInteger(decayed), `expected integer decayed cost < 2000, got ${decayed}`);
});

test("Batch 1: invariant-judge carrier-drift starts at exit index j (not matched count) and parses Responses tool-output images consistently", () => {
    const entry: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "first user turn" },
        { id: "m2", role: "assistant", contentType: "reasoning", text: "internal thought" },
        { id: "m3", role: "assistant", contentType: "text", text: "first answer" },
        { id: "m4", role: "user", contentType: "text", text: "folded turn" },
    ];
    const exit: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "first user turn" },
        { id: "m2", role: "assistant", contentType: "reasoning", text: "internal thought" },
        { id: "m3", role: "assistant", contentType: "text", text: "first answer" },
        {
            id: "acp_summary_b1",
            role: "user",
            contentType: "text",
            text: "[ACP Compressed History — b1] summary",
        },
    ];
    const res = judgeInboundOutbound(entry, exit, { coveredIds: new Set(["m4"]) });
    assert.equal(
        res.violations.filter((v) => v.kind === "carrier-drift").length,
        0,
        `leading exempt reasoning item before fold carrier must not trigger false carrier-drift: ${JSON.stringify(res.violations)}`,
    );

    // Responses wire carrying image-bearing function_call_output must not trigger I1/I2 mismatch
    const reports: Array<{ ok: boolean; violations: unknown[] }> = [];
    _setInvariantJudgeForTest(true, (r) => reports.push(r));
    try {
        const body = {
            model: "gpt-5.4",
            input: [
                { type: "message", role: "user", content: [{ type: "input_text", text: "inspect screenshot" }] },
                { type: "function_call", call_id: "call_img_1", name: "view_image", arguments: "{}" },
                {
                    type: "function_call_output",
                    call_id: "call_img_1",
                    output: [
                        { type: "input_text", text: "ok" },
                        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
                    ],
                },
            ],
        };
        const inboundCores = responsesToCoreWithToolImages(body).msgs;
        maybeRunInvariantJudge({
            sessionId: "b1-judge-img",
            protocol: "responses",
            originalMessages: inboundCores,
            body: JSON.stringify(body),
            parsed: body,
        });
        assert.equal(reports.length, 1);
        assert.equal(reports[0]!.ok, true, `unexpected invariant violations on image-bearing tool output: ${JSON.stringify(reports[0]!.violations)}`);
    } finally {
        _setInvariantJudgeForTest(false);
    }
});

test("Batch 1: normalizeForgedSummaries bounds legacy arrays, preserves live active blocks over retired entries, and transitively prunes T1->T2->T3", () => {
    const mkBlock = (id: string, active: boolean, directBlockIds: string[] = []): CompressionBlock => ({
        blockId: id,
        runId: "r1",
        active,
        summary: `summary-${id}-${"x".repeat(400)}`,
        compressedTokens: 100,
        effectiveMessageIds: [`m-${id}`],
        directMessageIds: [`m-${id}`],
        directBlockIds,
        createdAt: 1,
        survivedCount: 0,
        generation: "young",
        tier: directBlockIds.length > 0 ? 2 : 1,
    });
    const b1 = mkBlock("b1", false);
    const b2 = mkBlock("b2", false, ["b1"]);
    const b3 = mkBlock("b3", true, ["b2"]);
    const legacy = [
        renderForgedSummary(b1),
        renderForgedSummary(b2),
        renderForgedSummary(b3),
        ...Array.from({ length: 40 }, (_, i) => `[b_old_${i}] ${"y".repeat(600)}`),
    ];
    const normalized = normalizeForgedSummaries(legacy, [b1, b2, b3], { includeActive: true });
    assert.ok(!normalized.includes(renderForgedSummary(b1)), "T1 ancestor transitively superseded by T3 must be pruned");
    assert.ok(!normalized.includes(renderForgedSummary(b2)), "T2 direct child superseded by T3 must be pruned");
    assert.ok(normalized.includes(renderForgedSummary(b3)), "active T3 block must be retained over older retired entries");
    assert.ok(normalized.length <= 16, `expected <= 16 forged summaries, got ${normalized.length}`);

    const manyActive = Array.from({ length: 24 }, (_, i) => mkBlock(`ba_${i}`, true));
    const bounded = boundForgeSummaries(manyActive);
    assert.ok(bounded.length <= 16, `boundForgeSummaries must enforce cap, got ${bounded.length}`);
});

test("Batch 1: snapshotShadowStatusWire reports zero watching/errors when disabled despite legacy metadata blobs", () => {
    _resetSessionsForTest();
    const prevEnv = process.env.BILI_SNAPSHOT_SHADOW;
    process.env.BILI_SNAPSHOT_SHADOW = "0";
    try {
        const s = createSession("b1-shadow-off");
        s.metadata["snapshotShadow"] = { turns: 50, errors: 413, lastErrors: ["lost-tail:1"] };
        const status = snapshotShadowStatusWire();
        assert.deepEqual(status, { enabled: false, watching: 0, errors: 0 });
    } finally {
        if (prevEnv === undefined) delete process.env.BILI_SNAPSHOT_SHADOW;
        else process.env.BILI_SNAPSHOT_SHADOW = prevEnv;
        _resetSessionsForTest();
    }
});

test("Batch 1: ws-bridge survives server.close() + re-listen without bricking upgrades and reports wsBridgeActiveCount", async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200).end("ok");
    });
    let busy = false;
    const handleUpgrade = installWebSocketBridge(
        server,
        async () => {},
        () => {},
        [
            {
                name: "test-ws",
                conversationHeader: "session-id",
                matchUpgrade(url) {
                    return url === "/ws" ? "http://127.0.0.1:1/upstream" : undefined;
                },
                createSession(ctx) {
                    return {
                        onMessage(data) {
                            ctx.peer.send(`echo:${data.toString("utf8")}`);
                        },
                        onClose() {},
                        isBusy: () => busy,
                        shutdown() {
                            ctx.peer.close();
                        },
                    };
                },
            },
        ],
    );
    server.on("upgrade", (req, socket, head) => {
        if (!handleUpgrade(req, socket, head)) socket.destroy();
    });

    try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));

        // Re-listening on the same server must reset `closing` and keep wss operational
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const addr = server.address();
        assert.ok(addr && typeof addr === "object");

        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
            headers: { "session-id": "b1-relisten-sess" },
        });
        await once(ws, "open");
        assert.equal(wsBridgeActiveCount(server), 0);
        busy = true;
        assert.equal(wsBridgeActiveCount(server), 1);
        busy = false;

        const replyPromise = once(ws, "message");
        ws.send("ping");
        const [raw] = await replyPromise;
        assert.equal(String(raw), "echo:ping");

        ws.close();
        await once(ws, "close");
    } finally {
        if (server.listening) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }
});

test("Batch 1: ResponsesWsHistory bounds cumulative chain depth/bytes and releases dead intermediate request payloads", () => {
    const history = new ResponsesWsHistory();
    const mkResp = (id: string) => ({
        id,
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `ans-${id}` }] }],
    });
    history.commit(
        {
            model: "gpt-5.4",
            input: [
                { type: "additional_tools", tools: [{ type: "function", name: "exec" }] },
                { type: "message", role: "user", content: [{ type: "input_text", text: "u0" }] },
            ],
        },
        mkResp("resp_0"),
        { tailSig: "sig_0" },
    );
    for (let i = 1; i <= 40; i++) {
        history.commit(
            {
                model: "gpt-5.4",
                previous_response_id: `resp_${i - 1}`,
                input: [{ type: "message", role: "user", content: [{ type: "input_text", text: `u${i}` }] }],
            },
            mkResp(`resp_${i}`),
            {
                continuedId: `resp_${i - 1}`,
                tail: [{ type: "message", role: "user", content: [{ type: "input_text", text: `u${i}` }] }],
                tailSig: `sig_${i}`,
            },
        );
    }
    const cur = history.current();
    assert.ok(cur, "checkpoint should remain live (transitioned to anchorOnly once depth cap crossed)");
    assert.equal(cur.anchorOnly, true, "depth > 32 must transition to anchorOnly instead of growing unbounded chain");
    assert.equal(cur.request.input, undefined, "anchorOnly checkpoint must drop full request.input tree");
    assert.ok(Array.isArray(cur.preservedPrefix) && cur.preservedPrefix.length > 0, "anchorOnly checkpoint must preserve leading tools/developer prefix");
});

test("Batch 1: estimateJsonBytesBounded exits early and estimateRawBodyBreakdown buckets Responses instructions/input", () => {
    const big = {
        a: "x".repeat(2 * 1024 * 1024),
        b: "y".repeat(2 * 1024 * 1024),
    };
    const est = estimateJsonBytesBounded(big, 1024);
    assert.ok(est > 1024 && est <= 2 * 1024 * 1024 + 64, `expected early-exit bounded estimate, got ${est}`);

    const breakdown = estimateRawBodyBreakdown({
        model: "gpt-5.4",
        instructions: "system prompt text here",
        input: [
            {
                type: "message",
                role: "user",
                content: [
                    { type: "input_text", text: "hello world" },
                    { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(400_000)}` },
                ],
            },
        ],
    });
    assert.ok(breakdown.total < 500, `base64 image_url (400KB) must NOT inflate raw body estimate, got ${breakdown.total}`);
    assert.ok(breakdown.system > 0 && breakdown.messages > 0, `Responses instructions/input should bucket into system/messages: ${JSON.stringify(breakdown)}`);
});
