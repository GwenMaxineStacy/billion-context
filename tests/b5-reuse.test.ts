import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stampNewLog } from "../src/log-retention.js";
import { publishExclusiveSync } from "../src/write-all.js";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { claimStartingMarker, clearStartingMarker, inspectStartingMarker, reclaimStartingMarker, entryScriptFingerprint, readStartingMarker, startingMarkerPath, type ProxyInstanceFile } from "../src/instance.js";
import { acquireSpawnLease } from "../src/supervisor/proxy-lease.js";
import { ensureProxyRunning, findLiveAttachableInstance, prepareCodexHome, releaseOverlayLease, type LauncherDeps } from "../src/launcher.js";
import { parseLauncherModelMaxOutputs, parseLauncherModelWindows } from "../src/server/context-window.js";

const scriptPath = fileURLToPath(import.meta.url);
const codeFingerprint = entryScriptFingerprint(scriptPath);
assert.ok(codeFingerprint);
const opts = {
    host: "127.0.0.1", port: 18790, lane: "codex-s1", strictPort: true,
    passthrough: false, debug: false, parentPid: process.pid + 1,
    modelWindows: {}, modelMaxOutputs: {},
};
const twin: ProxyInstanceFile = {
    host: opts.host, port: opts.port, origin: "http://127.0.0.1:18790",
    instanceId: "serving", pid: process.pid, startedAt: 1, lane: opts.lane,
    codeFingerprint, passthrough: false, mitmDomains: [], modelWindows: {},
};
const healthy = { ok: true, instanceId: twin.instanceId, pid: twin.pid, watchdog: { armed: true } };
const windows = { "qwen3.8-27b": 60_000 };
const outputs = { "qwen3.8-27b": 8192 };

function fixture(t: TestContext) {
    const original = process.env;
    const scratch = fs.mkdtempSync(path.join(tmpdir(), "bili-reuse-"));
    process.env = {
        ...original, BILI_MITM: "0", ACP_PASSTHROUGH: "0",
        XDG_STATE_HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        TMP: scratch, TEMP: scratch, TMPDIR: scratch,
        BILI_LAUNCHER_MODEL_WINDOWS: JSON.stringify(windows),
        BILI_LAUNCHER_MODEL_MAX_OUTPUTS: JSON.stringify(outputs),
    };
    t.after(() => { process.env = original; fs.rmSync(scratch, { recursive: true, force: true }); });
    let registry: ProxyInstanceFile[] = [];
    let spawned: NodeJS.ProcessEnv | undefined;
    let time = 0;
    const watched: string[] = [];
    const diag: string[] = [];
    // Real isolated files for cross-launch ownership, simulated registry and child.
    const deps: LauncherDeps = {
        scriptPath, nodeRuntime: process.execPath,
        resolveAttachExternal: () => false, resolveAttachPolicy: () => "own-lane",
        resolveAttachUrl: () => undefined, attachLanePriority: () => [],
        readInstanceFile: () => undefined, listRegistryInstances: () => registry,
        listAdoptCandidates: () => [twin],
        fetchImpl: async () => ({ ok: false }), fetchDetailImpl: async () => ({ ok: true }),
        fetchHealthInfo: async () => healthy, isConnectable: async () => true,
        registerWatcher: async (origin) => { watched.push(origin); return "ok"; },
        now: () => time, sleep: async () => { time += 1000; },
        attachDiag: (msg) => diag.push(msg),
        spawnImpl: (_command, _args, options) => {
            spawned = options.env;
            return { pid: process.pid + 2, on(event, fn) { if (event === "exit") fn(3, null); } };
        },
    };
    return { deps, watched, diag, childEnv: () => spawned, publish: (records: ProxyInstanceFile[]) => { registry = records; } };
}

