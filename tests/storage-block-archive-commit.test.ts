import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { CompressionBlock } from "acp-kernel";
import { executeAcpRewrite } from "../src/acp-block-ops.ts";
import { createSession } from "../src/session.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { planIngest, toLegacyLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { ARCHIVE_NS } from "../src/storage/archive-log.ts";

process.env.BILI_STORAGE_UNIFIED = "full";

function block(blockId: string, summary: string): CompressionBlock {
    return {
        blockId, runId: "r1", tier: 1, summary, active: true, createdAt: 1_000,
        directMessageIds: ["foreign-message"], effectiveMessageIds: ["foreign-message"],
        directBlockIds: [], compressedTokens: 1_000, survivedCount: 0, generation: "young",
    };
}

function fixture() {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-block-archive-commit-"));
    const dbPath = path.join(dir, "index.db");
    const archiveDir = path.join(dir, "archive");
    const file = path.join(archiveDir, UnifiedStore.BLOCK_ARCHIVE_LOG_NAME);
    const store = UnifiedStore.open(dbPath);
    const db = (store as unknown as { db: SqliteDatabase }).db;
    db.exec("PRAGMA busy_timeout = 1");
    const session = createSession("block-archive-session");
    session.lastMessages = [{ id: "native", role: "user", contentType: "text", text: "Current session history." }];
    session.state.blocks = [block("b1", "Original retained summary."), block("b2", "Unrelated block.")];
    session.state.nextBlockId = 3;
    store.ingestSession(planIngest(toLegacyLike(session)));
    return {
        dir, dbPath, archiveDir, file, store, db, session,
        close() {
            store.close();
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        },
    };
}

function lines(file: string): string[] {
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim()) : [];
}

for (const kind of ["session", "block"] as const) {
    test(`only the committed ${kind} generation can be restored, including after rollback`, () => {
        const h = fixture();
        const id = h.session.id;
        const archive = () => kind === "session" ? h.store.archiveSession(id, h) : h.store.archiveBlock(id, "b1", h);
        const restore = () => kind === "session" ? h.store.restoreArchived(id, h) : h.store.restoreBlock(id, "b1", h);
        try {
            h.store.setKv("archive-v1", "owner", "public");
            const before = h.store.listKv();
            const file = archive().exportPath!;
            const old = lines(file)[0];
            assert.ok(restore().ok);
            assert.throws(() => h.db.transaction(() => {
                assert.ok(archive().ok);
                throw new Error("rollback after append");
            }), /rollback after append/);
            assert.equal(restore().ok, false);
            assert.ok(archive().ok);
            const current = lines(file).at(-1)!;
            assert.equal(JSON.parse(old).archiveOwner, JSON.parse(current).archiveOwner);
            assert.notEqual(JSON.parse(old).archiveGeneration, JSON.parse(current).archiveGeneration);
            assert.deepEqual(h.store.listKv(), before);
            assert.throws(() => h.store.setKv(ARCHIVE_NS, "owner", "fake"), /control characters/);
            assert.throws(() => h.store.deleteKv(ARCHIVE_NS), /control characters/);
            writeFileSync(file, old + "\n");
            assert.equal(restore().ok, false);
            writeFileSync(file, current + "\n" + old + "\n");
            assert.ok(restore().ok);
            assert.deepEqual(lines(file), [old], "cleanup does not consume a later append");
            assert.equal(restore().ok, false);
            h.store.deleteSession(id);
            assert.deepEqual(h.store.listKv(), before);
        } finally { h.close(); }
    });

    test(`untagged legacy ${kind} log still restores the last complete version`, () => {
        const h = fixture();
        const id = h.session.id;
        try {
            const file = (kind === "session" ? h.store.archiveSession(id, h) : h.store.archiveBlock(id, "b1", h)).exportPath!;
            const row = JSON.parse(lines(file)[0]);
            delete row.archiveGeneration;
            delete row.archiveOwner;
            h.db.prepare("DELETE FROM kv_store WHERE namespace = ?").run(ARCHIVE_NS);
            const stale = { ...row, content: {} };
            writeFileSync(file, JSON.stringify(stale) + "\n" + JSON.stringify(row) + "\n{");
            assert.ok((kind === "session" ? h.store.restoreArchived(id, h) : h.store.restoreBlock(id, "b1", h)).ok);
            assert.equal(h.store.getBlocks(id).length, 2);
            assert.deepEqual(lines(file), []);
        } finally { h.close(); }
    });

    test(`same ${kind} id in a shared archive directory restores only its own database`, () => {
        const a = fixture(), b = fixture();
        const id = a.session.id;
        const archive = (s: UnifiedStore) => kind === "session" ? s.archiveSession(id, a) : s.archiveBlock(id, "b1", a);
        const restore = (s: UnifiedStore) => kind === "session" ? s.restoreArchived(id, a) : s.restoreBlock(id, "b1", a);
        try {
            executeAcpRewrite({ blockId: "b1", summary: "Second database has a different summary." }, b.session);
            b.store.ingestSession(planIngest(toLegacyLike(b.session)));
            const first = a.store.getBlocks(id), second = b.store.getBlocks(id);
            assert.notDeepEqual(first, second);
            const file = archive(a.store).exportPath!;
            assert.ok(archive(b.store).ok);
            const before = lines(file);
            assert.equal(before.length, 2);
            assert.ok(restore(a.store).ok);
            assert.deepEqual(a.store.getBlocks(id), first);
            assert.deepEqual(lines(file), [before[1]]);
            assert.equal(restore(a.store).ok, false);
            assert.ok(restore(b.store).ok);
            assert.deepEqual(b.store.getBlocks(id), second);
            assert.deepEqual(lines(file), []);
        } finally { b.close(); a.close(); }
    });
}

