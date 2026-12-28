// #4804 root fix, end-to-end: a Codex Responses WS client that continues with
// previous_response_id must NOT force bili to reconstruct the full history —
// the delta rides the unified transcript (server-rendered prefix + echoed
// previous output + new tail) and the upstream row proves the conversation
// stayed complete. The real client shape is the ~37 KiB delta frame captured
// in the #4804 thread; the legacy full-replay path stays the lossless
// fallback (unknown checkpoint id → 400 → client resends everything).
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig, DEFAULT_ABSORB_CONFIG } from "acp-kernel";
import { _setInvariantJudgeForTest, _setInvariantJudgeFaultForTest, judgeInboundOutbound, type JudgeVerdict } from "../src/invariant-judge.ts";
import type { ResponseInputItem } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { queuePluginRegister } from "../src/plugin.ts";
import { patchResponsesInputWithToolImages, responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import type { ProxyOptions } from "../src/config.ts";
import { validateCodexResponsesWsCreate } from "./wire-contract-fakes.ts";

type Item = Record<string, unknown>;

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-4804-delta-home-"));
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;
// Delta continuation needs unified reads (#4804); flush immediately so the
// transcript probe can settle without sleeping on the debounce.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_PERSIST_DEBOUNCE_MS = "0";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = path.join(testHome, "no-such-bili-config.json");
process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = "1";

const user = (text: string): Item => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

async function fixture(repeatTool = false, media = false, onRequest?: (sid: string) => void) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-4804-delta-"));
    _setStoreForTest(new SessionStore({ enabled: true, debounceMs: 0 }));
    setRegistryForTest({});
    const rows: Array<{ request: Item; headers: http.IncomingHttpHeaders }> = [];
    let serial = 0;
    const upstream = http.createServer((req, res) => { res.writeHead(404).end(); });
    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (peer, req) => { peer.on("error", e => console.error("[FAKE-UPSTREAM-PEER-ERR]", e.message)); peer.on("message", raw => {
        const request = JSON.parse(raw.toString()) as Item;
        onRequest?.(sid);
        const violations = validateCodexResponsesWsCreate(request);
        if (violations.length) { peer.send(JSON.stringify({ type: "error", status: 400, error: { code: "invalid_request", message: violations.join("; ") } })); return; }
        rows.push({ request, headers: req.headers });
        const id = `resp_delta_${++serial}`;
        const send = (type: string, fields: Item): void => peer.send(JSON.stringify({ type, ...fields }));
        if (Array.isArray(request.input) && request.input.length === 0) {
            send("response.created", { response: { id, status: "in_progress", output: [] } });
            send("response.completed", { response: { id, status: "completed", output: [], usage: { input_tokens: 0, output_tokens: 1, total_tokens: 1 } } });
            return;
        }
        if (repeatTool) {
            // Alternate conforming item ids and a provider emitting just call_id.
            const item = { type: "function_call", ...(serial % 2 ? { id: `fc_${id}` } : {}), call_id: `call_${serial}`, name: "read", arguments: "{}", status: "completed" };
            send("response.created", { response: { id, status: "in_progress", output: [] } });
            send("response.output_item.done", { output_index: 0, item });
            send("response.completed", { response: { id, status: "completed", output: [item], usage: { input_tokens: 500, output_tokens: 10, total_tokens: 510 } } });
            return;
        }
        const item: Item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `ok-${serial}` }] };
        send("response.created", { response: { id, status: "in_progress", output: [] } });
        send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
        send("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: `ok-${serial}` });
        send("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: `ok-${serial}` });
        send("response.output_item.done", { output_index: 0, item });
        send("response.completed", { response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 500, output_tokens: 10, total_tokens: 510 } } });
    }); });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const config = defaultConfig(200000);
    config.preserveRecentTokens = 0;
    const opts: ProxyOptions = { host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1", routes: {}, modelContextLimit: 200000, kernelConfig: config, compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: true, logFile: path.join(tmp, "bili.log"), debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } };
    if (media) opts.compress.absorb = config.absorb = { ...DEFAULT_ABSORB_CONFIG, enabled: true, mediaOnly: true };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const sid = `codex-thread-${randomUUID()}`;
    const openPeer = async () => {
        const client = new WebSocket(`${proxyOrigin.replace(/^http/, "ws")}/bili/${upstreamOrigin}/v1/responses`, { headers: { authorization: "Bearer fake-credential", "session-id": sid, "thread-id": sid, "openai-beta": "responses_websockets=2026-02-06", "user-agent": "codex_exec/0.147.0 (Ubuntu 24.4.0; x86_64) gnome-terminal (codex_exec; 0.147.0)", originator: "codex_exec" } });
        await once(client, "open");
        return client;
    };
    const frame = (input: Item[], extra: Item = {}): string => JSON.stringify({ type: "response.create", model: "gpt-5.2", instructions: "You are Codex", store: false, stream: true, include: ["reasoning.encrypted_content"], prompt_cache_key: sid, reasoning: { effort: "medium", summary: "auto" }, text: { verbosity: "low" }, tools: [], input, client_metadata: { session_id: sid, thread_id: sid }, ...extra });
    async function exchange(payload: string, client: WebSocket): Promise<Item[]> {
        client.send(payload);
        return new Promise((resolve, reject) => {
            const events: Item[] = [];
            const cleanup = (): void => { clearTimeout(timer); client.off("message", onMessage); client.off("close", onClose); };
            const timer = setTimeout(() => { cleanup(); reject(new Error("WS turn timed out")); }, 10000);
            const onClose = (): void => { cleanup(); reject(new Error("WS client closed")); };
            const onMessage = (raw: WebSocket.RawData): void => {
                const event = JSON.parse(raw.toString()) as Item;
                events.push(event);
                if (["response.completed", "response.failed", "response.incomplete", "error"].includes(String(event.type))) {
                    cleanup();
                    resolve(events);
                }
            };
            client.on("message", onMessage);
            client.once("close", onClose);
        });
    }
    // Codex opens every connection with a prewarm probe first (#3073 ordering).
    const probe = (client: WebSocket = peer): Promise<Item[]> => exchange(frame([], { generate: false }), client);
    const turn = (input: Item[], client: WebSocket = peer): Promise<Item[]> => exchange(frame(input), client);
    const continueTurn = (previousResponseId: string, input: Item[], client: WebSocket = peer): Promise<Item[]> => exchange(frame(input, { previous_response_id: previousResponseId }), client);
    const peer = await openPeer();
    const send = (input: Item[], extra: Item) => exchange(frame(input, extra), peer);
    peer.on("error", e => console.error("[TEST-CLIENT-ERR]", e.message));
    return { rows, sid, proxy, peer, turn, probe, frame, continueTurn, send, openPeer, close: async () => {
        peer.terminate();
        for (const client of wss.clients) client.terminate();
        await Promise.all([new Promise<void>(resolve => proxy.close(() => resolve())), new Promise<void>(resolve => upstream.close(() => resolve()))]);
        wss.close();
    } };
}

