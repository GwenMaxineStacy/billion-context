import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { Duplex } from "node:stream";
import { AddressInfo } from "node:net";
import WebSocket from "ws";
import { forceCloseWebSockets, installWebSocketBridge, type WsBridgeCodec, type WsBridgeSession } from "../src/ws-bridge.ts";
import { codexResponsesCodec } from "../src/responses-ws.ts";

// #1467 phase-2 shell: the bridge must be codec-agnostic. These tests drive
// it with a synthetic second codec (not the Responses one) to prove the
// admission table, frame dispatch, and shutdown lifecycle are generic.

class RecordingSession implements WsBridgeSession {
    static readonly live = new Set<RecordingSession>();
    readonly events: string[] = [];
    shutdowns: string[] = [];
    constructor(readonly context: Parameters<WsBridgeCodec["createSession"]>[0]) {
        RecordingSession.live.add(this);
        context.log("info", `fake socket connected upstream=${context.upstreamUrl}`);
    }
    onMessage(data: Buffer, binary: boolean): void {
        this.events.push(`message:${binary ? "bin" : "text"}:${data.toString()}`);
        this.context.peer.send(`echo:${data.toString()}`);
    }
    onClose(code: number): void {
        this.events.push(`close:${code}`);
        RecordingSession.live.delete(this);
    }
    shutdown(reason: string): void {
        this.shutdowns.push(reason);
    }
}

const fakeCodec: WsBridgeCodec = {
    name: "fake-ws",
    pluginMarker: "fakehost",
    matchUpgrade: url => /^\/bili\/fake\/(https?:\/\/[^/]+\/echo)$/.exec(url ?? "")?.[1],
    createSession: context => new RecordingSession(context),
};

