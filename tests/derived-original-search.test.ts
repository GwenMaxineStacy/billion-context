import assert from "node:assert/strict";
import test from "node:test";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { executeSearchContextTarget, resolveDecompress } from "../src/decompress-shared.ts";
import { ensureCanonicalId, getSession, _resetSessionsForTest, type Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";

const core = createCore({ countTokens: (text) => Math.ceil(text.length / 4) });
const config = defaultConfig(100000, { compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: 5000 }, preserveRecentMessages: 2, preserveRecentTokens: 0 });

function session(id: string): Session {
    return getSession(id, { protocol: "openai", upstreamOrigin: "http://upstream" });
}

function folded(id: string, original: string): Session {
    const target = session(id);
    const messages: CoreMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `message-${i}`, role: i % 2 ? "assistant" : "user", contentType: "text", text: `Conversation message ${i}: ${original} `.repeat(10),
    }));
    const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount: 2000 });
    const compressed = core.applyCompression({ ranges: [{ startRef: "m00001", endRef: "m00008", summary: "A general discussion of project decisions and earlier work." }], state: turn.state, messages: turn.messages, config });
    assert.equal(compressed.result.blocksCreated, 1);
    target.state = compressed.state;
    target.blockContents.set(target.state.blocks[0]!.blockId, { one: { text: "A general discussion.", count: 8 }, full: { text: original, count: 8 } });
    return target;
}

test.beforeEach(() => { _resetSessionsForTest(); _setStoreForTest(new SessionStore({ enabled: false })); });
test.afterEach(() => { _resetSessionsForTest(); _resetStoreForTest(); });

function restore(child: Session, blockId: string, full = true) {
    return resolveDecompress({ blockId, full }, { core, config, session: child, messages: [], log: () => {} });
}