const completed = (events: Item[]): Item => {
    const event = events.find(e => e.type === "response.completed");
    assert.ok(event, JSON.stringify(events));
    return event.response as Item;
};

// The pipeline prepends its injected prompt head and may reshape item
// contents (string vs part arrays), so exact-array assertions are brittle.
// Pin the CONVERSATION MARKERS instead: present and in conversation order in
// the serialized outbound row — the property the delta lane must preserve.
function orderedIn(request: Item, ...needles: string[]): boolean {
    const s = JSON.stringify(request);
    let from = 0;
    for (const needle of needles) {
        const idx = s.indexOf(needle, from);
        if (idx < 0) return false;
        from = idx + needle.length;
    }
    return true;
}

test("#4804: a small previous_response_id continuation keeps the full conversation without resending it", { timeout: 30000 }, async () => {
    const f = await fixture();
    try {
        await f.probe();
        const first = completed(await f.turn([user("m1-first-turn-marker")]));
        assert.equal(first.status, "completed");
        const firstId = String(first.id);
        // Wait for the unified transcript to hold turn 1's request rows (the
        // delta lane probes it before rendering the prefix).
        const deadline = Date.now() + 5000;
        for (;;) {
            if ((getStore().unifiedTailSeqs(f.sid)?.length ?? 0) > 0) break;
            if (Date.now() >= deadline) throw new Error("unified transcript never settled for the delta probe");
            await new Promise(r => setTimeout(r, 20));
        }
        // The client sends ONLY the new tail plus the checkpoint id — this is
        // the ~37 KiB delta shape captured from the real codex client.
        completed(await f.continueTurn(firstId, [user("m2-delta-tail-marker")]));
        assert.equal(f.rows.length, 3);
        // Legacy control: turn 1 went upstream without the delta tail.
        assert.ok(orderedIn(f.rows[1]!, "m1-first-turn-marker"));
        assert.ok(!JSON.stringify(f.rows[1]!.request).includes("m2-delta-tail-marker"));
        // Root fix: the upstream row for the delta turn carries the
        // server-rendered prefix (turn 1's input), the echoed previous output
        // (ok-2: the probe consumed serial 1), and the new tail — in order —
        // although the client resent none of it.
        assert.ok(orderedIn(f.rows[2]!, "m1-first-turn-marker", "ok-2", "m2-delta-tail-marker"));
        const session = peekSession(f.sid);
        assert.ok(session);
        assert.equal(session.stats.requests, 2);
    } finally { await f.close(); }
});

