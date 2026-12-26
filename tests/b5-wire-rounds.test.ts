import test from "node:test";
import { defaultCountTokens } from "acp-kernel";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { ACP_TEXT_OPEN, ACP_TEXT_CLOSE, ACP_STATUS_OPEN, ACP_STATUS_CLOSE } from "../src/compress-tool.ts";
import { MAX_LOOP_ROUNDS, pickAdapter, runCompressLoop, type LoopCtx } from "../src/loop/index.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession } from "../src/session.ts";
import { forward } from "../src/server/relay.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { getCacheLedger } from "../src/cache-ledger.ts";
import type { ProxyOptions } from "../src/config.ts";

_setStoreForTest(new SessionStore({ enabled: false }));
setRegistryForTest({});
const config = defaultConfig(200000);
const origin = "https://mock.invalid";
const trigger = ACP_TEXT_OPEN + '{"content":"invalid"}' + ACP_TEXT_CLOSE;
const statusTrigger = ACP_STATUS_OPEN + ACP_STATUS_CLOSE;
const custom = { type: "custom_tool_call", id: "item", call_id: "real", name: "patch", input: "  +literal 🌊\r\n" };
const proxy = { type: "function_call", id: "fc", call_id: "p", name: "acp_status", arguments: "{}" };
const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const tool = { type: "tool_use", id: "p", name: "acp_status", input: {} };
let serial = 0;
const messages: CoreMessage[] = [{ role: "user", id: "q", contentType: "text", text: "hello" }];
const usage = (n: number) => ({ input_tokens: n, output_tokens: n / 10, cache_read_input_tokens: 0, input_tokens_details: { cached_tokens: 0 } });

async function mockUpstream<T>(responses: Response[], run: () => Promise<T>) {
    const requests: string[] = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
        requests.push(String(init?.body));
        return responses.shift() ?? new Response("unexpected", { status: 400 });
    };
    try {
        return { value: await run(), requests };
    } finally {
        globalThis.fetch = saved;
    }
}

async function jsonTurn(protocol: "anthropic" | "responses", rounds: Response[], textProtocol = true) {
    const session = getSession("wire-json-" + ++serial);
    session.metadata.effectiveContextLimit = 200000;
    const req = { method: "POST", url: protocol === "responses" ? "/v1/responses" : "/v1/messages", headers: { "content-type": "application/json" } } as http.IncomingMessage;
    let result = "";
    const sink = Object.assign(new EventEmitter(), {
        statusCode: 200, headersSent: false, writable: true,
        writeHead(code: number) { this.statusCode = code; this.headersSent = true; },
        end(chunk: string) { result = String(chunk); },
    });
    const opts = {
        upstream: origin, routes: {}, compress: { injectTool: true, injectNudge: true },
        modelContextLimit: 200000, kernelConfig: config, compat: { roles: {} }, promptCache: { routing: "auto" },
        debug: false, log: false, streamErrorShape: "protocol",
    } as ProxyOptions;
    const body = JSON.stringify({ model: "test", stream: false, [protocol === "responses" ? "input" : "messages"]: [{ role: "user", content: "hello" }] });
    const { requests } = await mockUpstream(rounds, () => forward(req, sink as unknown as http.ServerResponse, opts, body, {
        body, session, originalMessages: messages, processedMessages: messages, stream: false,
        protocol, compressInjected: true, responsesTextProtocol: protocol === "responses" && textProtocol,
    }, createCore(), config, () => {}, undefined, "wire-test"));
    return { session, requests, result, code: sink.statusCode };
}

test("Responses JSON keeps custom inputs alongside mutating text triggers", async () => {
    const initial = { status: "requires_action", output: [message("hello" + trigger), custom] };
    const { result, requests } = await jsonTurn("responses", [Response.json(initial), Response.json({ output: [] })]);
    assert.equal(requests.length, 1);
    const out = JSON.parse(result);
    assert.deepEqual(out.output.at(-1), custom);
    assert.equal(out.status, "requires_action");
    assert.equal(out.output[0].content[0].text, "hello");
    assert.match(result, /FAILED/);
});

