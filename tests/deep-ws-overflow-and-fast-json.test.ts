import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

process.env.NODE_ENV = "test";

import { once } from "node:events";
import { createCore, createInitialState, defaultConfig, defaultPrompts, type CompressionBlock } from "acp-kernel";
import { resolveCompressSurfaceDetailed } from "../src/compress-settings.ts";
import type { ProxyOptions } from "../src/config.ts";
import { parseJsonBuffer, serializeJsonToBuffer } from "../src/large-json.ts";
import { BILI_INTERNAL_SIDE_CALL_HEADER, hasInternalSideCallHeader, stripInternalSideCallHeader } from "../src/fetch-util.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { ResponsesWsUpstream, ResponsesWsSession } from "../src/responses-ws.ts";
import { peekRequestAbort, preflightCompressIfNeeded, registerRequestAbort, startServer, unregisterRequestAbort } from "../src/server.ts";
import { prepareResponses } from "../src/server/prepare-responses.ts";
import { isCodexAuxiliaryRequest } from "../src/server/side-request.ts";
import { createSession, listSessions, peekSession, _resetSessionsForTest } from "../src/session.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR, codexCompactMode, isCodexClient, isCodexHost } from "../src/codex-compact.ts";
import { liveCompressionRanges } from "../src/acp-status.ts";

// ---------------------------------------------------------------------------
// 1. Single-pass SIMD parseJsonBuffer correctness & performance
// ---------------------------------------------------------------------------

test("parseJsonBuffer: single-pass SIMD matches JSON.parse on escaped quotes, nested arrays, and large payloads", () => {
    const complex = {
        type: "response.create",
        model: "gpt-6.3-astra",
        escaped: 'hello "world" \\"escaped\\" \\\\"not-escaped\\\\" trailing\\\\',
        empty: { a: [], b: {}, c: "", d: null, e: true, f: false, g: -123.45e6 },
        input: Array.from({ length: 120 }, (_, i) => ({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: [
                { type: "input_text", text: `msg-${i} "quoted" \\\\ path\\to\\file` },
                ...(i % 15 === 0 ? [{ type: "input_image", image_url: "data:image/jpeg;base64," + "A".repeat(32_768) }] : []),
            ],
        })),
    };
    const buf = serializeJsonToBuffer(complex, 1024);
    // Force chunked single-pass path with tiny thresholdBytes=1024
    const parsed = parseJsonBuffer(buf, 1024);
    assert.deepEqual(parsed, complex);

    // Syntax errors must still throw SyntaxError
    assert.throws(() => parseJsonBuffer(Buffer.from('{"a":"unterminated', "utf8"), 1), SyntaxError);
    assert.throws(() => parseJsonBuffer(Buffer.from('{"a":1} trailing', "utf8"), 1), SyntaxError);
    assert.throws(() => parseJsonBuffer(Buffer.from('[1, 2,', "utf8"), 1), SyntaxError);
});

test("parseJsonBuffer: parses 48 MiB chunked JSON fast without quadratic rescanning", () => {
    const bigBlob = "B".repeat(512 * 1024); // 512 KiB per item
    const payload = {
        type: "response.create",
        input: Array.from({ length: 96 }, (_, i) => ({
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: `data:image/png;base64,${bigBlob}` }, { type: "input_text", text: `turn ${i}` }],
        })),
    };
    const buf = serializeJsonToBuffer(payload, 1024);
    assert.ok(buf.length > 48 * 1024 * 1024);
    const t0 = Date.now();
    const parsed = parseJsonBuffer(buf, 1024) as { input: unknown[] };
    const elapsedMs = Date.now() - t0;
    assert.equal(parsed.input.length, 96);
    assert.ok(elapsedMs < 3000, `expected <3000ms for 48 MiB parse, took ${elapsedMs}ms`);
});

// ---------------------------------------------------------------------------
// 2. WebSocket #1195 Overflow Bridge & Internal Side-Call HTTP Bypass
// ---------------------------------------------------------------------------