test("#4804: a delta after resident media spill preserves the exact SQLite image and tail", { timeout: 30000 }, async t => {
    const env = process.env;
    process.env = { ...env, BILI_STORAGE_JSON_WRITER: "off", BILI_ROLLOUT_EGRESS_PLANE: "0" };
    t.after(() => { process.env = env; });
    // Simulate a second active reader so idle folding cannot erase the
    // distinction between a stripped raw tail and a folded snapshot.
    let held: ReturnType<typeof peekSession>;
    const f = await fixture(false, false, sid => {
        const s = peekSession(sid);
        if (s?.lastMessagesMediaSpilled && !held) {
            s.inFlight++;
            held = s;
        }
    });
    const data = Buffer.alloc(12000, 73).toString("base64");
    const image = { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + data }] };
    try {
        await f.probe();
        let response = completed(await f.turn([image, user("anchor")]));
        const session = peekSession(f.sid)!;
        assert.equal(session.lastMessagesMediaSpilled, true);
        const rows = () => getStore().unifiedTailViewRows(f.sid)!;
        const before = rows();
        assert.ok(before.some(r => r.content.includes(data)), "image must hydrate from SQLite");
        for (let n = 1; n <= 2; n++) {
            response = completed(await f.continueTurn(String(response.id), [user("append-" + n)]));
            assert.equal(session.metadata.wsDeltaTurns, n);
            const after = rows();
            assert.equal(after.length, before.length + n * 2);
            assert.ok(after.some(r => r.content.includes(data)), "delta must retain the stored media bytes");
            assert.deepEqual(after.slice(0, before.length).map(r => r.content), before.map(r => r.content));
        }
    } finally {
        if (held) held.inFlight--;
        await f.close();
    }
});

function sameCallResults(image: string, type = "function_call_output"): ResponseInputItem {
    return { type, call_id: "reused", output: [
        { type: "input_text", text: "ok" },
        { type: "input_image", image_url: "data:image/png;base64," + image },
    ] } as ResponseInputItem;
}

test("#4804: projected tool images are owned by the result occurrence, including an unbound prefix", () => {
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
        const a = sameCallResults("YQ==", type);
        const b = sameCallResults("Yg==", type);
        const plain = { type, call_id: "reused", output: "ok" } as ResponseInputItem;
        const prefix = responsesToCoreWithToolImages({ input: [a, plain, b] });
        const tail = responsesToCoreWithToolImages({ input: [sameCallResults("Yw==", type)] });
        const msgs = [...prefix.msgs, ...tail.msgs];
        assert.deepEqual(patchResponsesInputWithToolImages(tail, msgs), [a, plain, b, sameCallResults("Yw==", type)]);
        const tagged = msgs.map((m, i) => i === 0 ? { ...m, text: "tagged" } : m);
        const changed = sameCallResults("YQ==", type);
        (changed.output as Array<{ text: string }>)[0]!.text = "tagged";
        assert.deepEqual(patchResponsesInputWithToolImages(tail, tagged), [changed, plain, b, sameCallResults("Yw==", type)]);
    }
});