for (const key of ["modelWindows", "modelMaxOutputs"] as const) {
    test(`explicit empty ${key} ignores inherited values, omitted maps retain native matching`, async (t) => {
        const { deps } = fixture(t);
        const native = { ...opts, modelWindows: undefined, modelMaxOutputs: undefined };
        const ambient = { modelWindows: windows, modelMaxOutputs: outputs };
        const requested = { ...native, [key]: {} };
        const expected = { ...twin, ...ambient, [key]: {} };
        deps.readInstanceFile = () => expected;
        assert.equal(await findLiveAttachableInstance(requested, deps), expected);
        assert.equal(await findLiveAttachableInstance(native, deps), undefined);
        const inherited = { ...twin, ...ambient };
        deps.readInstanceFile = () => inherited;
        assert.equal(await findLiveAttachableInstance(native, deps), inherited);
        assert.equal(await findLiveAttachableInstance(requested, deps), undefined);
        assert.equal(await findLiveAttachableInstance({ ...requested, [key]: { other: 1000 } }, deps), undefined);
    });
}

const cases: Array<Record<"modelWindows" | "modelMaxOutputs", Record<string, number>>> = [{ modelWindows: {}, modelMaxOutputs: {} }, {
    modelWindows: { "custom": 70000.5, ignored: -1 }, modelMaxOutputs: { "custom": 4096.5 },
}];
for (const maps of cases) {
    test(`code 3 and the next launch agree with the child's parsed maps ${JSON.stringify(maps)}`, async (t) => {
        const { deps, watched, childEnv } = fixture(t);
        const requested = { ...opts, ...maps };
        const record = () => ({
            ...twin,
            modelWindows: parseLauncherModelWindows(childEnv()?.BILI_LAUNCHER_MODEL_WINDOWS),
            modelMaxOutputs: parseLauncherModelMaxOutputs(childEnv()?.BILI_LAUNCHER_MODEL_MAX_OUTPUTS),
        });
        deps.listAdoptCandidates = () => [record()];
        const handle = await ensureProxyRunning(requested, deps);
        assert.equal(handle.attached, true);
        assert.equal(handle.watcherRegistration, "ok");
        assert.deepEqual(watched, [twin.origin]);
        const env = childEnv();
        assert.ok(env);
        assert.equal(env.BILI_LAUNCHER_MODEL_WINDOWS, Object.keys(maps.modelWindows).length ? JSON.stringify(maps.modelWindows) : undefined);
        assert.equal(env.BILI_LAUNCHER_MODEL_MAX_OUTPUTS, Object.keys(maps.modelMaxOutputs).length ? JSON.stringify(maps.modelMaxOutputs) : undefined);
        deps.readInstanceFile = record;
        assert.equal((await findLiveAttachableInstance(requested, deps))?.instanceId, twin.instanceId);
    });
}

test("a failed identity write releases its slot and leaves no truncated UUID or log", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "bili-id-test-"));
    const home = path.join(dir, "code");
    fs.mkdirSync(home);
    t.after(() => { releaseOverlayLease(); fs.rmSync(dir, { recursive: true, force: true }); });
    const real = fs.writeSync;
    const stub = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer, offset: number) => {
        if (Buffer.isBuffer(bytes)) {
            if (offset === 0) return real(fd, bytes, offset, 3);
            throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        }
        throw new Error("unexpected write");
    });
    const prepare = () => prepareCodexHome({ codexHome: home, sharedSqlite: true, origin: twin.origin, caPath: "ca", manageRouting: false });
    assert.throws(prepare, /no space/);
    assert.equal(fs.existsSync(home + "-bili-s1/.bili-launch.lock"), false);
    assert.deepEqual(fs.readdirSync(home), []);
    const log = path.join(dir, "start.log");
    stampNewLog(log, "initial log line");
    assert.equal(fs.existsSync(log), false);
    stub.mock.restore();
    assert.equal(prepare(), home + "-bili-s1");
    assert.match(fs.readFileSync(path.join(home, "installation_id"), "utf8"), /^[0-9a-f-]{36}$/);
});

