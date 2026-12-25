import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { Jimp } from "jimp";
import WebSocket, { WebSocketServer } from "ws";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore } from "acp-kernel";
import { createSession } from "../src/session.ts";
import { runCompressLoop, createResponsesAdapter } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import { ResponsesWsUpstream } from "../src/responses-ws.ts";
import { rewriteResponsesJsonResponse } from "../src/stream-responses.ts";
import { rewriteOpenaiJsonResponse } from "../src/stream-openai.ts";
import { emitPreflightError } from "../src/stream-error.ts";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { jsonTextIfUnderLimit } from "../src/large-json.ts";

function sse(event: string, obj: Record<string, unknown>): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...obj })}\n\n`;
}

interface OutEvent { event: string; data: Record<string, unknown> }

function parseOut(out: string): OutEvent[] {
    const events: OutEvent[] = [];
    for (const block of out.split("\n\n")) {
        let event = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!event || dataLines.length === 0) continue;
        try {
            events.push({ event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> });
        } catch { }
    }
    return events;
}

function makeLoopCtx(id: string, messages: CoreMessage[] = []) {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages,
        session: createSession(id),
        log: () => {},
        protocol: "responses" as const,
    };
}

function proxyCallFixture(roundId: string, callId: string, itemId: string): string[] {
    return [
        sse("response.created", { response: { id: roundId, status: "in_progress" } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: itemId, call_id: callId, name: "acp_status", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: itemId, output_index: 0, delta: "{}" }),
        sse("response.function_call_arguments.done", { item_id: itemId, output_index: 0, arguments: "{}" }),
        sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: itemId, call_id: callId, name: "acp_status", arguments: "{}" } }),
        sse("response.completed", { response: { id: roundId, status: "completed", output: [] } }),
    ];
}

test("responses loop round-2 reasoning replays, indexes remap, proxy output strips, response.id stays stable", async () => {
    const round1 = proxyCallFixture("resp_1", "call_1", "fc_1").join("");
    const round2 = [
        sse("response.created", { response: { id: "resp_2", status: "in_progress" } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_2", summary: [] } }),
        sse("response.reasoning_summary_text.delta", { item_id: "rs_2", output_index: 0, summary_index: 0, delta: "thinking" }),
        sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_2", summary: [{ type: "summary_text", text: "thinking" }] } }),
        sse("response.output_item.added", { output_index: 1, item: { type: "function_call", id: "fc_p2", call_id: "call_p2", name: "acp_status", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: "fc_p2", output_index: 1, delta: "{}" }),
        sse("response.function_call_arguments.done", { item_id: "fc_p2", output_index: 1, arguments: "{}" }),
        sse("response.output_item.done", { output_index: 1, item: { type: "function_call", id: "fc_p2", call_id: "call_p2", name: "acp_status", arguments: "{}" } }),
        sse("response.completed", { response: { id: "resp_2", status: "completed", output: [] } }),
    ].join("");
    const round3 = [
        sse("response.created", { response: { id: "resp_3", status: "in_progress" } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_3", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_3", output_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_3", output_index: 0, delta: "final" }),
        sse("response.output_text.done", { item_id: "msg_3", output_index: 0, text: "final" }),
        sse("response.content_part.done", { item_id: "msg_3", output_index: 0, part: { type: "output_text", text: "final" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_3", role: "assistant", content: [{ type: "output_text", text: "final" }] } }),
        sse("response.completed", {
            response: {
                id: "resp_3",
                status: "completed",
                output: [
                    { type: "message", id: "msg_3", role: "assistant", content: [{ type: "output_text", text: "final" }] },
                    { type: "function_call", id: "fc_p3", call_id: "call_p3", name: "acp_status", arguments: "{}" },
                ],
            },
        }),
    ].join("");

    const bodies: Array<Record<string, unknown>> = [];
    const responses = [round2, round3];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const raw = init?.body;
        bodies.push(JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8")) as Record<string, unknown>);
        return new Response(responses.shift() ?? "", { status: 200 });
    }) as typeof fetch;

    const chunks: Buffer[] = [];
    try {
        const ctx = makeLoopCtx("resp-r2-reasoning");
        for await (const chunk of runCompressLoop(
            new Response(round1, { status: 200 }).body!,
            ctx,
            { model: "gpt-5", input: [], stream: true },
            { url: "http://mock", headers: {} },
            createResponsesAdapter(),
            buildCompressSystemPrompt(),
        )) {
            chunks.push(chunk);
        }
    } finally {
        globalThis.fetch = orig;
    }

    assert.equal(bodies.length, 2, "two follow-up rounds for two proxy calls");
    const round3Input = bodies[1]!.input as Array<Record<string, unknown>>;
    const replayedReasoning = round3Input.find((item) => item.type === "reasoning");
    assert.ok(replayedReasoning, "round-2 reasoning item replayed into round 3");
    assert.equal(replayedReasoning.id, "rs_2");
    const summary = replayedReasoning.summary as Array<Record<string, unknown>>;
    assert.equal(summary[0]?.text, "thinking");

    const events = parseOut(Buffer.concat(chunks).toString("utf8"));
    const reasoningAdded = events.find((e) => e.event === "response.output_item.added" && (e.data.item as Record<string, unknown>)?.type === "reasoning");
    assert.ok(reasoningAdded, "round-2 reasoning lifecycle forwarded");
    assert.notEqual(reasoningAdded.data.output_index, 0, "round-2 reasoning index avoids round-1 output_index 0");
    const reasoningDelta = events.find((e) => e.event === "response.reasoning_summary_text.delta");
    assert.ok(reasoningDelta);
    assert.equal(reasoningDelta.data.output_index, reasoningAdded.data.output_index, "reasoning lifecycle stays on one remapped index");
    assert.equal(
        events.some((e) => JSON.stringify(e.data).includes("acp_status") && e.event.startsWith("response.function_call")),
        false,
        "proxy function_call frames are not leaked",
    );
    const completedEvent = events.find((e) => e.event === "response.completed");
    assert.ok(completedEvent);
    const completed = completedEvent.data.response as Record<string, unknown>;
    assert.equal(completed.id, "resp_1", "terminal response id matches the client-visible created id");
    const output = completed.output as Array<Record<string, unknown>>;
    assert.equal(output.length, 1, "proxy call stripped from completed output");
    assert.equal(output[0]!.type, "message");
    assert.match(String(output[0]!.id), /^msg-proxy-3-/);
});

test("responses loop round-2 image rescale stays inline and never creates an orphan note message", async () => {
    const img = new Jimp({ width: 2400, height: 1800 });
    for (let y = 0; y < 1800; y++) {
        for (let x = 0; x < 2400; x++) {
            const c = (((x % 256) << 16) | ((y % 256) << 8) | ((x + y) % 256)) >>> 0;
            img.setPixelColor((0xff000000 | c) >>> 0, x, y);
        }
    }
    const b64 = (await img.getBuffer("image/png")).toString("base64");
    const rawUserItem = {
        type: "message",
        role: "user",
        content: [
            { type: "input_text", text: "inspect this" },
            { type: "input_image", image_url: `data:image/png;base64,${b64}` },
        ],
    };
    const { msgs } = responsesToCoreWithToolImages({ input: [rawUserItem] });

    const round1 = proxyCallFixture("resp_img_1", "call_1", "fc_1").join("");
    const round2 = [
        sse("response.created", { response: { id: "resp_img_2", status: "in_progress" } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_img_2", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_img_2", output_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_img_2", output_index: 0, delta: "done" }),
        sse("response.output_text.done", { item_id: "msg_img_2", output_index: 0, text: "done" }),
        sse("response.content_part.done", { item_id: "msg_img_2", output_index: 0, part: { type: "output_text", text: "done" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_img_2", role: "assistant", content: [{ type: "output_text", text: "done" }] } }),
        sse("response.completed", { response: { id: "resp_img_2", status: "completed", output: [] } }),
    ].join("");

    let captured: Record<string, unknown> | undefined;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const raw = init?.body;
        captured = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8")) as Record<string, unknown>;
        return new Response(round2, { status: 200 });
    }) as typeof fetch;
    const priorRescaleEnv = process.env.BILI_IMAGE_RESCALE;
    process.env.BILI_IMAGE_RESCALE = "1";
    try {
        const ctx = makeLoopCtx("resp-r2-image", msgs);
        for await (const _chunk of runCompressLoop(
            new Response(round1, { status: 200 }).body!,
            ctx,
            { model: "gpt-5", input: [rawUserItem], stream: true },
            { url: "http://mock", headers: {} },
            createResponsesAdapter(),
            buildCompressSystemPrompt(),
        )) { /* drain */ }
    } finally {
        globalThis.fetch = orig;
        if (priorRescaleEnv === undefined) delete process.env.BILI_IMAGE_RESCALE;
        else process.env.BILI_IMAGE_RESCALE = priorRescaleEnv;
    }

    assert.ok(captured, "round-2 request captured");
    const input = captured.input as Array<Record<string, unknown>>;
    const imageMessages = input.filter((item) => item.type === "message" && Array.isArray(item.content)
        && (item.content as Array<Record<string, unknown>>).some((part) => part.type === "input_image"));
    assert.equal(imageMessages.length, 1, "original image message rewritten once");
    const content = imageMessages[0]!.content as Array<Record<string, unknown>>;
    const imageIndex = content.findIndex((part) => part.type === "input_image");
    assert.ok(imageIndex >= 0);
    const imageUrl = String(content[imageIndex]!.image_url);
    assert.notEqual(imageUrl, `data:image/png;base64,${b64}`, "round-2 image is downscaled");
    const note = content[imageIndex + 1];
    assert.equal(note?.type, "input_text");
    assert.match(String(note?.text), /^\[bili\]\[resized\]/);
    const standaloneNotes = input.filter((item) => item.type === "message"
        && typeof item.id === "string" && item.id.startsWith("acp_imgnote_"));
    assert.equal(standaloneNotes.length, 0, "no standalone acp_imgnote_ user message on the wire");
    const decoded = await Jimp.read(Buffer.from(imageUrl.slice(imageUrl.indexOf(",") + 1), "base64"));
    assert.ok(decoded.width <= 1600 && decoded.height <= 1600, `rescaled to ${decoded.width}x${decoded.height}`);
});

test("non-stream responses/openai rewriters intercept extended proxy tools", () => {
    const ctx = {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: createSession("nonstream-extended-proxy"),
        log: () => {},
    };
    const responsesBody = {
        id: "resp_nonstream",
        status: "incomplete",
        output: [
            { type: "function_call", id: "fc_1", call_id: "call_1", name: "acp_read_original_image", arguments: '{"ref":"m99999"}' },
            { type: "custom_tool_call", id: "ctc_1", call_id: "call_2", name: "acp_read_original_image", input: '{"ref":"m99999"}' },
        ],
    };
    const rewrittenResponses = rewriteResponsesJsonResponse(responsesBody, ctx) as {
        status: string;
        output: Array<Record<string, unknown>>;
    };
    assert.equal(rewrittenResponses.status, "completed");
    assert.equal(rewrittenResponses.output.length, 1);
    assert.equal(rewrittenResponses.output[0]!.type, "message");
    const responsesNote = String((rewrittenResponses.output[0]!.content as Array<Record<string, unknown>>)[0]!.text);
    assert.match(responsesNote, /acp_read_original_image/);

    const openaiBody = {
        choices: [{
            message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                    id: "call_1",
                    type: "function",
                    function: { name: "acp_read_original_image", arguments: '{"ref":"m99999"}' },
                }],
            },
            finish_reason: "tool_calls",
        }],
    };
    const rewrittenOpenai = rewriteOpenaiJsonResponse(openaiBody, ctx) as {
        choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: unknown[] } }>;
    };
    assert.equal(rewrittenOpenai.choices[0]!.finish_reason, "stop");
    assert.equal(rewrittenOpenai.choices[0]!.message.tool_calls, undefined);
    assert.match(rewrittenOpenai.choices[0]!.message.content, /acp_read_original_image/);
});

test("responses adapter accepts the full proxy-tool predicate and strips raw custom function_call frames", async () => {
    const stream = new Response([
        sse("response.created", { response: { id: "resp_pred", status: "in_progress" } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_custom", call_id: "call_custom", name: "custom_retrieve", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: "fc_custom", output_index: 0, delta: '{"ref":"m12345"}' }),
        sse("response.function_call_arguments.done", { item_id: "fc_custom", output_index: 0, arguments: '{"ref":"m12345"}' }),
        sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_custom", call_id: "call_custom", name: "custom_retrieve", arguments: '{"ref":"m12345"}' } }),
        sse("response.completed", { response: { id: "resp_pred", status: "completed", output: [] } }),
    ].join(""), { status: 200 }).body!;
    const adapter = createResponsesAdapter(undefined, undefined, undefined, undefined, (name) => name === "custom_retrieve");
    const events = [] as Array<Record<string, unknown>>;
    for await (const ev of adapter.parseStream(stream, 1)) events.push(ev as unknown as Record<string, unknown>);
    const toolCall = events.find((ev) => ev.kind === "tool_call") as { kind: string; name: string; arguments: string } | undefined;
    assert.ok(toolCall, "custom retrieve tool settled as proxy call");
    assert.equal(toolCall.name, "custom_retrieve");
    assert.equal(toolCall.arguments, '{"ref":"m12345"}');
    assert.equal(
        events.some((ev) => ev.kind === "meta" && String((ev.chunk as Buffer | undefined)?.toString("utf8") ?? "").includes("custom_retrieve")),
        false,
        "raw function_call frames are not forwarded",
    );
});

test("responses preflight/stream errors carry nested error/status for Codex", () => {
    let written = "";
    const fakeRes = {
        write(chunk: string | Buffer) { written += typeof chunk === "string" ? chunk : chunk.toString("utf8"); return true; },
        end() {},
        writableEnded: false,
    } as unknown as http.ServerResponse;
    emitPreflightError(fakeRes, "responses", { message: "boom", retryable: false });
    const dataLine = written.split("\n").find((line) => line.startsWith("data: "));
    assert.ok(dataLine);
    const payload = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    assert.equal(payload.type, "error");
    assert.equal(typeof payload.status, "number");
    assert.ok(payload.error && typeof payload.error === "object");
    const nested = payload.error as Record<string, unknown>;
    assert.equal(typeof nested.code, "string");
    assert.equal(typeof nested.message, "string");
    assert.match(String(nested.message), /boom/);
});

test("Responses WS cancel after terminal chunk does not close the shared upstream connection", { timeout: 30000 }, async () => {
    let connects = 0;
    const upstream = http.createServer((_req, res) => { res.writeHead(404).end(); });
    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (peer) => {
        connects++;
        peer.on("message", () => {
            peer.send(JSON.stringify({ type: "response.created", response: { id: "resp_cancel", status: "in_progress", output: [] } }));
            peer.send(JSON.stringify({ type: "response.completed", response: { id: "resp_cancel", status: "completed", output: [] } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;
    const transport = new ResponsesWsUpstream();
    const body = JSON.stringify({ model: "gpt-5.2", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "cancel-race" }] }] });
    try {
        const first = await transport.fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body });
        const reader = first.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        while (!text.includes("response.completed")) {
            const { done, value } = await reader.read();
            assert.equal(done, false, `terminal frame missing: ${text}`);
            text += decoder.decode(value, { stream: true });
        }
        await reader.cancel();
        const second = await transport.fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body });
        const secondText = await second.text();
        assert.match(secondText, /response\.completed/);
        assert.equal(connects, 1, "stale cancel must not tear down the shared WS connection");
    } finally {
        transport.close();
        for (const client of wss.clients) client.terminate();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        wss.close();
    }
});

test("jsonTextIfUnderLimit guards oversized echo text while keeping small payloads", () => {
    assert.equal(jsonTextIfUnderLimit({ a: 1 }, 100), '{"a":1}');
    assert.equal(jsonTextIfUnderLimit({ a: "x".repeat(100) }, 10), undefined);
});