for (const protocol of ["anthropic", "responses"] as const) {
    const first = protocol === "anthropic"
        ? { type: "message", stop_reason: "tool_use", content: [tool], usage: usage(100) }
        : { status: "completed", output: [message(trigger)], usage: usage(100) };
    const last = protocol === "anthropic"
        ? { type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "final" }], usage: usage(200) }
        : { status: "completed", output: [message("final")], usage: usage(200) };
    test(protocol + " settles both JSON rounds once, keeping the final usage on the wire", async () => {
        const { requests, session, result } = await jsonTurn(protocol, [Response.json(first), Response.json(last)]);
        assert.equal(requests.length, 2);
        assert.deepEqual(JSON.parse(result), last);
        assert.deepEqual(getCacheLedger(session).lines.map(l => l.input), [100, 200]);
        assert.equal(session.stats.inputTokens, 300);
        assert.equal(session.stats.outputTokens, 30);
        assert.equal(session.stats.cacheSamples, 2);
        assert.equal(session.stats.lastInputTokens, 200);
    });
    test(protocol + " follow-up overflow arms the next turn without replaying the tool or counting phantom usage", async () => {
        const rejection = Response.json({ error: { code: "context_length_exceeded",
            message: "Your input exceeds the context window of this model. Please adjust your input and try again." } }, { status: 400 });
        const { requests, session, code } = await jsonTurn(protocol, [Response.json(first), rejection]);
        assert.equal(code, 400);
        assert.equal(requests.length, 2);
        assert.equal(session.stats.inputTokens, 100);
        assert.equal(session.stats.lastInputTokensSource, "overflow-arm");
        assert.equal(session.stats.lastInputTokensModel, "test");
        assert.equal(session.stats.lastInputTokensOrigin, origin);
        assert.equal(session.stats.overflowArmTokens, defaultCountTokens(requests[1]!));
        assert.equal(session.metadata.handoffResponse, undefined);
    });
    test(protocol + " records the rejected follow-up measurement, wall and completion separately", async () => {
        const rejection = Response.json({ error: { code: "context_length_exceeded",
            message: "Maximum context length is 12000 tokens. You requested 12128 tokens (11872 in the messages, 256 in the completion). Please try again." } }, { status: 502 });
        const { requests, session, code } = await jsonTurn(protocol, [Response.json(first), rejection]);
        assert.equal(code, 502);
        assert.equal(requests.length, 2);
        assert.equal(session.stats.inputTokens, 100);
        assert.equal(session.stats.lastInputTokens, 11872);
        assert.equal(session.stats.lastInputTokensSource, "overflow-arm");
        assert.equal(session.stats.lastInputTokensModel, "test");
        assert.equal(session.stats.overflowArmTokens, 12000);
        assert.equal(session.stats.overflowArmCompletionReserve, 256);
        assert.equal(session.stats.lastLocalTextEstimate, undefined);
    });
    for (const bad of ["http", "invalid-json"]) {
        test(protocol + " JSON follow-up " + bad + " failure cannot replay the consumed response", async () => {
            const { requests, result, session, code } = await jsonTurn(protocol, [Response.json(first), new Response("invalid", { status: bad === "http" ? 400 : 200 })]);
            assert.equal(requests.length, 2);
            assert.ok(code >= 400);
            assert.ok(JSON.parse(result).error.message);
            assert.doesNotMatch(result, /acp_status|tool_use|invalid/);
            assert.equal(session.stats.inputTokens, 100);
            assert.equal(session.stats.outputTokens, 10);
            assert.equal(session.metadata.handoffResponse, undefined);
        });
    }
    test(protocol + " JSON unsuccessful terminal never executes an internal tool", async () => {
        const failed = protocol === "anthropic"
            ? { ...first, stop_reason: "max_tokens", content: [{ type: "thinking", thinking: " x ", signature: "sig" }, tool] }
            : { ...first, status: "incomplete", output: [message("kept" + trigger), proxy] };
        const { requests, result, session } = await jsonTurn(protocol, [Response.json(failed), Response.json(last)]);
        assert.equal(requests.length, 1);
        assert.doesNotMatch(result, /acp_status|FAILED|invalid/);
        assert.match(result, protocol === "anthropic" ? /max_tokens.*sig|sig.*max_tokens/ : /incomplete.*kept/);
        assert.equal(session.metadata.handoffResponse, undefined);
    });
}