async function startMockWsUpstream(
    onCreate: (ws: WebSocket, frame: Record<string, unknown>, sendCount: number) => void,
    onHttp?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
        if (onHttp) { onHttp(req, res); return; }
        res.writeHead(404);
        res.end("not found");
    });
    const wss = new WebSocketServer({ server });
    let count = 0;
    wss.on("connection", (ws) => {
        ws.on("message", (raw) => {
            count++;
            const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
            onCreate(ws, frame, count);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    return {
        url: `http://127.0.0.1:${addr.port}/backend-api/codex/responses`,
        close: async () => {
            for (const c of wss.clients) c.terminate();
            await new Promise<void>((r) => wss.close(() => r()));
            await new Promise<void>((r) => server.close(() => r()));
        },
    };
}

test("ResponsesWsUpstream: surfaces pre-output response.failed context overflow as HTTP 400 for #1195 refold", async () => {
    const mock = await startMockWsUpstream((ws) => {
        // A stacked proxy may report activity while it is still preparing.
        // Heartbeats must not commit a 200 or count as model output.
        ws.send(JSON.stringify({ type: "ping" }));
        ws.send(JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } }));
        ws.send(JSON.stringify({ type: "response.in_progress", response: { id: "resp_1", status: "in_progress" } }));
        ws.send(JSON.stringify({
            type: "response.failed",
            response: {
                id: "resp_1",
                status: "failed",
                error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." },
            },
        }));
    });
    const transport = new ResponsesWsUpstream(() => {}, undefined, "inst-1", true);
    try {
        const resp = await transport.fetch(mock.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [{ type: "message", role: "user", content: "hi" }] }),
        });
        assert.equal(resp.status, 400, "pre-output WS context overflow must surface as HTTP 400");
        assert.equal(resp.headers.get("x-bili-ws-failed-frame"), "1");
        const body = JSON.parse(await resp.text()) as { type: string; response: { error: { code: string } } };
        assert.equal(body.type, "response.failed");
        assert.equal(body.response.error.code, "context_length_exceeded");
    } finally {
        transport.close("test-end");
        await mock.close();
    }
});

test("ResponsesWsUpstream: flushes preamble + non-overflow response.failed verbatim as 200 SSE", async () => {
    const mock = await startMockWsUpstream((ws) => {
        ws.send(JSON.stringify({ type: "response.created", response: { id: "resp_2", status: "in_progress" } }));
        ws.send(JSON.stringify({
            type: "response.failed",
            response: {
                id: "resp_2",
                status: "failed",
                error: { code: "rate_limit_exceeded", message: "Too many requests" },
            },
        }));
    });
    const transport = new ResponsesWsUpstream(() => {}, undefined, "inst-2", true);
    try {
        const resp = await transport.fetch(mock.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [{ type: "message", role: "user", content: "hi" }] }),
        });
        assert.equal(resp.status, 200, "non-overflow response.failed stays 200 SSE");
        const sse = await resp.text();
        assert.match(sse, /event: response\.created/);
        assert.match(sse, /event: response\.failed/);
        assert.match(sse, /rate_limit_exceeded/);
    } finally {
        transport.close("test-end");
        await mock.close();
    }
});

test("ResponsesWsUpstream: routes internal side-calls over direct HTTP without touching active WS or leaking header", async () => {
    let sawHttpSideCall = false;
    let leakedMarker = false;
    let wsCreates = 0;
    const mock = await startMockWsUpstream(
        () => { wsCreates++; },
        (req, res) => {
            sawHttpSideCall = true;
            leakedMarker = req.headers[BILI_INTERNAL_SIDE_CALL_HEADER] !== undefined;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "resp_sum", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "summary ok" }] }] }));
        },
    );
    const transport = new ResponsesWsUpstream(() => {}, undefined, "inst-3", true);
    try {
        const resp = await transport.fetch(mock.url, {
            method: "POST",
            headers: { "content-type": "application/json", [BILI_INTERNAL_SIDE_CALL_HEADER]: "1" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: false, input: [{ type: "message", role: "user", content: "summarize" }] }),
        });
        assert.equal(resp.status, 200);
        const text = await resp.text();
        assert.match(text, /summary ok/);
        assert.equal(sawHttpSideCall, true, "side-call must use direct HTTP");
        assert.equal(leakedMarker, false, "internal side-call marker must be stripped before wire egress");
        assert.equal(wsCreates, 0, "side-call must never touch the WS socket");
    } finally {
        transport.close("test-end");
        await mock.close();
    }
});

