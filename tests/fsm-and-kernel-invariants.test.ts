import test from "node:test";
import assert from "node:assert/strict";
import {
    blockStatusOf,
    createCore,
    createInitialState,
    defaultConfig,
    defaultCountTokens,
    refToIndex,
    type CompressionBlock,
    type CoreMessage,
} from "acp-kernel";
import { EnvelopeClientState } from "../src/agent/envelope-client.ts";
import { METADATA_ANCHORS, METADATA_DRIFT_ESCALATED, METADATA_FOLD_COVERAGE } from "../src/fold-reconcile-keys.ts";
import { _resetSessionsForTest, createSession, resetSessionCompression } from "../src/session.ts";

test("kernel blockStatusOf maps all 5 explicit lifecycle states unambiguously", () => {
    const base: CompressionBlock = {
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "s",
        directMessageIds: ["m1"],
        effectiveMessageIds: ["m1"],
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1,
        survivedCount: 0,
        generation: "young",
        active: true,
    };
    assert.equal(blockStatusOf(base), "active");
    assert.equal(blockStatusOf({ ...base, retired: true }), "retired");
    assert.equal(blockStatusOf({ ...base, expanded: true, active: false }), "expanded");
    assert.equal(blockStatusOf({ ...base, active: false }), "orphaned");
    assert.equal(blockStatusOf(base, new Set(["b1"])), "consumed");
});

test("kernel previewTurn is strictly read-only and leaves caller state untouched", () => {
    const core = createCore();
    const state = createInitialState();
    const config = defaultConfig(200_000);
    const messages: CoreMessage[] = [
        { id: "h_1", role: "user", contentType: "text", text: "Hello 世界 architecture" },
        { id: "h_2", role: "assistant", contentType: "text", text: "Reply 中文测试 1234" },
    ];
    const snapshotBefore = JSON.stringify(state);
    const preview = core.previewTurn({ messages, state, config, tokenCount: 1000 });
    assert.equal(JSON.stringify(state), snapshotBefore, "caller state must remain byte-identical after previewTurn");
    assert.equal(preview.state.messageRefs.byRaw["h_1"], "m00001");
    assert.equal(preview.state.messageRefs.byRaw["h_2"], "m00002");
});

test("kernel zero-regex refToIndex, charCode CJK tokenizer, and zero-regex stripOwnAcpTag match exact contracts", () => {
    assert.equal(refToIndex("m00001"), 1);
    assert.equal(refToIndex("  M0042  "), 42);
    assert.equal(refToIndex("m9999999"), 9_999_999);
    assert.equal(refToIndex("m00000"), null);
    assert.equal(refToIndex("m10000000"), null);
    assert.equal(refToIndex("BLOCKED"), null);
    assert.equal(refToIndex("b1"), null);

    // Pure ASCII: 8 chars -> ceil(8/4) = 2
    assert.equal(defaultCountTokens("abcdefgh"), 2);
    // Pure CJK: 4 chars -> 4
    assert.equal(defaultCountTokens("中文测试"), 4);
    // Mixed: 2 CJK + 5 ASCII -> 2 + ceil(5/4) = 4
    assert.equal(defaultCountTokens("中文hello"), 4);

    // Own tag stripped & re-rendered idempotently; foreign tag preserved!
    const core = createCore();
    const state = createInitialState();
    state.messageRefs.byRaw["u1"] = "m00001";
    state.messageRefs.byRef["m00001"] = "u1";
    const foreignTag = "\x3cacp tokens=\"99\" type=\"text\"\x3em00002\x3c/acp\x3e\nquoted";
    const ownStaleTag = "\x3cacp tokens=\"1\" type=\"text\"\x3em00001\x3c/acp\x3e\nbody text";
    const res1 = core.processTurn({
        messages: [{ id: "u1", role: "user", contentType: "text", text: ownStaleTag }],
        state,
        config: defaultConfig(200_000),
        tokenCount: 100,
        renderTags: "all",
    });
    const res2 = core.processTurn({
        messages: [{ id: "u1", role: "user", contentType: "text", text: foreignTag }],
        state,
        config: defaultConfig(200_000),
        tokenCount: 100,
        renderTags: "all",
    });
    assert.ok(!res1.messages[0]!.text!.includes('tokens="1"'), "stale own tag must be stripped");
    assert.ok(res1.messages[0]!.text!.endsWith("\nbody text"));
    assert.ok(res2.messages[0]!.text!.includes(foreignTag), "foreign tag must survive verbatim");
});

test("resetSessionCompression clears all fold-reconcile epoch metadata keys atomically", () => {
    _resetSessionsForTest();
    const session = createSession("reset-epoch-test");
    session.metadata[METADATA_ANCHORS] = { a: { n: "1" } };
    session.metadata[METADATA_DRIFT_ESCALATED] = true;
    session.metadata[METADATA_FOLD_COVERAGE] = { b1: { p: 1, r: 0, t: 1, z: 0, e: 1 } };
    session.metadata["foldPositions"] = { ids: ["a"], canon: ["x"] };
    session.metadata["foldDriftStreak"] = 4;

    resetSessionCompression(session);

    assert.equal(session.metadata[METADATA_ANCHORS], undefined);
    assert.equal(session.metadata[METADATA_DRIFT_ESCALATED], undefined);
    assert.equal(session.metadata[METADATA_FOLD_COVERAGE], undefined);
    assert.equal(session.metadata["foldPositions"], undefined);
    assert.equal(session.metadata["foldDriftStreak"], undefined);
});

test("EnvelopeClientState explicit FSM transitions idle -> awaiting_ack -> acked -> append and resets on error", () => {
    const client = new EnvelopeClientState();
    const turn1 = client.shape("s1", [
        { id: "e0", msg: { role: "user", content: "hi" } },
        { id: "e1", msg: { role: "assistant", content: "hello" } },
    ]);
    assert.equal(turn1?.cmd, "create");
    client.noteResponse("s1", 200, { "x-bili-ack": "2,2" });

    // Anchor e1 sits strictly mid-branch -> append tail
    const turn2 = client.shape("s1", [
        { id: "e0", msg: { role: "user", content: "hi" } },
        { id: "e1", msg: { role: "assistant", content: "hello" } },
        { id: "e2", msg: { role: "user", content: "next" } },
    ]);
    assert.equal(turn2?.cmd, "append");
    assert.equal(turn2?.anchorId, "e1");
    assert.equal(turn2?.entries.length, 1);

    // 400 fault resets FSM to create
    client.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    assert.ok(client.lastError.includes("envelope_reanchor"));
    const turn3 = client.shape("s1", [
        { id: "e0", msg: { role: "user", content: "hi" } },
        { id: "e1", msg: { role: "assistant", content: "hello" } },
        { id: "e2", msg: { role: "user", content: "next" } },
    ]);
    assert.equal(turn3?.cmd, "create");
});
