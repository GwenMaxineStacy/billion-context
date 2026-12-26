import assert from "node:assert/strict";
import test from "node:test";
import { clampOutgoingOutput, clampOutputBudget, readOutputBudget, writeOutputBudget } from "../src/server/budget.ts";

test("a hard output ceiling survives both window surrenders and never raises a request", () => {
    assert.equal(clampOutputBudget(384_000, 990_000, 1_000_000, 8192), 8192);
    assert.equal(clampOutputBudget(384_000, 990_000, 1_000_000), undefined);
    assert.equal(clampOutputBudget(4096, 990_000, 1_000_000, 8192), undefined);
    assert.equal(clampOutputBudget(4096, 1000, 100_000, 512), 512);
    assert.equal(clampOutputBudget(4096, 1000, 100_000, 0), undefined);
    assert.equal(clampOutputBudget(32_768, 80_000, 100_000, 8192), clampOutputBudget(32_768, 80_000, 100_000));
});

test("a ceiling-only reduction cannot promise a fit when input already fills the window", () => {
    const body = { max_tokens: 384_000 };
    const messages: string[] = [];
    clampOutgoingOutput(body, "max_tokens", {
        systemText: "", processedMessages: [], tools: [], imageTokens: 0, nativeWindow: 100_000, headroomWindow: 90_000,
        lastInputTokens: 101_000, lastInputTokensSource: "usage", knownOutputCeiling: 8192,
    }, "test", (_, line) => messages.push(line));
    assert.equal(body.max_tokens, 8192);
    assert.match(messages.join(" "), /ceiling/);
    assert.doesNotMatch(messages.join(" "), /prevents input\+output overflow|guarantees native-window fit/);
});

for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens", "generationConfig.maxOutputTokens"] as const) {
    test(`outgoing ${field} only uses applicable usage evidence`, () => {
        const run = (origin?: string, model?: string, source = "usage") => {
            const body: Record<string, unknown> = { generationConfig: {}, input: [] };
            writeOutputBudget(body, field, 32_768);
            const ctx = {
                systemText: "a".repeat(4000), tools: [], processedMessages: [], nativeWindow: 100_000, imageTokens: 0,
                lastInputTokens: 80_000, lastInputTokensSource: source, lastInputTokensOrigin: origin, lastInputTokensModel: model,
                origin: "https://b.example/v1", model: "current",
            };
            clampOutgoingOutput(body, field, ctx, "test", () => {});
            return readOutputBudget(body, field);
        };
        const capped = clampOutputBudget(32_768, 80_000, 100_000);
        assert.ok(capped && capped < 32_768);
        assert.equal(run("https://a.example", "current"), 32_768);
        assert.equal(run("https://b.example", "previous"), 32_768);
        assert.equal(run("https://B.example:443/other", "current"), capped);
        assert.equal(run("https://b.example", "current", "estimate"), 32_768);
        assert.equal(run(undefined, undefined), capped);
    });
}