function inheritedId(text: string): string {
    const hit = /^(\S+) \((?:original text|T\d)/m.exec(text);
    assert.ok(hit, text);
    return hit[1]!;
}

test("canonical alias, current and real id all inherit the same original on a local miss", () => {
    const parent = folded("alias-source", "archivealiasneedle");
    const child = session("alias-child");
    child.metadata.derivedFromSessionId = parent.id;
    const query = "archivealiasneedle";
    const expected = executeSearchContextTarget({ query }, core, child.id, child.state);
    assert.match(expected.text, /in session alias-source/);
    for (const conversation_id of [child.id, "Current", ensureCanonicalId(child)]) {
        assert.deepEqual(executeSearchContextTarget({ query, conversation_id }, core, child.id, child.state), expected);
    }
    assert.equal(restore(child, inheritedId(expected.text)).text.split("\n")[1], query);
    assert.equal(restore(child, parent.state.blocks[0]!.blockId).text.split("\n")[1], query);
});

test("a derived child can find text retained only in its parent's folded originals", () => {
    const parent = folded("original-parent", "The deployment codename is zephyronlyarchive.");
    const child = session("original-child");
    child.metadata.derivedFromSessionId = parent.id;
    const before = JSON.stringify({ state: parent.state, contents: [...parent.blockContents] });
    const direct = executeSearchContextTarget({ query: "zephyronlyarchive", conversation_id: parent.id }, core, child.id, child.state);
    assert.match(direct.text, /Original-text hit\(s\)/);
    assert.doesNotMatch(direct.text, /decompress\(\{|decompress the block|restores it/);
    const inherited = executeSearchContextTarget({ query: "zephyronlyarchive" }, core, child.id, child.state);
    assert.match(inherited.text, /Original-text hit\(s\)/);
    assert.match(inherited.text, /in session original-parent/);
    assert.match(inherited.text, /zephyronlyarchive/);
    assert.equal(JSON.stringify({ state: parent.state, contents: [...parent.blockContents] }), before);
});

test("ancestor fallback continues past a parent with no match to a grandparent's originals", () => {
    const grandparent = folded("original-grandparent", "The earlier launch key is grandarchivekey.");
    const parent = folded("unmatched-parent", "Different retained content.");
    parent.metadata.derivedFromSessionId = grandparent.id;
    const child = session("grandchild");
    child.metadata.derivedFromSessionId = parent.id;
    const found = executeSearchContextTarget({ query: "grandarchivekey" }, core, child.id, child.state);
    assert.match(found.text, /in session original-grandparent/);
    assert.match(found.text, /Original-text hit\(s\)/);
    const ref = inheritedId(found.text);
    const result = restore(child, ref);
    assert.equal(result.text, "[Block b1 content — 8 item(s), full · read-only from derived session original-grandparent (#1333)]\nThe earlier launch key is grandarchivekey.");
    assert.equal(restore(child, "b1").outcome, "failure", "two ancestors own b1");
    assert.equal(restore(session("unlinked-sibling"), ref).outcome, "failure");
    parent.metadata.derivedFromSessionId = undefined;
    assert.equal(restore(child, ref).outcome, "failure", "a stale reference must not fall through to the nearer b1");
});

test("ancestor results bypass local namesakes only when qualified and only within the chain", () => {
    const parent = folded("parent / 🔎", "ancestoronlykey\r\n原始文本  ");
    const child = folded("local", "childonlykey");
    child.metadata.derivedFromSessionId = parent.id;
    const ctx = { session: child, config, messages: [], log: () => {} };
    const search = (query: string) => executeSearchContextTarget({ query }, core, child.id, child.state, ctx).text;
    const ref = inheritedId(search("ancestoronlykey"));
    assert.match(search("ancestoronlykey"), /decompress\(\{blockId:"b1@[A-Za-z0-9_-]+",full:true\}\)/);
    assert.ok(restore(child, ref).text.endsWith("\nancestoronlykey\r\n原始文本  "));
    assert.match(restore(child, ref, false).text, /A general discussion\.$/);
    assert.equal(inheritedId(search("childonlykey")), "b1");
    assert.match(restore(child, "b1").text, /childonlykey/);
    assert.equal(restore(child, ref + "x").outcome, "failure");
    parent.metadata.preCompactionArchive = { b1: { reason: "native compaction", at: 1 } };
    assert.equal(restore(child, ref).outcome, "failure");
    const archived = search("ancestoronlykey");
    assert.match(archived, /archive.*native compaction.*unavailable/);
    assert.doesNotMatch(archived, /decompress the block|restores it/);
});

test("ancestor summary hits use the matching id past an unrelated block and reject missing snapshots", () => {
    const grand = folded("grand", "full record");
    const parent = folded("other", "wrong record");
    parent.state.blocks[0]!.blockId = "b2";
    parent.metadata.derivedFromSessionId = grand.id;
    const child = session("descendant");
    child.metadata.derivedFromSessionId = parent.id;
    grand.state.blocks[0]!.summary = "grandunique";
    const search = () => executeSearchContextTarget({ query: "grandunique" }, core, child.id, child.state).text;
    const ref = inheritedId(search());
    assert.match(restore(child, ref).text, /full record$/);
    assert.match(restore(child, "b1").text, /full record$/);
    grand.blockContents.set("b1", { one: null, full: { count: 0, text: "grandunique" } });
    assert.match(search(), /snapshot unavailable/);
    assert.equal(restore(child, ref).outcome, "failure");
});

test("current-session original hits win, and unlinked sessions remain isolated", () => {
    const parent = folded("priority-parent", "sharedarchivekey in parent");
    const child = folded("priority-child", "sharedarchivekey in child");
    child.metadata.derivedFromSessionId = parent.id;
    const local = executeSearchContextTarget({ query: "sharedarchivekey" }, core, child.id, child.state, { session: child, config, messages: [], log: () => {} });
    assert.match(local.text, /sharedarchivekey in child/);
    assert.doesNotMatch(local.text, /in session priority-parent/);
    const unlinked = session("unlinked");
    assert.match(executeSearchContextTarget({ query: "sharedarchivekey" }, core, unlinked.id, unlinked.state).text, /^\[No compressed blocks exist yet/);
});

test("an empty ancestor search keeps the child's original empty result", () => {
    const parent = folded("empty-parent", "Unrelated original.");
    const child = session("empty-child");
    child.metadata.derivedFromSessionId = parent.id;
    assert.equal(executeSearchContextTarget({ query: "missingarchivekey" }, core, child.id, child.state).text, "[No compressed blocks exist yet — nothing to search.]");
});