test("BILI_INTERNAL_SIDE_CALL_HEADER helper handles Record, Headers, and tuple arrays", () => {
    assert.equal(hasInternalSideCallHeader({ [BILI_INTERNAL_SIDE_CALL_HEADER]: "1", foo: "bar" }), true);
    assert.deepEqual(stripInternalSideCallHeader({ [BILI_INTERNAL_SIDE_CALL_HEADER]: "1", foo: "bar" }), { foo: "bar" });
    const h = new Headers({ [BILI_INTERNAL_SIDE_CALL_HEADER]: "1", accept: "text/event-stream" });
    assert.equal(hasInternalSideCallHeader(h), true);
    const hClean = stripInternalSideCallHeader(h) as Headers;
    assert.equal(hClean.has(BILI_INTERNAL_SIDE_CALL_HEADER), false);
    assert.equal(hClean.get("accept"), "text/event-stream");
});

test("ResponsesWsSession: unrescued 400 response.failed body emits verbatim response.failed WS frame", async () => {
    const sent: string[] = [];
    const fakePeer = {
        readyState: WebSocket.OPEN,
        send: (data: string) => { sent.push(data); },
        close: () => {},
    } as unknown as WebSocket;
    const fakeSource = {
        url: "/bili/http://127.0.0.1:1/responses",
        headers: { host: "127.0.0.1:8787" },
        socket: new http.IncomingMessage(null as never).socket,
    } as unknown as http.IncomingMessage;
    const failedPayload = {
        type: "response.failed",
        response: { id: "resp_fail", status: "failed", error: { code: "context_length_exceeded", message: "too long" } },
    };
    const session = new ResponsesWsSession({
        peer: fakePeer,
        source: fakeSource,
        upstreamUrl: "http://127.0.0.1:1/responses",
        codec: { name: "codex-responses-ws", allowStreamFlag: true, matchUpgrade: () => undefined, createSession: () => { throw new Error(); } },
        log: () => {},
        dispatch: async (_req, res) => {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify(failedPayload));
        },
    });
    session.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-6.3-astra", stream: true, input: [{ type: "message", role: "user", content: "hi" }] })), false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 1);
    const frame = JSON.parse(sent[0]!) as { type: string; response: { error: { code: string } } };
    assert.equal(frame.type, "response.failed", "must forward verbatim response.failed, not double-wrapped error");
    assert.equal(frame.response.error.code, "context_length_exceeded");
});

// ---------------------------------------------------------------------------
// 3. preflightCompressIfNeeded: #1195 overflow refold bypasses one-shot gate
// ---------------------------------------------------------------------------

