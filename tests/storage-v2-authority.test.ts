import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, isDroppedContentStore } from "../src/session.ts";
import { SessionStore, contentStoreRelPathFor } from "../src/persist.ts";
import { exportSession } from "../src/export.ts";
import { runStorageBackupCommand, runStorageRepairCommand, runStorageV2StatsCommand } from "../src/storage-backup-repair.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { migrateV1ToV2 } from "../src/storage/migrate-v2.ts";
import { SessionRepository } from "../src/storage/session-repository.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { claimV1 } from "../src/storage/writer-presence.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { INLINE_BLOB_THRESHOLD_BYTES } from "../src/storage/blob-cas.ts";

process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

const msg = (id: string, text = id) => ({ id, role: "user" as const, contentType: "text" as const, text, wireIndex: 0 });
const sid = "s5-fixture";
const view = { one: { text: "one-level", count: 2 }, full: { text: "full original", count: 4 } };

function fixture(t: TestContext, edit?: (store: UnifiedStore) => void) {
    const dir = mkdtempSync(join(tmpdir(), "bili-v2-authority-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const index = join(dir, "index.db");
    const legacy = UnifiedStore.open(index);
    const session = createSession(sid);
    session.state.nextBlockId = 15;
    session.state.nextRunId = 27;
    session.state.messageRefs = {
        byRaw: { a: "m00001", ghost: "BLOCKED", "bili:ref-floor": "m00015" },
        byRef: { m00001: "a" },
    };
    session.state.deadRefs = ["m00009", "m00001"];
    session.state.lastPassIds = ["old"];
    session.state.blocks = [{
        blockId: "b14", runId: "r26", summary: "short", tier: 1, active: true, createdAt: 123,
        directMessageIds: ["a"], effectiveMessageIds: ["a"], directBlockIds: [], compressedTokens: 3,
        survivedCount: 0, generation: "young",
    }];
    session.blockContents.set("b14", view);
    session.blockContents.set("b13", view);
    session.contentStore = {
        version: 1, byHash: { h: "original", extra: "orphan" },
        byRef: { m00001: { hash: "h", rawId: "a", kind: "text", tokens: 2, chars: 8, head: "ori" } },
    };
    const photo = { ...msg("a"), ts: 123456, imageBase64: "YWJjZA==", rawGoogleParts: [{ inlineData: { data: "A".repeat(8192) } }] };
    const tail = { ...msg("tail"), ts: 123458 };
    session.pluginSnapshot = [photo, { ...msg("prefix"), ts: 123457 }];
    session.lastMessages = [tail, photo, tail];
    session.lastMessagesFolded = true;
    try {
        legacy.ingestSession(planIngest(session as unknown as LegacySessionLike));
        edit?.(legacy);
    } finally { legacy.close(); }
    return { dir, index, session, migrate: () => migrateV1ToV2({ legacyIndexPath: index, targetDir: dir }) };
}

test("migration leaves a pending v1 block recoverable and excludes consumed archive metadata", t => {
    const { dir, index, migrate } = fixture(t);
    const opts = { archiveDir: join(dir, "archive") };
    const writer = UnifiedStore.open(index);
    try { assert.ok(writer.archiveBlock(sid, "b14", opts).ok); } finally { writer.close(); }
    assert.throws(migrate, /restore archived blocks/);
    assert.equal(existsSync(join(dir, "bili.db")), false);
    const reopened = UnifiedStore.open(index);
    try { assert.ok(reopened.restoreBlock(sid, "b14", opts).ok); } finally { reopened.close(); }
    assert.equal(migrate().kvMigrated, 0);
});

test("v2 auto-migration refuses a live v1 store and succeeds after the writer closes", t => {
    const { dir, index } = fixture(t);
    const writer = UnifiedStore.open(index);
    try {
        assert.throws(() => SessionRepository.open(dir).close(), /active v1 writer/);
        assert.equal(existsSync(join(dir, "bili.db")), false);
        assert.equal(existsSync(join(dir, "index.db.pre-v2.bak")), false);
        assert.ok(writer.getSessionRow(sid));
    } finally { writer.close(); }
    const repo = SessionRepository.open(dir);
    try { assert.equal(repo.migratedFromV1, true); } finally { repo.close(); }
});

test("maintenance waits for the last v1 connection, including another handle in this process", async (t) => {
    const { dir, index, migrate } = fixture(t);
    const first = UnifiedStore.open(index);
    const second = UnifiedStore.open(index);
    first.close();
    try {
        assert.throws(() => SessionRepository.open(dir).close(), /active v1 writer/);
        assert.throws(migrate, /active v1 writer/);
        const repair = await runStorageRepairCommand({ dir });
        assert.match(repair.text, /pid \d+/);
        assert.ok(!existsSync(join(dir, "bili.db")));
        assert.ok(!existsSync(join(dir, "index.db.pre-v2.bak")));
        second.ingestSession(planIngest(createSession("final-write") as unknown as LegacySessionLike));
    } finally { second.close(); }
    const repo = SessionRepository.open(dir);
    try {
        assert.equal(repo.migratedFromV1, true);
        assert.ok(repo.loadSession("final-write"));
    } finally { repo.close(); }
});

test("published maintenance claim excludes new writers and competing cutovers", async t => {
    const { dir, index, migrate } = fixture(t);
    const release = claimV1(index, "maintenance");
    try {
        assert.throws(() => UnifiedStore.open(index).close(), /maintenance/);
        assert.throws(migrate, /maintenance/);
        assert.match((await runStorageRepairCommand({ dir })).text, /maintenance/);
    } finally { release(); }
    UnifiedStore.open(index).close();
    migrate();
    assert.throws(() => UnifiedStore.open(index, undefined, { requireV1Authority: true }).close(), /authoritative/);
});

test("stats cannot create or initialize a destination", async (t) => {
    const { dir } = fixture(t);
    const target = join(dir, "bili.db");
    assert.notEqual((await runStorageV2StatsCommand({ dir })).code, 0);
    assert.equal(existsSync(target), false);
    writeFileSync(target, "");
    assert.notEqual((await runStorageV2StatsCommand({ dir })).code, 0);
    assert.equal(readFileSync(target).length, 0);
    assert.throws(() => new SessionStore({ dir, enabled: true, v2: true }), /v2/);
    assert.equal(readFileSync(target).length, 0);
});

test("migration cannot replace a newer v2 session or touch final sidecars", (t) => {
    const { dir, migrate } = fixture(t);
    migrate();
    const repo = SessionRepository.open(dir);
    try { repo.saveSession(createSession("only-v2")); } finally { repo.close(); }
    const wal = join(dir, "bili.db-wal");
    writeFileSync(wal, "sentinel");
    assert.throws(migrate, /bili.db/);
    assert.equal(readFileSync(wal, "utf8"), "sentinel");
    rmSync(wal);
    const again = SessionRepository.open(dir);
    try { assert.ok(again.hasSession("only-v2")); } finally { again.close(); }
});

function flow(store: UnifiedStore) {
    recordEgressTurn({ store, sessionId: sid, systemText: undefined, prev: undefined, conversation: [msg("new", "flow-original")], nowMs: 123 });
    store.egressBlockAppendOps(sid, [{ type: "I", blockId: "b42", snapshot: {
        active: true, tier: 1, startSeq: 1, endSeq: 1, startMsgid: "new", endMsgid: "new",
        supersedesBlockId: null, reaped: false, one: null, full: JSON.stringify(view.full), summaryText: "flow-summary",
    } }], null, 124);
}

test("migration refuses nonempty egress history even without a latch", (t) => {
    const { dir, index, migrate } = fixture(t, flow);
    const original = readFileSync(index);
    assert.throws(migrate, /egress/);
    assert.equal(existsSync(join(dir, "bili.db")), false);
    assert.deepEqual(readFileSync(index), original);
});

test("JSONL uses egress flow and block flow over frozen projection", async (t) => {
    const { dir } = fixture(t, flow);
    const output = await exportSession(sid, { dir, jsonl: true });
    assert.match(output, /flow-original/);
    assert.match(output, /flow-summary/);
    assert.doesNotMatch(output, /"b14"|"prefix"/);
});

test("migration keeps counters and sentinel/standalone tombstone semantics", (t) => {
    const { dir, session } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const loaded = repo.loadSession(sid)!;
        assert.equal(loaded.state.nextBlockId, 15);
        assert.equal(loaded.state.nextRunId, 27);
        assert.deepEqual(loaded.state.messageRefs, session.state.messageRefs);
        assert.deepEqual(loaded.state.deadRefs, session.state.deadRefs);
    } finally { repo.close(); }
});

test("a narrow v2 read observes one snapshot even when a writer publishes after the block query", (t) => {
    const { dir } = fixture(t);
    const reader = SessionRepository.open(dir);
    const writer = SessionRepository.open(dir);
    try {
        const next = writer.loadSession(sid)!;
        const later = { one: { text: "later", count: 1 }, full: { text: "later", count: 1 } };
        next.blockContents.set("b14", later);
        next.blockContents.set("b13", later);
        next.metadata.revision = "later";
        const query = reader.engine.getSessionBlocks.bind(reader.engine);
        let published = false;
        reader.engine.getSessionBlocks = id => {
            const blocks = query(id);
            if (!published) {
                published = true;
                writer.saveSession(next);
            }
            return blocks;
        };
        const all = { metadata: true, blockContents: true };
        const before = reader.readResidentFields(sid, all)!;
        assert.ok(published);
        assert.equal(before.metadata?.revision, undefined);
        assert.deepEqual(before.blockContents?.b14, view);
        assert.deepEqual(before.blockContents?.b13, view);
        const after = reader.readResidentFields(sid, all)!;
        assert.equal(after.metadata?.revision, "later");
        assert.deepEqual(after.blockContents?.b14, later);
        assert.deepEqual(after.blockContents?.b13, later);
    } finally {
        reader.close();
        writer.close();
    }
});

test("v1 views survive migration and save with exact media, block, CCR and tail order", (t) => {
    const { dir, session } = fixture(t);
    for (let i = 0; i < 2; i++) {
        const repo = SessionRepository.open(dir);
        try {
            const loaded = repo.loadSession(sid)!;
            assert.deepEqual(loaded.lastMessages?.map(m => m.id), ["tail", "a", "tail"]);
            assert.deepEqual(loaded.lastMessages, session.lastMessages);
            assert.equal(loaded.lastMessagesFolded, true);
            assert.deepEqual(loaded.pluginSnapshot, session.pluginSnapshot);
            assert.deepEqual(loaded.blockContents, session.blockContents);
            assert.deepEqual(repo.readResidentFields(sid, { blockContents: true })?.blockContents?.b14, view);
            assert.deepEqual(loaded.contentStore, session.contentStore);
            assert.equal(loaded.state.blocks[0]?.summary, "short");
            repo.saveSession(loaded);
        } finally { repo.close(); }
    }
});

test("full save clears old split fields, orphans, CCR and folded flag without dropping ext", (t) => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        repo.engine.commitTurn({ session: { id: sid }, stateDomains: { ext: { keep: true } } });
        const session = repo.loadSession(sid)!;
        session.lastMessagesFolded = true;
        repo.saveSession(session);
        session.lastMessagesFolded = false;
        session.state.lastPassIds = [];
        session.blockContents.clear();
        session.contentStore = undefined;
        repo.saveSession(session);
        const loaded = repo.loadSession(sid)!;
        assert.equal(loaded.lastMessagesFolded === true, false);
        assert.deepEqual(loaded.state.lastPassIds, []);
        assert.equal(loaded.blockContents.size, 0);
        assert.equal(loaded.contentStore, undefined);
        assert.deepEqual(repo.engine.getStateDomain(sid, "ext"), { keep: true });
    } finally { repo.close(); }
});

