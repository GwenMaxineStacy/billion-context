import assert from "node:assert/strict";
import test from "node:test";
import { outboundResponsesText, ResponsesOutputTooLarge, encodeResponses, parseResponsesBuffer, responsesKey } from "../src/responses-buffer.ts";
import { createHash } from "node:crypto";

test("full frame, continuation and byte budget preserve nested tool images", () => {
    const item = { type: "custom_tool_call_output", output: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] };
    const body = { type: "response.create", input: [item, { text: '你好🛥️ },"[' }, null, [1, true]], stream: true };
    const raw = Buffer.from(JSON.stringify(body));
    assert.deepEqual(parseResponsesBuffer(raw, 1), body);
    assert.deepEqual(encodeResponses(body, raw.length), raw);
    assert.equal(encodeResponses(body, raw.length - 1), null);
    assert.equal(responsesKey(body.input), "responses:" + createHash("sha256").update(JSON.stringify(body.input)).digest("hex"));
    assert.notEqual(responsesKey(body.input), responsesKey(body.input.slice(1)));
    assert.throws(() => parseResponsesBuffer(raw.subarray(0, -1), 1), SyntaxError);
    const edge = Buffer.from('{"__proto__":true,"input":[],"input":[1],"model":"x"}');
    assert.deepEqual(parseResponsesBuffer(edge, 1), JSON.parse(edge.toString()));
});

test("real V8 ceiling: full reconnect, growing continuation and resend identity", {
    skip: process.env.BILI_TEST_LARGE_WS !== "1",
}, () => {
    const image = { type: "input_image", image_url: "data:image/png;base64," + "a".repeat(1024 * 1024) };
    const body = { input: Array(513).fill(image), stream: true };
    assert.throws(() => outboundResponsesText(body), ResponsesOutputTooLarge);
    const raw = encodeResponses(body, 600 * 1024 * 1024)!;
    assert.ok(raw.length > 2 ** 29);
    const parsed = parseResponsesBuffer(raw) as typeof body;
    assert.equal(parsed.input.length, 513);
    assert.equal(responsesKey(parsed.input), responsesKey(body.input));
    parsed.input.push(image);
    assert.ok(encodeResponses(parsed, raw.length + 2 ** 21)!.length > raw.length);
});
