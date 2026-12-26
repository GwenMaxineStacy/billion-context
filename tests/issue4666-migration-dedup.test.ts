// #4666: SQLite v8 must collapse wireIndex-split generations and refund CAS refs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedStore, sha256Hex } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema, STORAGE_DDL_V1_FOR_TESTS } from "../src/storage/schema.ts";
import { identityOfStoredContent } from "../src/storage/identity.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// Same hermeticity pin as the other storage suites: a developer machine with
// storage settings in its real config must not leak into these tests.
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-4666-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");

after(() => rmBestEffort(hermetic));

type RawDb = ReturnType<typeof openSqliteDatabase>["db"];

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmBestEffort(p: string): void {
    try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir on a Windows runner is harmless */
    }
}

/** The dirty fixture: four (msg_id, identity) groups over one session.
 *  mA: dup pair (seq 5 kept, seq 9 dropped, media on the dropped row)
 *  mB: triple (seq 2 kept, seq 7 + seq 11 dropped)
 *  mC: unique clean row (survives, identity backfilled)
 *  mD: dup pair whose dropped row points at a content row ALREADY at
 *      refcount 0 (corrupt ledger — the decRef floor must hold it at 0). */
const FIXTURE = (() => {
    const cA1 = JSON.stringify({ id: "mA", role: "user", contentType: "text", text: "alpha", wireIndex: 1 });
    const cA2 = JSON.stringify({ id: "mA", role: "user", contentType: "text", text: "alpha", wireIndex: 9 });
    const cB1 = JSON.stringify({ id: "mB", role: "user", contentType: "text", text: "beta", wireIndex: 0 });
    const cB2 = JSON.stringify({ id: "mB", role: "user", contentType: "text", text: "beta", wireIndex: 3 });
    const cB3 = JSON.stringify({ id: "mB", role: "user", contentType: "text", text: "beta", wireIndex: 4 });
    const cC1 = JSON.stringify({ id: "mC", role: "assistant", contentType: "text", text: "gamma" });
    const cD1 = JSON.stringify({ id: "mD", role: "user", contentType: "text", text: "delta", wireIndex: 1 });
    const cD2 = JSON.stringify({ id: "mD", role: "user", contentType: "text", text: "delta", wireIndex: 2 });
    const MEDIA = "media-bytes-on-the-dropped-row";
    return { cA1, cA2, cB1, cB2, cB3, cC1, cD1, cD2, MEDIA };
})();

function putContentRow(db: RawDb, body: string, refcount: number): string {
    const bytes = Buffer.from(body, "utf8");
    const hash = sha256Hex(bytes);
    db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, ?, 'sha256', ?)")
        .run(hash, bytes.byteLength, refcount, body);
    return hash;
}

function seedDirtyFixture(db: RawDb, session: string): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const key of ["cA1", "cA2", "cB1", "cB2", "cB3", "cC1", "cD1", "MEDIA"] as (keyof typeof FIXTURE)[]) {
        hashes[key] = putContentRow(db, FIXTURE[key], 1);
    }
    // The corrupt-ledger row: correct bytes/hash, refcount already 0.
    hashes.cD2 = putContentRow(db, FIXTURE.cD2, 0);
    const insMsg = db.prepare(
        "INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES (?, ?, ?, NULL, NULL, ?, 'message', ?)",
    );
    const rows: [number, string, string, keyof typeof FIXTURE][] = [
        [1, "mC", "assistant", "cC1"],
        [2, "mB", "user", "cB1"],
        [3, "mD", "user", "cD1"],
        [4, "mD", "user", "cD2"],
        [5, "mA", "user", "cA1"],
        [7, "mB", "user", "cB2"],
        [9, "mA", "user", "cA2"],
        [11, "mB", "user", "cB3"],
    ];
    for (const [seq, msgId, role, key] of rows) insMsg.run(session, seq, msgId, role, hashes[key]);
    db.prepare("INSERT INTO message_media (session_id, seq, media_hash) VALUES (?, ?, ?)").run(session, 9, hashes.MEDIA);
    return hashes;
}

/** Builds a faithful pre-v8 library: the current DDL minus the two v8
 *  columns (regex-strip discipline of the schema-v2 proof in
 *  storage-unified.test.ts), dirty fixture rows, user_version = 7. */
function buildLegacyDirtySqliteDir(): string {
    const dir = tmpdir("bili-4666-sqlite-legacy-");
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    const ddl = STORAGE_DDL_V1_FOR_TESTS
        .replace(/^\s*identity\s+TEXT NOT NULL DEFAULT '',\n/m, "")
        .replace(/^\s*retired_at\s+INTEGER,\n/m, "");
    db.exec(ddl);
    seedDirtyFixture(db, "s1");
    db.exec("PRAGMA user_version = 7");
    db.close();
    return dir;
}

function refcountOf(db: RawDb, hash: string): number | null {
    const r = db.prepare("SELECT refcount FROM content WHERE hash = ?").get(hash) as { refcount: number } | undefined;
    return r?.refcount ?? null;
}