test("v2 reload marks the first request for CCR reconciliation", (t) => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const loaded = repo.loadSession(sid)!;
        assert.equal(loaded.restored, true);
        assert.equal(loaded.ccrReconcilePending, true);
    } finally { repo.close(); }
});

test("v2 delete drops ordinary checkpoints and their unreachable blobs only", (t) => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const hashes = [false, true].map(pinned => repo.saveCheckpoint({
            cpId: String(pinned), sessionId: sid, seqAt: 1, blockSetHash: "test", kind: "auto", pinned, statePayload: "state-" + pinned,
        }));
        assert.equal(repo.deleteSession(sid), true);
        repo.maintain();
        assert.ok(repo.loadCheckpoint("true"));
        assert.equal(repo.loadCheckpoint("false"), null);
        assert.equal(repo.engine.readBlob(hashes[0]!), null);
    } finally { repo.close(); }
});

test("v2 idle reload never switches to a stale v1 CCR sidecar", t => {
    const { dir, session } = fixture(t);
    const sidecar = join(dir, contentStoreRelPathFor(sid));
    mkdirSync(join(sidecar, ".."), { recursive: true });
    const stale = { ...session.contentStore, byHash: { h: "stale" } };
    const store = new SessionStore({ dir, enabled: true, v2: true });
    try {
        const live = store.loadSync(sid)!;
        writeFileSync(sidecar, JSON.stringify(stale));
        assert.ok(store.flushSync(live));
        assert.ok(isDroppedContentStore(live.contentStore));
        assert.equal(live.contentStore!.byHash.h, "original");
        assert.deepEqual(store.loadContentStore(live), session.contentStore);
        live.contentStore!.byHash.h = "new";
        live.contentStoreDirty = true;
        assert.ok(store.flushSync(live));
        assert.equal(live.contentStoreDirty, false);
        assert.ok(isDroppedContentStore(live.contentStore));
        assert.equal(live.contentStore!.byHash.h, "new");
        live.contentStore = undefined;
        live.contentStoreDirty = true;
        assert.ok(store.flushSync(live));
        assert.equal(store.loadContentStore(live), null);
        assert.equal(readFileSync(sidecar, "utf8"), JSON.stringify(stale));
    } finally { store.closeQuietly(); }
});