async function harness(codecs: readonly WsBridgeCodec[]) {
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    const logs: string[] = [];
    const handler = installWebSocketBridge(server, async (_req, res) => { res.writeHead(200).end(); }, (level, message) => logs.push(`${level} ${message}`), codecs);
    server.on("upgrade", (req, socket, head) => { if (!handler(req, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { server, handler, logs, port: (server.address() as AddressInfo).port };
}

test("ws bridge: second codec claims its own path+marker and exchanges frames", async () => {
    const upstream = http.createServer();
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const { server, logs, port } = await harness([fakeCodec]);
    try {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/bili/fake/http://127.0.0.1:${upstreamPort}/echo`, {
            headers: { "x-bili-plugin": "fakehost", "x-bili-plugin-conversation": "ses_fake_1" },
        });
        const received = new Promise<string>(resolve => socket.on("message", data => resolve(data.toString())));
        socket.on("open", () => socket.send("hello"));
        assert.equal(await received, "echo:hello");
        const session = [...RecordingSession.live][0]!;
        socket.close(1000);
        await new Promise(resolve => socket.on("close", resolve));
        const deadline = Date.now() + 5000;
        while (!session.events.includes("close:1000") && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.deepEqual(session.events, ["message:text:hello", "close:1000"]);
        assert.ok(logs.some(line => line.includes("[fake-ws] [conn=1] [session=\"ses_fake_1\"] fake socket connected")));
    } finally {
        await new Promise(resolve => server.close(resolve));
        await new Promise(resolve => upstream.close(resolve));
    }
});

test("ws bridge preserves receive budgets above the signed 32-bit range and still enforces small limits", async (t) => {
    const saved = process.env.BILI_RECEIVE_BODY_BYTES;
    t.after(() => {
        if (saved === undefined) delete process.env.BILI_RECEIVE_BODY_BYTES;
        else process.env.BILI_RECEIVE_BODY_BYTES = saved;
    });
    for (const bytes of [8, 5 * 1024 ** 3, 2 ** 32, 2 ** 31]) {
        process.env.BILI_RECEIVE_BODY_BYTES = String(bytes);
        const { server, port } = await harness([fakeCodec]);
        const socket = new WebSocket(`ws://127.0.0.1:${port}/bili/fake/http://127.0.0.1:9/echo`, {
            headers: { "x-bili-plugin": "fakehost", "x-bili-plugin-conversation": "cap_" + bytes },
        });
        const closed = new Promise<number>(resolve => socket.once("close", resolve));
        try {
            await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
            const peer = [...RecordingSession.live].at(-1)!.context.peer;
            const receiver = Reflect.get(peer, "_receiver");
            assert.equal(receiver._maxPayload, bytes);
            if (bytes === 8) {
                socket.send("123456789");
                assert.equal(await closed, 1009);
            }
        } finally {
            socket.terminate();
            await closed;
            await new Promise(resolve => server.close(resolve));
        }
    }
});

test("ws bridge: marker mismatch or foreign path falls through unclaimed", async () => {
    const { server, handler } = await harness([fakeCodec]);
    try {
        const upgrade = (headers: Record<string, string>) => handler(
            Object.assign(new http.IncomingMessage(new net.Socket()), { url: "/bili/fake/http://127.0.0.1:9/echo", headers }),
            new Duplex(),
            Buffer.alloc(0),
        );
        assert.equal(upgrade({ "x-bili-plugin": "opencode", "x-bili-plugin-conversation": "ses" }), false);
        assert.equal(upgrade({ "x-bili-plugin-conversation": "ses" }), false);
        assert.equal(upgrade({ "x-bili-plugin": "fakehost" }), false);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test("ws bridge: server close shuts every session down and terminates peers", async () => {
    const upstream = http.createServer();
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const { server, port } = await harness([fakeCodec]);
    try {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/bili/fake/http://127.0.0.1:${upstreamPort}/echo`, {
            headers: { "x-bili-plugin": "fakehost", "x-bili-plugin-conversation": "ses_fake_2" },
        });
        await new Promise<void>((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });
        const session = [...RecordingSession.live].at(-1)!;
        const closed = new Promise<void>(resolve => socket.on("close", resolve));
        await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
        await closed;
        assert.deepEqual(session.shutdowns, ["server-close"]);
        assert.equal(socket.readyState, WebSocket.CLOSED);
    } finally {
        await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
});

test("ws bridge: server close drains active ResponsesWsSession turn to completion before 1001 close while closing idle sockets immediately", async () => {
    const upstream = http.createServer();
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    let releaseDispatch!: () => void;
    let dispatchStartedResolve!: () => void;
    const dispatchStarted = new Promise<void>(resolve => {
        dispatchStartedResolve = resolve;
    });
    const dispatchGate = new Promise<void>(resolve => { releaseDispatch = resolve; });

    const server = http.createServer((_req, res) => res.writeHead(404).end());
    const logs: string[] = [];
    const handler = installWebSocketBridge(
        server,
        async (_req, res) => {
            dispatchStartedResolve();
            await dispatchGate;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_drain_1", status: "in_progress", output: [] } })}\n\n`);
            res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_drain_1", status: "completed", output: [] } })}\n\n`);
            res.end();
        },
        (level, message) => logs.push(`${level} ${message}`),
        [codexResponsesCodec],
    );
    server.on("upgrade", (req, socket, head) => { if (!handler(req, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/bili/http://127.0.0.1:${upstreamPort}/responses`;

    try {
        const busySock = new WebSocket(wsUrl, { headers: { "session-id": "ses_busy_drain" } });
        const idleSock = new WebSocket(wsUrl, { headers: { "session-id": "ses_idle_drain" } });
        await Promise.all([
            new Promise<void>((resolve, reject) => { busySock.on("open", resolve); busySock.on("error", reject); }),
            new Promise<void>((resolve, reject) => { idleSock.on("open", resolve); idleSock.on("error", reject); }),
        ]);

        const busyFrames: Array<Record<string, unknown>> = [];
        busySock.on("message", data => {
            try { busyFrames.push(JSON.parse(data.toString()) as Record<string, unknown>); } catch { /* ignore */ }
        });
        const idleClosed = new Promise<number>(resolve => idleSock.on("close", code => resolve(code)));
        const busyClosed = new Promise<number>(resolve => busySock.on("close", code => resolve(code)));

        busySock.send(JSON.stringify({
            type: "response.create",
            model: "gpt-test",
            stream: true,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        }));
        await dispatchStarted;

        let serverClosed = false;
        const serverCloseDone = new Promise<void>((resolve, reject) => {
            server.close(err => {
                serverClosed = true;
                if (err) reject(err);
                else resolve();
            });
        });

        // Idle socket closes immediately; busy socket stays open to finish its turn.
        await idleClosed;
        assert.equal(busySock.readyState, WebSocket.OPEN, "in-flight WS turn must stay open during graceful drain");
        assert.equal(serverClosed, false, "server.close waits until the active WS turn finishes");

        // A new response.create during drain is refused cleanly without starting a new turn.
        busySock.send(JSON.stringify({
            type: "response.create",
            model: "gpt-test",
            stream: true,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "second" }] }],
        }));
        const deadline = Date.now() + 2000;
        while (!busyFrames.some(f => f.type === "error" && (f.error as Record<string, unknown> | undefined)?.code === "server_shutting_down") && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(busyFrames.some(f => f.type === "error" && (f.error as Record<string, unknown> | undefined)?.code === "server_shutting_down"),
            "new turns during shutdown drain must be rejected cleanly with server_shutting_down");

        // Let the in-flight turn complete -> client receives response.completed, then clean 1001 close.
        releaseDispatch();
        const closeCode = await busyClosed;
        await serverCloseDone;
        assert.equal(closeCode, 1001, "drained WS session must close cleanly with 1001 Going Away");
        assert.ok(busyFrames.some(f => f.type === "response.completed"), "client must receive terminal response.completed before close");
        assert.ok(logs.some(l => l.includes("draining active turn before closing socket")));
    } finally {
        forceCloseWebSockets(server);
        await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
});

test("ws bridge: forceCloseWebSockets terminates wedged draining sessions immediately", async () => {
    const upstream = http.createServer();
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    let startedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    const handler = installWebSocketBridge(
        server,
        async (_req, _res) => {
            startedResolve();
            await new Promise<void>(() => {}); // intentionally wedged
        },
        () => {},
        [codexResponsesCodec],
    );
    server.on("upgrade", (req, socket, head) => { if (!handler(req, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
        const sock = new WebSocket(`ws://127.0.0.1:${port}/bili/http://127.0.0.1:${upstreamPort}/responses`, {
            headers: { "session-id": "ses_wedged_drain" },
        });
        await new Promise<void>((resolve, reject) => { sock.on("open", resolve); sock.on("error", reject); });
        const closed = new Promise<void>(resolve => sock.on("close", () => resolve()));
        sock.send(JSON.stringify({
            type: "response.create",
            model: "gpt-test",
            stream: true,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "stuck" }] }],
        }));
        await started;
        const closeDone = new Promise<void>(resolve => server.close(() => resolve()));
        forceCloseWebSockets(server);
        await Promise.all([closed, closeDone]);
        assert.equal(sock.readyState, WebSocket.CLOSED);
    } finally {
        await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
});
