import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    WATCHDOG_HEARTBEAT_MS,
    WATCHDOG_HARD_TIMEOUT_MS,
    WATCHDOG_SOFT_WARN_MS,
    armEventLoopWatchdog,
    inSyncPhase,
    watchdogVerdict,
} from "../src/event-loop-watchdog.ts";
import { rmrf } from "./tmp-rm.ts";



/** Synchronous spin — the exact shape of a wedged event loop (#4762): no
 *  heartbeats leave the main thread while the worker's clock keeps running. */
function blockMainLoop(ms: number): void {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
}

test("watchdogVerdict: threshold boundaries and warn-once semantics", () => {
    assert.equal(watchdogVerdict(1_000, false, 30_000, 300_000), "ok");
    assert.equal(watchdogVerdict(29_999, false, 30_000, 300_000), "ok");
    assert.equal(watchdogVerdict(30_000, false, 30_000, 300_000), "warn");
    assert.equal(watchdogVerdict(30_000, true, 30_000, 300_000), "ok");
    assert.equal(watchdogVerdict(299_999, true, 30_000, 300_000), "ok");
    assert.equal(watchdogVerdict(300_000, true, 30_000, 300_000), "trip");
});

test("defaults are deadlock-scale, not load-scale (#4762)", () => {
    assert.equal(WATCHDOG_HEARTBEAT_MS, 5_000);
    assert.equal(WATCHDOG_SOFT_WARN_MS, 30_000);
    assert.equal(WATCHDOG_HARD_TIMEOUT_MS, 300_000);
});

test("wedged main loop trips the watchdog: warn + fatal forensic lines land in the log file (#4762)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-watchdog-"));
    const logFile = path.join(dir, "bili.log");
    let trippedWith: number | undefined;
    const ready = Promise.withResolvers<void>();
    const handle = armEventLoopWatchdog({
        logFile,
        version: "0.0.0-test",
        heartbeatMs: 20,
        checkIntervalMs: 20,
        softWarnMs: 60,
        hardTimeoutMs: 150,
        fatalMode: "report",
        onTrip: (gapMs) => { trippedWith = gapMs; },
        onReady: ready.resolve,
        onSpawnFailure: ready.reject,
    });
    try {
        assert.ok(handle, "handle expected");
        // Neither the watchdog nor its heartbeat owns the test lifetime.
        const timeout = setTimeout(() => ready.reject(new Error("watchdog init timed out")), 5000);
        try { await ready.promise; } finally { clearTimeout(timeout); }
        inSyncPhase("storage-write", () => {
            assert.throws(() => inSyncPhase("ws-json", () => { throw new Error("nested"); }), /nested/);
            // Updating the observed phase must never renew the heartbeat.
            const until = performance.now() + 460;
            do {
                inSyncPhase("image-index", () => {});
                blockMainLoop(15);
            } while (performance.now() < until);
        });
        // Deliver the queued trip message. Poll to a bounded deadline instead
        // of one fixed grace sleep: under runner load, worker init or the
        // postMessage hop can land past any small fixed window without the
        // mechanism breaking (#4762; same load-flake family as #4161 — the
        // 2026-11-04 windows-latest/node-24 shard-4 red fired exactly this
        // line on green code). A genuinely dead trip path still fails — after
        // the full budget.
        const tripDeadline = Date.now() + 3_000;
        while (typeof trippedWith !== "number" && Date.now() < tripDeadline) await sleep(20);
        if (typeof trippedWith !== "number") throw new Error(`onTrip must fire after a continuous block past hardTimeoutMs (got ${String(trippedWith)})`);
        assert.ok(trippedWith >= 150, `gap ${trippedWith} must reach the hard threshold`);
        const content = fs.readFileSync(logFile, "utf8");
        // sub-second test thresholds render as ms (production values render as s)
        assert.match(content, /\[event-loop-watchdog\] main event loop silent for \d+(?:ms|s) \(soft threshold 60ms\)/);
        assert.match(content, /\[event-loop-watchdog\] FATAL: main event loop silent for \d+(?:ms|s) \(hard threshold 150ms\)/);
        assert.match(content, /\[v=0\.0\.0-test\]/);
        assert.match(content, /FATAL: [^\n]* pid=\d+ sync=(?:storage-write|image-index) phaseMs=\d+ rssMiB=\d+/);
        // report mode latches: exactly ONE fatal line per wedge episode
        assert.equal((content.match(/FATAL/g) ?? []).length, 1);
    } finally {
        // stop() in finally: an assertion failure must not leak the live worker
        handle?.stop();
        await sleep(20);
        await rmrf(dir);
    }
});