test("judge distinguishes equal text with swapped tool images", () => {
    const convert = (s: string) => responsesToCoreWithToolImages({ input: [sameCallResults(s)] }).msgs;
    const opt = { renderTailStart: 0 };
    const before = convert("YQ==");
    const after = convert("Yg==");
    assert.equal(judgeInboundOutbound(before, convert("YQ=="), opt).matched, 1);
    assert.equal(judgeInboundOutbound(before, after, opt).matched, 0);
});

test("a partial archive never excuses replacement of the surviving tool image", () => {
    const a = { type: "input_image", image_url: "data:image/png;base64,YQ==" };
    const b = { type: "input_image", image_url: "data:image/png;base64,Yg==" };
    const note = { type: "input_text", text: "[bili][archived-image] 历史图片已归档/archived (png 1KB)." };
    const result = (...parts: Array<typeof a | typeof note>) => responsesToCoreWithToolImages({
        input: [{ type: "custom_tool_call_output", call_id: "out", output: [{ type: "input_text", text: "caption" }, ...parts] }],
    }).msgs;
    const matches = (...parts: Array<typeof a | typeof note>) =>
        judgeInboundOutbound(result(a, b), result(...parts), { renderTailStart: 0 }).matched;
    assert.equal(matches(note, b), 1);
    assert.equal(matches(note, a), 0);
    assert.equal(matches(b, a), 0);
    assert.equal(matches(b), 0);
    assert.equal(matches(a, b, a), 0);
});

test("#4804: late output after an intervening assistant turn keeps the full replay id", { timeout: 30000 }, async () => {
    const f = await fixture();
    try {
        await f.probe();
        const initial = [user("begin"), { type: "function_call", call_id: "late", name: "read", arguments: "{}" }];
        const first = completed(await f.turn(initial));
        const output = { type: "function_call_output", call_id: "late", output: "ok" };
        completed(await f.continueTurn(String(first.id), [output]));
        const full = [...initial, ...first.output as Item[], output] as ResponseInputItem[];
        const expected = responsesToCoreWithToolImages({ input: full }).msgs;
        assert.equal(expected.at(-1)?.toolName, "read");
        assert.deepEqual(getStore().unifiedMessageIdRows(f.sid)?.map(r => r.msgId), expected.map(m => m.id));
        assert.equal(peekSession(f.sid)!.metadata.wsDeltaTurns, 1);
    } finally { await f.close(); }
});

test("#4804: repeated WS tool pairs keep separate refs and match full replay across deltas", { timeout: 30000 }, async () => {
    const f = await fixture(true);
    try {
        await f.probe();
        const history = [user("start")];
        let response = completed(await f.turn(history));
        let items = f.rows.at(-1)!.request.input as Item[];
        for (let n = 2; n <= 6; n++) {
            const result = { type: "function_call_output", call_id: `call_${n}`, output: "the same error" };
            const previous = response;
            history.push(...response.output as Item[], result);
            response = completed(await f.continueTurn(String(response.id), [result]));
            const rows = getStore().unifiedMessageIdRows(f.sid);
            const expected = responsesToCoreWithToolImages({ input: history as ResponseInputItem[] }).msgs.map(m => m.id);
            assert.deepEqual(rows?.map(r => r.msgId), expected);
            const session = peekSession(f.sid)!;
            const refs = expected.map(id => session.state.messageRefs.byRaw[id]);
            assert.ok(refs.every(Boolean));
            assert.equal(new Set(refs).size, refs.length);
            // The upstream can itself continue by id when all prefix bytes
            // match. Reconstruct only against the exact acknowledged turn.
            const request = f.rows.at(-1)!.request;
            if (request.previous_response_id !== undefined) {
                assert.equal(request.previous_response_id, previous.id);
                items = [...items, ...previous.output as Item[], ...request.input as Item[]];
            } else items = request.input as Item[];
            for (const type of ["function_call", "function_call_output"]) {
                assert.deepEqual(items.filter(i => i.type === type).map(i => i.call_id), Array.from({ length: n - 1 }, (_, j) => `call_${j + 2}`));
            }
        }
        assert.equal(peekSession(f.sid)!.metadata.wsDeltaTurns, 5);
    } finally { await f.close(); }
});

