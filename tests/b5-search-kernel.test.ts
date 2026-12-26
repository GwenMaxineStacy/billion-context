import assert from "node:assert/strict";
import test from "node:test";
import { createInitialState, type NudgeDecision } from "acp-kernel";
import { buildStatusPanel } from "acp-kernel/panel";
import { mergeCompressionState } from "acp-kernel/persist";
import { buildContextView } from "../src/context-view.ts";
import { mergeState } from "../src/state-hydration.ts";
import { getSession, _resetSessionsForTest } from "../src/session.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";

test("kernel persistence matches the host field contract and drops one-turn flags", () => {
    const persisted = {
        ...createInitialState(),
        deadRefs: ["m00007"], lastPassIds: ["x"], hiddenOrphanRefs: ["m00003"],
        refLedgerAligned: true, timestampsHighWaterRefSeq: 0, tsStamps: { x: 42 },
        sweptOrphanCallIds: ["call"], pendingOrphanSweepMinRef: 2,
        emergencyTruncateLatch: [{ ref: "m00001", text: "clipped" }],
        renderDeferredRefs: ["m00001"], viewLatches: {}, viewLatchConfigDigest: "digest",
        suppressMintingOnce: true, foreignField: true,
    };
    const restored = mergeCompressionState(JSON.parse(JSON.stringify(persisted)));
    assert.deepEqual(restored.deadRefs, ["m00007"]);
    assert.deepEqual(JSON.parse(JSON.stringify(restored)), JSON.parse(JSON.stringify(mergeState(persisted))));
    assert.ok(!("suppressMintingOnce" in restored || "foreignField" in restored));
    const legacy = mergeCompressionState(createInitialState());
    assert.equal(legacy.deadRefs, undefined);
    assert.ok(!("timestampsHighWaterRefSeq" in legacy));
});

test("text panel agrees with contextView on each token count and percentage with and without system messages", (t) => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(() => { _resetSessionsForTest(); _resetStoreForTest(); });
    const session = getSession("panel-test");
    for (const system of [100, 0]) {
        const nudge = { contextBreakdown: { system, tool: 2000, summaries: 300, code: 400, text: 500, total: 3200 + system, growth: 0 } } as NudgeDecision;
        const input = { nudge, systemPromptTokens: 1200, limit: 100_000, session };
        const view = buildContextView(input);
        assert.ok(view);
        const panel = buildStatusPanel({ ...input, tokenCount: 9000, modelContextLimit: input.limit, state: session.state, fmtTokens: String });
        const rows = [...panel.matchAll(/^  (\w+)\s+[█░]+\s+(\d+)%\s+(\d+)$/gm)];
        assert.deepEqual(Object.fromEntries(rows.map(([, label, pct, tokens]) => [label!.toLowerCase(), [Number(tokens), Number(pct)]])),
            Object.fromEntries(view.categories.map((c) => [c.key, [c.tokens, c.pct]])));
        assert.equal(rows.reduce((total, row) => total + Number(row[3]), 0), view.sentTotal);
        assert.ok(panel.includes(`Sent to LLM (after compression, est.): ${view.sentTotal} `));
    }
});