test("exclusive publication never replaces a racing creator, including without hard links", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "bili-publish-"));
    t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    const link = fs.linkSync;
    t.mock.method(fs, "copyFileSync", () => assert.fail("copy exposes an unfinished publication"));
    for (const fallback of [false, true]) {
        for (const rival of [true, false]) {
            const name = path.join(dir, "owner-" + fallback + "-" + rival);
            const stub = t.mock.method(fs, "linkSync", (a: string, b: string) => {
                assert.equal(fs.readFileSync(a, "utf8"), "one");
                assert.equal(fs.existsSync(b), false);
                if (rival) fs.writeFileSync(b, "two", { flag: "wx" });
                if (fallback) throw Object.assign(new Error("unavailable"), { code: "ENOTSUP" });
                return link(a, b);
            });
            assert.equal(publishExclusiveSync(name, "one", 0o600), !rival);
            assert.equal(stub.mock.callCount(), 1);
            stub.mock.restore();
            assert.equal(fs.readFileSync(name, "utf8"), rival ? "two" : "one");
        }
    }
    assert.equal(fs.readdirSync(dir).length, 4);
});

test("live host retries a failed lease unlink and a failed mutation guard unlink", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "bili-release-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lease = acquireSpawnLease(dir, "pi");
    assert.ok(lease);
    const unlink = fs.unlinkSync;
    let leaseFailures = 1;
    let guardFailures = 3;
    t.mock.method(fs, "unlinkSync", (file: string) => {
        if (file === lease.lockPath && leaseFailures > 0) leaseFailures--;
        else if (file.includes(".claim-") && guardFailures > 0) guardFailures--;
        else return unlink(file);
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    lease.release();
    assert.equal(leaseFailures + guardFailures, 0);
    const next = acquireSpawnLease(dir, "pi");
    assert.ok(next);
    lease.release();
    assert.ok(next.isCurrent());
    next.release();
    assert.deepEqual(fs.readdirSync(dir), []);
});

test("contended release authorizes only the exact lease and starting marker", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "bili-contended-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lease = acquireSpawnLease(dir, "pi");
    assert.ok(lease);
    const marker = path.join(dir, "proxy-starting");
    assert.ok(claimStartingMarker({ token: "mine", pid: process.pid, host: "localhost", port: 1, startedAt: 1 }, marker));
    const guards = [marker, lease.lockPath].map(file =>
        path.join(dir, "." + path.basename(file) + ".claim-" + process.pid + "-00000000-0000-0000-0000-000000000000"));
    for (const guard of guards) fs.writeFileSync(guard, "");
    clearStartingMarker("mine", marker);
    lease.release();
    assert.ok(fs.existsSync(marker) && fs.existsSync(lease.lockPath));
    assert.equal(acquireSpawnLease(dir, "pi"), null);
    for (const guard of guards) fs.unlinkSync(guard);
    const state = inspectStartingMarker(0, marker);
    assert.ok(state.kind === "stale");
    assert.ok(reclaimStartingMarker(state.raw, 0, marker));
    const original = fs.readFileSync(lease.lockPath, "utf8");
    fs.writeFileSync(lease.lockPath, JSON.stringify({ ...JSON.parse(original), token: "successor" }));
    assert.equal(acquireSpawnLease(dir, "pi"), null);
    fs.writeFileSync(lease.lockPath, original);
    const next = acquireSpawnLease(dir, "pi");
    assert.ok(next);
    next.release();
    assert.deepEqual(fs.readdirSync(dir), []);
});

test("a linkless publisher exposes only complete bytes and excludes a racing publisher", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "bili-rename-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "spawn-lease-pi.lock");
    const rename = fs.renameSync;
    const payload = JSON.stringify({ lane: "pi", pid: process.pid, token: "one" });
    t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("unsupported"), { code: "EPERM" }); });
    const publication = t.mock.method(fs, "renameSync", (tmp: string, dest: string) => {
        assert.equal(dest, file);
        assert.equal(fs.existsSync(dest), false);
        assert.equal(fs.readFileSync(tmp, "utf8"), payload);
        assert.equal(acquireSpawnLease(dir, "pi"), null, "reentrant contender must not publish");
        assert.equal(fs.existsSync(dest), false);
        rename(tmp, dest);
    });
    assert.ok(publishExclusiveSync(file, payload, 0o600));
    assert.equal(publication.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, "utf8"), payload);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
});