test("Responses history judge accounts for exact generated absorb instructions and strict tool order only", { timeout: 30000 }, async () => {
    const f = await fixture(false, true);
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, v => verdicts.push(v));
    const input = [
        user("start"),
        { type: "custom_tool_call", name: "view_image", call_id: "a", input: "image" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "still here" }] },
        { type: "custom_tool_call_output", call_id: "a", output: [
            { type: "input_text", text: "original tool output" },
            { type: "input_image", image_url: "data:image/png;base64,aGk=" },
        ] },
        user("continue"),
    ];
    try {
        await f.probe();
        for (const fault of ["none", "output", "prompt", "order"]) {
            verdicts.length = 0;
            _setInvariantJudgeFaultForTest(exit => {
                const i = exit.findIndex(m => m.toolCallId === "a" && m.contentType === "tool-result");
                if (fault === "output" || fault === "prompt") exit[i] = { ...exit[i], text: exit[i].text!.replace(fault === "prompt" ? "IMMEDIATE" : "original", "modified") };
                if (fault === "order") [exit[i - 2], exit[i - 1]] = [exit[i - 1], exit[i - 2]];
                return exit;
            });
            completed(await f.turn(input));
            const text = JSON.stringify(f.rows.at(-1)!.request.input);
            assert.match(text, /original tool output.*\[ACP absorb\].*IMMEDIATE/);
            assert.ok(text.indexOf("still here") < text.indexOf("custom_tool_call"));
            const v = verdicts.find(v => v.lane === "main");
            assert.ok(v);
            if (fault === "none") assert.deepEqual(v.violations, []);
            else assert.ok(v.violations.length > 0, fault);
        }
    } finally {
        _setInvariantJudgeFaultForTest(null);
        _setInvariantJudgeForTest(false);
        await f.close();
    }
});

for (const lane of ["registered", "warmup", "after-side"] as const) {
    test(`WS ${lane} continues from the complete checkpoint without a transcript shortcut`, { timeout: 30000 }, async () => {
        const f = await fixture();
        try {
            await f.probe();
            if (lane === "registered") queuePluginRegister(f.sid, "mcp", true);
            const initial = [user("never-lose-this-prefix")];
            const first = completed(await f.send(initial, lane === "after-side" ? { max_output_tokens: 24 } : {}));
            const second = completed(await f.send([user("after-the-prefix")], {
                previous_response_id: first.id,
                ...(lane === "warmup" ? { generate: false } : { max_output_tokens: 2048 }),
            }));
            assert.ok(orderedIn(f.rows.at(-1)!, "never-lose-this-prefix", "ok-2", "after-the-prefix"));
            if (lane === "registered") assert.equal(peekSession(f.sid)?.metadata.pluginAgent, "mcp");
            completed(await f.continueTurn(String(second.id), [user("still-here")]));
            assert.ok(orderedIn(f.rows.at(-1)!, "never-lose-this-prefix", "ok-2", "after-the-prefix", "still-here"));
        } finally { await f.close(); }
    });
}

for (const lane of ["late-registration", "side", "compact"] as const) {
    test(`WS delta switching to ${lane} cannot bypass prefix reconstruction`, { timeout: 30000 }, async () => {
        const f = await fixture();
        try {
            await f.probe();
            const original = [user("before-switch")];
            const first = completed(await f.turn(original));
            const rowsBefore = getStore().unifiedMessageIdRows(f.sid)?.map(r => r.msgId);
            assert.ok(rowsBefore?.length);
            if (lane === "late-registration") queuePluginRegister(f.sid, "mcp", true);
            const tail = lane === "compact" ? [{ type: "compaction_trigger" }] : [user("after-switch")];
            const fields = lane === "side" ? { max_output_tokens: 24 } : {};
            const before = f.rows.length;
            const refusal = await f.send(tail, { ...fields, previous_response_id: first.id });
            assert.equal(f.rows.length, before, "a raw relay must never see a local delta");
            assert.equal(refusal.at(-1)?.status, 400);
            assert.equal((refusal.at(-1)?.error as Item)?.code, "previous_response_not_found");
            assert.deepEqual(getStore().unifiedMessageIdRows(f.sid)?.map(r => r.msgId), rowsBefore);
            completed(await f.send([...original, ...first.output as Item[], ...tail], fields));
            assert.ok(orderedIn(f.rows.at(-1)!, "before-switch", "ok-2", lane === "compact" ? "compaction_trigger" : "after-switch"));
        } finally { await f.close(); }
    });
}