test("v2 joined CCR reads distinguish missing external bytes from a valid empty original", t => {
    const { dir, session } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const blobs = repo.engine.blobs;
        const key = blobs.put("");
        assert.equal(blobs.has(key), true);
        assert.equal(blobs.get(key)?.length, 0);
        const payload = "o".repeat(INLINE_BLOB_THRESHOLD_BYTES + 10);
        session.contentStore!.byHash.h = payload;
        repo.saveSession(session);
        const hash = blobs.put(payload);
        const file = blobs.resolvePath(hash)!;
        assert.ok(file);
        rmSync(file);
        assert.throws(() => repo.loadSession(sid), /missing.*blob|ENOENT/i);
        assert.equal(blobs.has(hash), false);
        assert.equal(blobs.resolvePath(hash), null);
        assert.equal(blobs.get(hash), null);
        assert.throws(() => blobs.decodeJoinedRow(null, null, null), /missing.*blob/i);
        assert.throws(() => blobs.decodeJoinedRow("inline", null, null), /missing.*blob/i);
        assert.equal(blobs.decodeJoinedRow("inline", Buffer.alloc(0), null).length, 0);
        blobs.put(payload);
        assert.equal(repo.loadSession(sid)?.contentStore?.byHash.h, payload);
    } finally { repo.close(); }
});