const explicit = { ...opts, modelWindows: windows, modelMaxOutputs: outputs };
const peer = { ...twin, modelWindows: windows, modelMaxOutputs: outputs };
const newer = { ...healthy, version: "9999.0.0" };
const drift = { ...peer, codeFingerprint: "different" };
const otherPort = { ...peer, port: 18791, origin: "http://127.0.0.1:18791" };
const released = { ...peer, portReleasedAt: 0 };

for (const retry of [false, true]) {
    for (const kind of ["released", "busy", "manual", "unreachable", "mismatched", "not-ok", "attachable"] as const) {
        test(`lease ${retry ? "retry" : "first claim"} rechecks ${kind} peer before spawn`, async t => {
            const { deps, publish, childEnv, watched } = fixture(t);
            let attempts = 0;
            deps.acquireSpawnLease = (dir, lane) => {
                assert.ok(readStartingMarker(), "owns the global slot before checking the lane");
                if (++attempts === 1 && retry) return null;
                const lease = acquireSpawnLease(dir, lane);
                assert.ok(lease);
                // A healthy, incompatible writer must not mask its draining neighbor.
                const allowed = { ...drift, instanceId: "first", origin: "http://localhost:18790" };
                const candidate = kind === "released" ? released : kind === "manual" ? { ...drift, lane: undefined }
                    : kind === "busy" ? drift : peer;
                publish([allowed, candidate]);
                return lease;
            };
            deps.fetchHealthInfo = async origin => {
                if (origin !== peer.origin) return { ...healthy, instanceId: "first" };
                if (kind === "busy" || kind === "unreachable") return undefined;
                if (kind === "mismatched") return { ...healthy, pid: peer.pid + 1 };
                return { ...healthy, ok: kind !== "not-ok" };
            };
            deps.isConnectable = async origin => origin !== peer.origin || kind !== "unreachable";
            const launch = ensureProxyRunning(explicit, deps);
            if (kind === "attachable") {
                assert.equal((await launch).attached, true);
                assert.deepEqual(watched, [peer.origin]);
            } else {
                await assert.rejects(launch, kind === "manual" ? /no lane declared/ : kind === "busy" ? /wedged/ : /still draining/);
                assert.deepEqual(watched, []);
            }
            assert.equal(attempts, retry ? 2 : 1);
            assert.equal(childEnv(), undefined);
            assert.equal(readStartingMarker(), undefined);
            assert.ok(!fs.readdirSync(path.dirname(startingMarkerPath())).some(name => name.endsWith(".lock")));
        });
    }
}

test("a lease replaced during discovery prevents spawn and cleanup preserves the successor", async t => {
    const { deps, childEnv } = fixture(t);
    let file = "";
    deps.acquireSpawnLease = (dir, lane) => {
        const lease = acquireSpawnLease(dir, lane);
        assert.ok(lease);
        file = lease.lockPath;
        return lease;
    };
    deps.listRegistryInstances = () => {
        if (file) fs.writeFileSync(file, JSON.stringify({ token: "successor", pid: process.pid }));
        return [];
    };
    await assert.rejects(ensureProxyRunning(explicit, deps), /lost spawn lease/);
    assert.equal(childEnv(), undefined);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, "successor");
    assert.equal(readStartingMarker(), undefined);
});

for (const [name, candidate, health, connected] of [
    ["released", released, undefined, true],
    ["wrong port", otherPort, healthy, true],
    ["wrong instance", peer, { ...healthy, instanceId: "replacement" }, true],
    ["wrong pid", peer, { ...healthy, pid: process.pid + 100 }, true],
    ["not ok", peer, { ...healthy, ok: false }, true],
    ["unarmed watchdog", peer, { ...healthy, watchdog: { armed: false } }, true],
    ["TCP unavailable despite health", peer, healthy, false],
    ["unreachable", peer, undefined, false],
    ["wrong lane", { ...peer, lane: "pi" }, healthy, true],
    ["different build without evidence", drift, undefined, true],
    ["newer wrong instance", drift, { ...newer, instanceId: "replacement" }, true],
    ["newer wrong shape", { ...drift, modelWindows: {} }, newer, true],
] as const) {
    test(`code 3 refuses ${name} without registering a watcher`, async (t) => {
        const { deps, watched } = fixture(t);
        deps.listAdoptCandidates = () => [candidate];
        deps.fetchHealthInfo = async () => health;
        deps.isConnectable = async () => connected;
        await assert.rejects(ensureProxyRunning(explicit, deps), /code 3 \(twin-collision signal\)/);
        assert.deepEqual(watched, []);
    });
}

