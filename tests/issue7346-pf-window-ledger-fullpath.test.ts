// #7346 full-path regression after server watermark retirement. An older
// host can still echo count/tail hints. The proxy must read the full log,
// preserve its prefix and never claim that the old fast path ran.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { closeServers } from "./server-close-guard.ts";

const ROLLOUT_ENV = "BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK";
const UNIFIED_ENV = "BILI_STORAGE_UNIFIED";

interface Capture { raw: string; headerKeys: string[] }

function makeUpstream(sink: Capture[]) {
    return http.createServer((req, res) => {
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => {
            sink.push({ raw: data, headerKeys: Object.keys(req.headers).map((k) => k.toLowerCase()) });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-test", object: "chat.completion", created: 1, model: "model-test",
                choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 },
            }));
        });
    });
}

interface Harness { root: string; captured: Capture[]; upstream: http.Server; store: SessionStore }

function makeHarness(tag: string): Harness {
    _resetStoreForTest();
    _resetPluginStateForTest();
    _resetSessionsForTest();
    const root = mkdtempSync(path.join(os.tmpdir(), `pfwp-${tag}-`));
    for (const k of ["HOME", "APPHOME", "HERMES_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[k] = root;
    // enabled:true so the store opens its shadow (the constructor gates the
    // shadow on this.enabled && !unifiedBlockedByEncryption).
    const store = new SessionStore({ dir: path.join(root, "sessions"), enabled: true });
    _setStoreForTest(store);
    const captured: Capture[] = [];
    return { root, store, captured, upstream: makeUpstream(captured) };
}

async function bringUp(h: Harness) {
    h.upstream.listen(0, "127.0.0.1");
    await once(h.upstream, "listening");
    const uaddr = h.upstream.address();
    assert(uaddr && typeof uaddr === "object");
    const upstreamUrl = `http://127.0.0.1:${uaddr.port}`;
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { "model-test": { context: 64_000 } } } },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true, debug: true, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const paddr = proxy.address();
    assert(paddr && typeof paddr === "object");
    return { proxy, origin: `http://127.0.0.1:${paddr.port}`, upstreamUrl };
}

// A small side request, a full resend, then a resend with legacy hints.
function scriptTurns(): Array<{ messages: unknown[]; max_tokens: number; stream: boolean }> {
    const lines = ["alpha", "beta", "gamma"];
    const turns: Array<{ messages: unknown[]; max_tokens: number; stream: boolean }> = [];
    for (let t = 0; t < lines.length; t++) {
        const history: unknown[] = [{ role: "system", content: "You are TestBuddy v2." }];
        for (let i = 0; i <= t; i++) {
            history.push({ role: "user", content: lines[i] });
            if (i < t) history.push({ role: "assistant", content: `ack ${i}` });
        }
        turns.push({ messages: history, max_tokens: t === 0 ? 4_096 : 64_000, stream: false });
    }
    return turns;
}

function idOf(el: unknown): string {
    const s = JSON.stringify(el);
    let h = 0x811c9dc5;
    for (let k = 0; k < s.length; k++) {
        h ^= s.charCodeAt(k);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `eid-${h.toString(16)}`;
}

async function runClient(origin: string, upstreamUrl: string, sid: string, turns: Array<{ messages: unknown[]; max_tokens: number; stream: boolean }>): Promise<(number | null)[]> {
    const stamps: (number | null)[] = [];
    for (let i = 0; i < turns.length; i++) {
        const headers: Record<string, string> = {
            "content-type": "application/json",
            "x-acp-session": sid,
            "x-bili-plugin": "dsh",
        };
        const prev = i === 2 ? turns[i - 1].messages.length : null;
        if (prev !== null && prev !== undefined) headers["x-bili-pf-count"] = String(prev);
        const ids = (turns[i].messages as unknown[]).map(idOf);
        if (prev !== null && prev !== undefined && ids.length >= prev) {
            headers["x-bili-pf-tail-ids"] = ids.slice(prev - 1).map(encodeURIComponent).join(",");
        }
        const res = await fetch(`${origin}/bili/${upstreamUrl}/v1/chat/completions`, {
            method: "POST", headers, body: JSON.stringify(turns[i]),
        });
        assert.equal(res.status, 200, `turn ${i}: proxy answers 200`);
        const s = res.headers.get("x-bili-pf-seq");
        stamps.push(s !== null && /^\d+$/.test(s) ? Number(s) : null);
        await res.arrayBuffer();
    }
    return stamps;
}

/** Windows cannot unlink a directory while index.db is open (the shadow
 *  UnifiedStore holds a file lock); rmSync with bounded retries, swallowed on
 *  persistent EBUSY (same pattern as #3397/#4986/#6780). */
function rmBestEffort(p: string): void {
    try {
        rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir on a Windows runner is harmless */
    }
}

test("#7346 full-path: stale watermark hints cannot sweep the full resend prefix", async () => {
    const savedRollout = process.env[ROLLOUT_ENV];
    const savedUnified = process.env[UNIFIED_ENV];
    const roots: string[] = [];
    const sid = "7346-fullpath-sid";
    let h0: Harness | undefined;
    let proxy: http.Server | undefined;
    try {
        process.env[ROLLOUT_ENV] = "1";
        process.env[UNIFIED_ENV] = "shadow";
        h0 = makeHarness("fullpath");
        roots.push(h0.root);
        const h = await bringUp(h0);
        proxy = h.proxy;
        const stamps = await runClient(h.origin, h.upstreamUrl, sid, scriptTurns());
        assert.deepEqual(stamps, [null, null, null]);
        assert.equal(h0.captured.length, 3);
        assert.ok(h0.captured.every(c => !c.headerKeys.some(k => k.startsWith("x-bili-pf-"))));
        assert.ok(await h0.store.afterNextFlush(sid));
        h0.store.cancelAll();
        // Query the ledger in a separate reader connection (SQLite WAL allows
        // concurrent readers while the proxy's writer is open).
        const db = UnifiedStore.open(path.join(h0.root, "sessions", "index.db"));
        try {
            const rows = db.getMessages(sid);
            assert.equal(rows.length, 5);
            assert.deepEqual(rows.map(r => JSON.parse(r.content).text),
                ["alpha", "ack 0", "beta", "ack 1", "gamma"]);
        } finally {
            db.close();
        }
    } finally {
        if (h0) await closeServers(proxy ? [proxy, h0.upstream] : [h0.upstream], "7346 fullpath");
        if (savedRollout === undefined) delete process.env[ROLLOUT_ENV];
        else process.env[ROLLOUT_ENV] = savedRollout;
        if (savedUnified === undefined) delete process.env[UNIFIED_ENV];
        else process.env[UNIFIED_ENV] = savedUnified;
        // Release the shadow's index.db handle before cleanup — Windows cannot
        // unlink a directory while the SQLite file is locked (#3397 class).
        h0?.store.closeQuietly();
        for (const root of roots) rmBestEffort(root);
    }
});