test("#4666 sqlite: v8 migration collapses wireIndex-split duplicates and refunds their CAS refs", () => {
    const dir = buildLegacyDirtySqliteDir();
    let store: UnifiedStore | undefined;
    let check: RawDb | undefined;
    try {
        store = UnifiedStore.open(path.join(dir, "index.db"));
        check = openSqliteDatabase(path.join(dir, "index.db")).db;

        const ver = check.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(ver.user_version, 12, "stamped to v12 (v10 ts column + v11 FK child indexes, #5539 + v12 snapshot-table foundation, #5874)");

        // Exactly the lowest-seq arrival of each (msg_id, identity) group.
        const survivors = check
            .prepare("SELECT seq, msg_id, content_hash, identity FROM messages WHERE session_id = 's1' ORDER BY seq")
            .all() as { seq: number; msg_id: string; content_hash: string; identity: string }[];
        assert.deepEqual(
            survivors.map((r) => r.seq),
            [1, 2, 3, 5],
            "groups collapse to their first arrival; everything else is gone",
        );
        const bySeq = new Map(survivors.map((r) => [r.seq, r]));
        assert.equal(bySeq.get(5)!.content_hash, sha256Hex(FIXTURE.cA1), "kept generation is the lowest-seq bytes");
        assert.equal(bySeq.get(5)!.identity, identityOfStoredContent(FIXTURE.cA1), "identity backfilled from stored bytes");
        assert.equal(bySeq.get(2)!.identity, identityOfStoredContent(FIXTURE.cB1));
        assert.equal(bySeq.get(3)!.identity, identityOfStoredContent(FIXTURE.cD1));
        assert.equal(bySeq.get(1)!.identity, identityOfStoredContent(FIXTURE.cC1), "unique row backfilled too");

        // Refunds: every dropped row handed its CAS refs back (text + media).
        const h = (body: string) => sha256Hex(body);
        assert.equal(refcountOf(check, h(FIXTURE.cA2)), 0, "dropped dup refunded");
        assert.equal(refcountOf(check, h(FIXTURE.cB2)), 0);
        assert.equal(refcountOf(check, h(FIXTURE.cB3)), 0);
        assert.equal(refcountOf(check, h(FIXTURE.MEDIA)), 0, "media mapping of the dropped row released");
        assert.equal(refcountOf(check, h(FIXTURE.cA1)), 1, "kept rows untouched");
        assert.equal(refcountOf(check, h(FIXTURE.cB1)), 1);
        assert.equal(refcountOf(check, h(FIXTURE.cD1)), 1);
        assert.equal(refcountOf(check, h(FIXTURE.cC1)), 1);
        // Corrupt-ledger floor: the dropped row pointed at a content row
        // already at 0 — the floor holds it at 0 instead of driving -1.
        assert.equal(refcountOf(check, h(FIXTURE.cD2)), 0, "decRef floor: never negative");

        const mediaLeft = check.prepare("SELECT COUNT(*) AS n FROM message_media WHERE session_id = 's1'").get() as { n: number };
        assert.equal(mediaLeft.n, 0, "no media mappings survive on dropped rows");

        // Replay view: the survivor is byte-exact.
        const msgs = store.getMessages("s1");
        assert.equal(msgs.length, 4, "replay shows one row per logical message");
        const kept = msgs.find((m) => m.contentHash === h(FIXTURE.cA1))!;
        assert.equal(kept.content, FIXTURE.cA1, "kept generation replays verbatim");
    } finally {
        check?.close();
        store?.close();
        rmBestEffort(dir);
    }
});

interface CoreMsg { id: string; role: string; contentType: string; text: string }
const mkMsg = (id: string, text: string): CoreMsg => ({ id, role: "user", contentType: "text", text });

function mkSession(id: string, msgs: CoreMsg[]): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "openai", label: `label-${id}` },
        stats: {},
        metadata: {},
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(),
        lastMessages: msgs as unknown as LegacySessionLike["lastMessages"],
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as unknown as LegacySessionLike;
}

async function retireSecondMessage(store: UnifiedStore, sid: string): Promise<void> {
    const m1 = mkMsg("vm1", "first ".repeat(20));
    const m2 = mkMsg("vm2", "second ".repeat(20));
    assert.equal(await store.ingestSession(planIngest(mkSession(sid, [m1, m2])), undefined, { completeLog: true }), true, "initial complete ingest applies");
    assert.equal(await store.ingestSession(planIngest(mkSession(sid, [m1])), undefined, { completeLog: true }), true, "shorter authoritative log applies");
}

