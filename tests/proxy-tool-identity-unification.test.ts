import { test } from "node:test";
import assert from "node:assert/strict";
import {
    createGoogleAdapter,
    createOpenaiAdapter,
    createResponsesAdapter,
    type CompressLoopAdapter,
    type ParsedStreamEvent,
} from "../src/loop/index.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import { isProxyToolIdentity } from "../src/absorb.ts";

async function collect(adapter: CompressLoopAdapter, body: string): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(body, { status: 200 }).body!, 1)) events.push(ev);
    return events;
}

function openAiToolCall(name: string): string {
    return [
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: "{}" } }] }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
    ].join("");
}

function googleToolCall(name: string): string {
    return [
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: {}, id: "call_1" } }] }, index: 0 }] })}\n\n`,
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] })}\n\n`,
    ].join("");
}

function commandcodeToolCall(name: string): string {
    return [
        JSON.stringify({ type: "tool-call", toolCallId: "call-1", toolName: name, input: {} }),
        JSON.stringify({ type: "finish", finishReason: "stop" }),
    ].join("\n") + "\n";
}

function responsesToolCall(name: string): string {
    return [
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", name, arguments: "" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{}" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", name, call_id: "call_1", arguments: "{}", status: "completed" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } })}\n\n`,
    ].join("");
}

function assertProxyToolCall(events: ParsedStreamEvent[], name: string): void {
    const call = events.find((ev) => ev.kind === "tool_call" && ev.name === name);
    assert.ok(call, `${name} surfaced as a structured tool_call`);
    assert.equal(call.kind === "tool_call" ? call.passthrough : true, undefined, `${name} is intercepted, not passed through`);
    for (const ev of events) {
        if (ev.kind !== "meta") continue;
        const text = ev.chunk.toString("utf8");
        assert.ok(!text.includes(name), `${name} raw frame must not leak`);
    }
}

test("isProxyToolIdentity covers static, configurable, and predicate proxy tools", () => {
    assert.equal(isProxyToolIdentity("acp_read_original_image"), true);
    assert.equal(isProxyToolIdentity("acp_retire"), true);
    assert.equal(isProxyToolIdentity("acp_retrieve"), true);
    assert.equal(isProxyToolIdentity("acp_rule"), true);
    assert.equal(isProxyToolIdentity("custom_absorb", { absorbName: "custom_absorb" }), true);
    assert.equal(isProxyToolIdentity("dynamic_retrieve", { isProxyTool: (name) => name === "dynamic_retrieve" }), true);
    assert.equal(isProxyToolIdentity("real_tool"), false);
});

test("direct adapter calls classify extended proxy tools without an extra predicate", async () => {
    assertProxyToolCall(
        await collect(createOpenaiAdapter({ model: "gpt" }), openAiToolCall("acp_read_original_image")),
        "acp_read_original_image",
    );
    assertProxyToolCall(
        await collect(createGoogleAdapter({}), googleToolCall("acp_retire")),
        "acp_retire",
    );
    assertProxyToolCall(
        await collect(createCommandcodeAdapter({ model: "m", messages: [] }), commandcodeToolCall("acp_rule")),
        "acp_rule",
    );
    assertProxyToolCall(
        await collect(createResponsesAdapter(), responsesToolCall("acp_retrieve")),
        "acp_retrieve",
    );
});

test("direct adapter calls honor the optional dynamic proxy-tool predicate", async () => {
    assertProxyToolCall(
        await collect(
            createOpenaiAdapter({ model: "gpt" }, undefined, undefined, undefined, "protocol", (name) => name === "custom_retrieve"),
            openAiToolCall("custom_retrieve"),
        ),
        "custom_retrieve",
    );
    assertProxyToolCall(
        await collect(
            createResponsesAdapter(undefined, undefined, undefined, undefined, (name) => name === "custom_retrieve"),
            responsesToolCall("custom_retrieve"),
        ),
        "custom_retrieve",
    );
});
