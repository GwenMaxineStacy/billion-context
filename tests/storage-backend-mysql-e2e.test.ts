import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore } from "../src/persist.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { openBackend } from "../src/storage/backend.ts";

const CORPUS_ROOT = path.resolve(import.meta.dirname, "golden/storage-corpus");

async function loadCorpusCase(dir: string, name: string, id: string, protocol: string) {
    fs.cpSync(path.join(CORPUS_ROOT, name), path.join(dir, name), { recursive: true });
    const loader = new SessionStore({ dir: path.join(dir, name), debounceMs: 1, enabled: true });
    const loaded = loader.loadSync(id, { protocol, upstreamOrigin: "http://127.0.0.1:8199" });
    loader.cancelAll();
    await loader.closeQuietlyAsync();
    assert.ok(loaded, `${name}: corpus loadSync returned null`);
    return loaded;
}

test("legacy MySQL configuration is rejected before opening storage", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-retired-backend-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await assert.rejects(openBackend("mysql", ""), /MySQL backend removed/);
    const removed = /storage\.backend="mysql" is no longer supported/;
    await assert.rejects(UnifiedShadow.openAsync(dir, { BILI_STORAGE_BACKEND: "mysql" }), removed);
    await assert.rejects(UnifiedShadow.openAsync(dir, {}, undefined, "full", undefined, "mysql"), removed);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test("SQLite full mode saves the session, writes an envelope and restarts warm", async () => {
    const prevEnv = process.env;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-sqlite-e2e-"));
    const sid = "sqlite-e2e";
    process.env = {
        ...prevEnv,
        BILI_PERSIST_ZSTD: "0",
        BILI_CONFIG_FILE: path.join(dir, "no-config.json"),
        BILI_STORAGE_UNIFIED: "full",
        BILI_STORAGE_BACKEND: "sqlite",
        BILI_STORAGE_JSON_WRITER: "1",
    };
    let store: SessionStore | undefined;
    let reopen: SessionStore | undefined;
    try {
        // A corpus session folded once (deadrefs case has blocks + contents).
        const corpus = await loadCorpusCase(dir, "deadrefs", "corpus-deadrefs", "anthropic");
        corpus.id = sid;
        corpus.metadata.label = sid;
        // The folded corpus may have no live tail. Seed real rows for the fork and restart checks.
        const text = "原始数据\r\nwith whitespace  ";
        corpus.lastMessages = [{ id: "live", role: "user", contentType: "text", text }];
        corpus.lastMessagesFolded = false;

        store = new SessionStore({ dir, debounceMs: 0, enabled: true });
        await store.ready();
        const shadow = (store as unknown as { shadow?: UnifiedShadow }).shadow;
        assert.ok(shadow, "SQLite sidecar must attach after ready()");
        assert.equal(shadow.isAsyncBackend, false);
        await store.writeNow(corpus);

        const envelope = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).find((file) =>
            file.endsWith(".json") && !file.endsWith(".content-store.json") &&
            fs.readFileSync(path.join(dir, file), "utf8").includes(JSON.stringify(sid)),
        );
        assert.ok(envelope, "a JSON envelope must be written for the saved session");

        // The backend holds the session view (async twin): same id, fold
        // blocks intact (the corpus case carries blocks + contents).
        const view = await shadow.viewForAsync(sid);
        assert.ok(view, "viewForAsync must serve the ingested session");
        const viewAny = view as unknown as { id?: string; state?: { blocks?: unknown[] } };
        assert.equal(viewAny.id, sid, "backend view id");
        assert.ok(Array.isArray(viewAny.state?.blocks) && (viewAny.state?.blocks?.length ?? 0) > 0, "backend view keeps the fold blocks");

        // Replicas through the async twins.
        const cp = await store.createReplica(sid, { label: "sqlite-e2e" });
        assert.match(cp.cp_id, /^cp-/);
        const listed = await store.listReplicas(sid);
        assert.ok(listed.some((r) => r.cp_id === cp.cp_id));
        const restored = await store.restoreReplica(cp.cp_id);
        assert.equal(restored.restoredFrom, sid);
        assert.equal(await store.deleteReplica(cp.cp_id), true);

        // ext substrate (incremental pointers) round-trips async.
        await shadow.setSessionExtAsync(sid, "inc:test-key", [1, 2, 3]);
        assert.deepEqual(await shadow.getSessionExtAsync(sid, "inc:test-key"), [1, 2, 3]);

        // Both read paths should see the committed fork.
        const childSid = `${sid}-fork`;
        const liveSeq = await store.unifiedLastLiveSeqAsync(sid);
        const throughSeq = Math.max(-1, liveSeq ?? -1);
        assert.ok(throughSeq >= 0, "parent has live rows after the awaited save");
        assert.ok(await store.unifiedCloneSessionRowsAsync(sid, childSid, throughSeq), "awaited clone routes to the backend");
        const parentRows = await shadow.tailViewRowsAsync(sid);
        const childRows = await shadow.tailViewRowsAsync(childSid);
        assert.ok(parentRows.length > 0);
        assert.equal(childRows.length, parentRows.length, "every parent row cloned");
        for (let i = 0; i < childRows.length; i++) {
            assert.equal(childRows[i]!.seq, parentRows[i]!.seq, "child keeps the parent's seq values");
            assert.equal(childRows[i]!.msgId, parentRows[i]!.msgId);
        }
        assert.equal(shadow.lastLiveSeq(sid), liveSeq, "sync and async paths agree");
        assert.deepEqual(shadow.messagesForIds(sid, ["no-such-id"], true), [], "unknown messages stay absent");

        await store.closeQuietlyAsync();
        store = undefined;

        reopen = new SessionStore({ dir, debounceMs: 0, enabled: true });
        await reopen.ready();
        const warm = reopen.loadSync(sid);
        assert.ok(warm, "cold load after restart must serve the saved session");
        assert.equal(warm.lastMessages?.[0]?.text, text);
        await reopen.writeNow(warm);
        assert.equal(await reopen.unifiedLastLiveSeqAsync(sid), liveSeq);
    } finally {
        await Promise.allSettled([store?.closeQuietlyAsync(), reopen?.closeQuietlyAsync()]);
        process.env = prevEnv;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
