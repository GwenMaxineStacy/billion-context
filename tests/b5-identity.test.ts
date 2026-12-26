import assert from "node:assert/strict";
import type http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore, defaultConfig, defaultPrompts, type PackSurface } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../src/config.ts";
import { handleIncrementalProbe, handleIncrementalTurn, __resetIncrementalLaneForTests } from "../src/incremental-lane.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { PrefixAffinityResolver } from "../src/prefix-affinity.ts";
import { prepareOpenai } from "../src/server/prepare-openai.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { prepareResponses } from "../src/server/prepare-responses.ts";
import { prepareAnthropic } from "../src/server/prepare-anthropic.ts";
import { getSession } from "../src/session.ts";
import { checkR3Identity, FoundationRejectError, r3FaultTracker } from "../src/snapshot/plane.ts";
import { runStage0, tryIncrementalPin } from "../src/snapshot/stage0.ts";

const log = () => {};
const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });
const cores = (...indices: number[]): BiliMessage[] => indices.map((wireIndex, i) =>
    ({ id: "raw" + i, wireIndex, text: "body" + i, role: "user", contentType: "text" }));

function fixture(t: test.TestContext, sid: string, egress = true) {
    const flags = {
        BILI_TEST_FORCE_FULL_DDL: "1",
        BILI_STORAGE_UNIFIED: "full",
        BILI_ROLLOUT_EGRESS_PLANE: egress ? "1" : "0",
        BILI_ROLLOUT_PLUGIN_ENVELOPE: "1",
        BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY: "1",
        BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL: "1",
    };
    for (const [key, value] of Object.entries(flags)) {
        const old = process.env[key];
        process.env[key] = value;
        t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    const store = new SessionStore({ dir: mkdtempSync(join(tmpdir(), "b5-identity-")), enabled: true, debounceMs: 60000 });
    _setStoreForTest(store);
    t.after(() => { __resetIncrementalLaneForTests(); _resetStoreForTest(); });
    const session = getSession(sid);
    const cfg = defaultConfig(200000);
    const opts = { compress: { injectTool: false, injectNudge: false }, routes: {}, promptCache: { routing: "auto" }, compat: { roles: {} } } as ProxyOptions;
    const req = { headers: { "x-bili-plugin": "pi" } } as unknown as http.IncomingMessage;
    const common = [opts, createCore(), cfg, defaultPrompts, {} as PackSurface, log, session] as const;
    const args = [req, ...common, true, "http://localhost"] as const;
    const openai = (env: Record<string, unknown>) => prepareOpenai(
        { model: "gpt-test", x_bili_env: { v: 1, ...env } } as never, ...args, 200000, undefined, false);
    const anthropic = (body: Record<string, unknown>) => prepareAnthropic(
        { model: "claude-test", max_tokens: 1024, ...body } as never, ...args, undefined, false);
    const ids = () => store.egressOpLogStore()!.egressStateView(sid).filter(r => r.msgid !== "egress-system").map(r => r.msgid);
    const responses = (env: Record<string, unknown>) => prepareResponses(
        { model: "gpt-test", x_bili_env: { v: 1, ...env } } as never,
        req, ...common, { value: sid, source: "body-session", clientProvided: true }, true, "http://localhost", 200000, undefined, false);
    const google = (env: Record<string, unknown>) => prepareGoogle(
        { x_bili_env: { v: 1, ...env } } as never, ...common, true, 200000, "gemini-test", false, false, "http://localhost", req);
    return { store, openai, anthropic, responses, google, ids, req };
}

const a = { id: "a", msg: user("first") };
const b = { id: "b", msg: assistant("second") };
const c = { id: "c", msg: user("old branch") };
const d = { id: "d", msg: user("new branch") };

test("I1: append from a live non-tip anchor replaces only the suffix", async t => {
    const { openai, anthropic, ids } = fixture(t, "branch");
    await openai({ cmd: "create", entries: [a, b] });
    const tip = await openai({ cmd: "append", anchorId: "b", entries: [c] });
    assert.match(tip.responseExtraHeaders?.["x-bili-ack"] ?? "", /^\d+,3$/);
    assert.deepEqual(ids(), ["a", "b", "c"]);
    await assert.rejects(openai({ cmd: "append", anchorId: "b", entries: [c] }), /replay/);
    const branch = await openai({ cmd: "append", anchorId: "b", entries: [d] });
    assert.match(branch.responseExtraHeaders?.["x-bili-ack"] ?? "", /^\d+,3$/);
    assert.match(JSON.stringify(branch.parsedBody), /new branch/);
    assert.doesNotMatch(JSON.stringify(branch.parsedBody), /old branch/);
    assert.deepEqual(ids(), ["a", "b", "d"]);
    const back = await anthropic({ x_bili_env: { v: 1, cmd: "append", anchorId: "b", entries: [c] } });
    assert.match(JSON.stringify(back.parsedBody), /old branch/);
    assert.doesNotMatch(JSON.stringify(back.parsedBody), /new branch/);
    assert.deepEqual(ids(), ["a", "b", "c"]);
});

for (const lane of ["google", "responses"] as const) {
    test(`I1: ${lane} replaces the suffix at the live anchor`, async t => {
        const f = fixture(t, "branch-" + lane);
        const entry = ({ id, msg }: typeof a) => lane === "google"
            ? { id, msg: { role: msg.role === "assistant" ? "model" : "user", parts: [{ text: msg.content }] } }
            : { id, msg: { type: "message", ...msg } };
        await f[lane]({ cmd: "create", entries: [a, b, c].map(entry) });
        assert.deepEqual(f.ids(), ["a", "b", "c"]);
        const branch = await f[lane]({ cmd: "append", anchorId: "b", entries: [entry(d)] });
        assert.match(JSON.stringify(branch.parsedBody), /new branch/);
        assert.doesNotMatch(JSON.stringify(branch.parsedBody), /old branch/);
        assert.deepEqual(f.ids(), ["a", "b", "d"]);
    });
}

test("I4: skipped or failed OpenAI record cannot ACK the previous view", async t => {
    const { openai, ids, store } = fixture(t, "reorder");
    const first = await openai({ cmd: "create", entries: [a, b] });
    assert.ok(first.responseExtraHeaders?.["x-bili-ack"]);
    const reordered = await openai({ cmd: "create", entries: [b, a, d] });
    assert.equal(reordered.responseExtraHeaders?.["x-bili-ack"], undefined);
    assert.deepEqual(ids(), ["a", "b"]);
    const success = await openai({ cmd: "create", entries: [a, b, d] });
    assert.match(success.responseExtraHeaders?.["x-bili-ack"] ?? "", /^\d+,3$/);
    assert.deepEqual(ids(), ["a", "b", "d"]);
    const opLog = store.egressOpLogStore()!;
    const failed = t.mock.method(opLog, "egressAppendTurn", () => { throw new Error("record unavailable"); });
    const unrecorded = await openai({ cmd: "create", entries: [a, b, d, { id: "e", msg: assistant("next") }] });
    assert.ok(failed.mock.callCount() > 0);
    assert.equal(unrecorded.responseExtraHeaders?.["x-bili-ack"], undefined);
    assert.deepEqual(ids(), ["a", "b", "d"]);
});

test("I5: shrinking to the original seed must leave the grown chain intact", () => {
    const resolver = new PrefixAffinityResolver();
    const seed = [a.msg];
    const grown = [...seed, b.msg, c.msg];
    const note = (messages: typeof seed) => {
        const hit = resolver.resolve(messages)!;
        resolver.note(hit.sessionId, hit.incomingDepth, hit.tailHash, hit.itemHashes);
        return hit;
    };
    const first = note(seed);
    assert.equal(note(grown).sessionId, first.sessionId);
    const fork = note(seed);
    assert.equal(fork.via, "new");
    assert.notEqual(fork.sessionId, first.sessionId);
    assert.equal(resolver.resolve(grown)?.matchedDepth, 3);
    assert.equal(resolver.resolve(grown)?.sessionId, first.sessionId);
    assert.equal(resolver.resolve([...seed, b.msg, d.msg])?.sessionId, fork.sessionId);
    assert.equal(new PrefixAffinityResolver().resolve(seed)?.sessionId, first.sessionId);
});

test("I6: full duplicate declaration faults with or without split elements, except when bound or latched", t => {
    fixture(t, "r3", false);
    assert.equal(checkR3Identity(true, 2, ["a", "a"]), false);
    assert.equal(checkR3Identity(true, 2, ["a", "b"]), true);
    for (const msgs of [cores(0, 1), cores(0, 1, 1)]) {
        const sessionId = "dup-" + msgs.length;
        const run = (convBound: boolean, incomingMsgIds = ["a", "a"]) => runStage0({
            sessionId, lane: "openai", pluginMode: true, msgs, incomingMsgIds, incomingSeqs: null, convBound, log,
        });
        assert.equal(run(true).pinned, null);
        assert.equal(run(false, ["a"]).pinMode, "full");
        assert.equal(r3FaultTracker.strikes(sessionId), 0);
        assert.throws(() => run(false), FoundationRejectError);
        assert.throws(() => run(false), FoundationRejectError);
        assert.equal(run(false).pinned, null);
        assert.ok(r3FaultTracker.isLatched(sessionId));
        assert.equal(run(false).pinMode, "full");
    }
});

test("I7: legacy prefix preserves each element's width, including the last boundary", t => {
    fixture(t, "legacy-pin", false);
    const pin = (msgs: BiliMessage[], ids = ["a", "a#p1", "b"]) =>
        tryIncrementalPin("legacy-pin", "openai", msgs, ["b", "c"], log, ids);
    assert.deepEqual(pin(cores(0, 0, 1, 2))?.map(m => m.id), ["a", "a#p1", "b", "c"]);
    assert.equal(pin(cores(0, 1, 1, 2)), null);
    assert.equal(pin(cores(0, 1, 1, 2), ["a", "b"]), null);
});

test("I8: Anthropic short declarations honor rollback and full declarations still pin", async t => {
    const { store, anthropic } = fixture(t, "anthropic", false);
    t.mock.method(store, "snapPinLiveIds", () => ["h1", "h2"]);
    const run = (biliMsgIds = ["h2", "h3"]) => anthropic({ messages: [a.msg, b.msg, c.msg], biliMsgIds });
    process.env.BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL = "0";
    const off = await run();
    assert.equal(off.responseExtraHeaders?.["x-bili-msgid-mode"], "full");
    assert.ok(off.originalMessages.every(m => !["h1", "h2", "h3"].includes(m.id)));
    const ids = ["h1", "h2", "h3"];
    assert.deepEqual((await run(ids)).originalMessages.map(m => m.id), ids);
    process.env.BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL = "1";
    const on = await run();
    assert.equal(on.responseExtraHeaders?.["x-bili-msgid-mode"], "incremental");
    assert.deepEqual(on.originalMessages.map(m => m.id), ids);
});

test("I3: pending, failed and thrown turns leave the last accepted receipt and system intact", async t => {
    const sid = "incremental";
    const { req, store } = fixture(t, sid, false);
    const probe = () => {
        let body = "";
        handleIncrementalProbe({ writeHead() {}, end(s: string) { body = s; } } as unknown as http.ServerResponse, sid);
        return JSON.parse(body).conversation;
    };
    const turn = async (status: number, sinceSeq: number, messages: unknown[], system?: string, extra = {}) => {
        const before = probe();
        const headers = new Map<string, string>();
        const res = { setHeader(k: string, v: string) { headers.set(k, v); }, writeHead() {}, end(s: string) { assert.fail(s); } } as unknown as http.ServerResponse;
        const writeHead = res.writeHead;
        let wire = "";
        try {
            await handleIncrementalTurn(req, res, log, async synthetic => {
                for await (const chunk of synthetic) wire += chunk;
                assert.deepEqual(probe(), before);
                if (status === -1) throw new Error("upstream threw");
                if (status > 0) res.writeHead(status);
            }, undefined, Buffer.from(JSON.stringify({ conversationId: sid, model: "claude-test", messages, sinceSeq, system, ...extra })));
        } finally {
            assert.equal(res.writeHead, writeHead);
        }
        return { headers, wire };
    };
    const empty = { appliedSeq: 0, boundary: null };
    const failed = await turn(500, 0, [a.msg], "bad");
    assert.equal(failed.headers.has("x-bili-applied-seq"), false);
    assert.deepEqual(probe(), empty);
    assert.notEqual(store.getSessionExt(sid, "inc:system"), "bad");
    const ok = await turn(200, 0, [a.msg], "good");
    assert.equal(ok.headers.get("x-bili-applied-seq"), "1");
    const confirmed = probe();
    assert.equal(confirmed.appliedSeq, 1);
    assert.ok(confirmed.boundary);
    await assert.rejects(turn(-1, 1, [b.msg], "bad"), /upstream threw/);
    assert.deepEqual(probe(), confirmed);
    await turn(0, 1, [b.msg]);
    assert.deepEqual(probe(), confirmed);
    await turn(500, 0, [c.msg], "bad", { resync: true });
    assert.deepEqual(probe(), confirmed);
    const firstBlock = { type: "text", text: "first" };
    await turn(200, 0, [{ role: "user", content: [firstBlock] }], "good", { resync: true });
    const blockReceipt = probe();
    const retouch = [{ index: 0, message: { role: "user", content: [{ ...firstBlock, cache_control: { type: "ephemeral" } }] } }];
    const failedRetouch = await turn(500, 1, [b.msg], undefined, { retouch });
    assert.match(failedRetouch.wire, /cache_control/);
    assert.deepEqual(store.getSessionExt(sid, "inc:cache-marks"), []);
    await turn(500, 1, [], "bad");
    assert.equal(store.getSessionExt(sid, "inc:system"), "good");
    assert.equal(JSON.parse((await turn(200, 1, [], "better")).wire).system, "better");
    assert.deepEqual(probe(), blockReceipt);
    const retry = await turn(200, 1, [b.msg]);
    assert.doesNotMatch(retry.wire, /cache_control|old branch/);
    assert.equal(JSON.parse(retry.wire).system, "better");
    assert.equal(retry.headers.get("x-bili-applied-seq"), "2");
    await turn(200, 0, [d.msg], "reset", { resync: true });
    assert.equal(probe().appliedSeq, 1);
    assert.notEqual(probe().boundary, confirmed.boundary);
    assert.equal(store.getSessionExt(sid, "inc:system"), "reset");
});

test("I3: cold retry ignores raw rows ingested during a failed forward", async t => {
    const sid = "cold-failure";
    const { req, store } = fixture(t, sid, false);
    const rows: { seq: number; content: string; ts: null }[] = [];
    t.mock.method(store, "unifiedRawMessages", () => rows);
    const attempt = async (status: number) => {
        const res = { writeHead() {}, setHeader() {}, end(s: string) { assert.fail(s); } } as unknown as http.ServerResponse;
        let forwarded = false;
        await handleIncrementalTurn(req, res, log, async () => {
            forwarded = true;
            if (status === 500) rows.push({ seq: 0, content: JSON.stringify(cores(0)[0]), ts: null });
            res.writeHead(status);
        }, undefined, Buffer.from(JSON.stringify({ conversationId: sid, model: "claude-test", messages: [a.msg], sinceSeq: 0 })));
        assert.ok(forwarded);
    };
    await attempt(500);
    __resetIncrementalLaneForTests();
    await attempt(200);
});
