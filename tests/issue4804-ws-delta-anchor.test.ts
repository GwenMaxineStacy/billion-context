/**
 * #4804 — WS delta continuation: unit pins for the anchored snapshot render,
 * the chained checkpoint history, and the session's admission short-circuit.
 *
 * A codex/opencode WebSocket client that keeps a previous_response_id
 * checkpoint sends small input tails instead of full-history replays. bili
 * augments the tail with the server-committed previous output, renders the
 * outbound prefix from the unified transcript (anchored mode of the #3756
 * engine), and verifies the seam against an wsTailSignature recorded at commit
 * time. Every miss degrades to the legacy full-reconstruction path or the
 * 400 the client answers with a full replay — never a guessed view.
 *
 * Gate discipline (#3617): every positive case has its negative twin below.
 */

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = "1";

import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";

process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(tmpdir(), "bili-ws-delta-anchor-")), "no-config.json");

import type { BiliMessage } from "acp-kernel/wire";
import { buildAnchoredView, setWsCommitTailSig, wsTailSignature, SnapshotAnchorFallbackError, WS_ANCHORED_REQ_PROP } from "../src/server/snapshot-render.ts";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { _setStoreForTest, type SessionStore } from "../src/persist.ts";
import { ResponsesWsHistory, ResponsesWsSession, WS_PRE_PARSED_BODY_PROP } from "../src/responses-ws.ts";
import type { WsBridgeCodec, WsBridgeContext } from "../src/ws-bridge.ts";
import type { Session } from "../src/session.ts";

type Item = Record<string, unknown>;

