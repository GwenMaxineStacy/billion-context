import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

process.env.NODE_ENV = "test";

import { createCore, createInitialState, defaultConfig, defaultPrompts, type CompressionBlock } from "acp-kernel";
import { resolveCompressSurfaceDetailed } from "../src/compress-settings.ts";
import { parseJsonBuffer, serializeJsonToBuffer } from "../src/large-json.ts";
import { BILI_INTERNAL_SIDE_CALL_HEADER, hasInternalSideCallHeader, stripInternalSideCallHeader } from "../src/fetch-util.ts";
import { ResponsesWsUpstream, ResponsesWsSession } from "../src/responses-ws.ts";
import { preflightCompressIfNeeded } from "../src/server.ts";
import { prepareResponses } from "../src/server/prepare-responses.ts";
import { createSession } from "../src/session.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR } from "../src/codex-compact.ts";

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

test("preflightCompressIfNeeded: one-shot gate blocks normal turn on managed session, but isOverflowRefold=true bypasses it", async () => {
    const session = createSession("sess-managed-overflow");
    session.state.stats = { ...session.state.stats, compressionCount: 12 };
    session.stats.lastInputTokens = 100_000;
    session.stats.lastInputTokensSource = "overflow-arm";
    session.stats.lastInputTokensOrigin = "http://127.0.0.1:9";
    session.stats.lastInputTokensModel = "gpt-6.3-astra";
    const bigMsgs = Array.from({ length: 12 }, (_, i) => ({
        id: `m-${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text" as const,
        text: `Turn ${i}: ` + "x".repeat(40_000),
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
    const req = new http.IncomingMessage(null as never);
    req.method = "POST";
    req.url = "/v1/responses";
    req.headers = { "user-agent": "codex_cli_rs/0.147.0" };
    const res = new http.ServerResponse(req);
    const logs: string[] = [];
    const opts = {
        port: 8787,
        upstream: "http://127.0.0.1:9",
        routes: {},
        compress: { enabled: true, injectTool: true, modelContextLimit: 50_000 },
        debug: false,
    } as unknown as Parameters<typeof preflightCompressIfNeeded>[5];
    const route = { rewrittenUrl: "http://127.0.0.1:9/responses" } as Parameters<typeof preflightCompressIfNeeded>[12];

    // Normal turn (isOverflowRefold=false): blocked by one-shot gate
    const normalOut = await preflightCompressIfNeeded(
        prepared,
        async () => prepared,
        req,
        Buffer.from("{}"),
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
    assert.ok(logs.some((m) => m.includes("one-shot fold is already spent")), "normal turn must respect one-shot gate");

    // #1195 overflow refold (isOverflowRefold=true): MUST bypass one-shot gate
    const refoldLogs: string[] = [];
    await preflightCompressIfNeeded(
        prepared,
        async () => prepared,
        req,
        Buffer.from("{}"),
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
    assert.ok(!refoldLogs.some((m) => m.includes("one-shot fold is already spent")));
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
