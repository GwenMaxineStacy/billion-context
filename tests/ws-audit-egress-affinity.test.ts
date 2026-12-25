// KDD #25 (owner ruling 2026-11-26, docs/egress-plane.md §11):
//   - under egressPlane, prefix-affinity persistence is retired: the
//     explicit-ID branch is gated OFF, file→kv migration and kv/file writes
//     are gated OFF, and legacy JSON hydration stays read-only;
//   - cross-restart chain continuity loss on the eg plane is an explicit,
//     accepted owner ruling — chains are NOT rebuilt from `egress_flow` on boot.
process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { _resetAffinityPersistForTest, flushPrefixAffinity, hydrateAffinityUnified, hydratePrefixAffinity, scheduleAffinityPersist } from "../src/affinity-persist.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { stateDir } from "../src/paths.ts";

const MODEL = "claude-test";
const IDENTIFIED = "p1";
const ANON = "anon-chain";
const hermetic = mkdtempSync(join(tmpdir(), "ws-eg-kdd25-"));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = join(hermetic, key);
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");

function rmBestEffort(p: string): void {
    try { rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
}

function clearChains(): void {
    for (const entry of prefixAffinity.exportSnapshot()) prefixAffinity.forget(entry.sessionId);
}

function prefixPath(): string {
    return join(stateDir(), "prefix-affinity.json");
}

function history(count: number): Array<{ role: string; content: string }> {
    return Array.from({ length: count }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `message-${i} ${"x".repeat(48)}-${i}` }));
}

function kvNamespaces(dbPath: string): string[] {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        return (db.prepare("SELECT namespace FROM kv_store").all() as Array<{ namespace: string }>).map((r) => r.namespace);
    } finally {
        db.close();
    }
}

test.after(() => {
    clearChains();
    _resetAffinityPersistForTest();
    _resetSessionsForTest();
    _resetStoreForTest();
    rmBestEffort(hermetic);
});

test("KDD #25 end-to-end: explicit-ID chains are not tracked under egressPlane, nothing persists, and restart never rebuilds from egress_flow", async () => {
    const dir = join(hermetic, "run1");
    mkdirSync(dir, { recursive: true });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = join(hermetic, key);
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    clearChains();
    _resetAffinityPersistForTest();

    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 10 });
    _setStoreForTest(store);
    _setForTest({});
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "chat_test", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const uaddr = upstream.address();
    assert(uaddr && typeof uaddr === "object");
    const upstreamUrl = `http://127.0.0.1:${uaddr.port}`;
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstreamUrl, routes: { [upstreamUrl]: { models: { [MODEL]: { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: false, injectNudge: false, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const paddr = proxy.address();
    assert(paddr && typeof paddr === "object");
    const base = `http://127.0.0.1:${paddr.port}/bili/${upstreamUrl}/v1/chat/completions`;
    const dbPath = join(dir, "sessions", "index.db");

    try {
        const sendTurn = async (n: number): Promise<void> => {
            const msgs = history(n);
            const res = await fetch(base, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": IDENTIFIED },
                body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages: msgs, biliMsgIds: msgs.map((_, i) => `${IDENTIFIED}-id-${i}`) }),
            });
            const text = await res.text();
            assert.equal(res.status, 200, text);
        };
        await sendTurn(5);
        assert.equal(peekSession(IDENTIFIED)?.metadata.egressAuthority, true, "egress authority armed on identified session");
        // The latch happens inside prepareOpenai (after handle.ts's affinity
        // note on the arming turn). Once armed, subsequent turns must never
        // note the explicit-ID chain again.
        prefixAffinity.forget(IDENTIFIED);
        await sendTurn(7);
        assert.equal(prefixAffinity.peekChain(IDENTIFIED), undefined, "KDD #25: explicit-ID prefixAffinity branch is gated OFF under egressPlane");
        const msgs = history(5);
        prefixAffinity.note(ANON, msgs.length, "h-tail", msgs.map((_, i) => `h${i}`), false);
        scheduleAffinityPersist();
        await flushPrefixAffinity();
        assert.ok(!kvNamespaces(dbPath).includes("prefix-affinity"), "no prefix-affinity kv namespace under eg mode");
        assert.equal(existsSync(prefixPath()), false, "no legacy prefix-affinity.json written");
    } finally {
        proxy.close(); proxy.closeIdleConnections?.();
        upstream.close(); upstream.closeIdleConnections?.();
        await Promise.all([once(proxy, "close"), once(upstream, "close")]);
        store.closeQuietly();
        _setStoreForTest(new SessionStore({ enabled: false }));
    }

    // Simulate restart: leave the identified session's egress_flow I rows in
    // SQLite AND put a legacy JSON file on disk. Hydration may read the legacy
    // file into memory (KDD #25 read-only hydration source), must NOT write it
    // back to kv, and must NOT reconstruct egress_flow sessions' chains.
    const stateHome = process.env.XDG_STATE_HOME!;
    const legacyFile = join(stateHome, "billion-context", "prefix-affinity.json");
    mkdirSync(join(stateHome, "billion-context"), { recursive: true });
    writeFileSync(legacyFile, JSON.stringify({ version: 1, entries: [{ sessionId: "legacy-disk-only", depth: 5, tailHash: "deadbeef", itemHashes: ["a", "b", "c"], lastSeen: Date.now(), identified: false }] }));
    clearChains();
    _resetAffinityPersistForTest();
    _resetSessionsForTest();

    const store2 = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 10 });
    _setStoreForTest(store2);
    try {
        await hydrateAffinityUnified();
        hydratePrefixAffinity();
        assert.equal(prefixAffinity.peekChain(IDENTIFIED), undefined, "chains are never reconstructed from egress_flow under eg mode");
        assert.ok(prefixAffinity.peekChain("legacy-disk-only"), "legacy JSON file remains a read-only hydration source");
        await flushPrefixAffinity();
        assert.ok(!kvNamespaces(dbPath).includes("prefix-affinity"), "no file→kv migration under eg mode");
    } finally {
        store2.closeQuietly();
        _setStoreForTest(new SessionStore({ enabled: false }));
    }
});