function msg(id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage {
    return { id, role, contentType: "text", text } as BiliMessage;
}

interface RawRow {
    seq: number;
    msgId: string;
    content: string;
}

function fakeStore(rows: RawRow[]): SessionStore {
    const inWindow = (seq: number, intervals: readonly [number, number][]) => intervals.some(([a, b]) => seq >= a && seq <= b);
    const fake = {
        unifiedReads: () => true,
        readTranscript: (sessionId: string, key: string, read: () => unknown) =>
            sessionId === "test-session" && key === "test-commit" ? read() : undefined,
        unifiedTailSeqs: () => rows.map((r) => r.seq),
        unifiedTailViewRows: () => rows,
        unifiedMessageIdRows: () => rows.map(({ seq, msgId }) => ({ seq, msgId })),
        unifiedUncoveredRows: (_id: string, intervals: readonly [number, number][]) => rows.filter((r) => !inWindow(r.seq, intervals)),
        unifiedMessageRows: (_id: string, ids: readonly string[]) => rows.filter((r) => ids.includes(r.msgId)),
    };
    return fake as unknown as SessionStore;
}

let nextSessionId = 0;

function anchorRender(blocks: { blockId: string; active: boolean; effectiveMessageIds: string[] }[], tail: BiliMessage[], rows: RawRow[], probeSig: string | null): ReturnType<typeof buildAnchoredView> {
    _setStoreForTest(fakeStore(rows));
    nextSessionId++;
    const session = {
        id: `sess-ws-delta-${nextSessionId}`,
        state: { blocks },
        metadata: {},
    } as unknown as Session;
    return buildAnchoredView(session, tail, probeSig);
}

const rowsOf = (msgs: BiliMessage[]): RawRow[] => msgs.map((m, i) => ({ seq: i + 1, msgId: m.id, content: JSON.stringify(m) }));

test("anchored continuation distinguishes repeated identical results at a different ordinal or call", () => {
    const a: BiliMessage = { ...msg("h_a", "unchanged"), role: "tool", contentType: "tool-result", toolCallId: "first" };
    for (const b of [{ ...a, id: "h_a_1" }, { ...a, toolCallId: "second" }]) {
        assert.deepEqual(anchorRender([], [], rowsOf([a, b]), wsTailSignature(a)), { ok: false, reason: "anchor-mismatch" });
    }
});

test("#4804 anchored: probe parity renders all rows + verbatim tail (nothing folded)", () => {
    const rows = [msg("r1", "one"), msg("r2", "two"), msg("r3", "three")];
    const tail = [msg("t1", "tail-one"), msg("t2", "tail-two")];
    const result = anchorRender([], tail, rowsOf(rows), wsTailSignature(rows[2]));
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(result.view.map((m) => m.id), ["r1", "r2", "r3", "t1", "t2"]);
    assert.equal(result.tailStart, 3);
});

test("#4804 anchored: covered region suppressed behind its synthetic anchor", () => {
    const rows = [msg("r1", "one"), msg("r2", "folded"), msg("r3", "folded-too"), msg("r4", "four")];
    const result = anchorRender([{ blockId: "b1", active: true, effectiveMessageIds: ["r2", "r3"] }], [msg("t1", "tail")], rowsOf(rows), wsTailSignature(rows[3]));
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(result.view.map((m) => m.id), ["r1", "acp_summary_b1", "r4", "t1"]);
    assert.equal(result.tailStart, 3);
});

test("#4804 anchored: probe mismatch degrades (never guesses across a broken seam)", () => {
    const rows = [msg("r1", "one"), msg("r2", "two")];
    assert.deepEqual(anchorRender([], [msg("t1", "tail")], rowsOf(rows), wsTailSignature(msg("other", "different"))), { ok: false, reason: "anchor-mismatch" });
});

test("#4804 anchored: null probe degrades (checkpoint carried no sig)", () => {
    assert.deepEqual(anchorRender([], [msg("t1", "tail")], rowsOf([msg("r1", "one")]), null), { ok: false, reason: "anchor-probe-unavailable" });
});

test("#4804 anchored: empty transcript degrades", () => {
    assert.deepEqual(anchorRender([], [msg("t1", "tail")], [], wsTailSignature(msg("r1", "one"))), { ok: false, reason: "transcript-empty" });
});

test("#4804 anchored: unparsable last-row bytes degrade", () => {
    const rows: RawRow[] = [{ seq: 1, msgId: "r1", content: "{not-json" }];
    assert.deepEqual(anchorRender([], [msg("t1", "tail")], rows, wsTailSignature(msg("r1", "one"))), { ok: false, reason: "row-unparsable" });
});

test("#4804 history: chained commits let expand() reconstruct across levels", () => {
    const h = new ResponsesWsHistory();
    const inA = [{ type: "message", role: "user", content: "a" }];
    const outA = [{ type: "message", role: "assistant", content: "reply-a" }];
    const inB = [{ type: "message", role: "user", content: "b" }];
    h.commit({ model: "m", input: inA }, { id: "ra", status: "completed", output: outA });
    h.commit({ model: "m", input: inB }, { id: "rb", status: "completed", output: [] }, { continuedId: "ra", tail: inB });
    assert.ok(h.current()?.base, "second commit must chain onto the first");
    const full = h.expand({ type: "response.create", previous_response_id: "rb", input: [{ type: "message", role: "user", content: "c" }] });
    assert.deepEqual(full.input, [...inA, ...outA, ...inB, { type: "message", role: "user", content: "c" }]);
});

test("only the current request can contribute a terminal compaction trigger", () => {
    const h = new ResponsesWsHistory();
    const trigger = { type: "compaction_trigger" };
    const past = userItem("the text compaction_trigger is content");
    const receipt = { type: "compaction", id: "fc_bili_test", encrypted_content: "bili:acp:summary" };
    const output = assistantOut("done");
    h.commit({ input: [past, trigger] }, completedTurn("a", [receipt]));
    const tail = [userItem("next"), trigger];
    h.commit({ input: [receipt, ...tail] }, completedTurn("b", [output]), { continuedId: "a", tail });
    const frame = { previous_response_id: "b", input: [userItem("again"), trigger] };
    for (let i = 0; i < 2; i++) {
        assert.deepEqual(h.expand(frame).input, [past, receipt, tail[0], output, ...frame.input]);
    }
    assert.equal(tail.length, 2);
    assert.equal(frame.input.length, 2);
});

test("#4804 history: a non-continuing commit replaces the chain (flat)", () => {
    const h = new ResponsesWsHistory();
    h.commit({ model: "m", input: [1] }, { id: "ra", status: "completed", output: [] });
    h.commit({ model: "m", input: [2] }, { id: "rb", status: "completed", output: [] });
    assert.equal(h.current()?.base, undefined);
    assert.equal(h.current()?.id, "rb");
});

test("#4804 history: over-budget commit clears the whole chain", () => {
    const h = new ResponsesWsHistory(64);
    h.commit({ model: "m", input: ["x".repeat(20)] }, { id: "ra", status: "completed", output: ["y".repeat(20)] });
    h.commit({ model: "m", input: ["z".repeat(20)] }, { id: "rb", status: "completed", output: ["w".repeat(20)] }, { continuedId: "ra" });
    assert.equal(h.current(), undefined, "combined size over the budget must drop the checkpoint");
    assert.throws(() => h.expand({ type: "response.create", previous_response_id: "rb", input: [] }), /previous_response_not_found/);
});

interface StubRes {
    response?: Item;
    restoredOutputItems: number;
    writableEnded: boolean;
    terminal: boolean;
    end(): void;
    destroy(): void;
}

function makeStubRes(): StubRes {
    return { restoredOutputItems: 0, writableEnded: false, terminal: false, end() { this.writableEnded = true; }, destroy() { this.writableEnded = true; } };
}

async function readBody(req: http.IncomingMessage): Promise<Item> {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    await once(req, "end");
    return JSON.parse(Buffer.concat(chunks).toString()) as Item;
}

function makeSession(dispatch: (req: http.IncomingMessage, res: Item & StubRes) => Promise<void>, prepared = true) {
    _setStoreForTest(fakeStore([]));
    const socket = new net.Socket();
    const sent: Item[] = [];
    const context = {
        codec: { name: "codex-responses-ws", conversationHeader: "session-id", allowStreamFlag: true, matchUpgrade: () => undefined, createSession: () => { throw new Error("unused"); } } as unknown as WsBridgeCodec,
        peer: { readyState: 1, send: (text: string) => sent.push(JSON.parse(text)), close() {} } as unknown as WsBridgeContext["peer"],
        source: { socket, url: "/synthetic/v1/responses", headers: {} } as unknown as WsBridgeContext["source"],
        upstreamUrl: "https://example.invalid/responses",
        log: () => {},
        instanceId: "test-instance",
        // The fake dispatch stands in for prepareResponses, including its
        // explicit transcript stamp. A raw relay does not issue one.
        dispatch: async (req: http.IncomingMessage, res: Item & StubRes) => {
            await dispatch(req, res);
            if (prepared) setWsCommitTailSig(req, "test-transcript-tail", { sessionId: "test-session", key: "test-commit" });
        },
    } as unknown as WsBridgeContext;
    const session = new ResponsesWsSession(context);
    return { session, sent, shutdown: () => { session.shutdown("test-finished"); socket.destroy(); } };
}

const userItem = (text: string): Item => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const developerItem = (text: string): Item => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
const additionalTools = (name: string): Item => ({ type: "additional_tools", tools: [{ type: "function", name }] });
const mcpListTools = (serverLabel: string, name: string): Item => ({ type: "mcp_list_tools", server_label: serverLabel, tools: [{ type: "function", name }] });
const assistantOut = (text: string): Item => ({ type: "message", id: `om_${Math.random().toString(36).slice(2)}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
const completedTurn = (id: string, output: Item[]): Item => ({ id, status: "completed", output });
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const frame = (fields: Item): Buffer => Buffer.from(JSON.stringify({ type: "response.create", model: "synthetic", ...fields }));

test("#4804 session: a raw relay cannot authorize delta by returning a convertible body", async () => {
    const turns: Item[] = [];
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        assert.equal(Object.getOwnPropertySymbols(req).includes(WS_ANCHORED_REQ_PROP), false);
        res.response = completedTurn(`cp-${turns.length}`, [assistantOut("echo")]);
    }, false);
    try {
        s.session.onMessage(frame({ input: [userItem("first")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("second")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        const input = turns[1].input as Item[];
        assert.equal(input.length, 3);
        assert.deepEqual(input[0], userItem("first"));
        assert.deepEqual(input[2], userItem("second"));
        assert.deepEqual(s.sent.filter(e => e.error), []);
    } finally { s.shutdown(); }
});

test("#4804 session: eligible delta short-circuits to echo+tail with the anchor stamp", async () => {
    const turns: Array<{ body: Item; anchored: boolean }> = [];
    const s = makeSession(async (req, res) => {
        turns.push({ body: await readBody(req), anchored: Object.getOwnPropertySymbols(req).includes(WS_ANCHORED_REQ_PROP) });
        res.response = completedTurn(turns.length === 1 ? "cp-1" : "cp-2", turns.length === 1 ? [assistantOut("ok-one")] : []);
    });
    try {
        s.session.onMessage(frame({ input: [userItem("first-turn-text")] }), false);
        await tick();
        assert.equal(turns.length, 1, "seed turn reaches dispatch");
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("delta-tail")] }), false);
        await tick();
        assert.equal(turns.length, 2, "delta turn reaches dispatch");
        const { body, anchored } = turns[1];
        const input = body.input as Item[];
        const echoed = input[0];
        assert.equal(echoed?.type, "message", JSON.stringify(input));
        assert.equal(echoed?.role, "assistant");
        assert.deepEqual(echoed?.content, [{ type: "output_text", text: "ok-one" }], "echoed prev output rides first");
        assert.deepEqual(input[1], userItem("delta-tail"), "new tail follows the echo");
        assert.equal(anchored, true, "envelope must carry the non-enumerable anchor payload");
    } finally {
        s.shutdown();
    }
});

test("#4804 session: anchor fallback error becomes the client's standard 400 recovery", async () => {
    let calls = 0;
    const s = makeSession(async (_req, res) => {
        calls++;
        if (calls === 1) {
            res.response = completedTurn("cp-1", [assistantOut("ok-one")]);
            return;
        }
        if (calls === 2) throw new SnapshotAnchorFallbackError("anchor-mismatch");
        res.response = completedTurn("cp-3", []);
    });
    try {
        s.session.onMessage(frame({ input: [userItem("first-turn-text")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("delta-tail")] }), false);
        await tick();
        const refusals = s.sent.filter((e) => e.error);
        assert.equal(refusals.length, 1, JSON.stringify(s.sent));
        assert.equal((refusals[0]?.error as Item | undefined)?.code, "previous_response_not_found");
        assert.equal(refusals[0]?.status, 400);
        // Recovery: the chain is dropped, the client's full replay proceeds.
        s.session.onMessage(frame({ input: [userItem("first-turn-text"), userItem("full-replay")] }), false);
        await tick();
        assert.equal(calls, 3, "replay must reach dispatch");
        assert.equal(s.sent.filter((e) => e.error).length, 1, "replay must not be refused again");
    } finally {
        s.shutdown();
    }
});

test("#4804 session: rollout off takes the legacy full-reconstruction path", async () => {
    const prior = process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION;
    delete process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION;
    try {
        const turns: Array<{ body: Item; anchored: boolean }> = [];
        const s = makeSession(async (req, res) => {
            turns.push({ body: await readBody(req), anchored: Object.getOwnPropertySymbols(req).includes(WS_ANCHORED_REQ_PROP) });
            res.response = completedTurn(`cp-${turns.length}`, turns.length === 1 ? [assistantOut("ok-one")] : []);
        });
        try {
            s.session.onMessage(frame({ input: [userItem("first-turn-text")] }), false);
            await tick();
            s.session.onMessage(frame({ previous_response_id: `cp-1`, input: [userItem("delta-tail")] }), false);
            await tick();
            assert.equal(turns.length, 2);
            const { body, anchored } = turns[1];
            assert.equal(anchored, false, "no anchor stamp on the legacy path");
            assert.equal((body.input as Item[]).length, 3, "legacy expand(): prior input + prior output + new tail");
            assert.deepEqual((body.input as Item[])[2], userItem("delta-tail"));
        } finally {
            s.shutdown();
        }
    } finally {
        if (prior !== undefined) process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = prior;
    }
});

test("#4804 session: non-echoable output item takes the turn down the legacy path", async () => {
    const turns: Array<{ body: Item; anchored: boolean }> = [];
    const s = makeSession(async (req, res) => {
        turns.push({ body: await readBody(req), anchored: Object.getOwnPropertySymbols(req).includes(WS_ANCHORED_REQ_PROP) });
        res.response = completedTurn(`cp-${turns.length}`, turns.length === 1 ? [{ type: "mcp_approval_request", id: "apr_1", status: "completed" }] : []);
    });
    try {
        s.session.onMessage(frame({ input: [userItem("first-turn-text")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("delta-tail")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        const { body, anchored } = turns[1];
        assert.equal(anchored, false, "approval-request outputs cannot be echoed as input items");
        assert.equal((body.input as Item[]).length, 3, "legacy full reconstruction (in + out + tail)");
    } finally {
        s.shutdown();
    }
});

test("#4804 session: server tool output items stay on the anchored delta path", async () => {
    const echoableTypes = [
        "computer_call",
        "mcp_call",
        "web_search_call",
        "file_search_call",
        "code_interpreter_call",
        "image_generation_call",
    ];
    for (const type of echoableTypes) {
        const turns: Array<{ body: Item; anchored: boolean }> = [];
        const s = makeSession(async (req, res) => {
            turns.push({ body: await readBody(req), anchored: Object.getOwnPropertySymbols(req).includes(WS_ANCHORED_REQ_PROP) });
            res.response = completedTurn(`cp-${turns.length}`, turns.length === 1 ? [{ type, id: `${type}_1`, status: "completed" }] : []);
        });
        try {
            s.session.onMessage(frame({ input: [userItem("first-turn-text")] }), false);
            await tick();
            s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("delta-tail")] }), false);
            await tick();
            assert.equal(turns.length, 2, type);
            const { body, anchored } = turns[1]!;
            assert.equal(anchored, true, `${type} must stay eligible for anchored delta continuation`);
            const input = body.input as Item[];
            assert.equal(input.length, 2, type);
            assert.equal(input[0]?.type, type, `${type} output is echoed as the first input item`);
            assert.deepEqual(input[1], userItem("delta-tail"), type);
        } finally {
            s.shutdown();
        }
    }
});

test("#4804 session: multi-MCP refresh replaces only its server_label in place", async () => {
    const turns: Item[] = [];
    let assistant: Item | undefined;
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        if (turns.length === 1) {
            assistant = assistantOut("ok");
            res.response = completedTurn(`cp-${turns.length}`, [assistant]);
        } else {
            res.response = completedTurn(`cp-${turns.length}`, []);
        }
    });
    try {
        const seed = additionalTools("seed");
        const developer = developerItem("base prompt");
        const githubOld = mcpListTools("github", "gh_old");
        const slack = mcpListTools("slack", "sl_old");
        s.session.onMessage(frame({ input: [seed, developer, githubOld, slack, userItem("hello")] }), false);
        await tick();
        const githubNew = mcpListTools("github", "gh_new");
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [githubNew, userItem("next")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        assert.deepEqual((turns[1]!.input as Item[]), [
            seed,
            developer,
            githubNew,
            slack,
            assistant!,
            userItem("next"),
        ]);
    } finally {
        s.shutdown();
    }
});

test("#4804 session: warmup continuation does not duplicate head directives or developer prompt", async () => {
    const turns: Item[] = [];
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        res.response = completedTurn(`cp-${turns.length}`, []);
    });
    try {
        const tools = additionalTools("warm");
        const developer = developerItem("base prompt");
        s.session.onMessage(frame({ input: [tools, developer, userItem("warmup")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [tools, developer, userItem("hi")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        assert.deepEqual((turns[1]!.input as Item[]), [tools, developer, userItem("hi")]);
    } finally {
        s.shutdown();
    }
});

test("#4804 session: mid-turn developer notification stays after prior output", async () => {
    const turns: Item[] = [];
    let assistant: Item | undefined;
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        if (turns.length === 1) {
            assistant = assistantOut("ok");
            res.response = completedTurn(`cp-${turns.length}`, [assistant]);
        } else {
            res.response = completedTurn(`cp-${turns.length}`, []);
        }
    });
    try {
        const tools = additionalTools("tools");
        const developer = developerItem("base prompt");
        const notice = developerItem("permission notice");
        s.session.onMessage(frame({ input: [tools, developer, userItem("hello")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [notice, userItem("next")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        assert.deepEqual((turns[1]!.input as Item[]), [tools, developer, assistant!, notice, userItem("next")]);
    } finally {
        s.shutdown();
    }
});

test("#4804 session: explicit head refresh replaces leading developer and appends new MCP servers", async () => {
    const turns: Item[] = [];
    let assistant: Item | undefined;
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        if (turns.length === 1) {
            assistant = assistantOut("ok");
            res.response = completedTurn(`cp-${turns.length}`, [assistant]);
        } else {
            res.response = completedTurn(`cp-${turns.length}`, []);
        }
    });
    try {
        const toolsOld = additionalTools("old");
        const toolsNew = additionalTools("new");
        const developerOld = developerItem("old prompt");
        const developerNew = developerItem("new prompt");
        const github = mcpListTools("github", "gh_old");
        const slack = mcpListTools("slack", "sl_old");
        s.session.onMessage(frame({ input: [toolsOld, developerOld, github, userItem("hello")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [toolsNew, developerNew, slack, userItem("next")] }), false);
        await tick();
        assert.equal(turns.length, 2);
        assert.deepEqual((turns[1]!.input as Item[]), [
            toolsNew,
            developerNew,
            github,
            slack,
            assistant!,
            userItem("next"),
        ]);
    } finally {
        s.shutdown();
    }
});

test("#4804 session: developer/tools order and compaction refresh replace slots in place", async () => {
    const turns: Item[] = [];
    let assistant: Item | undefined;
    const s = makeSession(async (req, res) => {
        turns.push(await readBody(req));
        if (turns.length === 1) {
            assistant = assistantOut("ok");
            res.response = completedTurn(`cp-${turns.length}`, [assistant]);
        } else {
            res.response = completedTurn(`cp-${turns.length}`, []);
        }
    });
    try {
        const developerOld = developerItem("old prompt");
        const toolsOld = additionalTools("old");
        const compactionOld = { type: "compaction", id: "cmp_old", encrypted_content: "gAAAAABold_blob" };
        const developerNew = developerItem("new prompt");
        const toolsNew = additionalTools("new");
        const compactionNew = { type: "compaction", id: "cmp_new", encrypted_content: "gAAAAABnew_blob" };
        s.session.onMessage(frame({ input: [developerOld, toolsOld, userItem("hello"), compactionOld] }), false);
        await tick();
        s.session.onMessage(frame({
            previous_response_id: "cp-1",
            input: [developerNew, toolsNew, compactionNew, userItem("next")],
        }), false);
        await tick();
        assert.equal(turns.length, 2);
        assert.deepEqual((turns[1]!.input as Item[]), [
            developerNew,
            toolsNew,
            compactionNew,
            assistant!,
            userItem("next"),
        ]);
    } finally {
        s.shutdown();
    }
});

test("#4804 legacy expand: a mid-history compaction is replaced instead of duplicated", () => {
    const h = new ResponsesWsHistory();
    const oldCompaction = { type: "compaction", id: "cmp_old", encrypted_content: "gAAAAABold_blob" };
    const newCompaction = { type: "compaction", id: "cmp_new", encrypted_content: "gAAAAABnew_blob" };
    h.commit(
        { model: "m", input: [userItem("hello"), oldCompaction, assistantOut("mid")] },
        completedTurn("resp_legacy_compaction", [assistantOut("done")]),
    );
    const expanded = h.expand({
        type: "response.create",
        previous_response_id: "resp_legacy_compaction",
        input: [newCompaction, userItem("next")],
    });
    const compactions = (expanded.input as Item[]).filter((item) => item.type === "compaction" || item.type === "compaction_summary");
    assert.deepEqual(compactions, [newCompaction]);
});

test("#4804 session: checkpoint prefix and output are cloned before dispatch mutation", async () => {
    const turns: Item[] = [];
    const s = makeSession(async (req, res) => {
        const preParsed = (req as unknown as Record<symbol, { parsed?: Item }>)[WS_PRE_PARSED_BODY_PROP];
        const body = preParsed?.parsed ?? await readBody(req);
        turns.push(body);
        if (turns.length === 2) {
            const input = body.input as Item[];
            input[0]!.tools = [{ type: "function", name: "mutated" }];
            input[1]!.content = [{ type: "input_text", text: "mutated prompt" }];
        }
        res.response = completedTurn(`cp-${turns.length}`, [assistantOut(`ok-${turns.length}`)]);
    });
    try {
        const tools = additionalTools("original");
        const developer = developerItem("original prompt");
        s.session.onMessage(frame({ input: [tools, developer, userItem("hello")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-1", input: [userItem("second")] }), false);
        await tick();
        s.session.onMessage(frame({ previous_response_id: "cp-2", input: [userItem("third")] }), false);
        await tick();
        assert.equal(turns.length, 3);
        const third = turns[2]!.input as Item[];
        assert.deepEqual(third[0], tools, "dispatch mutation must not corrupt the stored prefix");
        assert.deepEqual(third[1], developer, "dispatch mutation must not corrupt the stored developer prompt");
    } finally {
        s.shutdown();
    }
});

test("#4804 history: oversized preservedPrefix drops checkpoint with a warning", () => {
    const logs: string[] = [];
    const h = new ResponsesWsHistory(64 * 1024 * 1024, (level, message) => logs.push(`${level}:${message}`));
    const huge = { type: "additional_tools", tools: [], padding: "x".repeat(4 * 1024 * 1024 + 1024) };
    h.commit({ model: "m", input: [huge, userItem("hi")] }, completedTurn("resp_big", [assistantOut("ok")]), { tailSig: "sig", anchorOnly: true });
    assert.equal(h.current(), undefined);
    assert.match(logs.at(-1) ?? "", /^warn:ws checkpoint dropped responseId=resp_big reason=prefix_exceeds_budget anchorBytes=\d+ limitBytes=4194304$/);
});

test("#4804 history: anchorOnly checkpoint without tailSig logs missing_tail_sig", () => {
    const logs: string[] = [];
    const h = new ResponsesWsHistory(1024, (level, message) => logs.push(`${level}:${message}`));
    h.commit({ model: "m", input: [userItem("x".repeat(2048))] }, completedTurn("resp_missing", [assistantOut("ok")]));
    assert.equal(h.current(), undefined);
    assert.match(logs.at(-1) ?? "", /^warn:ws checkpoint dropped responseId=resp_missing reason=missing_tail_sig anchorBytes=\d+ limitBytes=1024$/);
});

test("#4804 history: expand() deduplicates warmup head directives and developer prompt", () => {
    const h = new ResponsesWsHistory();
    const tools = additionalTools("warm");
    const developer = developerItem("base prompt");
    h.commit({ model: "m", generate: false, input: [tools, developer] }, completedTurn("resp_warm", []));
    const expanded = h.expand({
        type: "response.create",
        previous_response_id: "resp_warm",
        input: [tools, developer, userItem("hi")],
    });
    assert.deepEqual(expanded.input, [tools, developer, userItem("hi")]);
    assert.equal(expanded.generate, undefined);
});

// The parity argument rests on converter determinism: the checkpoint's tailSig
// and the stored row's sig must derive from the same bytes identically.
test("#4804 tailSig: converting the same body twice yields identical last-core sigs", () => {
    const body: Item = { model: "m", stream: true, input: [userItem("probe-body-text")] };
    const convert = (): string => {
        const { msgs } = responsesToCoreWithToolImages(body as never);
        assert.ok(msgs[msgs.length - 1], "body must convert to at least one core message");
        return wsTailSignature(msgs[msgs.length - 1]);
    };
    assert.equal(convert(), convert());
});