test("a 62-block Codex handoff survives repeated truncated replays and a cold session reload", { timeout: 30000 }, async t => {
    const env = process.env;
    process.env = { ...env, BILI_CODEX_COMPACT: "intercept" };
    t.after(() => { process.env = env; });
    const f = await fixture();
    try {
        await f.probe();
        const summaries = Array.from({ length: 62 }, (_, i) => "SUMMARY_" + String(i).padStart(2, "0") + "_END");
        const prefix = summaries.map((_, i) => user("original " + i + " " + "x".repeat(1024)));
        const first = completed(await f.turn(prefix));
        const session = peekSession(f.sid)!;
        const rows = getStore().unifiedMessageIdRows(f.sid)!;
        assert.equal(rows.length, summaries.length);
        for (const [i, summary] of summaries.entries()) {
            const covered = rows[i]!.msgId;
            session.state.blocks.push({
                blockId: "b" + (i + 1), runId: "r1", tier: 1, summary,
                active: true, generation: "young", createdAt: Date.now(), survivedCount: 0,
                directMessageIds: [covered], effectiveMessageIds: [covered], directBlockIds: [], compressedTokens: 200,
            });
        }
        session.state.nextBlockId = 63;
        const forged = completed(await f.continueTurn(String(first.id), [{ type: "compaction_trigger" }]));
        assert.match(String(forged.id), /^resp_bili/);
        assert.equal(f.rows.length, 2);
        const echoed = [...forged.output as Item[], user("KEPT_TAIL")];
        for (let i = 0; i < 4; i++) {
            if (i === 3) {
                await getStore().writeNow(peekSession(f.sid)!);
                _resetSessionsForTest();
                assert.equal(peekSession(f.sid), undefined);
            }
            echoed.push(user("TURN_" + i));
            const response = completed(await f.turn(echoed));
            const input = f.rows.at(-1)!.request.input as Item[];
            const wire = JSON.stringify(input);
            for (const summary of summaries) assert.equal(wire.split(summary).length, 2, summary + " in turn " + i);
            assert.ok(orderedIn(f.rows.at(-1)!.request, ...summaries, "KEPT_TAIL", "TURN_" + i));
            assert.ok(!wire.includes("fc_bili_"));
            echoed.push(...response.output as Item[]);
        }
    } finally { await f.close(); }
});

for (const anchorOnly of [false, true]) {
    test(`local compact cannot certify input absent from the transcript (anchorOnly=${anchorOnly})`, { timeout: 30000 }, async t => {
        const env = {
            BILI_CODEX_COMPACT: "intercept",
            BILI_WS_CHECKPOINT_BYTES: anchorOnly ? "4096" : "1048576",
            BILI_ROLLOUT_WS_DELTA_CONTINUATION: anchorOnly ? "0" : "1",
        };
        for (const [key, value] of Object.entries(env)) {
            const old = process.env[key];
            t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
            process.env[key] = value;
        }
        const f = await fixture();
        try {
            await f.probe();
            const base = [user("covered-" + "x".repeat(8192)), user("prior-question")];
            const first = completed(await f.turn(base));
            const session = peekSession(f.sid)!;
            const rows = getStore().unifiedMessageIdRows(f.sid)!;
            assert.equal(rows.length, 2);
            // A real covered row matters: an unanchored block disables the
            // transcript shortcut and masks the loss under test.
            const covered = rows[0]!.msgId;
            session.state.blocks.push({
                blockId: "b1", runId: "r1", tier: 1, summary: "earlier-summary",
                active: true, generation: "young", createdAt: Date.now(), survivedCount: 0,
                directMessageIds: [covered], effectiveMessageIds: [covered], directBlockIds: [], compressedTokens: 2000,
            });
            const tail = [user("new-during-compact"), { type: "compaction_trigger" }];
            const forged = completed(await f.continueTurn(String(first.id), tail));
            assert.match(String(forged.id), /^resp_bili/);
            assert.equal(f.rows.length, 2, "the compact was local");
            const next = [user("after-compact")];
            const events = await f.continueTurn(String(forged.id), next);
            if (anchorOnly) {
                assert.equal(events.at(-1)?.status, 400);
                assert.equal((events.at(-1)?.error as Item)?.code, "previous_response_not_found");
                assert.equal(f.rows.length, 2, "no partial request reached the provider");
                completed(await f.turn([...base, ...first.output as Item[], tail[0]!, ...forged.output as Item[], ...next]));
            } else {
                completed(events);
            }
            assert.equal(f.rows.length, 3);
            assert.ok(orderedIn(f.rows[2]!, "prior-question", "ok-2", "new-during-compact", "after-compact"));
            assert.ok(JSON.stringify(f.rows[2]!.request).includes("earlier-summary"));
            const items = f.rows[2]!.request.input as Item[];
            assert.ok(!items.some(item => item.type === "compaction_trigger"), "never replay a consumed trigger mid-history");
        } finally { await f.close(); }
    });
}

