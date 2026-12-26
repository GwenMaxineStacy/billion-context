import http from "node:http";
import { once } from "node:events";
import { fork } from "node:child_process";
import { getHeapSpaceStatistics, writeHeapSnapshot } from "node:v8";
import { setImmediate as tick } from "node:timers/promises";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import assert from "node:assert/strict";
import { defaultConfig, assignRefs } from "acp-kernel";
// Run after building the kernel. This opt-in probe owns only 127.0.0.1:18787,
// a mock upstream and a new directory under .soak-env. No model calls.
// node --expose-gc --import tsx benchmarks/folded-ingress-memory.mjs
// Pass MiB counts to shorten the sequence, e.g. 6 320 544 768.
const childMode = process.argv[2] === "--client" && process.connected;
const args = process.argv.slice(childMode ? 3 : 2);
const specs = args.length ? args.map(Number) : [6, 320, 544, 768, 1120];
assert.ok(
    specs.every((n) => Number.isInteger(n) && n >= 4 && n <= 1500),
    "provide sizes between 4 and 1500 MiB",
);
assert.equal(typeof global.gc, "function", "run with --expose-gc");
const MiB = 1048576,
    sid = "codex-folded-ingress-local";
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
if (!childMode) {
    const base = resolve(root, ".soak-env");
    mkdirSync(base, { recursive: true });
    assert.equal(realpathSync(base), base, "refusing redirected .soak-env");
    const run = mkdtempSync(resolve(base, "folded-ingress-"));
    const parent = relative(base, run);
    assert.ok(!isAbsolute(parent) && !parent.startsWith(".."));
    for (const k of [
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "CODEX_HOME",
        "HOME",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "APPDATA",
        "LOCALAPPDATA",
        "BILI_SESSIONS_DIR",
    ]) {
        const d = resolve(run, k);
        mkdirSync(d);
        process.env[k] = d;
    }
    process.env.BILI_CONFIG_PATH = resolve(run, "blank.json");
    process.env.NODE_ENV = "test";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    process.env.BILLION_CONTEXT_NO_AUTO_UPDATE = "1";
    console.log("Isolated measurements and storage:", run);
}
const hdr = { "session-id": sid, "thread-id": sid, "user-agent": "codex_exec/0.147.0" };
const frame = { model: "gpt-5.2", instructions: "You are Codex", store: false };
function* items(n) {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk" + "A".repeat(MiB - 64);
    for (let i = 0; i < n; i++) {
        const suffix = String(i).padStart(4, "0");
        yield {
            type: "message",
            role: "user",
            content: [
                { type: "input_text", text: "turn-" + i + "-中文" },
                { type: "input_image", image_url: "data:image/png;base64," + data + suffix },
            ],
        };
        yield { type: "message", role: "assistant", content: [{ type: "output_text", text: "ack-" + i }] };
    }
}
const msg = (from = process) =>
    once(from, "message").then((a) => {
        if (a[0] === "fail") throw Error("peer failed");
        return a[0];
    });
