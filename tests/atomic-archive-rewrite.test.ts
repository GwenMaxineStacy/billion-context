import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { claimArchive } from "../src/storage/writer-presence.ts";

function session(id: string) {
    return planIngest({
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(), lastMessages: [{ id: `m-${id}`, role: "user", contentType: "text", text: id }],
        lastMessagesFolded: false,
    } as unknown as LegacySessionLike);
}

test("another database cannot append between cleanup's read and replacement", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "shared-archive-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    const other = UnifiedStore.open(join(dir, "other.db"));
    const opts = { archiveDir: join(dir, "archive") };
    try {
        store.ingestSession(session("first"));
        other.ingestSession(session("other"));
        const file = store.archiveSession("first", opts).exportPath!;
        const rename = fs.renameSync;
        let attempted = false;
        const injected = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]).endsWith(UnifiedStore.ARCHIVE_LOG_NAME)) {
                attempted = true;
                assert.throws(() => other.archiveSession("other", opts), /archive log busy/);
            }
            return rename(...args);
        });
        syncBuiltinESMExports();
        try { assert.ok(store.restoreArchived("first", opts).ok); }
        finally { injected.mock.restore(); syncBuiltinESMExports(); }
        assert.ok(attempted);
        assert.equal(other.getSessionRow("other")?.status, "active");
        assert.equal(other.getMessages("other")[0].msgId, "m-other");
        assert.equal(fs.readFileSync(file, "utf8"), "");
        fs.writeFileSync(join(opts.archiveDir, "." + UnifiedStore.ARCHIVE_LOG_NAME + ".claim-2147483648-" + "a".repeat(36)), "");
        assert.ok(other.archiveSession("other", opts).ok);
        const { release } = claimArchive(file);
        try { assert.throws(() => other.restoreArchived("other", opts), /archive log busy/); }
        finally { release(); }
        assert.ok(other.restoreArchived("other", opts).ok);
        assert.deepEqual(fs.readdirSync(opts.archiveDir), [UnifiedStore.ARCHIVE_LOG_NAME]);
    } finally {
        other.close();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
});

test("restore cleanup keeps a peer's archive committed after our restore transaction", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "restore-peer-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    const peer = UnifiedStore.open(join(dir, "index.db"));
    const opts = { archiveDir: join(dir, "archive") };
    try {
        for (const id of ["first", "later"]) store.ingestSession(session(id));
        assert.ok(store.archiveSession("first", opts).ok);
        const db = (store as unknown as { db: { transaction<T>(fn: () => T): T } }).db;
        const run = db.transaction.bind(db);
        let archived = false;
        db.transaction = <T>(fn: () => T): T => {
            const result = run(fn);
            if (!archived && peer.getSessionRow("first")?.status === "active") {
                archived = true;
                assert.ok(peer.archiveSession("later", opts).ok);
            }
            return result;
        };
        assert.ok(store.restoreArchived("first", opts).ok);
        assert.ok(archived);
        assert.ok(store.restoreArchived("later", opts).ok);
        assert.equal(store.getMessages("later")[0].msgId, "m-later");
    } finally {
        peer.close();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
});

test("busy archive log after the import commit leaves a consumed line, not a second restore", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "log-busy-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    const opts = { archiveDir: join(dir, "archive") };
    const db = (store as unknown as { db: { transaction<T>(fn: () => T): T } }).db;
    let claim: ReturnType<typeof claimArchive> | undefined;
    try {
        store.ingestSession(session("busy"));
        const file = store.archiveSession("busy", opts).exportPath!;
        const bytes = fs.readFileSync(file);
        const run = db.transaction.bind(db);
        db.transaction = <T>(fn: () => T): T => {
            const result = run(fn);
            claim ??= claimArchive(file);
            return result;
        };
        assert.deepEqual(store.restoreArchived("busy", opts), { ok: true, reason: "cleanup-busy" });
        db.transaction = run;
        claim!.release();
        claim = undefined;
        assert.equal(store.getMessages("busy")[0].msgId, "m-busy");
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.equal(store.restoreArchived("busy", opts).ok, false);
    } finally {
        claim?.release();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
});

test("busy cleanup after commit reports successful restore and preserves the backup", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "restore-busy-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    const peer = UnifiedStore.open(join(dir, "index.db"));
    const opts = { archiveDir: join(dir, "archive") };
    const db = (store as unknown as { db: { transaction<T>(fn: () => T): T; exec(sql: string): void } }).db;
    const other = (peer as unknown as { db: { exec(sql: string): void } }).db;
    let locked = false;
    try {
        store.ingestSession(session("busy"));
        assert.ok(store.archiveSession("busy", opts).ok);
        db.exec("PRAGMA busy_timeout=0");
        const run = db.transaction.bind(db);
        db.transaction = <T>(fn: () => T): T => {
            const result = run(fn);
            if (!locked) {
                other.exec("BEGIN IMMEDIATE");
                locked = true;
            }
            return result;
        };
        assert.deepEqual(store.restoreArchived("busy", opts), { ok: true, reason: "cleanup-busy" });
        assert.equal(peer.getSessionRow("busy")?.status, "active");
        assert.equal(peer.getMessages("busy")[0]!.msgId, "m-busy");
        assert.ok(fs.readFileSync(join(opts.archiveDir, UnifiedStore.ARCHIVE_LOG_NAME), "utf8").includes("busy"));
    } finally {
        if (locked) other.exec("ROLLBACK");
        peer.close();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
});

test("a partial archive cleanup write cannot destroy other archived sessions", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "atomic-archive-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        for (const id of ["restore-me", "retain-me"]) {
            store.ingestSession(session(id));
            assert.equal(store.archiveSession(id, { archiveDir }).ok, true);
        }
        const file = join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
        const before = fs.readFileSync(file);
        const write = fs.writeFileSync;
        const injected = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
            const [target, data, options] = args;
            if (typeof target === "number" || target === file) {
                write(target, String(data).slice(0, 8), options);
                throw Object.assign(new Error("injected partial write"), { code: "ENOSPC" });
            }
            return write(...args);
        });
        syncBuiltinESMExports();
        try {
            assert.throws(() => store.restoreArchived("restore-me", { archiveDir }), /injected partial write/);
        } finally {
            injected.mock.restore();
            syncBuiltinESMExports();
        }
        assert.deepEqual(fs.readFileSync(file), before);
        assert.deepEqual(fs.readdirSync(archiveDir), [UnifiedStore.ARCHIVE_LOG_NAME]);
        assert.equal(store.restoreArchived("retain-me", { archiveDir }).ok, true);
        assert.equal(store.getMessages("retain-me")[0].msgId, "m-retain-me");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("successful cleanup preserves records and POSIX archive permissions", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "atomic-archive-ok-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        for (const id of ["first", "second"]) {
            store.ingestSession(session(id));
            store.archiveSession(id, { archiveDir });
        }
        const file = join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
        const posixPermissions = process.platform !== "win32";
        if (posixPermissions) fs.chmodSync(file, 0o640);
        const previousUmask = posixPermissions ? process.umask(0o077) : undefined;
        try {
            assert.equal(store.restoreArchived("first", { archiveDir }).ok, true);
        } finally {
            if (previousUmask !== undefined) process.umask(previousUmask);
        }
        assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sessionId, "second");
        if (posixPermissions) assert.equal(fs.statSync(file).mode & 0o777, 0o640);
        assert.deepEqual(fs.readdirSync(archiveDir), [UnifiedStore.ARCHIVE_LOG_NAME]);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