test("a database fork cannot prune an earlier archive created by its source", () => {
    const h = fixture();
    const id = h.session.id;
    const dest = path.join(h.dir, "fork.db");
    try {
        assert.ok(h.store.archiveBlock(id, "b1", h).ok);
        assert.ok(h.store.restoreBlock(id, "b1", h).ok);
        h.store.backupInto(dest);
        const fork = UnifiedStore.open(dest);
        try {
            assert.ok(h.store.archiveBlock(id, "b1", h).ok);
            const original = lines(h.file);
            assert.ok(fork.archiveBlock(id, "b1", h).ok);
            assert.ok(fork.restoreBlock(id, "b1", h).ok);
            assert.deepEqual(lines(h.file), original);
            assert.ok(h.store.restoreBlock(id, "b1", h).ok);
        } finally { fork.close(); }
    } finally { h.close(); }
});

test("matching receipts still require an archived session or a live parent for a block", () => {
    const h = fixture();
    const id = h.session.id;
    try {
        assert.ok(h.store.archiveBlock(id, "b1", h).ok);
        assert.ok(h.store.archiveSession(id, h).ok);
        assert.deepEqual(h.store.restoreBlock(id, "b1", h), { ok: false, reason: "session-not-active" });
        h.db.prepare("UPDATE sessions SET status = 'active' WHERE session_id = ?").run(id);
        assert.deepEqual(h.store.restoreArchived(id, h), { ok: false, reason: "not-archived" });
        h.db.prepare("UPDATE sessions SET status = 'archived' WHERE session_id = ?").run(id);
        assert.ok(h.store.restoreArchived(id, h).ok);
        assert.deepEqual(h.store.getBlocks(id).map(b => b.blockId), ["b2"]);
        assert.ok(h.store.restoreBlock(id, "b1", h).ok);
        assert.equal(h.store.getBlocks(id).length, 2);
    } finally { h.close(); }
});

test("stale block cleanup cannot resurrect an old summary into a session tombstone", () => {
    const h = fixture();
    const id = h.session.id;
    try {
        assert.ok(h.store.archiveBlock(id, "b1", h).ok);
        const stale = readFileSync(h.file);
        assert.ok(h.store.restoreBlock(id, "b1", h).ok);
        writeFileSync(h.file, stale);
        executeAcpRewrite({ blockId: "b1", summary: "New summary in the current archive." }, h.session);
        h.store.ingestSession(planIngest(toLegacyLike(h.session)));
        const current = h.store.getBlocks(id);
        const file = h.store.archiveSession(id, h).exportPath!;
        const dump = readFileSync(file);
        assert.equal(h.store.restoreBlock(id, "b1", h).ok, false);
        assert.deepEqual(h.store.getBlocks(id), []);
        assert.deepEqual(readFileSync(h.file), stale);
        assert.ok(h.store.restoreArchived(id, h).ok);
        assert.deepEqual(h.store.getBlocks(id), current);
        writeFileSync(file, dump);
        assert.equal(h.store.restoreArchived(id, h).ok, false, "an active session cannot be restored twice");
        assert.deepEqual(readFileSync(file), dump);
    } finally { h.close(); }
});