test("preflightCompressIfNeeded: non-Codex managed turn respects one-shot gate (<2x), while isOverflowRefold=true and Codex proactive takeover both bypass it", async () => {
    const session = createSession("sess-managed-overflow");
    session.state.stats = { ...session.state.stats, compressionCount: 12 };
    session.stats.lastInputTokens = 70_000;
    session.stats.lastInputTokensSource = "overflow-arm";
    session.stats.lastInputTokensOrigin = "http://127.0.0.1:9";
    session.stats.lastInputTokensModel = "gpt-6.3-astra";
    // ~75k tokens (< 2x of 50_000 window)
    const bigMsgs = Array.from({ length: 10 }, (_, i) => ({
        id: `m-${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text" as const,
        text: `Turn ${i}: ` + "x".repeat(30_000),
    }));
    const prepared = {
        protocol: "responses" as const,
        body: JSON.stringify({ model: "gpt-6.3-astra", input: [] }),
        stream: true,
        session,
        processedMessages: bigMsgs,
        originalMessages: bigMsgs,
        compressInjected: false,
        nudge: {
            shouldInject: true,
            level: "emergency" as const,
            tier: 1 as const,
            compressibleRanges: [],
            message: "",
            reason: "overflow test",
            contextUsage: 1.2,
        },
    } as unknown as Parameters<typeof preflightCompressIfNeeded>[0];
    const core = createCore();
    const cfg = defaultConfig(50_000);
    const reqNonCodex = new http.IncomingMessage(null as never);
    reqNonCodex.method = "POST";
    reqNonCodex.url = "/v1/responses";
    reqNonCodex.headers = { "user-agent": "openai-node/3.0" };
    const res = new http.ServerResponse(reqNonCodex);
    const logs: string[] = [];
    const opts = {
        port: 8787,
        upstream: "http://127.0.0.1:9",
        routes: {},
        compress: { enabled: true, injectTool: true, modelContextLimit: 50_000 },
        debug: false,
    } as unknown as Parameters<typeof preflightCompressIfNeeded>[4];
    const route = { rewrittenUrl: "http://127.0.0.1:9/responses" } as Parameters<typeof preflightCompressIfNeeded>[11];

    // 1. Non-Codex normal turn (<2x window, isOverflowRefold=false): blocked by one-shot gate
    const normalOut = await preflightCompressIfNeeded(
        prepared,
        async () => prepared,
        reqNonCodex,
        res,
        opts,
        core,
        cfg,
        50_000,
        "gpt-6.3-astra",
        50_000,
        undefined,
        route,
        undefined,
        false,
        (_lvl, msg) => logs.push(msg),
        "inst-test",
        undefined,
        false,
    );
    assert.equal(normalOut, prepared);
    assert.ok(logs.some((m) => m.includes("one-shot fold is already spent")), "non-Codex normal turn must respect one-shot gate");

    // 2. Non-Codex #1195 overflow refold (isOverflowRefold=true): MUST bypass one-shot gate
    const refoldLogs: string[] = [];
    await preflightCompressIfNeeded(
        prepared,
        async () => prepared,
        reqNonCodex,
        res,
        opts,
        core,
        cfg,
        50_000,
        "gpt-6.3-astra",
        50_000,
        undefined,
        route,
        undefined,
        false,
        (_lvl, msg) => refoldLogs.push(msg),
        "inst-test",
        undefined,
        true,
    );
    assert.ok(
        refoldLogs.some((m) => m.includes("#1195 overflow refold bypassing one-shot preflight gate")),
        `expected #1195 bypass log, got: ${refoldLogs.join(" | ")}`,
    );

    // 3. Codex turn in intercept mode (isOverflowRefold=false): MUST proactively bypass one-shot gate to prevent native auto-compact!
    const reqCodex = new http.IncomingMessage(null as never);
    reqCodex.method = "POST";
    reqCodex.url = "/v1/responses";
    reqCodex.headers = { "user-agent": "codex_cli_rs/0.147.0" };
    const codexLogs: string[] = [];
    await preflightCompressIfNeeded(
        prepared,
        async () => prepared,
        reqCodex,
        new http.ServerResponse(reqCodex),
        opts,
        core,
        cfg,
        50_000,
        "gpt-6.3-astra",
        50_000,
        undefined,
        route,
        undefined,
        false,
        (_lvl, msg) => codexLogs.push(msg),
        "inst-test",
        undefined,
        false,
    );
    assert.ok(
        codexLogs.some((m) => m.includes("Codex proactive takeover (preventing native auto-compact) bypassing one-shot preflight gate")),
        `expected Codex proactive takeover bypass log, got: ${codexLogs.join(" | ")}`,
    );

    // 4. Sync throw inside the preflight setup window must still remove the
    // close listener and restore any previous abort controller (#2.6).
    const boomRes = new http.ServerResponse(reqNonCodex);
    const prevAbort = new AbortController();
    registerRequestAbort(boomRes, prevAbort);
    const listenersBefore = boomRes.listenerCount("close");
    const throwingPrepared = Object.assign(Object.create(Object.getPrototypeOf(prepared)), prepared);
    Object.defineProperty(throwingPrepared, "surface", {
        get(): never {
            throw new Error("sync boom");
        },
    });
    await assert.rejects(
        () => preflightCompressIfNeeded(
            throwingPrepared,
            async () => throwingPrepared,
            reqNonCodex,
            boomRes,
            opts,
            core,
            cfg,
            50_000,
            "gpt-6.3-astra",
            50_000,
            undefined,
            route,
            undefined,
            false,
            () => undefined,
            "inst-test",
            undefined,
            true,
        ),
        /sync boom/,
    );
    assert.equal(boomRes.listenerCount("close"), listenersBefore);
    assert.equal(peekRequestAbort(boomRes), prevAbort);
    unregisterRequestAbort(boomRes);
});

// ---------------------------------------------------------------------------
// 4. codexForge: never inflate forged usage from raw input & guard stale prompt forge
// ---------------------------------------------------------------------------

test("prepareResponses: codexForge does not inflate forged usage from huge raw input and skips stale prompt forge", async () => {
    const core = createCore();
    const surface = resolveCompressSurfaceDetailed({}, undefined).surface;
    const reqTrigger = new http.IncomingMessage(null as never);
    reqTrigger.headers = { "user-agent": "codex_cli_rs/0.147.0" };
    const cfg = defaultConfig(100_000);
    const opts = {
        port: 8787,
        upstream: "http://127.0.0.1:9",
        routes: {},
        compress: { enabled: true, injectTool: true, modelContextLimit: 100_000 },
        debug: false,
    } as unknown as Parameters<typeof prepareResponses>[2];

    const seedAndAttachActiveBlock = async (session: ReturnType<typeof createSession>, seedInput: unknown[], identity: Parameters<typeof prepareResponses>[9]) => {
        const seedRes = await prepareResponses(
            { model: "gpt-6.3-astra", stream: false, input: seedInput } as unknown as Parameters<typeof prepareResponses>[0],
            reqTrigger, opts, core, cfg, defaultPrompts, surface, () => {}, session, identity, false, "http://127.0.0.1:9", 100_000, undefined, true,
        );
        const firstId = seedRes.originalMessages[0]!.id;
        const activeBlock: CompressionBlock = {
            blockId: "b1", runId: "r1", tier: 1, summary: "Old summary of earlier game work",
            directMessageIds: [firstId], effectiveMessageIds: [firstId], directBlockIds: [],
            compressedTokens: 500, createdAt: 0, survivedCount: 0, generation: "young", active: true,
        };
        session.state = { ...session.state, blocks: [activeBlock] };
        session.stats.lastInputTokens = 12_000;
        session.stats.lastInputTokensSource = "usage";
        session.stats.lastUsageGradeTokens = 12_000;
    };

    // Case A: trigger form with huge raw base64 media in parsed.input -> forged usage stays at session.stats.lastInputTokens (NOT raw bytes/4!)
    const sTrigger = createSession("sess-forge-usage");
    const identityTrigger = { sessionId: "sess-forge-usage", source: "header" } as unknown as Parameters<typeof prepareResponses>[9];
    const baseMsgsTrigger = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Earlier task context" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done earlier task" }] },
        { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + "A".repeat(4_000_000) }, { type: "input_text", text: "look" }] },
    ];
    await seedAndAttachActiveBlock(sTrigger, baseMsgsTrigger, identityTrigger);
    const resTrigger = await prepareResponses(
        { model: "gpt-6.3-astra", stream: false, input: [...baseMsgsTrigger, { type: "compaction_trigger" }] } as unknown as Parameters<typeof prepareResponses>[0],
        reqTrigger, opts, core, cfg, defaultPrompts, surface, () => {}, sTrigger, identityTrigger, false, "http://127.0.0.1:9", 100_000, undefined, true,
    );
    assert.ok(resTrigger.codexForge, "trigger form should forge");
    const forgedJson = JSON.parse(resTrigger.codexForge!.body) as { usage: { input_tokens: number; total_tokens: number } };
    assert.equal(forgedJson.usage.total_tokens, 12_000, "forged usage must not be inflated to 1,000,000+ by raw base64 bytes/4");

    // Case B: prompt form with >100%-window unfolded backlog must NOT forge stale summaries
    const sPrompt = createSession("sess-forge-stale-prompt");
    const identityPrompt = { sessionId: "sess-forge-stale-prompt", source: "header" } as unknown as Parameters<typeof prepareResponses>[9];
    const baseMsgsPrompt = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Earlier task context" }] },
        ...Array.from({ length: 10 }, (_, i) => ({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: [{ type: i % 2 === 0 ? "input_text" : "output_text", text: `Unsummarized work ${i}: ` + "z".repeat(60_000) }],
        })),
    ];
    await seedAndAttachActiveBlock(sPrompt, baseMsgsPrompt, identityPrompt);
    const logs: string[] = [];
    const resPrompt = await prepareResponses(
        {
            model: "gpt-6.3-astra",
            stream: false,
            input: [
                ...baseMsgsPrompt,
                { type: "message", role: "user", content: [{ type: "input_text", text: `${CODEX_COMPACT_PROMPT_ANCHOR}\nSummarize everything.` }] },
            ],
        } as unknown as Parameters<typeof prepareResponses>[0],
        reqTrigger, opts, core, cfg, defaultPrompts, surface, (_l: string, m: string) => logs.push(m), sPrompt, identityPrompt, false, "http://127.0.0.1:9", 100_000, undefined, true,
    );
    assert.equal(resPrompt.codexForge, undefined, "prompt form must NOT forge stale summaries when unfolded backlog exceeds context window");
    assert.ok(logs.some((m) => m.includes("NOT forged: unfolded history")), `expected stale-backlog skip log, got: ${logs.join(" | ")}`);
});