const event = (type: string, value: object = {}) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...value }) + "\n\n";
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const completed = event("response.completed", { response: { status: "completed", output: [] } });
const fc = event("response.output_item.done", { output_index: 0, item: proxy });
const anthCall = event("content_block_start", { index: 0, content_block: tool }) + event("content_block_stop", { index: 0 });

type Wire = "anthropic" | "openai" | "google" | "commandcode" | "responses";
async function stream(wire: Wire, source: string, options: {
    next?: string; textProtocol?: boolean; interrupt?: AbortController; afterMarker?: boolean; hidden?: boolean; hard?: AbortSignal; duringEgress?: boolean;
} = {}) {
    const protocol = wire === "commandcode" ? "openai" : wire;
    const session = getSession("wire-stream-" + ++serial);
    const ctx: LoopCtx = {
        protocol, core: createCore(), config, messages, session, log: () => {}, reply: createHandoffReply(session),
        textProtocol: options.textProtocol, visibilityMarkers: !options.hidden,
    };
    const body = { model: "test", stream: true, [protocol === "responses" ? "input" : protocol === "google" ? "contents" : "messages"]: [] };
    const adapter = wire === "commandcode" ? createCommandcodeAdapter(body) : pickAdapter(protocol, body, options.textProtocol);
    const chunks: Buffer[] = [];
    const { requests } = await mockUpstream([new Response(options.next ?? completed)], async () => {
        for await (const chunk of runCompressLoop(new Response(source).body!, ctx, body, {
            url: origin, headers: {},
            egress: options.duringEgress ? async body => { options.interrupt?.abort(); return body; } : undefined,
        }, adapter, "", options.hard, options.interrupt?.signal)) {
            chunks.push(chunk);
            if (options.afterMarker) options.interrupt?.abort();
        }
    });
    return { out: Buffer.concat(chunks).toString(), requests, session };
}

test("streaming replay overflow reports the exact rejected round, then terminates", async () => {
    const session = getSession("wire-stream-" + ++serial);
    const body = { model: "test", stream: true, input: [] };
    const ctx: LoopCtx = { protocol: "responses", core: createCore(), config, messages, session, log: () => {} };
    const rejected: (string | Buffer)[] = [];
    const { requests, value } = await mockUpstream([new Response("context_length_exceeded: adjust input and try again", { status: 400 })], async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of runCompressLoop(new Response(fc + completed).body!, ctx, body, {
            url: origin, headers: {},
            onOverflow: (info, sent) => { if (info.isOverflow) rejected.push(sent); },
        }, pickAdapter("responses", body), "")) chunks.push(chunk);
        return Buffer.concat(chunks).toString();
    });
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /function_call_output/);
    assert.deepEqual(rejected, requests);
    assert.match(value, /response.failed|event: error/);
    assert.doesNotMatch(value, /response.completed/);
});

