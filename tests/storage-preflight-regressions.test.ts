import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { egressReplay } from "../src/storage/egress-state.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { adoptContentStore } from "../src/store.ts";
import { SessionStore } from "../src/persist.ts";
import { mergeSubMinimumFragments } from "../src/preflight.ts";
import { createSession, isDroppedMetadata, lazyContentStore, lazyMetadata } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import type { MessageContentStore } from "acp-kernel";

test("egressReplay carries sysIn through insert and update ops", () => {
    const inserted = egressReplay([], [
        {
            type: "I",
            rid: 1,
            msgid: "sys-1",
            after: null,
            tokens: 3,
            typeTag: "text",
            bytes: "{\"text\":\"assembled\"}",
            sysIn: "raw system prompt",
        },
    ]);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0]?.sysIn, "raw system prompt");

    const updated = egressReplay(inserted, [
        {
            type: "U",
            rid: 1,
            msgid: "sys-1",
            bytes: "{\"text\":\"updated\"}",
            sysIn: "new raw system prompt",
        },
    ]);
    assert.equal(updated[0]?.sysIn, "new raw system prompt");

    const preserved = egressReplay(updated, [
        { type: "U", rid: 1, msgid: "sys-1", bytes: "{\"text\":\"updated again\"}" },
    ]);
    assert.equal(preserved[0]?.sysIn, "new raw system prompt");
});

test("adoptContentStore same-store fast path does not touch a folded proxy", () => {
    let loads = 0;
    const folded = lazyContentStore("same-store", () => {
        loads++;
        return null;
    }, new Set(["m00001"]));
    const session = { id: "same-store", contentStore: folded } as unknown as Session;
    assert.doesNotThrow(() => adoptContentStore(session, folded));
    assert.equal(loads, 0);
    assert.equal(session.contentStore, folded);
});

test("adoptContentStore uses known refs instead of hydrating a folded prev store", () => {
    let loads = 0;
    const folded = lazyContentStore("adopt-known", () => {
        loads++;
        return null;
    }, new Set(["m00001"]));
    const session = {
        id: "adopt-known",
        contentStore: folded,
        contentStoreDirty: false,
        metadata: {},
        state: { messageRefs: { byRaw: {}, byRef: {} } },
        stats: {},
    } as unknown as Session;
    const incoming = {
        version: 1,
        byHash: { h2: "payload" },
        byRef: { m00002: { hash: "h2", kind: "text", tokens: 4, chars: 7, head: "payload" } },
    } as unknown as MessageContentStore;
    adoptContentStore(session, incoming);
    assert.equal(loads, 0);
    assert.equal(session.contentStore, incoming);
    assert.equal(session.contentStoreDirty, true);
});

test("lazyContentStore hasRef answers from known refs without hydrating", () => {
    let loads = 0;
    const folded = lazyContentStore("known-refs", () => {
        loads++;
        return { version: 1, byHash: { h: "payload" }, byRef: { m00001: { hash: "h" } } } as unknown as MessageContentStore;
    }, new Set(["m00001"]));
    assert.equal(folded.hasRef?.("m00001"), true);
    assert.equal(folded.hasRef?.("m00002"), false);
    assert.equal(loads, 0);
});

