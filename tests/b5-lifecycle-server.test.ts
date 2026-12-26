import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import workers from "node:worker_threads";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { listInstances } from "../src/instance.ts";

test("closing one embedded server stops only its tasks and re-listen restores one set", async (t) => {
    const saved = { parent: process.env.BILI_PARENT_PID, exposure: process.env.BILI_EXPOSURE_LOG_INTERVAL_MS };
    process.env.BILI_EXPOSURE_LOG_INTERVAL_MS = "74321";
    const dead = process.pid + 10001;
    const live = dead + 1;
    const probes: number[] = [];
    const exits: number[] = [];
    const timers = new Map<object, { fn: () => void; ms: number }>();
    const servers: http.Server[] = [];
    let watchdogs = 0;
    class FakeWorker extends EventEmitter {
        constructor() { super(); watchdogs++; }
        unref() {}
        postMessage() {}
        async terminate() { watchdogs--; return 0; }
    }
    t.mock.method(workers, "Worker", function () { return new FakeWorker(); });
    syncBuiltinESMExports();
    t.mock.method(process, "exit", (code: number) => { exits.push(code); });
    t.mock.method(process, "kill", (pid: number) => {
        probes.push(pid);
        if (pid === dead) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
    });
    t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, reason: "starting" }, { status: 503 }));
    t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number) => {
        const handle = { unref() {} };
        timers.set(handle, { fn, ms });
        return handle;
    });
    t.mock.method(globalThis, "clearInterval", (handle: object) => timers.delete(handle));
    t.mock.method(http.Server.prototype, "listen", function (this: http.Server, ...args: unknown[]) {
        const cb = args.at(-1);
        if (typeof cb === "function") this.once("listening", () => cb());
        return this;
    });
    const bind = async (server: http.Server, port: number) => {
        Object.defineProperty(server, "listening", { configurable: true, value: true });
        server.address = () => ({ port, family: "IPv4", address: "127.0.0.1" });
        server.emit("listening");
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const close = (server: http.Server) => {
        Object.defineProperty(server, "listening", { configurable: true, value: false });
        server.address = () => null;
        server.emit("close");
    };
    const start = async (pid: number, port: number) => {
        process.env.BILI_PARENT_PID = String(pid);
        const server = await startServer({
            port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1:9", routes: {},
            modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
            compress: { injectTool: false, injectNudge: false }, promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session", log: false, logFile: "off", debug: false, passthrough: false,
            autoUpdate: false, mitm: { enabled: false, domains: [] },
        } as ProxyOptions);
        servers.push(server);
        await bind(server, port);
        return server;
    };
    const count = (delay: number) => [...timers.values()].filter(({ ms }) => ms === delay).length;
    _setForTest({});
    try {
        const a = await start(dead, 49320);
        const b = await start(live, 49321);
        assert.equal(watchdogs, 2);
        assert.equal(count(74321), 2);
        assert.equal(count(60000), 2);
        close(a);
        assert.ok(listInstances().some((e) => e.port === 49320 && e.portReleasedAt !== undefined));
        probes.length = 0;
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        for (let tick = 0; tick < 8; tick++) {
            t.mock.timers.tick(2000);
            for (const { fn, ms } of [...timers.values()]) if (ms === 2000) fn();
            assert.ok(!probes.includes(dead), "closed server must not probe its former parent");
        }
        assert.deepEqual(probes, Array(8).fill(live));
        assert.deepEqual(exits, []);
        assert.ok(b.listening);
        assert.equal(watchdogs, 1);
        assert.equal(count(74321), 1);
        assert.equal(count(60000), 1);
        await bind(a, 49322);
        assert.ok(listInstances().some((e) => e.port === 49322 && e.portReleasedAt === undefined));
        assert.equal(watchdogs, 2);
        for (const ms of [2000, 74321, 60000]) assert.equal(count(ms), 2);
        close(b);
        close(a);
        // Close during the ownership probe. Its late answer must not
        // publish a dead socket or rearm the peer scan.
        const pending = bind(a, 49323);
        close(a);
        await pending;
        assert.ok(!listInstances().some((e) => e.port === 49323));
        assert.equal(watchdogs, 0);
        for (const ms of [2000, 74321, 60000]) assert.equal(count(ms), 0);
    } finally {
        for (const server of servers) if (server.listening) close(server);
        t.mock.restoreAll();
        syncBuiltinESMExports();
        if (saved.parent === undefined) delete process.env.BILI_PARENT_PID;
        else process.env.BILI_PARENT_PID = saved.parent;
        if (saved.exposure === undefined) delete process.env.BILI_EXPOSURE_LOG_INTERVAL_MS;
        else process.env.BILI_EXPOSURE_LOG_INTERVAL_MS = saved.exposure;
    }
});