test("block archive leaves no export behind when another SQLite writer holds the lock", () => {
    const h = fixture();
    try {
        assert.ok(h.store.archiveBlock(h.session.id, "b2", h).ok);
        const other = lines(h.file);
        const before = h.store.getBlocks(h.session.id);
        const second = openSqliteDatabase(h.dbPath).db;
        second.exec("BEGIN IMMEDIATE");
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                assert.throws(() => h.store.archiveBlock(h.session.id, "b1", h), /database is locked|SQLITE_BUSY/);
            }
        } finally {
            second.exec("ROLLBACK");
            second.close();
        }
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
        assert.deepEqual(lines(h.file), other, "failed attempts must not append stale copies beside unrelated archives");
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        assert.equal(lines(h.file).length, 2);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
        assert.deepEqual(lines(h.file), other);
    } finally { h.close(); }
});

test("a failed content sweep rolls back the block and does not publish its export", () => {
    const h = fixture();
    try {
        const before = h.store.getBlocks(h.session.id);
        h.db.exec("CREATE TRIGGER reject_content_sweep BEFORE DELETE ON content BEGIN SELECT RAISE(ABORT, 'blocked content sweep'); END");
        assert.throws(() => h.store.archiveBlock(h.session.id, "b1", h), /blocked content sweep/);
        h.db.exec("DROP TRIGGER reject_content_sweep");
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
        assert.deepEqual(lines(h.file), []);
    } finally { h.close(); }
});

test("an archive append failure keeps the live block and its original bytes", () => {
    const h = fixture();
    try {
        const before = h.store.getBlocks(h.session.id);
        mkdirSync(h.file, { recursive: true });
        assert.throws(() => h.store.archiveBlock(h.session.id, "b1", h), /EISDIR|EPERM|EACCES/);
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
        rmSync(h.file, { recursive: true });
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
    } finally { h.close(); }
});

test("a failed archive followed by acp_rewrite and a successful retry restores the later summary", () => {
    const h = fixture();
    try {
        const second = openSqliteDatabase(h.dbPath).db;
        second.exec("BEGIN IMMEDIATE");
        try {
            assert.throws(() => h.store.archiveBlock(h.session.id, "b1", h), /database is locked|SQLITE_BUSY/);
        } finally {
            second.exec("ROLLBACK");
            second.close();
        }
        executeAcpRewrite({ blockId: "b1", summary: "The accepted replacement after the failed maintenance attempt." }, h.session);
        assert.equal(h.session.state.blocks[0].summary, "The accepted replacement after the failed maintenance attempt.");
        h.store.ingestSession(planIngest(toLegacyLike(h.session)));
        const latest = h.store.getBlocks(h.session.id);
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        assert.deepEqual(h.store.getBlocks(h.session.id), latest);
        assert.deepEqual(lines(h.file), []);
    } finally { h.close(); }
});

test("restore uses the newest archived block after a supported summary rewrite", () => {
    const h = fixture();
    try {
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        const stale = lines(h.file)[0];
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        executeAcpRewrite({ blockId: "b1", summary: "Corrected summary with the later decision." }, h.session);
        assert.equal(h.session.state.blocks[0].summary, "Corrected summary with the later decision.");
        h.store.ingestSession(planIngest(toLegacyLike(h.session)));
        const latest = h.store.getBlocks(h.session.id).find((entry) => entry.blockId === "b1");
        assert.ok(latest);
        assert.ok(h.store.archiveBlock(h.session.id, "b2", h).ok);
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        const [other, newest] = lines(h.file);
        writeFileSync(h.file, `${stale}\n${other}\n${newest}\n{\"sessionId\":`);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        assert.deepEqual(h.store.getBlocks(h.session.id), [latest], "the current payload and summary must both be restored");
        assert.deepEqual(lines(h.file), [other]);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: false, reason: "not-found" });
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b2", h), { ok: true });
        assert.equal(h.store.getBlocks(h.session.id).length, 2);
    } finally { h.close(); }
});

test("a live block stays authoritative when stale archive entries also exist", () => {
    const h = fixture();
    try {
        assert.ok(h.store.archiveBlock(h.session.id, "b1", h).ok);
        const archived = lines(h.file)[0];
        executeAcpRewrite({ blockId: "b1", summary: "Authoritative live summary." }, h.session);
        h.store.ingestSession(planIngest(toLegacyLike(h.session)));
        const before = h.store.getBlocks(h.session.id);
        const refs = h.db.prepare("SELECT hash, refcount FROM content ORDER BY hash").all();
        writeFileSync(h.file, `${archived}\n${archived}\n`);
        assert.deepEqual(h.store.restoreBlock(h.session.id, "b1", h), { ok: true });
        assert.deepEqual(h.store.getBlocks(h.session.id), before);
        assert.deepEqual(h.db.prepare("SELECT hash, refcount FROM content ORDER BY hash").all(), refs);
        assert.deepEqual(lines(h.file), []);
    } finally { h.close(); }
});