for (const terminal of ["failed", "incomplete", "eof"]) {
    test("Responses " + terminal + " blocks both structured and extracted proxy tools", async () => {
        const end = terminal === "eof" ? "" : event("response." + terminal, { response: { status: terminal, usage: usage(100) } });
        const { out, requests, session } = await stream("responses", fc + event("response.output_text.delta", { delta: "kept" + statusTrigger }) + end, { textProtocol: true });
        assert.equal(requests.length, 0);
        assert.match(out, /kept/);
        assert.doesNotMatch(out, /acp_status|response.completed/);
        if (end) {
            assert.ok(out.endsWith(end));
            assert.equal(session.stats.outputTokens, 10);
        } else assert.match(out, /response.failed/);
        assert.equal(session.metadata.handoffResponse, undefined);
    });
}
test("Anthropic EOF after a tool block never starts a new round", async () => {
    const { requests, out } = await stream("anthropic", anthCall);
    assert.equal(requests.length, 0);
    assert.match(out, /event: error/);
    assert.doesNotMatch(out, /acp_status/);
});
for (const wire of ["responses", "anthropic"] as const) {
    test(wire + " native error is the only terminal, including after a successful proxy round", async () => {
        const err = event("error", { error: { type: "overloaded_error", message: "provider cause" }, request_id: "r" });
        const first = wire === "responses" ? fc + completed : anthCall + event("message_delta", { delta: { stop_reason: "tool_use" } }) + event("message_stop");
        for (const followup of [false, true]) {
            const { requests, out, session } = await stream(wire, followup ? first : err, { next: err });
            assert.equal(requests.length, +followup);
            assert.ok(out.endsWith(err));
            assert.equal(out.split("event: error").length, 2);
            assert.doesNotMatch(out, /response.failed|message_stop/);
            assert.equal(session.metadata.handoffResponse, undefined);
        }
    });
}

test("interrupt drains the first response but hard cancellation suppresses it", async () => {
    const interrupt = new AbortController();
    interrupt.abort();
    const source = event("response.incomplete", { response: { id: "r", status: "incomplete" } });
    assert.equal((await stream("responses", source, { interrupt })).out, source);
    assert.equal((await stream("responses", source, { hard: interrupt.signal })).out, "");
});
test("interrupt while a proxy receipt is emitted still delivers the current terminal", async () => {
    const { requests, out } = await stream("responses", fc + completed, { interrupt: new AbortController(), afterMarker: true });
    assert.equal(requests.length, 0);
    assert.match(out, /event: response.completed/);
});