test("egress-frozen session stays resident through full JSON saves and idle spill", async () => {
    const saved = {
        unified: process.env.BILI_STORAGE_UNIFIED,
        jsonWriter: process.env.BILI_STORAGE_JSON_WRITER,
        egress: process.env.BILI_ROLLOUT_EGRESS_PLANE,
        forceDdl: process.env.BILI_TEST_FORCE_FULL_DDL,
    };
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "on";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    const dir = mkdtempSync(join(tmpdir(), "bili-frozen-egress-"));
    const store = new SessionStore({ dir, enabled: true, debounceMs: 5 });
    try {
        const session = createSession("frozen-1", { protocol: "openai", upstreamOrigin: "http://127.0.0.1:8199", label: "h" });
        session.metadata.egressAuthority = true;
        session.metadata.bigBlob = "x".repeat(2048);
        assert.equal(store.flushSync(session), true);
        // #7474 P2b-ext: egress-on sessions freeze BOTH unified projection and
        // JSON envelope writes even when jsonWriter=on (no growing envelope rewrite).
        assert.equal(existsSync(join(dir, "frozen-1.json")), false, "egress-frozen session must not rewrite JSON envelope");
        assert.equal(isDroppedMetadata(session.metadata), false);
        assert.equal((session.metadata.bigBlob as string).length, 2048);
        await store.spillBetweenTurns(session);
        assert.equal(isDroppedMetadata(session.metadata), false);
        assert.equal((session.metadata.bigBlob as string).length, 2048);
        let metaLoads = 0;
        session.metadata = lazyMetadata(session.id, session.meta, () => {
            metaLoads++;
            return null;
        });
        await store.spillBetweenTurns(session);
        assert.equal(metaLoads, 0, "frozen gate answers from the id cache without hydrating metadata");
        assert.equal(isDroppedMetadata(session.metadata), true);
    } finally {
        store.closeQuietly();
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
        if (saved.unified === undefined) delete process.env.BILI_STORAGE_UNIFIED; else process.env.BILI_STORAGE_UNIFIED = saved.unified;
        if (saved.jsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER; else process.env.BILI_STORAGE_JSON_WRITER = saved.jsonWriter;
        if (saved.egress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved.egress;
        if (saved.forceDdl === undefined) delete process.env.BILI_TEST_FORCE_FULL_DDL; else process.env.BILI_TEST_FORCE_FULL_DDL = saved.forceDdl;
    }
});

test("fresh 7-table store guards legacy archive/restore/snap entrypoints and memo clearing", () => {
    const savedEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const dir = mkdtempSync(join(tmpdir(), "bili-7table-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
        assert.equal(store.hasLegacyTables(), false);
        const sid = "seven-table-session";
        store.ensureEgressIdentity({
            sessionId: sid,
            parentSessionId: null,
            protocol: "openai",
            label: "host",
            title: "t",
            hostTitle: null,
            namespace: "dsh",
            origin: "http://127.0.0.1:8199",
            createdAt: 1000,
            updatedAt: 2000,
            metaJson: JSON.stringify({ protocol: "openai" }),
            metadataJson: JSON.stringify({ egressAuthority: true }),
        });
        const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
        rawDb.prepare("UPDATE sessions SET metadata_json = '{}' WHERE session_id = ?").run(sid);
        rawDb.prepare("DELETE FROM egress_flow WHERE session_id = ?").run(sid);
        const archiveDir = join(dir, "archive");
        assert.equal(store.archiveSession(sid, { archiveDir }).reason?.startsWith("legacy-tables-absent"), true);
        assert.equal(store.restoreArchived(sid, { archiveDir }).reason?.startsWith("legacy-tables-absent"), true);
        assert.equal(store.archiveBlock(sid, "b1", { archiveDir }).reason?.startsWith("legacy-tables-absent"), true);
        assert.equal(store.restoreBlock(sid, "b1", { archiveDir }).reason?.startsWith("legacy-tables-absent"), true);
        assert.equal(store.snapStage0(sid, ["m1", "m2"])?.decision.mode, "anchor");
        assert.equal(store.snapConvBound(sid), false);
        assert.equal(store.snapR3Latched(sid), false);
        assert.equal(store.snapSidOfRaw("raw"), null);
        assert.equal(store.snapMsgIdLiveIds(sid)?.length ?? 0, 0);
        const summaries = store.sessionSummaries();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0]?.blocks, 0);
        assert.equal(summaries[0]?.firstSummary, undefined);
        assert.equal(store.activeBlockCount(sid), 0);
        assert.deepEqual(store.getBlockContents(sid, { limit: 10 }), []);
        assert.equal(store.liveRowCount(sid), 0);
        assert.equal(store.seqByRaw(sid).size, 0);
        assert.deepEqual(store.messageIdRows(sid), []);
        assert.deepEqual(store.uncoveredRows(sid, []), []);
        assert.deepEqual(store.allMessageIds(sid), []);
        assert.equal(store.lookupConversation("dsh", "none"), null);
        assert.deepEqual(store.listConversationBindings("dsh"), []);
        assert.deepEqual(store.contentDedupReport(), { rows: 0, bytesTotal: 0, refcounted: 0 });
        const counts = store.counts();
        for (const legacy of ["messages", "refs", "blocks", "dead_refs", "ccr_entries", "content", "checkpoints"]) {
            assert.equal(counts[legacy], 0, `legacy count ${legacy}`);
        }
    } finally {
        store?.close?.();
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
        if (savedEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedEgress;
    }
});

test("archiveSession clears structure memos on the legacy projection", () => {
    const savedEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = mkdtempSync(join(tmpdir(), "bili-archive-memo-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: true });
        assert.equal(store.hasLegacyTables(), true);
        const sid = "memo-session";
        store.ensureEgressIdentity({
            sessionId: sid,
            parentSessionId: null,
            protocol: "openai",
            label: "host",
            title: "t",
            hostTitle: null,
            namespace: "dsh",
            origin: "http://127.0.0.1:8199",
            createdAt: 1000,
            updatedAt: 2000,
            metaJson: JSON.stringify({ protocol: "openai" }),
            metadataJson: JSON.stringify({ egressAuthority: true }),
        });
        const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
        db.prepare("UPDATE sessions SET metadata_json = '{}' WHERE session_id = ?").run(sid);
        const priv = store as unknown as {
            refsSyncMemo: Map<string, unknown>;
            retiredCountMemo: Map<string, number>;
            ingestTouchedThisProcess: Set<string>;
        };
        priv.refsSyncMemo.set(sid, { digest: "d", stamp: 1 });
        priv.retiredCountMemo.set(sid, 3);
        priv.ingestTouchedThisProcess.add(sid);
        const result = store.archiveSession(sid, { archiveDir: join(dir, "archive") });
        assert.equal(result.ok, true, result.reason ?? "");
        assert.equal(priv.refsSyncMemo.has(sid), false);
        assert.equal(priv.retiredCountMemo.has(sid), false);
        assert.equal(priv.ingestTouchedThisProcess.has(sid), false);
    } finally {
        store?.close?.();
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
        if (savedEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedEgress;
    }
});

test("gitattributes eol=lf patterns take effect for website assets", (t) => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    let out: string;
    try {
        out = execFileSync("git", ["check-attr", "eol", "--", "website/app.js", "website/index.html", "website/style.css", "website/config-reference/x.yaml"], { cwd: root, encoding: "utf8" });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            t.skip("git is not installed");
            return;
        }
        throw err;
    }
    for (const line of out.trim().split(/\r?\n/)) {
        assert.match(line, /: eol: lf$/, line);
    }
});

test("mergeSubMinimumFragments refuses forward merge when any covered boundary sits inside the next span", () => {
    const messages = Array.from({ length: 5 }, (_, i) => ({
        id: `m${i}`,
        role: "user",
        contentType: "text",
        text: "x".repeat(20),
    })) as unknown as Parameters<typeof mergeSubMinimumFragments>[0];
    const merged = mergeSubMinimumFragments(messages, [[0, 0], [2, 4]], 1000, (idx) => idx === 3);
    assert.deepEqual(merged, [[0, 0], [2, 4]]);
});
