import assert from "node:assert/strict";
import fs from "node:fs";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { entryScriptFingerprint, type ProxyInstanceFile } from "../src/instance.js";
import { ensureProxyRunning, findLiveAttachableInstance, type LauncherDeps } from "../src/launcher.js";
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
    process.env = {
        ...original, BILI_MITM: "0", ACP_PASSTHROUGH: "0",
        BILI_LAUNCHER_MODEL_WINDOWS: JSON.stringify(windows),
        BILI_LAUNCHER_MODEL_MAX_OUTPUTS: JSON.stringify(outputs),
    };
    t.after(() => { process.env = original; });
    let registry: ProxyInstanceFile[] = [];
    let spawned: NodeJS.ProcessEnv | undefined;
    let time = 0;
    const watched: string[] = [];
    const diag: string[] = [];
    // Keep the registry, starting marker and child stdio entirely in memory.
    t.mock.method(fs, "readFileSync", (file: fs.PathLike) => {
        if (String(file).endsWith("instances.json")) return JSON.stringify({ instances: registry });
        throw new Error("absent");
    });
    t.mock.method(fs, "readdirSync", () => []);
    t.mock.method(fs, "statSync", () => { throw new Error("absent"); });
    t.mock.method(fs, "mkdirSync", () => undefined);
    t.mock.method(fs, "openSync", () => 10001);
    t.mock.method(fs, "fstatSync", () => ({ size: 0 }));
    t.mock.method(fs, "writeSync", () => 0);
    t.mock.method(fs, "fsyncSync", () => undefined);
    t.mock.method(fs, "closeSync", () => undefined);
    const deps: LauncherDeps = {
        scriptPath, nodeRuntime: process.execPath,
        resolveAttachExternal: () => false, resolveAttachPolicy: () => "own-lane",
        resolveAttachUrl: () => undefined, attachLanePriority: () => [],
        readInstanceFile: () => undefined, listRegistryInstances: () => [],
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

const explicit = { ...opts, modelWindows: windows, modelMaxOutputs: outputs };
const peer = { ...twin, modelWindows: windows, modelMaxOutputs: outputs };
const newer = { ...healthy, version: "9999.0.0" };
const drift = { ...peer, codeFingerprint: "different" };
const otherPort = { ...peer, port: 18791, origin: "http://127.0.0.1:18791" };
const released = { ...peer, portReleasedAt: 0 };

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