test("a released registry entry overrides its stale origin record even on silent TCP", async (t) => {
    const { deps, publish } = fixture(t);
    deps.readInstanceFile = () => peer;
    deps.fetchHealthInfo = async () => undefined;
    publish([released]);
    assert.equal(await findLiveAttachableInstance(explicit, deps), undefined);
    publish([peer]);
    assert.equal((await findLiveAttachableInstance(explicit, deps))?.instanceId, peer.instanceId);
});

test("a released writer still blocks spawn until its process exits", async (t) => {
    const { deps, publish, watched, childEnv } = fixture(t);
    publish([released]);
    deps.isPidAlive = () => true;
    await assert.rejects(ensureProxyRunning(explicit, deps), /still draining/);
    assert.equal(childEnv(), undefined);
    assert.deepEqual(watched, []);
    deps.isPidAlive = () => false;
    deps.listAdoptCandidates = () => [peer];
    assert.equal((await ensureProxyRunning(explicit, deps)).attached, true);
    assert.ok(childEnv());
});

test("code 3 rediscovers a late publisher but rejects a stale PID and a released marker", async (t) => {
    const { deps, watched, publish } = fixture(t);
    let probes = 0;
    deps.listAdoptCandidates = () => { publish([released]); return []; };
    deps.sleep = async () => {
        if (++probes === 2) publish([peer]);
        if (probes > 3) assert.fail("late holder was missed");
    };
    deps.fetchHealthInfo = async () => probes === 2 ? { ...healthy, pid: process.pid + 100 } : healthy;
    assert.equal((await ensureProxyRunning(explicit, deps)).attached, true);
    assert.equal(probes, 3);
    assert.deepEqual(watched, [peer.origin]);
});

test("code 3 keeps silent TCP, legacy health, newer adoption and unpinned fallback", async (t) => {
    const { deps, watched, diag } = fixture(t);
    for (const [candidate, health] of [[peer, undefined], [peer, { ok: true, watchdog: { armed: true } }], [drift, newer], [otherPort, healthy]] as const) {
        deps.listAdoptCandidates = () => [candidate];
        deps.fetchHealthInfo = async () => health;
        assert.equal((await ensureProxyRunning({ ...explicit, strictPort: false }, deps)).origin, candidate.origin);
    }
    assert.deepEqual(watched, [peer.origin, peer.origin, peer.origin, otherPort.origin]);
    assert.ok(diag.some((line) => line.includes("adopting serving twin") && line.includes("strictly NEWER")));
});

test("code 3 diagnoses same-lane rejection without recommending attach-only mode for a shape mismatch", async (t) => {
    const { deps, watched } = fixture(t);
    deps.listAdoptCandidates = () => [{ ...peer, modelMaxOutputs: {} }];
    await assert.rejects(ensureProxyRunning(explicit, deps), (err: Error) => {
        assert.match(err.message, /model-max-outputs-mismatch/);
        assert.ok(err.message.includes(`pid ${peer.pid}`));
        assert.doesNotMatch(err.message, /kill |BILI_NATIVE_ATTACH_EXTERNAL/i);
        return true;
    });
    assert.deepEqual(watched, []);
});

test("an unrelated responder retains the foreign-process diagnosis", async (t) => {
    const { deps, watched } = fixture(t);
    deps.listAdoptCandidates = () => [{ ...peer, modelMaxOutputs: {} }];
    deps.fetchHealthInfo = async () => ({ ...healthy, pid: process.pid + 100, instanceId: "stranger" });
    await assert.rejects(ensureProxyRunning(explicit, deps), /held by a different process.*BILI_NATIVE_ATTACH_EXTERNAL/);
    assert.deepEqual(watched, []);
});
