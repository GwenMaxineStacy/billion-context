import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";

const root = mkdtempSync(path.join(tmpdir(), "restart-owner-"));
const saved = { cache: process.env.XDG_CACHE_HOME, state: process.env.XDG_STATE_HOME };
process.env.XDG_CACHE_HOME = root;
process.env.XDG_STATE_HOME = root;
const { performSelfRestart } = await import("../src/restart.ts");
const markers = path.join(root, "billion-context", "instances");
mkdirSync(markers, { recursive: true });
writeFileSync(path.join(root, "package.json"), JSON.stringify({ main: "index.js" }));
writeFileSync(path.join(root, "index.js"), "export {};");
test.after(() => {
    if (saved.cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved.cache;
    if (saved.state === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved.state;
    rmrf(root);
});

for (const scenario of ["released", "silent", "wrong-identity", "verified", "released-during-probe", "lost-after-probe", "released-with-tcp", "child", "legacy"]) {
    test(`restart handoff with a live peer — ${scenario}`, async (t) => {
        const server = http.createServer();
        const port = 49321;
        const pid = process.pid + 10000;
        const origin = "http://127.0.0.1:" + port;
        const child = new ChildProcess();
        const childPid = scenario === "child" ? pid : pid + 1;
        Object.defineProperty(child, "pid", { value: childPid });
        let killed = false;
        t.mock.method(child, "kill", () => { killed = true; return true; });
        const entry = { instanceId: "peer", pid, port: scenario === "legacy" ? port + 1 : port, origin, startedAt: Date.now() };
        const write = (released: boolean) => writeFileSync(path.join(markers, "peer.json"),
            JSON.stringify({ ...entry, portReleasedAt: released ? Date.now() : undefined }));
        write(scenario === "released" || scenario === "released-with-tcp");
        t.mock.method(process, "kill", (target: number, signal: number) => {
            assert.equal(signal, 0);
            if (target === childPid && killed) throw Object.assign(new Error("gone"), { code: "ESRCH" });
            assert.equal(target, pid);
            return true;
        });
        let resumed = 0;
        let finished = 0;
        let probes = 0;
        t.mock.method(server, "listen", (actual: number) => { assert.equal(actual, port); resumed++; return server; });
        t.mock.method(server, "close", (cb: () => void) => { cb(); return server; });
        t.mock.method(net, "connect", () => {
            const socket = new net.Socket();
            queueMicrotask(() => socket.emit("connect"));
            return socket;
        });
        t.mock.method(globalThis, "fetch", async (url: string) => {
            assert.equal(url, origin + "/__bili/health");
            probes++;
            if (scenario === "silent" || (scenario === "lost-after-probe" && probes > 1)) throw new Error("not listening");
            if (scenario === "released-during-probe") write(true);
            return Response.json({ ok: true, pid, instanceId: scenario === "wrong-identity" ? "other" : "peer" });
        });
        const result = await performSelfRestart({
            server, host: "127.0.0.1", port, installDir: root,
            runningVersion: "1.0.0", diskVersion: "1.0.1", log: () => {},
            inFlightProvider: () => 0, preSpawnFlush: () => {}, spawnImpl: () => child,
            finish: () => { finished++; },
            readyTimeoutMs: scenario === "released-with-tcp" ? 100
                : ["child", "legacy", "lost-after-probe"].includes(scenario) ? 1000 : 0,
        });
        const verified = ["verified", "child", "legacy"].includes(scenario);
        assert.equal(killed, scenario !== "child" && scenario !== "legacy");
        assert.equal(result.ok, verified);
        assert.equal(finished, verified ? 1 : 0);
        assert.equal(resumed, verified ? 0 : 1);
        if (["released", "released-with-tcp", "legacy"].includes(scenario)) assert.equal(probes, 0);
        else assert.ok(probes > 0);
        if (scenario === "lost-after-probe") assert.ok(probes >= 2);
    });
}