for (const anchorOnly of [false, true]) {
    for (const cause of ["same-tail", "write-rejected", "dual-write-rejected"]) {
        test(`WS checkpoint binds the whole committed transcript (${cause}, anchorOnly=${anchorOnly})`, { timeout: 30000 }, async t => {
            const env = process.env;
            process.env = { ...env, BILI_WS_CHECKPOINT_BYTES: anchorOnly ? "4096" : "1048576",
                BILI_ROLLOUT_WS_DELTA_CONTINUATION: anchorOnly ? "0" : "1",
                BILI_STORAGE_JSON_WRITER: cause === "dual-write-rejected" ? "on" : "off",
                BILI_ROLLOUT_EGRESS_PLANE: "0" };
            t.after(() => { process.env = env; });
            const f = await fixture();
            const red = [user("red-first-" + "x".repeat(8192)), user("common-tail")];
            const blue = [user("blue-first-" + "y".repeat(8192)), user("common-tail")];
            try {
                await f.probe();
                const first = completed(await f.turn(red));
                const store = getStore()!;
                let response = first;
                if (cause === "same-tail") {
                    const other = await f.openPeer();
                    try {
                        await f.probe(other);
                        completed(await f.turn(blue, other));
                    } finally { other.terminate(); }
                } else {
                    // A JSON envelope can land even though its SQLite projection did not.
                    const shadow = (store as unknown as { shadow: { record(): boolean } }).shadow;
                    const record = shadow.record;
                    let refused = 0;
                    shadow.record = () => { refused++; return false; };
                    try { response = completed(await f.turn(blue)); }
                    finally { shadow.record = record; }
                    assert.ok(refused > 0);
                }
                const before = f.rows.length;
                const next = [user("after-checkpoint")];
                const events = await f.continueTurn(String(response.id), next);
                if (anchorOnly) {
                    assert.equal(f.rows.length, before, "a stale anchor cannot dispatch");
                    assert.equal(events.at(-1)?.status, 400);
                    assert.equal((events.at(-1)?.error as Item)?.code, "previous_response_not_found");
                    completed(await f.turn([...(response === first ? red : blue), ...response.output as Item[], ...next]));
                } else {
                    completed(events);
                }
                assert.equal(f.rows.length, before + 1);
                const row = f.rows.at(-1)!;
                assert.ok(orderedIn(row, response === first ? "red-first" : "blue-first", "common-tail",
                    response === first ? "ok-2" : "ok-3", "after-checkpoint"));
                assert.ok(!JSON.stringify(row.request).includes(response === first ? "blue-first" : "red-first"));
            } finally { await f.close(); }
        });
    }
}

