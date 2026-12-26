import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { applyRanges, supersededRefRejection } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { createCore, restampRefsToLedger, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { storeEffectiveCcr } from "../src/store.ts";
import { getSession } from "../src/session.ts";

process.env.BILI_PERSIST = "0";

function makeCtx() {
    const core = createCore();
    const config = defaultConfig(200000, { preserveRecentMessages: 0, preserveRecentTokens: 0 }) as Config;
    const session = getSession(`test-${Math.random().toString(36).slice(2)}`);
    return { core, config, session };
}

/** Build enough messages to form a compressible range, run processTurn + a
 *  compress, and return the ctx with the new block cached on the session. */
function compressARange(chars = 750) {
    const { core, config, session } = makeCtx();
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 12; i++) {
        msgs.push({
            id: `h_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `\x3cacp tokens="2K" type="text"\x3em${String(i + 1).padStart(5, "0")}\x3c/acp\x3e\nHistorical detail ${i}. ${"x".repeat(chars)}`,
        });
    }
    const tokenCount = 9999;
    const turn = core.processTurn({ messages: msgs, state: session.state, config, tokenCount, renderTags: "text-only" });
    session.state = turn.state;
    const ctx = { core, config, messages: turn.messages.slice(0, 1), compressMessages: msgs, session, log: () => {} };
    const result = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00007", summary: "Early history: messages 1-7 covered initial setup, configuration, and baseline testing of the compression pipeline. This is the cached summary used by the one-level view." }] }), ctx as never);
    assert.equal(session.state.blocks.length, 1, JSON.stringify(result));
    return { ctx, core, config, session, msgs };
}

test("fold cache uses all original messages, never the shorter render view", () => {
    const { ctx, session } = compressARange();
    const block = session.state.blocks[0]!;
    const out = resolveDecompress({ blockId: block.blockId, full: true }, { ...ctx, messages: [], compressMessages: [] });
    assert.equal(out.text.split("\n")[0], "[Block b1 content — 7 item(s), full]");
    assert.match(out.text, /Historical detail 6/);
});

for (const full of [true, false]) test("no partial restore, summary-only success or refold grant, full=" + full, () => {
    const { ctx, session, msgs } = compressARange();
    const block = session.state.blocks[0]!;
    const blockId = block.blockId;
    const before = session.state;
    for (const originals of [[], msgs.slice(0, 1)]) {
        session.blockContents.set(blockId, { one: null, full: { text: "stale", count: 1 } });
        for (const cached of [true, false]) {
            if (!cached) session.blockContents.delete(blockId);
            const out = resolveDecompress({ blockId, full }, { ...ctx, messages: [], compressMessages: originals });
            assert.equal(out.outcome, "failure");
            assert.doesNotMatch(out.text, /re-fold|restoredInline|, full\]/);
            assert.equal(session.state, before);
            assert.equal(session.stats.wholeBlockRestores ?? 0, 0);
        }
    }
    const ok = resolveDecompress({ blockId, full }, ctx);
    assert.equal(ok.outcome, "success");
    assert.equal(session.state.blocks[0]!.restoredInline, true);
});

test("S13a replay resolves pre-alignment citations by original owner", () => {
    const { session } = makeCtx();
    session.state.messageRefs = { byRaw: { d: "m00003", e: "m00004" }, byRef: { m00003: "d", m00004: "e" } };
    session.state.tokenSnapshot = { m00003: 30, m00004: 40 };
    session.restampSuperseded = restampRefsToLedger(session.state, new Map([["d", 3], ["e", 4]])).superseded;
    const out = supersededRefRejection([{ startRef: "m00003", endRef: "m00004" }], session);
    assert.equal(out.rejection, null);
    assert.equal(out.translated, 2);
    const { startRef, endRef } = out.translatedRanges[0]!;
    assert.equal(session.state.messageRefs.byRef[startRef], "d");
    assert.equal(session.state.messageRefs.byRef[endRef], "e");
    assert.deepEqual(session.state.tokenSnapshot, { [startRef]: 30, [endRef]: 40 });
});

test("a partial range never queues an injection or increments restores", () => {
    const { ctx, session, msgs } = compressARange();
    storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
    const args = { blockId: "b1", startId: "m00001", endId: "m00002" };
    const refused = resolveDecompress(args, { ...ctx, compressMessages: msgs.slice(0, 1) });
    assert.equal(refused.outcome, "failure");
    assert.equal(session.pendingRetrievals.length, 0);
    assert.equal(session.stats.rangeRestores ?? 0, 0);
    assert.equal(resolveDecompress(args, ctx).outcome, "success");
    assert.equal(session.pendingRetrievals.length, 1);
    assert.equal(session.stats.rangeRestores, 1);
});

test("a legacy full-only cache cannot override one-tier restore after a merge", () => {
    const { ctx, session } = compressARange();
    const child = session.state.blocks[0]!;
    const parent = { ...child, blockId: "b2", directBlockIds: [child.blockId], directMessageIds: [], summary: "parent" };
    session.state.blocks = [{ ...child, active: false }, parent];
    session.blockContents.set("b2", session.blockContents.get(child.blockId)!);
    const folded = { ...ctx, messages: [], compressMessages: [] };
    const one = resolveDecompress({ blockId: "b2" }, folded);
    assert.equal(one.outcome, "success");
    assert.ok(one.text.includes(child.summary));
    assert.doesNotMatch(one.text, /Historical detail/);
    const full = resolveDecompress({ blockId: "b2", full: true }, folded);
    assert.match(full.text, /Historical detail 6/);
    assert.doesNotMatch(full.text, /cached summary/);
});

test("a complete large cache spills without granting inline refold", () => {
    const { ctx, session } = compressARange(1700);
    const out = resolveDecompress({ blockId: "b1" }, { ...ctx, messages: [], compressMessages: [] });
    assert.equal(out.outcome, "success");
    assert.match(out.text, /7 item\(s\)[\s\S]*written to:/);
    assert.notEqual(session.state.blocks[0]!.restoredInline, true);
    assert.equal(session.stats.wholeBlockRestores, 1);
});
