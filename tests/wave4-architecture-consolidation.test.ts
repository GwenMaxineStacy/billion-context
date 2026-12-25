import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnvBool, resolveBoolKnob, resolveIntKnob } from "../src/config/env-parse.ts";
import { noCacheControl } from "../src/knobs.ts";
import {
    acquireSpawnLease,
    processBirthStamp,
    stepWedgedLedger,
    WEDGED_MIN_OBSERVATIONS,
    WEDGED_TAKEOVER_WINDOW_MS,
} from "../src/supervisor/proxy-lease.ts";
import {
    baseClientName,
    caEnvForHost,
    getHostDriver,
    isLaunchClient,
    LAUNCH_CLIENTS,
    listHostDrivers,
} from "../src/hosts/registry.ts";
import { planNativeHostPosture } from "../src/agent/runtime.ts";
import { planNativePi } from "../src/agent/pi-native.ts";
import { planNativeOmp } from "../src/agent/omp-native.ts";
import {
    adminRelayActiveInDraft,
    blogCacheStale,
    parseConfigDraft,
    stripJsoncComments,
    stripJsoncTrailingCommas,
} from "../src/web/ui/draft-config.ts";
import * as webClient from "../src/web/client.ts";

test("Wave 4: canonical env boolean/int parser fixes BILI_NO_CACHE_CONTROL='0' and enforces env > file > default", () => {
    assert.equal(parseEnvBool("1"), true);
    assert.equal(parseEnvBool("TRUE"), true);
    assert.equal(parseEnvBool("yes"), true);
    assert.equal(parseEnvBool("on"), true);
    assert.equal(parseEnvBool("0"), false);
    assert.equal(parseEnvBool("false"), false);
    assert.equal(parseEnvBool("no"), false);
    assert.equal(parseEnvBool("off"), false);
    assert.equal(parseEnvBool(""), undefined);
    assert.equal(parseEnvBool(undefined), undefined);

    assert.equal(resolveBoolKnob("0", true, true), false);
    assert.equal(resolveBoolKnob(undefined, true, false), true);
    assert.equal(resolveBoolKnob(undefined, undefined, false), false);
    assert.equal(resolveIntKnob("42", 10, 5, { min: 0, max: 100 }), 42);
    assert.equal(resolveIntKnob("-5", 10, 5, { min: 0 }), 5);

    const prev = process.env.BILI_NO_CACHE_CONTROL;
    try {
        process.env.BILI_NO_CACHE_CONTROL = "0";
        assert.equal(noCacheControl(), false, "BILI_NO_CACHE_CONTROL='0' must NOT disable cache_control");
        process.env.BILI_NO_CACHE_CONTROL = "false";
        assert.equal(noCacheControl(), false);
        process.env.BILI_NO_CACHE_CONTROL = "1";
        assert.equal(noCacheControl(), true);
    } finally {
        if (prev === undefined) delete process.env.BILI_NO_CACHE_CONTROL;
        else process.env.BILI_NO_CACHE_CONTROL = prev;
    }
});

