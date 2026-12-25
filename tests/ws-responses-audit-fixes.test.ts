import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPromptForgeBody, buildTriggerForgeBody } from "../src/codex-compact.ts";
import { codexAutoCompactLimit } from "../src/codex-models.ts";
import { resolveCodexRolloutLineage } from "../src/codex-rollout-lineage.ts";
import { decodeBodySafe } from "../src/large-json.ts";
import { injectResponsesTool, CODEX_EXEC_EXEMPT_NOTE } from "../src/server/inject.ts";
import { isCodexAuxiliaryRequest } from "../src/server/side-request.ts";

test("trigger forge frames carry output_index and response.completed.output", () => {
    const forged = buildTriggerForgeBody("BILI-SUMMARY", { inputTokens: 10, outputTokens: 0, totalTokens: 10 }, true);
    const frames = forged.body.split("\n\n").filter(Boolean).map((line) => JSON.parse(line.replace(/^data: /, "")) as Record<string, unknown>);
    const done = frames.find((f) => f.type === "response.output_item.done");
    const completed = frames.find((f) => f.type === "response.completed");
    assert.equal(done?.output_index, 0);
    assert.equal((done?.item as { type?: string }).type, "compaction");
    const output = (completed?.response as { output?: unknown[] }).output;
    assert.equal(Array.isArray(output) ? output.length : 0, 1);
    assert.equal((output?.[0] as { encrypted_content?: string }).encrypted_content?.includes("BILI-SUMMARY"), true);
});

test("prompt forge completed frame carries status and output", () => {
    const forged = buildPromptForgeBody("PROMPT-SUMMARY", { inputTokens: 10, outputTokens: 0, totalTokens: 10 }, true);
    const completed = forged.body.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.replace(/^data: /, "")) as { type?: string; response?: { status?: string; output?: unknown[] } }).find((f) => f.type === "response.completed");
    assert.equal(completed?.response?.status, "completed");
    assert.equal(completed?.response?.output?.length, 1);
});

test("codexAutoCompactLimit reads config override and live model table entry", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-codex-home-"));
    try {
        fs.writeFileSync(path.join(home, "config.toml"), 'model = "gpt-test"\nmodel_auto_compact_token_limit = 123456\n');
        assert.equal(codexAutoCompactLimit("gpt-test", home), 123456);
        assert.equal(codexAutoCompactLimit("other-model", home), undefined);
        fs.writeFileSync(path.join(home, "config.toml"), 'model = "gpt-test"\n');
        fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-test", context_window: 200000, max_context_window: 200000, auto_compact_token_limit: 160000 }] }));
        assert.equal(codexAutoCompactLimit("gpt-test", home), 160000);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("codex rollout lineage resolves forked_from_id", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-codex-rollout-"));
    try {
        const parent = "11111111-2222-4333-8444-555555555555";
        const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const dir = path.join(home, "sessions", "2026", "12", "25");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `rollout-2026-12-25T00-00-00-${child}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: child, forked_from_id: parent } }) + "\n");
        assert.deepEqual(resolveCodexRolloutLineage(child, (id) => id === parent, { codexHome: home }), { parentId: parent, hops: 1 });
        assert.equal(resolveCodexRolloutLineage(child, () => false, { codexHome: home }).parentId, undefined);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("injectResponsesTool sees functions.exec in input[].additional_tools", () => {
    const body = { input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "exec" }] }] }] };
    const injected = injectResponsesTool([], undefined, undefined, false, body) as Array<{ name?: string; description?: string }>;
    const compress = injected.find((tool) => tool.name === "compress");
    assert.ok(compress?.description?.includes(CODEX_EXEC_EXEMPT_NOTE));
});

test("hasActionToolsOnBody counts additional_tools for auxiliary detection", () => {
    const headers = { "x-openai-subagent": "review" };
    assert.equal(isCodexAuxiliaryRequest(headers, { input: [{ type: "additional_tools", tools: [{ type: "function", name: "shell" }] }] }), false);
    assert.equal(isCodexAuxiliaryRequest(headers, { input: [] }), true);
});

test("decodeBodySafe truncates oversized bodies without throwing", () => {
    const huge = Buffer.alloc(1024, 65);
    const text = decodeBodySafe(huge, 128);
    assert.ok(text.startsWith("A".repeat(128)));
    assert.match(text, /truncated: 896 more byte/);
    assert.equal(decodeBodySafe("plain", 128), "plain");
});