test("healthy heartbeat stream never trips (#4762)", async () => {
    let trips = 0;
    const handle = armEventLoopWatchdog({
        logFile: null,
        heartbeatMs: 20,
        checkIntervalMs: 20,
        softWarnMs: 100,
        hardTimeoutMs: 300,
        fatalMode: "report",
        onTrip: () => { trips += 1; },
    });
    assert.ok(handle, "handle expected");
    try {
        await sleep(400);
        assert.equal(trips, 0);
    } finally {
        handle?.stop();
        await sleep(20);
    }
});

test("worker spawn failure degrades to unwatched and never throws (#4762)", () => {
    let failure: unknown;
    const handle = armEventLoopWatchdog({
        spawnWorker: () => { throw new Error("spawn denied"); },
        onSpawnFailure: (err) => { failure = err; },
    });
    assert.equal(handle, undefined);
    assert.ok(failure instanceof Error && /spawn denied/.test(failure.message));
});

/** Pipe-capturing spawn seam: the worker's stdio becomes readable streams
 *  instead of inherited fds, so the test can prove WHICH leg carried a line.
 *  (A blocking pipe cannot be proven — only structurally excluded, which is
 *  exactly what the gate under test is.) */
function armWithCapturedStderr(
    opts: Parameters<typeof armEventLoopWatchdog>[0],
): { handle: ReturnType<typeof armEventLoopWatchdog>, stderrBuf: () => string } {
    let buf = "";
    const handle = armEventLoopWatchdog({
        ...opts,
        spawnWorker: (code, o) => {
            // per-stream pipe flags (the pinned @types model these as
            // booleans; runtime maps them onto the stdio array)
            const w = new Worker(code, { ...o, eval: true, stdout: true, stderr: true });
            w.stderr?.on("data", (d) => { buf += String(d); });
            return w;
        },
    });
    return { handle, stderrBuf: () => buf };
}

async function waitUntil(fn: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await sleep(10);
}

test("forensic lines stay OFF the worker's stderr when a file leg exists and stderr is not a TTY (#4762/#5012)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-watchdog-"));
    const logFile = path.join(dir, "bili.log");
    const { handle, stderrBuf } = armWithCapturedStderr({
        logFile,
        version: "0.0.0-test",
        heartbeatMs: 20,
        checkIntervalMs: 20,
        softWarnMs: 60,
        hardTimeoutMs: 150,
        fatalMode: "report",
        stderrTty: false,
    });
    try {
        assert.ok(handle);
        await sleep(50);
        blockMainLoop(400);
        await sleep(80);
        await waitUntil(() => /FATAL/.test(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""), 500);
        const content = fs.readFileSync(logFile, "utf8");
        assert.match(content, /FATAL: main event loop silent[^\n]+ sync=unknown /); // no previous phase leaks
        await waitUntil(() => stderrBuf().length > 0, 200);
        assert.equal(stderrBuf().trim(), "", "non-TTY stderr is a dead-pipe risk on Windows — never touched (#5012)");
    } finally {
        handle?.stop();
        await sleep(20);
        await rmrf(dir);
    }
});

test("with NO file leg the worker's stderr is the sole forensic record and must carry the FATAL line (#4762)", async () => {
    const { handle, stderrBuf } = armWithCapturedStderr({
        logFile: null,
        version: "0.0.0-test",
        heartbeatMs: 20,
        checkIntervalMs: 20,
        softWarnMs: 60,
        hardTimeoutMs: 150,
        fatalMode: "report",
        stderrTty: false,
    });
    try {
        assert.ok(handle);
        await sleep(50);
        blockMainLoop(400);
        await sleep(80);
        await waitUntil(() => /FATAL/.test(stderrBuf()), 500);
        assert.match(stderrBuf(), /FATAL: main event loop silent/);
    } finally {
        handle?.stop();
        await sleep(20);
    }
});

