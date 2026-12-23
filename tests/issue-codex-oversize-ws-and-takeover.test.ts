import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession, peekSession, resetSessionCompression } from "../src/session.ts";
import { evaluateSelfHealRound, nudgeSuppressed } from "../src/session-self-heal.ts";
import { emergencyNudgeArmed } from "../src/server/budget.ts";
import { carriesNewCodexLocalCompactionSummary, CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX } from "../src/codex-compact.ts";
import { estimateJsonBytes, ResponsesWsHistory } from "../src/responses-ws.ts";
import { parseJsonBuffer, serializeJsonToBuffer, serializeBodySafe } from "../src/large-json.ts";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import type { ProxyOptions } from "../src/config.ts";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-oversize-takeover-"));
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;

test("estimateJsonBytes approximates UTF-8 JSON size without stringifying", () => {
    const obj = {
        type: "response.create",
        model: "gpt-5.2",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "你好世界".repeat(1000) }] },
        ],
    };
    const exact = Buffer.byteLength(JSON.stringify(obj), "utf8");
    const est = estimateJsonBytes(obj);
    assert.ok(est >= exact * 0.9 && est <= exact * 1.15, `expected estimate ${est} near exact ${exact}`);
});

test("ResponsesWsHistory refuses to retain oversize checkpoints past BILI_WS_CHECKPOINT_BYTES", () => {
    const prevEnv = process.env.BILI_WS_CHECKPOINT_BYTES;
    process.env.BILI_WS_CHECKPOINT_BYTES = String(64 * 1024); // 64 KiB cap for test
    try {
        const hist = new ResponsesWsHistory(10 * 1024 * 1024);
        assert.equal(hist.maxCheckpointBytes(), 64 * 1024);
        const bigReq = {
            model: "gpt-5.2",
            input: [{ type: "message", role: "user", content: "X".repeat(80 * 1024) }],
        };
        hist.commit(bigReq, { id: "resp_big", status: "completed", output: [] });
        assert.equal(hist.current(), undefined, "oversize request must not be pinned in WS checkpoint");

        const smallReq = {
            model: "gpt-5.2",
            input: [{ type: "message", role: "user", content: "hello" }],
        };
        hist.commit(smallReq, { id: "resp_small", status: "completed", output: [] });
        assert.equal(hist.current()?.id, "resp_small", "normal request must still checkpoint");
    } finally {
        if (prevEnv === undefined) delete process.env.BILI_WS_CHECKPOINT_BYTES;
        else process.env.BILI_WS_CHECKPOINT_BYTES = prevEnv;
    }
});

test("resetSessionCompression clears selfHeal, emergencyNudgeGate, compressLoopStreak, and foldEpochConfirmPending", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const s = getSession(`takeover-reset-${randomUUID()}`);
    for (let i = 0; i < 5; i++) {
        evaluateSelfHealRound(s, {
            nudgeActive: true,
            pluginHeaderPresent: false,
            biliToolsDeclared: true,
            biliToolUses: 0,
            degradeAvailable: false,
        }, () => {});
    }
    assert.equal(nudgeSuppressed(s), true, "precondition: selfHeal latched");
    const fakeEmergencyNudge = {
        shouldNudge: false,
        usageRatio: 0.72,
        pendingT1: 30_000,
        pendingT2: 0,
        pendingT3: 0,
        compressibleRanges: [{ startRef: "m00001", endRef: "m00010", chars: 40_000, tokens: 10_000, tier: 1 }],
        reason: "test",
    } as never;
    assert.equal(emergencyNudgeArmed(s, fakeEmergencyNudge, 5_000, 180_000, 50_000, 0.75), true);
    assert.equal(emergencyNudgeArmed(s, fakeEmergencyNudge, 5_000, 180_000, 50_000, 0.75), false);
    s.metadata.compressLoopStreak = 5;
    s.metadata.foldEpochConfirmPending = true;

    resetSessionCompression(s);

    assert.equal(nudgeSuppressed(s), false, "selfHeal must be cleared on compaction rebase");
    assert.equal(emergencyNudgeArmed(s, fakeEmergencyNudge, 5_000, 145_000, 50_000, 0.75), true, "emergencyNudgeGate must re-arm after compaction rebase");
    assert.equal(s.metadata.compressLoopStreak, undefined);
    assert.equal(s.metadata.foldEpochConfirmPending, undefined);
});

test("carriesNewCodexLocalCompactionSummary detects new compaction summaries once and avoids re-triggering", () => {
    const summaryMsg = {
        id: "msg_compact_1",
        text: `${CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX}\nHere is the summary of previous work.`,
    };
    assert.equal(carriesNewCodexLocalCompactionSummary([summaryMsg], new Set(["msg_old_1"])), true);
    assert.equal(carriesNewCodexLocalCompactionSummary([summaryMsg], new Set(["msg_compact_1"])), false);
});