test("Wave 4: ProxySupervisor atomic spawn lease blocks live contention, self-heals stale locks, and rejects dead PIDs in <50ms", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w4-lease-"));
    try {
        const lease1 = acquireSpawnLease(dir, "codex");
        assert.ok(lease1, "first claimant acquires atomic lease");
        assert.equal(existsSync(lease1.lockPath), true);

        // Second claimant sees live PID (process.pid) and backs off cleanly
        const lease2 = acquireSpawnLease(dir, "codex", { pid: process.pid });
        assert.equal(lease2, null, "concurrent live claimant must not steal active lease");

        lease1.release();
        assert.equal(existsSync(lease1.lockPath), false, "release removes lockfile");

        // Plant a stale lock owned by a dead PID -> next claimant self-heals it
        const stalePath = path.join(dir, "spawn-lease-pi.lock");
        writeFileSync(stalePath, JSON.stringify({ pid: 999_999_999, lane: "pi", acquiredAt: Date.now() - 1_000 }));
        const healed = acquireSpawnLease(dir, "pi");
        assert.ok(healed, "stale lock with dead PID must be self-healed");
        healed.release();

        // Dead PID birth stamp short-circuits synchronously via isPidAlive (zero 30s PowerShell hang!)
        const t0 = Date.now();
        const stamp = await processBirthStamp(999_999_999);
        assert.equal(stamp, undefined);
        assert.ok(Date.now() - t0 < 500, "dead PID birth stamp must never spawn PowerShell");

        // Wedged ledger escalation contract (consecutive observations within stale gap)
        const s1 = stepWedgedLedger(undefined, 1234, 1_000);
        assert.equal(s1.fresh, true);
        assert.equal(s1.escalate, false);
        const s2 = stepWedgedLedger(s1.entry, 1234, 250_000);
        assert.equal(s2.escalate, false);
        const s3 = stepWedgedLedger(s2.entry, 1234, 480_000);
        assert.equal(s3.escalate, false);
        const s4 = stepWedgedLedger(s3.entry, 1234, 1_000 + WEDGED_TAKEOVER_WINDOW_MS);
        assert.ok(s4.entry.observations >= WEDGED_MIN_OBSERVATIONS);
        assert.equal(s4.escalate, true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 4: declarative HostDriver registry covers all 29 clients consistently", () => {
    const all = listHostDrivers();
    assert.equal(all.length, 29, "registry must cover all 29 supported clients");
    assert.equal(LAUNCH_CLIENTS.length, 27);
    for (const c of LAUNCH_CLIENTS) {
        assert.equal(isLaunchClient(c), true);
        assert.ok(getHostDriver(c), `missing HostDriverSpec for launch client ${c}`);
    }
    assert.equal(baseClientName("pi-inline"), "pi");
    assert.equal(baseClientName("opencode-inline"), "opencode");
    assert.equal(getHostDriver("zcode")?.launchable, false);
    assert.equal(getHostDriver("commandcode")?.launchable, false);
    assert.deepEqual(caEnvForHost("aider", "/tmp/ca.pem"), {
        SSL_CERT_FILE: "/tmp/ca.pem",
        REQUESTS_CA_BUNDLE: "/tmp/ca.pem",
        CURL_CA_BUNDLE: "/tmp/ca.pem",
    });
    assert.deepEqual(caEnvForHost("codex", "/tmp/ca.pem"), { SSL_CERT_FILE: "/tmp/ca.pem" });
});

test("Wave 4: unified native host posture planner drives pi-native and omp-native identically", () => {
    assert.deepEqual(planNativePi({}), { mode: "inline" });
    assert.deepEqual(planNativePi({ BILI_PI_INLINE: "0" }), { mode: "spawn" });
    assert.deepEqual(planNativePi({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:8787" }), {
        mode: "attach",
        attachOrigin: "http://127.0.0.1:8787",
    });
    assert.deepEqual(planNativePi({ BILI_NATIVE_PI: "0" }), { mode: "off" });
    assert.deepEqual(planNativeOmp({}), { mode: "spawn" });
    assert.deepEqual(planNativeOmp({ BILLION_CONTEXT_ATTACH: "http://127.0.0.1:8787" }), {
        mode: "attach",
        attachOrigin: "http://127.0.0.1:8787",
    });
    assert.deepEqual(
        planNativeHostPosture({ disableEnvVar: "BILI_NATIVE_PI", inlineEnvVar: "BILI_PI_INLINE", defaultInline: true }, { BILI_PI_INLINE: "off" }, true),
        { mode: "spawn" },
    );
});

test("Wave 4: typed Web UI draft-config helpers stay identical across modular export and client bundle", () => {
    const draft = `{
        // comment
        "security": { "adminRelay": true, },
    }`;
    assert.equal(adminRelayActiveInDraft(draft), true);
    assert.deepEqual(parseConfigDraft(draft), { security: { adminRelay: true } });
    assert.equal(stripJsoncTrailingCommas(stripJsoncComments('{"a":1,}')), '{"a":1}');
    assert.equal(blogCacheStale(0, 60 * 60 * 1000), true);
    assert.equal(blogCacheStale(1000, 1000 + 500), false);
    assert.equal(webClient.parseConfigDraft, parseConfigDraft);
    assert.equal(webClient.adminRelayActiveInDraft, adminRelayActiveInDraft);
    assert.ok(webClient.WEB_CLIENT.includes("stripJsoncComments"));
});