test("exit mode kills the WHOLE process while the main thread is wedged, not just the worker", () => {
    // process.exit() in a worker thread ends only the worker: the wedged proxy
    // used to survive its own watchdog, keep the port and log "could not arm
    // (... exited with code 1) - continuing unwatched". Run the real "exit"
    // path in a child; SURVIVED on stdout means the watchdog failed.
    // The child is a module FILE, not `-e --input-type=module`: the eval worker
    // inherits execArgv, and an ESM-typed eval worker has no `require`.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-watchdog-exit-"));
    const logFile = path.join(dir, "bili.log");
    const child = path.join(dir, "child.mts");
    const modUrl = pathToFileURL(path.join(root, "src", "event-loop-watchdog.ts")).href;
    fs.writeFileSync(child, [
        `import { armEventLoopWatchdog } from ${JSON.stringify(modUrl)};`,
        `armEventLoopWatchdog({ logFile: ${JSON.stringify(logFile)}, heartbeatMs: 20, checkIntervalMs: 20, softWarnMs: 60, hardTimeoutMs: 150, fatalMode: "exit", stderrTty: false });`,
        "setTimeout(() => {",
        "  const end = Date.now() + 5000;",
        "  while (Date.now() < end) { /* wedge the main loop */ }",
        "  process.stdout.write(\"SURVIVED\");",
        "}, 100);",
    ].join("\n"));
    try {
        const r = spawnSync(process.execPath, ["--import", "tsx", child], { encoding: "utf8", cwd: root, timeout: 60_000 });
        assert.ok(!r.stdout.includes("SURVIVED"), `wedged process outlived its watchdog (status=${r.status} signal=${r.signal})`);
        assert.ok(r.status !== 0 || r.signal !== null, `child must die abnormally (status=${r.status} signal=${r.signal})`);
        assert.match(fs.readFileSync(logFile, "utf8"), /FATAL: main event loop silent/);
    } finally {
        rmrf(dir);
    }
});