test("#4666 sqlite: verifyProjections catches projection drift on RETIRED rows", async () => {
    const dir = tmpdir("bili-4666-sqlite-retired-");
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(path.join(dir, "index.db"));
        const sid = "sess-retired";
        await retireSecondMessage(store, sid);

        const all = store.getMessages(sid, { includeRetired: true });
        assert.equal(all.length, 2, "rewind left the second message as a tombstone");
        assert.equal(all.filter((m) => m.retiredAt !== null).length, 1, "exactly one retired row");

        // Control: intact projections pass even WITH a retired row present.
        const clean = store.verifyProjections(sid);
        assert.ok(clean.ok, `intact projections verify (${clean.ok ? clean.checks : clean.error})`);

        // Corrupt a projection on the RETIRED row only.
        const db = (store as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db;
        db.prepare("UPDATE messages SET role = 'system' WHERE session_id = ? AND retired_at IS NOT NULL").run(sid);
        const broken = store.verifyProjections(sid);
        assert.equal(broken.ok, false, "retired-row drift must fail the check");
        assert.match(broken.ok ? "" : broken.error, /\.role/, "failure names the drifted field");
    } finally {
        store?.close();
        rmBestEffort(dir);
    }
});

test("#4666 sqlite: interrupted v8 backfill resumes across a 500-row seam without reprocessing committed rows", () => {
    const dir = buildLegacyDirtySqliteDir();
    const file = path.join(dir, "index.db");
    let store: UnifiedStore | undefined;
    try {
        const first = JSON.stringify({ id: "split", text: "跨页", wireIndex: 1 });
        const last = JSON.stringify({ id: "split", text: "跨页", wireIndex: 503 });
        const { db } = openSqliteDatabase(file);
        try {
            // Crash after adding columns and committing the first session, before the version stamp.
            db.exec("PRAGMA foreign_keys = OFF"); // simulate a legacy row whose CAS bytes were lost
            db.exec("BEGIN");
            db.exec("ALTER TABLE messages ADD COLUMN identity TEXT NOT NULL DEFAULT ''");
            db.exec("ALTER TABLE messages ADD COLUMN retired_at INTEGER");
            const insert = db.prepare("INSERT INTO messages (session_id, seq, msg_id, role, kind, content_hash, identity) VALUES (?, ?, ?, 'user', 'message', ?, ?)");
            const committed = JSON.stringify({ text: "committed" });
            insert.run("missing", 13, "missing", sha256Hex("lost"), "");
            insert.run("done", 1, "done", putContentRow(db, committed, 1), identityOfStoredContent(committed));
            db.exec("CREATE TRIGGER no_rewrite BEFORE UPDATE ON messages WHEN OLD.session_id = 'done' BEGIN SELECT RAISE(ABORT, 'committed row rewritten'); END");
            insert.run("pending", 1, "split", putContentRow(db, first, 1), "");
            for (let i = 2; i < 503; i++) {
                insert.run("pending", i, String(i), putContentRow(db, JSON.stringify({ text: String(i) }), 1), "");
            }
            insert.run("pending", 503, "split", putContentRow(db, last, 1), "");
            db.exec("COMMIT");
        } finally {
            db.close();
        }
        for (let pass = 0; pass < 2; pass++) {
            store = UnifiedStore.open(file);
            const messages = store.getMessages("pending");
            assert.equal(messages.length, 502);
            assert.deepEqual(messages.map((m) => m.seq), Array.from({ length: 502 }, (_, i) => i + 1));
            assert.equal(messages[0]!.content, first);
            const check = openSqliteDatabase(file).db;
            try {
                const missing = check.prepare("SELECT identity FROM messages WHERE session_id = 'missing' AND seq = 13").get() as { identity: string };
                assert.equal(missing.identity, "absent:");
                assert.equal(refcountOf(check, sha256Hex(first)), 1);
                assert.equal(refcountOf(check, sha256Hex(last)), 0);
                assert.equal(check.prepare("SELECT 1 FROM messages WHERE identity = ''").get(), undefined);
            } finally {
                check.close();
            }
            assert.equal(store.getMessages("done")[0]!.content, JSON.stringify({ text: "committed" }));
            assert.equal(store.getMessages("s1").length, 4);
            store.close();
            store = undefined;
        }
    } finally {
        store?.close();
        rmBestEffort(dir);
    }
});

test("#4666 sqlite: a competing writer cannot stamp or partially migrate a locked database", () => {
    const dir = buildLegacyDirtySqliteDir();
    const file = path.join(dir, "index.db");
    const writer = openSqliteDatabase(file).db;
    let contender: RawDb | undefined;
    try {
        contender = openSqliteDatabase(file).db;
        contender.exec("PRAGMA busy_timeout = 0");
        writer.exec("BEGIN IMMEDIATE");
        assert.throws(() => migrateSchema(contender!), /database is locked|SQLITE_BUSY/);
        const version = () => (writer.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
        const count = () => (writer.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
        assert.equal(version(), 7);
        assert.equal(count(), 8);
        writer.exec("COMMIT");
        migrateSchema(contender);
        assert.equal(version(), 12);
        assert.equal(count(), 4);
        assert.equal(refcountOf(writer, sha256Hex(FIXTURE.cA1)), 1);
        assert.equal(refcountOf(writer, sha256Hex(FIXTURE.cA2)), 0);
    } finally {
        contender?.close();
        writer.close();
        rmBestEffort(dir);
    }
});
