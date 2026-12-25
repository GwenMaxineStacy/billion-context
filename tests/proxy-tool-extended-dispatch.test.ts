// Proxy-tool dispatch unification: the non-stream rewriters and the
// compress-loop Anthropic path must execute every extended proxy-tool family
// (block ops, rules, CCR retrieve, dynamic absorb, acp_read_original_image)
// through the same authoritative dispatcher as the streaming loop — never
// answer a proxy-owned call with `[Unknown proxy tool: ...]`.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    createCore,
    defaultConfig,
    DEFAULT_ABSORB_CONFIG,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { createSession, type Session } from "../src/session.ts";
import { rewriteJsonResponse, type RewriteCtx } from "../src/stream.ts";
import { rewriteJsonResponseAsync } from "../src/external-summary-compress.ts";
import { rewriteOpenaiJsonResponse, rewriteOpenaiJsonResponseAsync } from "../src/stream-openai.ts";
import { rewriteResponsesJsonResponse, rewriteResponsesJsonResponseAsync } from "../src/stream-responses.ts";
import { compressLoopAnthropicJson } from "../src/compress-loop-anthropic.ts";
import { storeEffectiveCcr } from "../src/store.ts";
import { executeProxyTool, executeProxyToolAsync } from "../src/loop/core.ts";
import { isProxyToolFor } from "../src/absorb.ts";

const UNUSED_URL = "https://unused.example/v1/messages";
const JSON_HEADERS = { "content-type": "application/json", "anthropic-version": "2023-06-01" };

function makeConfig(overrides: Partial<Config> = {}): Config {
    return { ...defaultConfig(200_000), ...overrides };
}

function makeCtx(session: Session, config: Config, messages: CoreMessage[] = []): RewriteCtx {
    return { core: createCore(), config, messages, session, log: () => {} };
}

function anthropicToolUse(id: string, name: string, input: Record<string, unknown>): Record<string, unknown> {
    return {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "tool_use", id, name, input }],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
    };
}

function firstAnthropicText(body: unknown): string {
    const content = (body as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
    const block = content.find((b) => b.type === "text");
    return typeof block?.text === "string" ? block.text : "";
}

function addBlock(session: Session, blockId: string, summary = `summary body of ${blockId}`): void {
    session.state.blocks.push({
        blockId,
        runId: "r0",
        tier: 1,
        topic: "topic",
        summary,
        directMessageIds: [`m-${blockId}`],
        effectiveMessageIds: [`m-${blockId}`],
        directBlockIds: [],
        compressedTokens: 4200,
        createdAt: Date.now() - 5000,
        survivedCount: 2,
        generation: "young",
        active: true,
    });
    session.blockContents.set(blockId, { one: null, full: { text: `original text of ${blockId}`, count: 1 } });
}

function spillOriginalImage(): { ref: string; file: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "proxy-tool-image-"));
    const file = path.join(dir, "original.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { ref: "m00123", file };
}