// This fixture is a real fork, never a PID found by searching the host.
test("standalone owner recovers a blocked loop and a crash, then honours a requested stop", { timeout: 30000 }, async () => {
    const { superviseStandalone, isStandaloneStart } = await import("../src/standalone-watchdog.ts");
    assert.equal(isStandaloneStart([], {}), true);
    assert.equal(isStandaloneStart(["start"], {}), true);
    assert.equal(isStandaloneStart(["codex"], {}), false);
    assert.equal(isStandaloneStart([], { BILI_LAUNCH_TOKEN: "launcher" }), false);
    assert.equal(isStandaloneStart(["start"], { BILI_PARENT_PID: "1234" }), false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-owner-"));
    const trace = path.join(dir, "trace");
    const fixture = path.join(dir, "proxy.cjs");
    fs.writeFileSync(fixture, [
        'const fs = require("node:fs");',
        'const trace = ' + JSON.stringify(trace) + ';',
        'const n = fs.existsSync(trace) ? fs.readFileSync(trace,"utf8").trim().split(",").length - 1 : 0;',
        'fs.appendFileSync(trace, process.pid + ",");',
        'process.send({ type: "ready" });',
        'if (n === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);',
        'if (n === 1) process.exit(1);',
        'if (n === 2) process.send({ type: "stopping" }, () => process.exit(1));',
        'else process.exit(2);',
    ].join("\n"));
    try {
        const code = await superviseStandalone(fixture, [], { softMs: 100, hardMs: 1200, checkMs: 25, retryMs: 20, stableMs: 2000 });
        assert.equal(code, 0);
        const pids = fs.readFileSync(trace, "utf8").split(",").filter(Boolean);
        assert.equal(pids.length, 3);
        assert.equal(new Set(pids).size, 3);
    } finally { rmrf(dir); }
});

// Run the owner outside the test runner so its signal listeners and IPC are
// real, and a regression that retries forever has a hard outer timeout.
function runOwnedProxy(child: string, options: { hardMs?: number; stopOn?: string; retryMs?: number } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-generations-"));
    try {
        const entry = path.join(dir, "fixture.mts");
        const trace = path.join(dir, "trace");
        const logFile = path.join(dir, "watchdog.log");
        const source = (name: string) => JSON.stringify(new URL("../src/" + name + ".ts", import.meta.url).href);
        fs.writeFileSync(entry, `
            import fs from "node:fs";
            import { fileURLToPath } from "node:url";
            import { SUPERVISED_CHILD, superviseStandalone } from ${source("standalone-watchdog")};
            import { armEventLoopWatchdog, inSyncPhase, installSupervisorChannel, notifySupervisor, requestSupervisorUpgrade } from ${source("event-loop-watchdog")};
            const trace = ${JSON.stringify(trace)};
            const logFile = ${JSON.stringify(logFile)};
            const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
            const record = event => fs.appendFileSync(trace, event + "\\n");
            if (process.argv[2] === SUPERVISED_CHILD && process.send) {
                process.argv.splice(2, 1);
                installSupervisorChannel();
                const n = read(trace).split("\\n").filter(line => line.startsWith("fork ")).length;
                record("fork " + process.pid + " parent " + process.ppid);
                if (n > 6 || process.env.BILI_STRICT_PORT !== "1") process.exit(2);
                armEventLoopWatchdog({ logFile, version: "fixture", heartbeatMs: 25, softWarnMs: 200, hardTimeoutMs: 600, checkIntervalMs: 25 });
                await new Promise(resolve => process.send({ type: "beat", logFile }, resolve));
                ${child}
            } else {
                if (process.send) process.exit(2);
                record("owner " + process.pid);
                const stopOn = ${JSON.stringify(options.stopOn)};
                const signal = setInterval(() => {
                    if (stopOn && (read(trace) + read(logFile)).includes(stopOn)) {
                        clearInterval(signal);
                        process.emit("SIGTERM", "SIGTERM");
                        process.emit("SIGINT", "SIGINT");
                    }
                }, 20);
                process.exitCode = await superviseStandalone(fileURLToPath(import.meta.url), [], {
                    softMs: 300, hardMs: ${options.hardMs ?? 15_000}, checkMs: 25,
                    retryMs: ${options.retryMs ?? 40}, stableMs: 60_000,
                });
                clearInterval(signal);
                record("done");
            }
        `);
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir,
            XDG_STATE_HOME: dir, BILI_SESSIONS_DIR: path.join(dir, "sessions") };
        delete env.BILI_UPGRADE_REPLACEMENT;
        delete env.BILI_CONFIG_FILE;
        const result = spawnSync(process.execPath, ["--import", "tsx", entry], {
            cwd: fileURLToPath(new URL("..", import.meta.url)), env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
        });
        assert.ifError(result.error);
        const rows = fs.readFileSync(trace, "utf8").trim().split("\n");
        const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
        assert.equal(rows.at(-1), "done", result.stderr + log);
        const owner = rows[0].split(" ")[1];
        const forks = rows.filter(row => row.startsWith("fork "));
        for (const row of forks) assert.ok(row.endsWith(" parent " + owner), row);
        return { code: result.status, rows, log, count: forks.length, stderr: result.stderr };
    } finally { rmrf(dir); }
}

test("a supervised child reports the blocked phase but cannot decide to terminate itself", () => {
    const result = runOwnedProxy(`
        if (n) process.exit(2);
        await notifySupervisor("ready");
        await new Promise(resolve => setTimeout(resolve, 350));
        inSyncPhase("storage-write", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1400));
        record("returned");
        process.exit(0);
    `);
    assert.equal(result.code, 0, result.log);
    assert.equal(result.count, 1);
    assert.ok(result.rows.includes("returned"));
    assert.match(result.log, /sync=storage-write phaseMs=\d+ rssMiB=\d+/);
    assert.doesNotMatch(result.log, /FATAL|self-exit/);
});

test("first and subsequent 134 or unexpected exits retry with backoff, even before ready", () => {
    const result = runOwnedProxy(`
        if (n === 0 || n === 2) process.exit(134);
        if (n === 1) process.exit(1);
        await notifySupervisor("ready");
        process.exit(n === 3 ? 134 : 0);
    `);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.count, 5, result.log);
    assert.deepEqual(Array.from(result.log.matchAll(/restart in (\d+)ms/g), m => Number(m[1])).sort((a, b) => a - b), [40, 80, 160, 320]);
});