test("oversize image-heavy Codex WS session caps pluginMessages media residency and cleans up cleanly", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = http.createServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (peer) => {
        peer.on("message", () => {
            peer.send(JSON.stringify({ type: "response.created", response: { id: "resp_img_1", status: "in_progress", output: [] } }));
            peer.send(JSON.stringify({
                type: "response.completed",
                response: {
                    id: "resp_img_1",
                    status: "completed",
                    output: [{ type: "message", id: "msg_img_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Acknowledged." }] }],
                    usage: { input_tokens: 1000, output_tokens: 5, total_tokens: 1005 },
                },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts: ProxyOptions = {
        host: "127.0.0.1",
        port: 0,
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        logFile: path.join(testHome, "bili-ws-media.log"),
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pPort = (proxy.address() as { port: number }).port;
    const sid = `codex-img-cap-${randomUUID()}`;

    try {
        const ws = new WebSocket(`ws://127.0.0.1:${pPort}/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`, {
            headers: {
                "session-id": sid,
                "thread-id": sid,
                "openai-beta": "responses_websockets=2026-02-06",
                "user-agent": "codex_exec/0.147.0",
            },
        });
        await once(ws, "open");
        // ~10 MiB of base64 image payloads (> 8 MiB PLUGIN_MESSAGES_MEDIA_CAP_BYTES)
        const imgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk" + "A".repeat(256 * 1024);
        const input = Array.from({ length: 80 }, (_, i) => ({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: i % 2 === 0
                ? [{ type: "input_text", text: `turn-${i}` }, { type: "input_image", image_url: `data:image/png;base64,${imgB64}` }]
                : [{ type: "output_text", text: `ack-${i}` }],
        }));
        const done = new Promise<void>((resolve, reject) => {
            ws.on("message", (d) => {
                const msg = JSON.parse(d.toString());
                if (msg.type === "response.completed") resolve();
                else if (msg.type === "error") reject(new Error(JSON.stringify(msg)));
            });
            ws.once("close", (code) => reject(new Error(`closed ${code}`)));
        });
        ws.send(JSON.stringify({
            type: "response.create",
            model: "gpt-5.2",
            instructions: "You are Codex",
            store: false,
            stream: true,
            input,
        }));
        await done;
        ws.close();
        await new Promise((r) => setTimeout(r, 100));

        const s = peekSession(sid);
        assert.ok(s?.transient?.pluginMessages, "pluginMessages should still be recorded");
        const pmBytes = Buffer.byteLength(JSON.stringify(s!.transient!.pluginMessages), "utf8");
        assert.ok(pmBytes < 1024 * 1024, `expected pluginMessages < 1 MiB after stripping oversize media, got ${pmBytes} bytes`);
        assert.ok(s!.transient!.pluginMessages!.original.length >= 80, "logical message entries must be preserved");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("un-intercepted codex compaction_trigger on 0-block session schedules native compaction rebase", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_compact_up",
                object: "response",
                status: "completed",
                output: [{ type: "compaction", id: "cmp_real", encrypted_content: "opaque-real-blob" }],
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts: ProxyOptions = {
        host: "127.0.0.1",
        port: 0,
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        logFile: path.join(testHome, "bili-compact-trigger.log"),
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pPort = (proxy.address() as { port: number }).port;
    const sid = `codex-compact-0block-${randomUUID()}`;

    try {
        const resp = await fetch(`http://127.0.0.1:${pPort}/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "session-id": sid,
                "thread-id": sid,
                "user-agent": "codex_exec/0.147.0",
            },
            body: JSON.stringify({
                model: "gpt-5.2",
                stream: false,
                input: [
                    { type: "message", role: "user", content: [{ type: "input_text", text: "work done" }] },
                    { type: "compaction_trigger" },
                ],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();

        const s = peekSession(sid);
        assert.ok(s, "session should exist");
        const boundary = s!.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined;
        assert.equal(boundary?.pendingRebase, true, "un-intercepted compaction_trigger must schedule pendingRebase for post-compaction takeover");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("parseJsonBuffer & serializeJsonToBuffer handle edge-case JSON (escapes, CJK, nested arrays/objects, invalid syntax) via chunked path", () => {
    const sample = {
        type: "response.create",
        model: "gpt-6.3-astra",
        instructions: "Line1\nLine2\t\"quoted\" \\backslash\\ 中文🚀",
        flags: [true, false, null, -42.5, 0, 1e10, {}, []],
        nested: { a: { b: [{ c: "brace } inside string [ and ] and \"" }] } },
        input: Array.from({ length: 20 }, (_, i) => ({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: [{ type: "input_text", text: `msg-${i}-中文-"quote"-\\slash\\` }],
        })),
    };
    const buf = serializeJsonToBuffer(sample, 10); // force chunked serializer
    const parsed = parseJsonBuffer(buf, 10); // force chunked parser
    assert.deepEqual(parsed, sample);
    assert.equal(typeof serializeBodySafe(sample), "string");
    assert.throws(() => parseJsonBuffer(Buffer.from('{"unterminated": "abc'), 1), SyntaxError);
    assert.throws(() => parseJsonBuffer(Buffer.from('{"a": 1} trailing'), 1), SyntaxError);
});

test("real >512 MiB (>0x1fffffe8 bytes) Codex WS and HTTP payloads succeed end-to-end without V8 string-length crash", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = http.createServer((req, res) => {
        const cs: Buffer[] = [];
        req.on("data", (c) => cs.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_http_560",
                object: "response",
                status: "completed",
                output: [{ type: "message", id: "msg_h560", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }],
                usage: { input_tokens: 15000, output_tokens: 10, total_tokens: 15010 },
            }));
        });
    });
    const wss = new WebSocketServer({ server: upstream });
    let upstreamWsBytes = 0;
    wss.on("connection", (peer) => {
        peer.on("message", (raw) => {
            upstreamWsBytes = Buffer.byteLength(raw.toString());
            peer.send(JSON.stringify({ type: "response.created", response: { id: "resp_560", status: "in_progress", output: [] } }));
            peer.send(JSON.stringify({
                type: "response.completed",
                response: {
                    id: "resp_560",
                    status: "completed",
                    output: [{ type: "message", id: "msg_560", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }],
                    usage: { input_tokens: 15000, output_tokens: 10, total_tokens: 15010 },
                },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts: ProxyOptions = {
        host: "127.0.0.1",
        port: 0,
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        logFile: path.join(testHome, "bili-563mb.log"),
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pPort = (proxy.address() as { port: number }).port;
    const sid = `codex-563mb-${randomUUID()}`;

    try {
        const onePayload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk" + "A".repeat(256 * 1024);
        const itemCount = 4500;
        const inputObjs: unknown[] = [];
        const chunks: Buffer[] = [Buffer.from('{"type":"response.create","model":"gpt-5.2","instructions":"You are Codex","store":false,"stream":true,"input":[', "utf8")];
        for (let i = 0; i < itemCount; i++) {
            const item = {
                type: "message",
                role: i % 2 === 0 ? "user" : "assistant",
                content: i % 2 === 0
                    ? [{ type: "input_text", text: `turn-${i}-中文` }, { type: "input_image", image_url: `data:image/png;base64,${onePayload}` }]
                    : [{ type: "output_text", text: `ack-${i}` }],
            };
            inputObjs.push(item);
            if (i > 0) chunks.push(Buffer.from(","));
            chunks.push(Buffer.from(JSON.stringify(item), "utf8"));
        }
        chunks.push(Buffer.from("]}", "utf8"));
        const giantWsBuf = Buffer.concat(chunks);
        chunks.length = 0;
        assert.ok(giantWsBuf.length > 0x1fffffe8, "payload must exceed V8 0x1fffffe8 string limit");
        assert.throws(() => giantWsBuf.toString("utf8"), /0x1fffffe8|Invalid string length/);

        const proj = responsesToCoreWithToolImages({ model: "gpt-5.2", input: inputObjs } as never);
        inputObjs.length = 0;
        const s = getSession(sid);
        const coveredIds = proj.msgs.slice(0, proj.msgs.length - 6).map((m) => m.id);
        s.state.blocks.push({
            blockId: "b1",
            tier: 1,
            summary: "Folded 4490 historical messages + screenshots.",
            topic: "long-history",
            coveredMessageIds: coveredIds,
            directMessageIds: coveredIds,
            directBlockIds: [],
            effectiveMessageIds: coveredIds,
            childBlockIds: [],
            originalTokens: 500_000,
            summaryTokens: 20,
            createdAt: Date.now(),
            active: true,
        } as never);
        s.state.nextBlockId = 2;

        // 1. WebSocket lane > 0x1fffffe8
        const ws = new WebSocket(`ws://127.0.0.1:${pPort}/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`, {
            headers: {
                "session-id": sid,
                "thread-id": sid,
                "openai-beta": "responses_websockets=2026-02-06",
                "user-agent": "codex_exec/0.147.0",
            },
            maxPayload: 1024 * 1024 * 1024,
        });
        await once(ws, "open");
        const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
            ws.on("message", (d) => {
                const m = JSON.parse(d.toString()) as Record<string, unknown>;
                if (m.type === "response.completed") resolve(m);
                else if (m.type === "error") reject(new Error(JSON.stringify(m)));
            });
            ws.once("close", (code) => reject(new Error(`closed ${code}`)));
        });
        ws.send(giantWsBuf, { binary: false });
        const wsRes = await reply;
        assert.equal((wsRes.response as { status?: string }).status, "completed");
        assert.ok(upstreamWsBytes > 0 && upstreamWsBytes < 2 * 1024 * 1024);
        ws.close();

        // 2. HTTP lane > 0x1fffffe8
        const httpBody = Buffer.concat([
            Buffer.from('{"model":"gpt-5.2","instructions":"You are Codex","store":false,"stream":false,'),
            giantWsBuf.subarray(giantWsBuf.indexOf('"input":[')),
        ]);
        assert.ok(httpBody.length > 0x1fffffe8);
        const httpStatus = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                hostname: "127.0.0.1",
                port: pPort,
                path: `/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`,
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "content-length": String(httpBody.length),
                    "session-id": sid,
                    "thread-id": sid,
                    "user-agent": "codex_exec/0.147.0",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(httpBody);
        });
        assert.equal(httpStatus, 200);
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});