test("same-tick scheduled save cannot recreate removed v2 rows", async (t) => {
    const { dir } = fixture(t);
    const store = new SessionStore({ dir, enabled: true, v2: true });
    try {
        const session = store.loadSync(sid)!;
        store.scheduleSave(session);
        assert.equal((await store.removeSession(sid)).unifiedHadRows, true);
        assert.equal(store.loadSync(sid), null);
    } finally { store.closeQuietly(); }
});

test("v2 JSONL and a standalone backup include new bytes after migration", async (t) => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    const payload = "v2-only-" + "x".repeat(INLINE_BLOB_THRESHOLD_BYTES + 1);
    try {
        const session = repo.loadSession(sid)!;
        session.lastMessages = [msg("new", payload)];
        session.lastMessagesFolded = false;
        repo.saveSession(session);
        assert.ok(repo.stats().externalBlobs > 0);
    } finally { repo.close(); }
    const output = await exportSession(sid, { dir, jsonl: true });
    assert.ok(output.includes(payload), "v2 message missing");
    assert.ok(output.includes("prefix"), "migration history lost");
    assert.equal((await runStorageV2StatsCommand({ dir })).code, 0);
    const backup = await runStorageBackupCommand({ dir, json: true });
    assert.equal(backup.code, 0, backup.text);
    const info = JSON.parse(backup.text);
    assert.equal(info.source, join(dir, "bili.db"));
    const dest = join(dir, "independent");
    mkdirSync(dest);
    copyFileSync(info.backup, join(dest, "bili.db"));
    const restored = SessionRepository.open(dest);
    try { assert.ok(restored.loadSession(sid)?.lastMessages?.[0]?.text === payload); }
    finally { restored.close(); }
    assert.match((await runStorageRepairCommand({ dir })).text, /v2/);
});