test("explicit configuration and bind failures stop, as do exits 0, 2 and 3", async () => {
    const { isConfigurationError, isStandaloneStart } = await import("../src/standalone-watchdog.ts");
    assert.equal(isConfigurationError(new Error("Invalid port 0; must be 1-65535")), true);
    assert.equal(isConfigurationError(new Error("[acp-config] invalid upstream proxy")), true);
    assert.equal(isConfigurationError(new Error("unexpected initialization error")), false);
    assert.equal(isStandaloneStart(["start"], { BILI_UPGRADE_REPLACEMENT: "1" }), false);
    for (const [message, status, afterCrash] of [
        ["config-error", 1, false], ["bind-error", 1, true], [null, 0, false], [null, 2, true], [null, 3, false],
    ] as const) {
        const result = runOwnedProxy(`
            if (${afterCrash} && n === 0) process.exit(134);
            if (n > ${Number(afterCrash)}) process.exit(2);
            ${message ? `await notifySupervisor("${message}");` : ""}
            process.exit(${status});
        `);
        assert.equal(result.code, status, result.stderr);
        assert.equal(result.count, afterCrash ? 2 : 1, result.log);
        assert.doesNotMatch(result.log, /FATAL/);
    }
});

test("heartbeats cannot postpone boot or rebind deadlines, a fresh ready restores service", () => {
    const result = runOwnedProxy(`
        if (n > 0) {
            await notifySupervisor("ready");
            await notifySupervisor("rebinding");
        }
        if (n === 2) {
            await notifySupervisor("ready");
            setTimeout(() => process.exit(0), 3000);
        }
        setTimeout(() => process.exit(2), 7000);
    `, { hardMs: 2500 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.count, 3, result.log);
    for (const phase of ["starting", "rebinding"]) {
        assert.match(result.log, new RegExp("phase=" + phase + " FATAL .*v=fixture rssMiB=\\d+"));
    }
    assert.doesNotMatch(result.log, /phase=ready FATAL/);
});

test("stop during boot, rebind and restart backoff is sticky and waits for the owned child", () => {
    for (const phase of ["starting", "rebinding", "backoff"]) {
        const result = runOwnedProxy(`
            if (n > 0) process.exit(2);
            process.once("SIGTERM", async () => {
                await notifySupervisor("stopping");
                setTimeout(() => { record("drained"); process.exit(134); }, 50);
            });
            if ("${phase}" === "backoff") process.exit(134);
            if ("${phase}" === "rebinding") {
                await notifySupervisor("ready");
                await notifySupervisor("rebinding");
            }
            record("send-stop");
        `, { stopOn: phase === "backoff" ? "restart in " : "send-stop", retryMs: 5000 });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.count, 1, result.log);
        assert.equal(result.rows.includes("drained"), phase !== "backoff");
        assert.doesNotMatch(result.log, /FATAL/);
    }
});