// ---------------------------------------------------------------------------
// 5. liveCompressionRanges: never double-fold processedMessages against raw applyView
// ---------------------------------------------------------------------------

test("liveCompressionRanges: returns valid compressible ranges instead of zeroing screenRecommendedUnits when ctx.messages is already folded", () => {
    const warnings: string[] = [];
    const core = createCore({ warn: (m) => warnings.push(m) });
    const cfg = defaultConfig(100_000);
    const session = createSession("sess-live-ranges");

    // 24 raw messages: fold the first 4 into b1, keep 20 sizable messages unfolded
    const rawMsgs = Array.from({ length: 24 }, (_, i) => ({
        id: `raw_${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text" as const,
        text: `Message ${i}: ` + "content ".repeat(450),
    }));
    const t1 = core.processTurn({ messages: rawMsgs, state: session.state, config: cfg, tokenCount: 60_000, renderTags: "none" });
    session.state = t1.state;
    const applied = core.applyCompression({
        messages: rawMsgs,
        state: session.state,
        config: cfg,
        ranges: [{ startRef: "m00001", endRef: "m00004", summary: "Summary of first 4 messages with plenty of detail to pass min length." }],
    });
    assert.equal(applied.state.blocks.length, 1);
    session.state = applied.state;

    // Now run processTurn to produce the folded view (`processedMessages`)
    const t2 = core.processTurn({ messages: rawMsgs, state: session.state, config: cfg, tokenCount: 60_000, renderTags: "none" });
    session.state = t2.state;
    const foldedView = t2.messages;
    assert.ok(foldedView.length < rawMsgs.length, "foldedView has fewer items than rawMsgs");

    // Simulate compress-loop / stream rewriter RewriteCtx:
    // ctx.messages = foldedView (processedMessages), ctx.compressMessages = rawMsgs (originalMessages)
    warnings.length = 0;
    const live = liveCompressionRanges({
        core,
        config: cfg,
        session,
        messages: foldedView,
        compressMessages: rawMsgs,
    });
    assert.ok(live, "liveCompressionRanges must return a result");
    assert.ok(live!.ranges.length > 0, `expected non-empty compressible ranges, got 0 (warnings: ${warnings.join(" | ")})`);
    assert.ok(
        !warnings.some((w) => w.includes("funnel zeroed with material present")),
        `must never trigger screenRecommendedUnits funnel zeroed warning, got: ${warnings.join(" | ")}`,
    );
});

// ---------------------------------------------------------------------------
// 6. Codex app-server (Orca `orca_desktop`) identity & auxiliary plane detection
// ---------------------------------------------------------------------------

const ORCA_CODEX_UA = "orca_desktop/0.179.0 (Windows 10.0.26300; x86_64) unknown (orca_desktop; 0.0.0)";

test("isCodexClient / isCodexHost: recognizes codex app-server embedded hosts (Orca orca_desktop) without false positives", () => {
    assert.equal(isCodexClient({ "user-agent": ORCA_CODEX_UA }), true, "Orca codex app-server 4-part UA");
    assert.equal(isCodexHost({ "user-agent": ORCA_CODEX_UA }), true, "Orca codex app-server host policy");
    assert.equal(
        isCodexClient({ "user-agent": "vscode-codex-host/1.2.3", "x-codex-turn-metadata": '{"thread_source":"user"}' }),
        true,
        "explicit x-codex-turn-metadata header",
    );
    assert.equal(
        isCodexClient({ "user-agent": "custom_host/1.0", originator: "custom_host", session_id: "sess-1" }),
        true,
        "originator + session_id pair",
    );
    // #3686: explicit non-codex plugin marker still overrides host policy
    assert.equal(isCodexHost({ "user-agent": ORCA_CODEX_UA, "x-bili-plugin": "pi" }), false);
    // #1641 / #1106 negative cases remain false
    assert.equal(isCodexClient({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }), false);
    assert.equal(isCodexClient({ "user-agent": "my-ide/2.0 vendor/codex-wrapper/1.0" }), false);
    assert.equal(isCodexClient({ "user-agent": "x-codex/1.0" }), false);
    assert.equal(isCodexClient({ "user-agent": "CodeXchange/1.0" }), false);

    // Auxiliary / review plane classification
    assert.equal(isCodexAuxiliaryRequest({}, { model: "codex-auto-review" }), true);
    assert.equal(isCodexAuxiliaryRequest({}, { model: "openai/codex-auto-review" }), true);
    assert.equal(isCodexAuxiliaryRequest({ "x-openai-subagent": "review" }, { model: "gpt-6.3-astra" }), true);
    assert.equal(
        isCodexAuxiliaryRequest(
            { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t1", thread_source: "guardian_review" }) },
            { model: "gpt-6.3-astra" },
        ),
        true,
    );
    assert.equal(
        isCodexAuxiliaryRequest(
            { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t2", thread_source: "memory_consolidation" }) },
            { model: "group/deepseek-v4.1-flash" },
        ),
        true,
    );
    // Main user & interactive coding subagent turns are NOT auxiliary passthrough
    assert.equal(
        isCodexAuxiliaryRequest(
            { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t3", thread_source: "user" }) },
            { model: "gpt-6.3-astra" },
        ),
        false,
    );
    assert.equal(
        isCodexAuxiliaryRequest(
            { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t4", thread_source: "subagent" }) },
            { model: "gpt-6.3-astra" },
        ),
        false,
    );
});

// ---------------------------------------------------------------------------
// 7. Unconditional transparent passthrough for host review / approval planes
// ---------------------------------------------------------------------------

test("e2e: Codex auto-review & Claude auto-mode classifier (forge=0) pass through transparently even above compress.modelContextLimit", async () => {
    const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            captured.push({ path: req.url ?? "", body: parsed });
            if ((req.url ?? "").includes("/messages")) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(
                    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m_rev", role: "assistant", usage: { input_tokens: 99 } } })}\n\n` +
                    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
                    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "<severity>0</severity>" } })}\n\n` +
                    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
                    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n` +
                    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
                );
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
                `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_rev", status: "in_progress" } })}\n\n` +
                `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_rev", status: "completed", output: [], usage: { input_tokens: 77, output_tokens: 4, total_tokens: 81 } } })}\n\n`,
            );
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevForge = process.env.BILI_AUTO_MODE_FORGE;
    process.env.BILI_AUTO_MODE_FORGE = "0";
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    setRegistryForTest({});

    // Deliberately tiny compress.modelContextLimit = 2_000: ordinary side requests
    // over 2_300 tokens get 413'd by sideRequestGuard, while host review planes MUST pass through!
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {},
        modelContextLimit: 2_000,
        kernelConfig: defaultConfig(2_000),
        compress: { modelContextLimit: 2_000, injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const base = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1`;

    try {
        // A. Codex `codex-auto-review` with ~12,000 CJK tokens (> 2,000 limit!) + fc_bili_* item
        const reviewSid = "01a2a32c-review-thread";
        const rCodex = await fetch(`${base}/responses`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": ORCA_CODEX_UA,
                "session-id": "01a26791-root-session",
                "thread-id": reviewSid,
                "x-codex-turn-metadata": JSON.stringify({ thread_id: reviewSid, thread_source: "guardian_review" }),
            },
            body: JSON.stringify({
                model: "codex-auto-review",
                stream: true,
                text: { format: { type: "json_schema", name: "approval", schema: { type: "object" } } },
                input: [
                    { type: "compaction", id: "fc_bili_local1", encrypted_content: "bili:acp:earlier folded work" },
                    { type: "message", role: "user", content: [{ type: "input_text", text: "请审核以下命令安全性：" + "上下文内容".repeat(3_000) }] },
                ],
            }),
        });
        assert.equal(rCodex.status, 200, "codex-auto-review must NEVER be blocked with 413 by sideRequestGuard");
        await rCodex.text();
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.body.tools, undefined, "no ACP tools injected into codex-auto-review");
        assert.ok(!JSON.stringify(captured[0]!.body).includes("fc_bili_local1"), "bili compaction item normalized before upstream");
        assert.equal(peekSession(reviewSid)?.stats.requests ?? 0, 0, "review session never enters kernel prepare");
        assert.equal(peekSession(reviewSid)?.stats.lastInputTokens ?? 0, 0, "review usage never settles baseline");

        // B. Claude Code Stage-2 auto-mode classifier (max_tokens=4096 > 200, no stop_sequences) with BILI_AUTO_MODE_FORGE=0
        const ccSid = "cc-main-session";
        const rCc = await fetch(`${base}/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": ccSid },
            body: JSON.stringify({
                model: "claude-sonnet-4-5",
                max_tokens: 4096,
                stream: true,
                system: "You are an authorization classifier. Output <severity>N</severity>; 50 is exactly the allow/block boundary.",
                messages: [
                    {
                        role: "user",
                        content: `<transcript>\n${"User asked to inspect build files and run tests.\n".repeat(400)}</transcript>\nEvaluate pending command: npm test`,
                    },
                ],
            }),
        });
        assert.equal(rCc.status, 200, "Stage-2 auto-mode classifier with BILI_AUTO_MODE_FORGE=0 must pass through without 413");
        await rCc.text();
        assert.equal(captured.length, 2);
        assert.equal(captured[1]!.body.tools, undefined, "no ACP tools injected into Stage-2 auto-mode classifier");
        assert.equal(peekSession(ccSid)?.stats.requests ?? 0, 0, "Stage-2 auto-mode classifier must not count as a main turn");
        assert.equal(peekSession(ccSid)?.stats.lastInputTokens ?? 0, 0, "Stage-2 auto-mode classifier usage must not overwrite main baseline");
    } finally {
        if (prevForge === undefined) delete process.env.BILI_AUTO_MODE_FORGE;
        else process.env.BILI_AUTO_MODE_FORGE = prevForge;
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});