test("an idle view cannot relabel a retained raw v1 tail as folded after migration", t => {
    const { dir } = fixture(t, store => {
        const s = createSession("raw-before-v2");
        s.lastMessages = [msg("B"), msg("A"), msg("B")];
        s.pluginSnapshot = [msg("A"), msg("E"), msg("C")];
        store.ingestSession(planIngest(s as unknown as LegacySessionLike));
    });
    const repo = SessionRepository.open(dir);
    try {
        const s = repo.loadSession("raw-before-v2")!;
        assert.deepEqual(s.lastMessages?.map(m => m.id), ["B", "A", "B"]);
        assert.notEqual(s.lastMessagesFolded, true);
        s.lastMessagesFolded = true;
        s.lastMessages = [msg("idle")];
        repo.saveSession(s);
        const loaded = repo.loadSession(s.id)!;
        assert.deepEqual(loaded.lastMessages?.map(m => m.id), ["B", "A", "B"]);
        assert.notEqual(loaded.lastMessagesFolded, true, "raw rows remain writable");
        loaded.lastMessages = [msg("next")];
        repo.saveSession(loaded);
        assert.deepEqual(repo.loadSession(s.id)?.lastMessages?.map(m => m.id), ["next"]);
    } finally { repo.close(); }
});

test("a plugin-only v1 pool does not shadow an idle view or masquerade as a raw tail", t => {
    const { dir } = fixture(t, store => {
        const s = createSession("plugin-before-v2");
        s.pluginSnapshot = [msg("plugin-only")];
        store.ingestSession(planIngest(s as unknown as LegacySessionLike));
    });
    const repo = SessionRepository.open(dir);
    try {
        const s = repo.loadSession("plugin-before-v2")!;
        assert.equal(s.lastMessages, undefined);
        s.lastMessagesFolded = true;
        s.lastMessages = [msg("idle")];
        repo.saveSession(s);
        const loaded = repo.loadSession(s.id)!;
        assert.deepEqual(loaded.lastMessages, s.lastMessages);
        assert.equal(loaded.lastMessagesFolded, true);
        loaded.lastMessagesMediaSpilled = true;
        repo.saveSession(loaded);
        const spilled = repo.loadSession(s.id)!;
        assert.equal(spilled.lastMessages, undefined);
        assert.notEqual(spilled.lastMessagesFolded, true);
        assert.deepEqual(spilled.pluginSnapshot?.map(m => m.id), ["plugin-only"]);
    } finally { repo.close(); }
});