test("shutdown during handoff drains both owned processes and blocks commit or rebind", () => {
    const result = runOwnedProxy(`
        if (n > 1) process.exit(2);
        process.once("SIGTERM", async () => {
            await notifySupervisor("stopping");
            if ((await requestSupervisorUpgrade("upgrade-commit")).ok) record("late commit");
            await notifySupervisor("ready");
            record("drained " + n);
            process.exit(134);
        });
        if (n === 0) {
            await notifySupervisor("ready");
            await notifySupervisor("rebinding");
            if (!(await requestSupervisorUpgrade("upgrade-spawn")).ok) process.exit(2);
        } else record("candidate-started");
    `, { stopOn: "candidate-started" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.count, 2, result.log);
    assert.deepEqual(result.rows.filter(row => row.startsWith("drained ")).sort(), ["drained 0", "drained 1"]);
    assert.ok(!result.rows.includes("late commit"));
    assert.equal(result.log.match(/phase=ready ready/g)?.length, 1);
    assert.doesNotMatch(result.log, /restart in |FATAL/);
});

test("an older owner that only understands heartbeats cannot strand a restart without a listener", () => {
    const restart = JSON.stringify(new URL("../src/restart.ts", import.meta.url).href);
    const result = runOwnedProxy(`
        const { createServer } = await import("node:http");
        const { once } = await import("node:events");
        const { dirname, join } = await import("node:path");
        const { performSelfRestart } = await import(${restart});
        const installDir = dirname(trace);
        fs.writeFileSync(join(installDir, "package.json"), JSON.stringify({ main: "index.js" }));
        fs.writeFileSync(join(installDir, "index.js"), "export {};");
        const host = "127.0.0.1";
        const server = createServer((req, res) => res.end("ok"));
        server.listen(0, host);
        await once(server, "listening");
        const port = server.address().port;
        await notifySupervisor("ready");
        const send = process.send.bind(process);
        process.send = (message, cb) => {
            if (["beat","ready","stopping"].includes(message.type)) return send(message, cb);
            record("ignored " + message.type);
            cb?.(null);
            return true;
        };
        server.once("close", () => record("closed"));
        setTimeout(() => process.exit(2), 8000).unref();
        const result = await performSelfRestart({
            server, port, host, installDir, runningVersion: "1.0.0", diskVersion: "1.0.1",
            inFlightProvider: () => 0, preSpawnFlush: async () => {}, log: () => {},
        });
        if (result.ok || !server.listening || server.address().port !== port) process.exit(2);
        if (await (await fetch("http://" + host + ":" + port)).text() !== "ok") process.exit(2);
        process.exit(0);
    `);
    assert.equal(result.code, 0, result.rows.join(", "));
    assert.equal(result.count, 1);
    assert.ok(result.rows.includes("ignored upgrade-probe"));
    assert.ok(!result.rows.includes("closed"));
});

test("self-restart rolls back, commits a sibling and recovers its crash during the old process's final flush", () => {
    const restart = JSON.stringify(new URL("../src/restart.ts", import.meta.url).href);
    const result = runOwnedProxy(`
        const { createServer } = await import("node:http");
        const { once } = await import("node:events");
        const { dirname, join } = await import("node:path");
        const { setTimeout: delay } = await import("node:timers/promises");
        const waitFor = async event => {
            while (!read(trace).includes(event)) await delay(25);
        };
        const host = "127.0.0.1";
        const server = createServer((req, res) => res.end("ok"));
        const portFile = trace + ".port";
        if (n === 0) {
            const { performSelfRestart } = await import(${restart});
            const installDir = dirname(trace);
            fs.writeFileSync(join(installDir, "package.json"), JSON.stringify({ main: "index.js" }));
            fs.writeFileSync(join(installDir, "index.js"), "export {};");
            server.listen(0, host);
            await once(server, "listening");
            const port = server.address().port;
            fs.writeFileSync(portFile, String(port));
            await notifySupervisor("ready");
            const attempt = () => performSelfRestart({
                server, port, host, installDir, runningVersion: "1.0.0", diskVersion: "1.0.1",
                inFlightProvider: () => 0, preSpawnFlush: async () => {},
                spawnImpl: () => { record("nested spawn"); throw new Error("nested spawn"); },
                log: (level, line) => { if (level === "error") record(line); },
                finish: () => record("committed"),
            });
            if ((await attempt()).ok) process.exit(2);
            if (!server.listening) await once(server, "listening");
            if (server.address().port !== port) process.exit(2);
            record("rolled back");
            await notifySupervisor("ready");
            const next = await attempt();
            if (!next.ok) process.exit(2);
            record("handoff " + next.childPid);
            await waitFor("recovered");
            record("retired");
            process.exit(134); // A retiring process cannot trigger an extra fork.
        } else if (n < 3 && process.env.BILI_UPGRADE_REPLACEMENT === "1") {
            if (n === 1) {
                await notifySupervisor("bind-error");
                process.exit(1);
            }
            server.listen(Number(read(portFile)), host);
            await once(server, "listening");
            await notifySupervisor("ready");
            await waitFor("handoff " + process.pid);
            record("serving " + process.pid);
            process.exit(134);
        } else if (n === 3 && !process.env.BILI_UPGRADE_REPLACEMENT) {
            server.listen(Number(read(portFile)), host);
            await once(server, "listening");
            await notifySupervisor("ready");
            record("recovered");
            await waitFor("retired");
            process.exit(0);
        } else process.exit(2);
    `, { hardMs: 30_000 });
    assert.equal(result.code, 0, result.stderr + result.rows.join("\n"));
    assert.equal(result.count, 4, result.log);
    assert.ok(result.rows.includes("rolled back"));
    assert.ok(result.rows.includes("committed"));
    assert.ok(result.rows.some(row => row.startsWith("serving ")));
    assert.ok(!result.rows.includes("nested spawn"));
    assert.deepEqual(result.rows.slice(-3), ["recovered", "retired", "done"]);
    assert.equal(result.log.match(/restart in /g)?.length, 1);
    assert.doesNotMatch(result.log, /FATAL/);
});