test("anthropic one-shot async rewrite executes extended proxy tools", async () => {
    const cases: Array<{ name: string; label: string; prepare: () => { ctx: RewriteCtx; tool: string; args: Record<string, unknown>; expect: RegExp } }> = [
        {
            name: "rules",
            label: "acp_rule",
            prepare: () => {
                const session = createSession("ext-rules");
                const config = makeConfig({ rules: { enabled: true } });
                return { ctx: makeCtx(session, config), tool: "acp_rule", args: { rule: "be brief" }, expect: /^Recorded rule1: be brief$/ };
            },
        },
        {
            name: "dynamic absorb",
            label: "custom_absorb",
            prepare: () => {
                const session = createSession("ext-absorb");
                const config = makeConfig({ absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, toolName: "custom_absorb" } });
                return { ctx: makeCtx(session, config), tool: "custom_absorb", args: {}, expect: /\[absorb FAILED: invalid input/ };
            },
        },
        {
            name: "CCR retrieve",
            label: "custom_retrieve",
            prepare: () => {
                const session = createSession("ext-retrieve");
                storeEffectiveCcr(session, { enabled: true, toolName: "custom_retrieve" });
                return { ctx: makeCtx(session, makeConfig()), tool: "custom_retrieve", args: {}, expect: /\[custom_retrieve FAILED: ref/ };
            },
        },
        {
            name: "block ops",
            label: "acp_retire",
            prepare: () => {
                const session = createSession("ext-block-ops");
                addBlock(session, "b1", "alpha");
                const config = makeConfig({ blockOps: { enabled: true } });
                return { ctx: makeCtx(session, config), tool: "acp_retire", args: { blockId: "b1" }, expect: /b1 retired/ };
            },
        },
        {
            name: "read original image",
            label: "acp_read_original_image",
            prepare: () => {
                const session = createSession("ext-image");
                const { ref, file } = spillOriginalImage();
                session.incomingImageIndex = new Map([[ref, [{ mediaType: "image/png", bytes: 8, width: 10, height: 10, path: file }]]]);
                return { ctx: makeCtx(session, makeConfig()), tool: "acp_read_original_image", args: { ref }, expect: /Original image for m00123 restored/ };
            },
        },
    ];

    for (const c of cases) {
        const { ctx, tool, args, expect } = c.prepare();
        assert.equal(isProxyToolFor(tool, ctx.session, ctx.config), true, `${c.name}: identity gate recognizes ${tool}`);
        const out = await rewriteJsonResponseAsync(anthropicToolUse("call_1", tool, args), ctx);
        const text = firstAnthropicText(out);
        assert.doesNotMatch(text, /\[Unknown proxy tool:/, `${c.name}: ${tool} must not fall through to Unknown`);
        assert.match(text, expect, `${c.name}: ${tool} dispatched to its executor`);
    }
});

test("openai one-shot async rewrite executes extended proxy tools", async () => {
    const session = createSession("ext-openai-rules");
    const config = makeConfig({ rules: { enabled: true } });
    const ctx = makeCtx(session, config);
    const body = {
        choices: [{
            message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_1", type: "function", function: { name: "acp_rule", arguments: JSON.stringify({ rule: "openai rule" }) } }],
            },
            finish_reason: "tool_calls",
        }],
    };
    const out = await rewriteOpenaiJsonResponseAsync(body, ctx);
    const content = String((out as { choices: Array<{ message: { content?: string } }> }).choices[0].message.content ?? "");
    assert.doesNotMatch(content, /\[Unknown proxy tool:/);
    assert.match(content, /Recorded rule1: openai rule/);
});

test("responses one-shot async rewrite executes extended proxy tools", async () => {
    const session = createSession("ext-responses-block");
    addBlock(session, "b1", "alpha");
    const config = makeConfig({ blockOps: { enabled: true } });
    const ctx = makeCtx(session, config);
    const body = {
        output: [{
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "acp_rewrite",
            arguments: JSON.stringify({ blockId: "b1", summary: "condensed summary of block b1 keeping all key facts intact" }),
        }],
        status: "completed",
    };
    const out = await rewriteResponsesJsonResponseAsync(body, ctx);
    const output = (out as { output: Array<{ content?: Array<{ text?: string }> }> }).output;
    const text = output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join("\n");
    assert.doesNotMatch(text, /\[Unknown proxy tool:/);
    assert.match(text, /b1 summary replaced/);
    assert.equal(session.state.blocks[0].summary, "condensed summary of block b1 keeping all key facts intact");
});

test("compressLoopAnthropicJson executes extended proxy tools on re-request", async () => {
    const session = createSession("ext-loop-rule");
    const config = makeConfig({ rules: { enabled: true } });
    const ctx = makeCtx(session, config);
    const bodies: Record<string, unknown>[] = [];
    const prev = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return new Response(JSON.stringify({
            id: "msg_after",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [{ type: "text", text: "FINAL-ANSWER" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
        }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
        const out = await compressLoopAnthropicJson(
            anthropicToolUse("call_1", "acp_rule", { rule: "loop rule" }),
            ctx,
            {},
            { messages: [{ role: "user", content: "remember this" }] },
            { url: UNUSED_URL, headers: JSON_HEADERS },
        );
        assert.equal(bodies.length, 1, "one re-request");
        const msgs = bodies[0].messages as Array<Record<string, unknown>>;
        const userTurn = msgs[msgs.length - 1];
        const resultBlock = (userTurn.content as Array<{ type?: string; content?: string }>)[0];
        assert.equal(resultBlock?.type, "tool_result");
        assert.doesNotMatch(String(resultBlock?.content ?? ""), /\[Unknown proxy tool:/);
        assert.match(String(resultBlock?.content ?? ""), /Recorded rule1: loop rule/);
        assert.equal(firstAnthropicText(out), "FINAL-ANSWER");
    } finally {
        globalThis.fetch = prev;
    }
});

test("sync dispatcher preserves the block-ops disabled receipt", () => {
    const session = createSession("ext-disabled-block-ops");
    addBlock(session, "b1", "alpha");
    const ctx = makeCtx(session, makeConfig());
    const result = executeProxyTool("acp_retire", { blockId: "b1" }, ctx);
    assert.match(result.text, /not enabled on this bili proxy \(compress\.blockOps\.enabled is not true\)/);
    assert.match(result.text, /no blocks were retired/);
    assert.equal(session.state.blocks[0].retired, undefined);
});

test("sync one-shot rewrites execute block ops, rules, absorb and retrieve", () => {
    const anthropicSession = createSession("sync-ext-anthropic");
    addBlock(anthropicSession, "b1", "alpha");
    const anthropicConfig = makeConfig({ blockOps: { enabled: true }, rules: { enabled: true } });
    const anthropicCtx = makeCtx(anthropicSession, anthropicConfig);
    assert.match(firstAnthropicText(rewriteJsonResponse(anthropicToolUse("c1", "acp_retire", { blockId: "b1" }), anthropicCtx)), /b1 retired/);
    assert.match(firstAnthropicText(rewriteJsonResponse(anthropicToolUse("c2", "acp_rule", { rule: "sync rule" }), anthropicCtx)), /^Recorded rule1: sync rule$/);

    const retrieveSession = createSession("sync-ext-retrieve");
    storeEffectiveCcr(retrieveSession, { enabled: true });
    const retrieveText = firstAnthropicText(rewriteJsonResponse(anthropicToolUse("c3", "acp_retrieve", {}), makeCtx(retrieveSession, makeConfig())));
    assert.match(retrieveText, /\[acp_retrieve FAILED:/);
    assert.doesNotMatch(retrieveText, /\[Unknown proxy tool:/);

    const openaiSession = createSession("sync-ext-openai");
    const openaiOut = rewriteOpenaiJsonResponse({
        choices: [{
            message: { role: "assistant", content: null, tool_calls: [{ id: "o1", type: "function", function: { name: "acp_rule", arguments: JSON.stringify({ rule: "openai sync" }) } }] },
            finish_reason: "tool_calls",
        }],
    }, makeCtx(openaiSession, makeConfig({ rules: { enabled: true } }))) as { choices: Array<{ message: { content?: string } }> };
    assert.match(String(openaiOut.choices[0].message.content ?? ""), /Recorded rule1: openai sync/);

    const responsesSession = createSession("sync-ext-responses");
    addBlock(responsesSession, "b1", "alpha");
    const responsesOut = rewriteResponsesJsonResponse({
        output: [{ type: "function_call", id: "fc_1", call_id: "r1", name: "acp_restore", arguments: JSON.stringify({ blockId: "b1" }) }],
        status: "completed",
    }, makeCtx(responsesSession, makeConfig({ blockOps: { enabled: true } }))) as { output: Array<{ content?: Array<{ text?: string }> }> };
    const responsesText = responsesOut.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join("\n");
    assert.match(responsesText, /not enabled|restored|b1/);
    assert.doesNotMatch(responsesText, /\[Unknown proxy tool:/);
});

test("async dispatcher shared with loop returns image bytes and explicit sync receipt", async () => {
    const session = createSession("ext-image-bytes");
    const { ref, file } = spillOriginalImage();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(file, png);
    session.incomingImageIndex = new Map([[ref, [{ mediaType: "image/png", bytes: png.byteLength, width: 10, height: 10, path: file }]]]);
    const ctx = makeCtx(session, makeConfig());

    const loopResult = await executeProxyToolAsync("acp_read_original_image", { ref }, ctx);
    assert.match(loopResult.text, /Original image for m00123 restored/);
    assert.ok(loopResult.image, "loop-style async dispatch returns image bytes");
    assert.deepEqual(Buffer.from(loopResult.image.base64, "base64"), png);

    const syncResult = executeProxyTool("acp_read_original_image", { ref }, ctx);
    assert.doesNotMatch(syncResult.text, /\[Unknown proxy tool:/);
    assert.match(syncResult.text, /async proxy-tool lane/);

    const oneShot = await rewriteJsonResponseAsync(anthropicToolUse("img1", "acp_read_original_image", { ref }), ctx);
    assert.match(firstAnthropicText(oneShot), /Original image for m00123 restored/);
});

test("identity gate and dispatcher never drift on armed or opt-out tools", () => {
    const session = createSession("drift-matrix");
    addBlock(session, "b1", "alpha");
    storeEffectiveCcr(session, { enabled: true, toolName: "custom_retrieve" });
    const armedConfig = makeConfig({
        blockOps: { enabled: true },
        rules: { enabled: true },
        absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, toolName: "custom_absorb" },
    });
    const ctx = makeCtx(session, armedConfig);
    const candidates = [
        "compress", "decompress", "search_context", "acp_status", "acp_cache",
        "acp_read_original_image", "acp_retire", "acp_restore", "acp_rewrite",
        "custom_absorb", "acp_rule", "custom_retrieve",
    ];
    for (const name of candidates) {
        assert.equal(isProxyToolFor(name, session, armedConfig), true, `${name} armed`);
        assert.doesNotMatch(executeProxyTool(name, {}, ctx).text, /^\[Unknown proxy tool:/, `${name} armed dispatch`);
    }

    // Disabled opt-in tools must keep their documented outcomes and never
    // silently execute state mutations.
    const offSession = createSession("drift-matrix-off");
    addBlock(offSession, "b1", "alpha");
    const offCtx = makeCtx(offSession, makeConfig());
    assert.equal(isProxyToolFor("acp_rule", offSession, offCtx.config), false);
    assert.match(executeProxyTool("acp_rule", { rule: "x" }, offCtx).text, /^\[Unknown proxy tool: acp_rule\]$/);
    assert.equal(isProxyToolFor("custom_absorb", offSession, offCtx.config), false);
    for (const op of ["acp_retire", "acp_restore", "acp_rewrite"]) {
        assert.match(executeProxyTool(op, { blockId: "b1" }, offCtx).text, /not enabled on this bili proxy/);
    }
});

test("compressLoopAnthropicJson preserves image bytes on acp_read_original_image tool_result", async () => {
    const session = createSession("ext-loop-image");
    const { ref, file } = spillOriginalImage();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(file, png);
    session.incomingImageIndex = new Map([[ref, [{ mediaType: "image/png", bytes: png.byteLength, width: 10, height: 10, path: file }]]]);
    const ctx = makeCtx(session, makeConfig());
    const bodies: Record<string, unknown>[] = [];
    const prev = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return new Response(JSON.stringify({
            id: "msg_after_img",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [{ type: "text", text: "SAW-ORIGINAL-IMAGE" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
        }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
        const out = await compressLoopAnthropicJson(
            anthropicToolUse("call_img_1", "acp_read_original_image", { ref }),
            ctx,
            {},
            { messages: [{ role: "user", content: "zoom in on that image" }] },
            { url: UNUSED_URL, headers: JSON_HEADERS },
        );
        assert.equal(bodies.length, 1, "one re-request");
        const msgs = bodies[0]!.messages as Array<Record<string, unknown>>;
        const userTurn = msgs[msgs.length - 1]!;
        const resultBlock = (userTurn.content as Array<{ type?: string; content?: unknown }>)[0]!;
        assert.equal(resultBlock.type, "tool_result");
        assert.ok(Array.isArray(resultBlock.content), "tool_result carries content blocks with image");
        const blocks = resultBlock.content as Array<{ type?: string; text?: string; source?: { type?: string; media_type?: string; data?: string } }>;
        assert.equal(blocks[0]?.type, "text");
        assert.match(blocks[0]?.text ?? "", /Original image for m00123 restored/);
        assert.equal(blocks[1]?.type, "image");
        assert.equal(blocks[1]?.source?.type, "base64");
        assert.equal(blocks[1]?.source?.media_type, "image/png");
        assert.deepEqual(Buffer.from(blocks[1]?.source?.data ?? "", "base64"), png);
        assert.equal(firstAnthropicText(out), "SAW-ORIGINAL-IMAGE");
    } finally {
        globalThis.fetch = prev;
    }
});