const real = "  literal 🌊  ";
const openaiCall = (name: string, index: number) => data({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: name, type: "function", function: { name, arguments: JSON.stringify({ real }) } }] } }] });
const googleCall = (name: string) => data({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: { real } }, thoughtSignature: "sig" }] } }] });
const line = (name: string) => JSON.stringify({ type: "tool-call", toolCallId: name, toolName: name, input: { real } }) + "\n";
for (const [wire, call, internal, end] of [
    ["openai", openaiCall("lookup", 0), openaiCall("acp_status", 1), data({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + data({ choices: [], usage: { prompt_tokens: 5 } }) + "data: [DONE]\n\n"],
    ["google", googleCall("lookup"), googleCall("acp_status"), data({ candidates: [{ finishReason: "STOP" }] })],
    ["commandcode", line("lookup"), line("acp_status"), '{"type":"finish","finishReason":"tool-calls"}\n'],
] as const) {
    test(wire + " mixed rounds keep real bytes, then markers, then the original terminal", async () => {
        for (const hidden of [false, true]) {
            const { requests, out } = await stream(wire, call + internal + end, { hidden });
            assert.equal(requests.length, 0);
            assert.ok(out.startsWith(call));
            assert.ok(out.endsWith(end));
            assert.equal(out.length > call.length + end.length, !hidden);
        }
        assert.equal((await stream(wire, call + end)).out, call + end);
    });
}
for (const mode of ["structured", "text", "both"]) {
    test("hidden markers keep model call/result pairs for " + mode, async () => {
        const source = (mode === "text" ? "" : fc) + (mode === "structured" ? "" : event("response.output_text.delta", { delta: statusTrigger })) + completed;
        const { requests } = await stream("responses", source, { textProtocol: true, hidden: true });
        assert.equal(requests.length, 1);
        const input: { type: string; call_id: string; output?: string }[] = JSON.parse(requests[0]).input;
        const calls = input.filter(i => i.type === "function_call");
        assert.equal(calls.length, mode === "both" ? 2 : 1);
        assert.deepEqual(input.filter(i => i.type === "function_call_output" && i.output).map(i => i.call_id), calls.map(i => i.call_id));
    });
}

test("Responses unsuccessful terminal copies remove only internal tools and triggers", async () => {
    for (const status of ["failed", "incomplete"]) {
        const reasoning = { type: "reasoning", id: "r", encrypted_content: "sig" };
        const response = { status, id: "orig", error: { message: "detail" }, output: [reasoning, message("kept" + statusTrigger), proxy, custom] };
        const end = event("response." + status, { response });
        const { requests, out } = await stream("responses", fc + end, { textProtocol: true });
        assert.equal(requests.length, 0);
        assert.equal(out, event("response." + status, { response: { ...response, output: [reasoning, message("kept"), custom] } }));
    }
});

test("Responses failed JSON outside text mode cannot reach the one-shot tool executor", async () => {
    const failed = { status: "failed", error: { message: "cause" }, output: [proxy, custom] };
    const { requests, result } = await jsonTurn("responses", [Response.json(failed)], false);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(result), { ...failed, output: [custom] });
});

test("native errors following a tool block preserve the raw error and end the loop", async () => {
    const error = event("error", { message: "provider cause", code: "overloaded" });
    for (const wire of ["anthropic", "responses"] as const) {
        const { out, requests } = await stream(wire, (wire === "responses" ? fc : anthCall) + error);
        assert.equal(requests.length, 0);
        assert.equal(out, error);
    }
});

test("provider length limits cannot authorize a proxy action", async () => {
    for (const [wire, source, reason] of [
        ["openai", openaiCall("acp_status", 0) + data({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }) + "data: [DONE]\n\n", "length"],
        ["anthropic", anthCall + event("message_delta", { delta: { stop_reason: "max_tokens" } }) + event("message_stop"), "max_tokens"],
        ["google", googleCall("acp_status") + data({ candidates: [{ finishReason: "MAX_TOKENS" }] }), "MAX_TOKENS"],
        ["commandcode", line("acp_status") + '{"type":"finish","finishReason":"length"}\n', "length"],
    ] as const) {
        const { out, requests } = await stream(wire, source);
        assert.equal(requests.length, 0, wire);
        assert.ok(out.includes(reason), out);
        assert.doesNotMatch(out, /acp_status/);
    }
});

test("a single JSON turn settles once and malformed initial bytes still pass through", async () => {
    const initial = { status: "completed", output: [custom], usage: usage(100) };
    const { result, session, requests } = await jsonTurn("responses", [Response.json(initial)]);
    assert.deepEqual(JSON.parse(result), initial);
    assert.equal(requests.length, 1);
    assert.equal(session.stats.inputTokens, 100);
    assert.equal(session.stats.outputTokens, 10);
    const raw = "  not-json\r\n";
    assert.equal((await jsonTurn("responses", [new Response(raw)])).result, raw);
});

test("interrupt during egress prevents a send and preserves the current completion", async () => {
    const { requests, out } = await stream("responses", fc + completed, { interrupt: new AbortController(), duringEgress: true });
    assert.equal(requests.length, 0);
    assert.equal(out.split("event: response.completed").length, 2);
});

test("Responses JSON at the loop limit accounts for every turn without leaking internal calls", async () => {
    const rounds = Array.from({ length: MAX_LOOP_ROUNDS }, () => Response.json({
        status: "completed", usage: usage(100), output: [message(trigger)],
    }));
    const { requests, session, result, code } = await jsonTurn("responses", rounds);
    assert.equal(code, 200);
    assert.equal(requests.length, MAX_LOOP_ROUNDS);
    assert.equal(session.stats.inputTokens, MAX_LOOP_ROUNDS * 100);
    assert.equal(session.stats.outputTokens, MAX_LOOP_ROUNDS * 10);
    assert.match(result, /Compression refused:.*circuit breaker.*10 consecutive failures/);
    assert.equal(JSON.parse(result).output[0].content[0].text, "");
    assert.ok(!result.includes(ACP_TEXT_OPEN));
});

test("Responses JSON distinguishes a real custom tool from a proxy with a colliding id", async () => {
    const initial = { status: "requires_action", output: [{ ...proxy, call_id: custom.call_id }, custom] };
    const { result, requests } = await jsonTurn("responses", [Response.json(initial)]);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(result).output.at(-1), custom);
});