test("replacing a regrown tail retires only the displaced rows, even after rid diverges from position", t => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const s = createSession("regrown");
        for (const ids of ["ABCD", "AB", "ABXY", "ABZY", "ABZY"]) {
            s.lastMessages = Array.from(ids, id => msg(id));
            repo.saveSession(s);
            assert.deepEqual(repo.loadSession(s.id)?.lastMessages, s.lastMessages);
        }
        const all = repo.engine.db.prepare("SELECT msgid, retired_at FROM session_messages WHERE session_id = ? ORDER BY rid")
            .all(s.id) as Array<{ msgid: string; retired_at: number | null }>;
        assert.deepEqual(all.filter(row => row.retired_at !== null).map(row => row.msgid), ["C", "D", "X"]);
        assert.equal(all.length, 7);
    } finally { repo.close(); }
});

test("unchanged sparse rows retain their place beside a replaced message", (t) => {
    const { dir } = fixture(t);
    const repo = SessionRepository.open(dir);
    try {
        const session = createSession("sparse");
        session.lastMessages = [msg("first"), msg("second")];
        repo.saveSession(session);
        repo.engine.db.prepare("UPDATE session_messages SET pos = pos + 4096 WHERE session_id = ?").run(session.id);
        session.lastMessages[1] = msg("replacement");
        repo.saveSession(session);
        assert.deepEqual(repo.loadSession(session.id)?.lastMessages, session.lastMessages);
    } finally { repo.close(); }
});

test("v2 backup verifies and preserves the exact encrypted external payload", async t => {
    const { dir } = fixture(t);
    const key = Buffer.alloc(32, 17);
    const repo = SessionRepository.open(dir, { encryptionKey: key });
    const payload = "only-in-blob".repeat(INLINE_BLOB_THRESHOLD_BYTES);
    let bytes: Buffer;
    try {
        const session = createSession("encrypted");
        session.lastMessages = [msg("new", payload)];
        repo.saveSession(session);
        const file = repo.engine.db.prepare("SELECT file_relpath FROM blobs WHERE storage_kind = 'file'").get() as { file_relpath: string };
        bytes = readFileSync(join(dir, "blobs", file.file_relpath));
    } finally { repo.close(); }
    const saved = process.env.BILI_ENCRYPTION_KEY;
    try {
        process.env.BILI_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString("hex");
        assert.notEqual((await runStorageBackupCommand({ dir })).code, 0);
        process.env.BILI_ENCRYPTION_KEY = key.toString("hex");
        const backup = await runStorageBackupCommand({ dir, json: true });
        assert.equal(backup.code, 0, backup.text);
        const dest = join(dir, "encrypted-restore");
        mkdirSync(dest);
        copyFileSync(JSON.parse(backup.text).backup, join(dest, "bili.db"));
        const restored = SessionRepository.open(dest, { encryptionKey: key });
        try {
            assert.ok(restored.loadSession("encrypted")?.lastMessages?.[0]?.text === payload);
            const row = restored.engine.db.prepare("SELECT inline_data FROM blobs ORDER BY size_bytes DESC LIMIT 1").get() as { inline_data: Uint8Array };
            assert.ok(bytes.equals(row.inline_data));
        } finally { restored.close(); }
    } finally {
        if (saved === undefined) delete process.env.BILI_ENCRYPTION_KEY;
        else process.env.BILI_ENCRYPTION_KEY = saved;
    }
});

test("backup chooses bili.db when the migration source is still present", async (t) => {
    const { dir, migrate } = fixture(t);
    migrate();
    const backup = await runStorageBackupCommand({ dir, json: true });
    assert.equal(backup.code, 0, backup.text);
    assert.equal(JSON.parse(backup.text).source, join(dir, "bili.db"));
});