async function client() {
    const base = "/bili/http://127.0.0.1:" + process.env.B5_MOCK_PORT + "/backend-api/codex/responses";
    const ws = new WebSocket("ws://127.0.0.1:18787" + base, {
        headers: { ...hdr, "openai-beta": "responses_websockets=2026-02-06" },
        maxPayload: 1536 * MiB,
    });
    await once(ws, "open");
    const send = (buf) =>
        new Promise((resolve, reject) => {
            function cleanup() {
                ws.off("close", closed);
                ws.off("error", ko);
                ws.off("message", onFrame);
            }
            function ok() {
                cleanup();
                resolve();
            }
            function ko(err) {
                cleanup();
                reject(err);
            }
            function closed(code) {
                ko(Error("ws closed " + code));
            }
            function onFrame(d) {
                const m = JSON.parse(d);
                if (m.type === "response.completed") {
                    ok();
                } else if (["error", "response.failed", "response.incomplete"].includes(m.type))
                    ko(
                        Error(
                            "client failed: " +
                                m.type +
                                " " +
                                JSON.stringify(m.error || m.response?.error || {}).slice(0, 150),
                        ),
                    );
            }
            ws.once("close", closed);
            ws.on("error", ko);
            ws.on("message", onFrame);
            ws.send(buf, { binary: false });
        });
    await send(
        JSON.stringify({
            type: "response.create",
            ...frame,
            stream: true,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "seed" }] }],
        }),
    );
    const ask = async (e) => {
        let next = msg();
        process.send(e);
        await next;
    };
    await ask("seeded");
    for (let kind of ["WS", "HTTP"]) {
        if (kind === "HTTP") {
            const closed = once(ws, "close");
            ws.close();
            await closed;
        }
        for (let n of specs) {
            const head =
                kind === "WS" ? { type: "response.create", ...frame, stream: true } : { ...frame, stream: false };
            let chunks = [Buffer.from(JSON.stringify(head).slice(0, -1) + ',"input":[')];
            for (let item of items(n)) {
                if (chunks.length > 1) chunks.push(Buffer.from(","));
                chunks.push(Buffer.from(JSON.stringify(item)));
            }
            chunks.push(Buffer.from("]}"));
            let body = Buffer.concat(chunks);
            chunks = [];
            console.log("CLIENT", kind, n, body.length);
            await ask({ kind, n, start: true });
            if (kind === "WS") await send(body);
            else
                await new Promise((ok, ko) => {
                    const req = http.request(
                        {
                            host: "127.0.0.1",
                            port: 18787,
                            path: base,
                            method: "POST",
                            headers: {
                                ...hdr,
                                "content-type": "application/json",
                                "content-length": String(body.length),
                            },
                        },
                        (res) => {
                            res.resume();
                            res.on("end", () => (res.statusCode === 200 ? ok() : ko(Error("http " + res.statusCode))));
                        },
                    );
                    req.on("error", ko);
                    req.end(body);
                });
            body = null;
            global.gc();
            await new Promise((ok) => setTimeout(ok, 140));
            await ask({ kind, n, done: true });
        }
    }
    process.send("done");
    process.disconnect();
}
if (childMode) {
    try {
        await client();
    } catch (e) {
        console.error(e);
        process.send("fail");
        process.exitCode = 1;
        process.disconnect();
    }
} else {
    const src = (p) => import(pathToFileURL(resolve(root, "src", p + ".ts")).href);
    const { startServer } = await src("server");
    const { SessionStore, _setStoreForTest } = await src("persist");
    const { listSessions } = await src("session");
    const { responsesToCoreWithToolImages: project } = await src("responses-tool-output");
    const { _setForTest } = await src("registry");
    const store = new SessionStore({ enabled: true, dir: resolve(process.env.XDG_DATA_HOME, "sessions") });
    _setStoreForTest(store);
    _setForTest({});
    const sample = (stage) => {
        const mu = process.memoryUsage(),
            MB = (v) => Math.round(v / MiB),
            large = getHeapSpaceStatistics()
                .filter((x) => x.space_name.includes("large_object"))
                .reduce((s, x) => s + x.space_used_size, 0);
        return {
            stage,
            rss: MB(mu.rss),
            heap: MB(mu.heapUsed),
            ext: MB(mu.external),
            ab: MB(mu.arrayBuffers),
            large: MB(large),
        };
    };
    const gc = async () => {
        for (let i = 0; i < 3; i++) {
            await tick();
            global.gc();
        }
    };
    const output = [
        { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] },
    ];
    let turn = 0,
        peak = 0,
        stage = "warm",
        failed = false;
    const log = (o) => console.log("B5METRIC " + JSON.stringify({ stage, ...o }));
    async function respond(bytes, send) {
        if (bytes > 9 * MiB) {
            console.error("unfolded bytes", bytes);
            failed = true;
        }
        const raw = sample(stage);
        await gc();
        if (stage === process.env.B5_SNAPSHOT)
            writeHeapSnapshot(resolve(process.env.XDG_STATE_HOME, stage + "held.heapsnapshot"));
        const held = sample(stage);
        log({ where: "await-upstream", bytes, raw, held });
        // Sample live ownership, not just GC after the response is sent.
        if (held.heap > 192 || held.ext > 96 || held.rss > 850) failed = true;
        send({ id: "resp_b5_d" + ++turn, status: "completed", output });
    }
    const upstream = http.createServer((req, res) => {
        let n = 0;
        req.on("data", (c) => (n += c.length));
        req.on("end", () =>
            respond(n, (m) => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(m));
            }),
        );
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1536 * MiB });
    upstream.on("upgrade", (request, socket, head) =>
        wss.handleUpgrade(request, socket, head, (ws) =>
            ws.on("message", (d) =>
                respond(d.length, (m) => ws.send(JSON.stringify({ type: "response.completed", response: m }))),
            ),
        ),
    );
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = upstream.address().port;
    const proxy = await startServer({
        port: 18787,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:" + upPort,
        routes: {},
        modelContextLimit: 200000,
        kernelConfig: defaultConfig(200000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: true,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    });
    await once(proxy, "listening");
    assert.equal(proxy.address().port, 18787);
    const { reconcileFoldCoverage } = await src("fold-reconcile"); // Seed a real previous-pass prefix. The last two pairs remain visible.
    // Without lastPassIds the kernel correctly treats repeated IDs as fresh.
    const ids = (n, s) => {
        let msgs = project({ model: "gpt-5.2", input: [...items(n)] }).msgs;
        reconcileFoldCoverage(s, msgs, { sessionId: s.id, mode: "apply", log: () => {} });
        let a = assignRefs(msgs, { existing: s.state.messageRefs, nextIndex: s.state.nextRefIndex ?? 10000 });
        s.state.messageRefs = a.map;
        s.state.nextRefIndex = a.nextIndex;
        s.state.lastPassIds = msgs.slice(0, -6).map((m) => m.id);
        return msgs.slice(0, -6).map((m) => m.id);
    };
    const child = fork(fileURLToPath(import.meta.url), ["--client", ...specs.map(String)], {
        env: { ...process.env, B5_MOCK_PORT: String(upPort) },
    });
    child.on("exit", (code) => {
        if (code !== 0 && !child.killed) {
            console.error("child exit", code);
            process.exit(2);
        }
    });
    const interval = setInterval(() => {
        peak = Math.max(peak, Math.round(process.memoryUsage.rss() / MiB));
    }, 25);
    const timeout = setTimeout(() => {
        console.error("benchmark timeout");
        child.kill();
        process.exit(2);
    }, 900000);
    try {
        assert.equal(await msg(child), "seeded");
        await gc();
        const initial = sample("initial");
        log({ where: "initial", initial });
        const s = listSessions().find((x) => x.id.includes(sid));
        assert(s);
        for (;;) {
            let ready = msg(child);
            child.send("go");
            let r = await ready;
            if (r === "done") {
                if (child.exitCode === null) await once(child, "exit");
                break;
            }
            if (r.start) {
                stage = r.kind + r.n;
                s.state.blocks = [];
                const covered = ids(r.n, s);
                s.state.blocks = [
                    {
                        blockId: "b" + turn,
                        tier: 1,
                        summary: "Folded historical screenshots.",
                        topic: "long-history",
                        coveredMessageIds: covered,
                        directMessageIds: covered,
                        directBlockIds: [],
                        effectiveMessageIds: covered,
                        childBlockIds: [],
                        originalTokens: 500000,
                        summaryTokens: 20,
                        createdAt: Date.now(),
                        active: true,
                    },
                ];
                s.state.nextBlockId = turn + 1;
                await gc();
                peak = sample(stage).rss;
            } else {
                const raw = sample(stage);
                await gc();
                const idle = sample(stage);
                if (stage === process.env.B5_SNAPSHOT)
                    writeHeapSnapshot(resolve(process.env.XDG_STATE_HOME, stage + ".heapsnapshot"));
                log({
                    where: "idle",
                    peak,
                    raw,
                    idle,
                    sessions: listSessions().length,
                    blocks: s.state.blocks.map((b) => [b.active, b.effectiveMessageIds.length]),
                    refs: Object.keys(s.state.messageRefs.byRaw).length,
                    spilled: s.lastMessagesMediaSpilled,
                    folded: s.lastMessagesFolded,
                });
                if (
                    idle.heap - initial.heap > 96 ||
                    idle.ext - initial.ext > 96 ||
                    idle.rss - initial.rss > Math.max(420, r.n * 0.6)
                )
                    failed = true;
            }
        }
        console.log("STORAGE", store.shadow?.stats);
        assert.ok(store.shadow, "requires the SQLite persistence path");
        if (
            store.shadow.stats.verifyDrift ||
            store.shadow.stats.ingestFailures ||
            turn !== 1 + 2 * specs.length ||
            failed
        )
            throw Error("retained memory or payload exceeded bounds");
    } finally {
        clearInterval(interval);
        clearTimeout(timeout);
        if (child.exitCode === null && !child.killed) child.kill();
        proxy.close();
        proxy.closeIdleConnections?.();
        for (let ws of wss.clients) ws.terminate();
        wss.close();
        upstream.close();
        upstream.closeIdleConnections?.();
    }
}