for (const resend of [false, true]) test(`WS full replay must preserve its prefix despite two common rows (client resend=${resend})`, { timeout: 30000 }, async t => {
    const env = process.env;
    process.env = { ...env, BILI_ROLLOUT_SNAPSHOT_RENDER: "1", BILI_ROLLOUT_EGRESS_PLANE: "0",
        BILI_ROLLOUT_WS_DELTA_CONTINUATION: "1", BILI_WS_CHECKPOINT_BYTES: "1048576" };
    t.after(() => { process.env = env; });
    const f = await fixture();
    try {
        await f.probe();
        const history = (color: string) => [user("older-covered"), user(color + "-first"), user("common-1"), user("common-2")];
        const first = completed(await f.turn(history("red")));
        if (resend) {
            const store = getStore()!;
            const original = store.unifiedMessageRows;
            store.unifiedMessageRows = () => { throw new Error("read failure"); };
            try {
                const reply = await f.continueTurn(String(first.id), [user("after-replay")]);
                assert.equal(reply.find(e => e.type === "error")?.status, 400);
            } finally { store.unifiedMessageRows = original; }
        }
        const other = await f.openPeer();
        try {
            await f.probe(other);
            completed(await f.turn(history("blue"), other));
        } finally { other.terminate(); }
        const session = peekSession(f.sid)!;
        const rows = getStore().unifiedMessageIdRows(f.sid)!;
        const covered = rows[0]!.msgId;
        session.state.blocks.push({
            blockId: "b1", runId: "r1", tier: 1, summary: "older-summary",
            active: true, generation: "young", createdAt: Date.now(), survivedCount: 0,
            directMessageIds: [covered], effectiveMessageIds: [covered], directBlockIds: [], compressedTokens: 2000,
        });
        if (resend) completed(await f.turn([...history("red"), ...first.output as Item[], user("after-replay")]));
        else completed(await f.continueTurn(String(first.id), [user("after-replay")]));
        const row = f.rows.at(-1)!;
        assert.ok(orderedIn(row, "red-first", "common-1", "common-2", "ok-2", "after-replay"));
        assert.ok(!JSON.stringify(row.request).includes("blue-first"));
    } finally { await f.close(); }
});

test("a read error while rebuilding a delta never sends a prefixless request or commits a checkpoint", { timeout: 30000 }, async () => {
    const f = await fixture();
    try {
        await f.probe();
        const id = String(completed(await f.turn([user("before-read-fault")])).id);
        const store = getStore()!;
        const before = f.rows.length;
        let reads = 0;
        const original = store.unifiedMessageRows;
        store.unifiedMessageRows = () => { reads++; throw new Error("injected transcript reader failure"); };
        let refused: Item[];
        try {
            refused = await f.continueTurn(id, [user("after-read-fault")]);
        } finally { store.unifiedMessageRows = original; }
        assert.ok(reads > 0);
        assert.equal(f.rows.length, before, "the partial conversation cannot reach the upstream");
        const error = refused.find(e => e.type === "error");
        assert.equal(error?.status, 400, JSON.stringify(refused));
        assert.equal((error.error as Item).code, "previous_response_not_found");
        const again = await f.continueTurn(id, [user("second attempt")]);
        assert.equal(again.find(e => e.type === "error")?.status, 400);
        assert.equal(f.rows.length, before, "the stale checkpoint is gone");
        completed(await f.turn([user("before-read-fault"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "restored-echo" }] }, user("after-read-fault")]));
        assert.ok(orderedIn(f.rows.at(-1)!, "before-read-fault", "restored-echo", "after-read-fault"));
    } finally { await f.close(); }
});

test("#4804: an unknown checkpoint id gets the standard 400 and the full replay recovers losslessly", { timeout: 30000 }, async () => {
    const f = await fixture();
    try {
        await f.probe();
        completed(await f.turn([user("m1-recovery-turn")]));
        const refused = await f.continueTurn("resp_never_existed", [user("m2-after-miss")]);
        const errorEvent = refused.find(e => e.type === "error");
        assert.ok(errorEvent, JSON.stringify(refused));
        assert.equal(errorEvent.status, 400);
        assert.equal((errorEvent.error as Item)?.code, "previous_response_not_found");
        // The client's standard recovery: resend the whole conversation.
        const recovered = completed(await f.turn([user("m1-recovery-turn"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "replayed-ok" }] }, user("m2-after-miss")]));
        assert.equal(recovered.status, "completed");
        assert.ok(orderedIn(f.rows[f.rows.length - 1]!, "m1-recovery-turn", "replayed-ok", "m2-after-miss"));
    } finally { await f.close(); }
});