// ---------------------------------------------------------------------------
// 8. Orca `orca_desktop` Codex 100% `bili` compaction takeover (including 0-block takeover mode)
// ---------------------------------------------------------------------------

test("e2e: Orca codex app-server (orca_desktop UA) intercepts compaction locally and takeover mode folds 0-block sessions into bili blocks", async () => {
    let summaryCalls = 0;
    let mainOrCompactForwards = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const isSideSummary = !raw.includes("compaction_trigger") && !raw.includes(CODEX_COMPACT_PROMPT_ANCHOR);
            if (isSideSummary) {
                summaryCalls++;
                const summaryText = "BILI-FOLDED-SUMMARY-FROM-PREFLIGHT-TAKEOVER-COVERING-EARLIER-GAME-DEV-TURNS-CLEANLY";
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(
                    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: summaryText })}\n\n` +
                    `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_sum", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: summaryText }] }], usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540 } } })}\n\n`,
                );
                return;
            }
            mainOrCompactForwards++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "resp_native", output: [], usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevMode = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_CODEX_COMPACT = "takeover";
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    setRegistryForTest({});

    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-6.3-astra": { context: 30_000 } } } },
        modelContextLimit: 30_000,
        kernelConfig: defaultConfig(30_000),
        compress: { modelContextLimit: 30_000, injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/backend-api/codex/responses`;

    try {
        assert.equal(codexCompactMode(), "takeover");
        // Fresh 0-block Orca Codex session under the 30k window (~12k tokens across 10 turns)
        // sends a `compaction_trigger` request: in takeover mode, bili folds into its OWN
        // reversible blocks via preflight side-summary and forges `fc_bili_*` locally without
        // ever forwarding the compaction request to native upstream compaction!
        const history = Array.from({ length: 10 }, (_, i) => ({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: [{ type: i % 2 === 0 ? "input_text" : "output_text", text: `Turn ${i}: ` + `GAME_DEV_STEP_${i}_`.repeat(280) }],
        }));
        const r = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": ORCA_CODEX_UA,
                "session-id": "orca-0block-takeover",
            },
            body: JSON.stringify({
                model: "gpt-6.3-astra",
                stream: true,
                session_id: "orca-0block-takeover",
                instructions: "You are the game dev main agent.",
                input: [...history, { type: "compaction_trigger" }],
            }),
        });
        assert.equal(r.status, 200);
        const sseText = await r.text();
        assert.match(sseText, /fc_bili_/, "compaction_trigger must be forged locally by bili");
        assert.match(sseText, /BILI-FOLDED-SUMMARY-FROM-PREFLIGHT-TAKEOVER/, "forged compaction carries bili's newly folded block summary");
        assert.ok(summaryCalls >= 1, "bili ran preflight summary to create reversible CompressionBlocks");
        assert.equal(mainOrCompactForwards, 0, "ZERO native compaction requests reached upstream");
        const sess = listSessions().find((s) => s.id === "orca-0block-takeover" || s.meta.label === "orca-0block-takeover");
        assert.ok(sess && sess.state.blocks.some((b) => b.active), "session now holds active reversible bili CompressionBlocks");
    } finally {
        if (prevMode === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevMode;
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});


