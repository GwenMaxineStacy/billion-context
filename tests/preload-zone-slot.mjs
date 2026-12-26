// CI-only preload (#3182 fix): assign the running test file its own zone
// port band. run-ci-tests.mjs loads this via --import before every per-file
// child process; node --test runs each file in its own process, so scanning
// process.argv identifies THIS file unambiguously. Setting BILI_ZONE_PORT in
// the test process propagates to spawned daemons (children inherit the env)
// and to every assertion via resolveZonePortBase(process.env) — see
// port-zone-live.test.ts / claude-native.test.ts.
//
// Outside CI (plain `npm test`) this file is never loaded and nothing
// changes: the default 18787 base keeps working exactly as before.
import { LIVE_FILES, zonePortForSlot } from "../scripts/live-files.mjs";

const argvFile = process.argv
    .map((a) => a.replace(/\\/g, "/"))
    .find((a) => /(^|\/)tests\/[^/]+\.test\.ts$/.test(a));
if (argvFile) {
    const rel = argvFile.slice(argvFile.indexOf("tests/"));
    const slot = LIVE_FILES.indexOf(rel);
    if (slot >= 0) process.env.BILI_ZONE_PORT = String(zonePortForSlot(slot));
    // TAP can stall behind one file long after its assertions have passed.
    // Report the live child and resource types without changing timeouts,
    // exposing arguments, or keeping an otherwise drained worker alive.
    if (process.env.CI_TEST_SHARD && process.env.NODE_TEST_CONTEXT) {
        const started = Date.now();
        setInterval(() => {
            const counts = new Map();
            for (const type of process.getActiveResourcesInfo()) counts.set(type, (counts.get(type) ?? 0) + 1);
            console.error(`[ci-tests] still running ${rel} pid=${process.pid} elapsed=${Date.now() - started}ms resources=${JSON.stringify(Object.fromEntries(counts))}`);
        }, 90_000).unref();
    }
}
