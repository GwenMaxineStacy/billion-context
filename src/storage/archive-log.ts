/** SQLite serializes one database. An archive log may be shared by multiple databases. */
import { randomUUID } from "node:crypto";
import {
    appendFileSync, closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, openSync,
    readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { claimArchive } from "./writer-presence.js";
import { sha256Hex } from "./hash.js";
import type { SqliteDatabase } from "./driver.js";

// A control character is outside the public extension namespace grammar.
// Keep v1-only receipts private even when an extension lists all keys.
export const ARCHIVE_NS = "\u0001archive-v1";
type Receipt = { archiveOwner: string; archiveGeneration: string; archiveSource: string };
type Header = Partial<Receipt> & { sessionId?: string; blockId?: string };

function prefix(sessionId: string): string {
    return sha256Hex(JSON.stringify(sessionId)) + ":";
}

function key(sessionId: string, blockId?: string): string {
    return prefix(sessionId) + (blockId === undefined ? "session" : "block:" + sha256Hex(JSON.stringify(blockId)));
}

function get(db: SqliteDatabase, name: string): string | undefined {
    const row = db.prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?")
        .get(ARCHIVE_NS, name) as { value_json: string } | undefined;
    if (!row) return undefined;
    const value: unknown = JSON.parse(row.value_json);
    if (typeof value !== "string" || !value) throw new Error("invalid archive receipt");
    return value;
}

function set(db: SqliteDatabase, name: string): string {
    const value = randomUUID();
    db.prepare("INSERT OR REPLACE INTO kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
        .run(ARCHIVE_NS, name, JSON.stringify(value), Date.now());
    return value;
}

export function forgetArchives(db: SqliteDatabase, sessionId: string): void {
    db.prepare("DELETE FROM kv_store WHERE namespace = ? AND key GLOB ?").run(ARCHIVE_NS, prefix(sessionId) + "*");
}

// Insert the receipt within the very same transaction as the sweep. A failed
// COMMIT can leave a complete JSONL record, but cannot authorize its restore.
export function recordArchive(db: SqliteDatabase, dbPath: string, sessionId: string, blockId?: string): Receipt {
    const archiveOwner = get(db, "owner") ?? set(db, "owner");
    // VACUUM INTO copies the owner. Distinguish subsequent writes to a
    // forked file when pruning earlier entries, without binding restores
    // to an absolute location or putting that location in the log.
    const archiveSource = sha256Hex(dbPath === ":memory:" ? dbPath : realpathSync.native(dbPath));
    return { archiveOwner, archiveGeneration: set(db, key(sessionId, blockId)), archiveSource };
}

export function appendArchiveLine(file: string, line: string): void {
    const { target, release } = claimArchive(file);
    try { appendLocked(target, line); }
    finally { release(); }
}

function appendLocked(file: string, line: string): void {
    const fd = openSync(file, "a+");
    try {
        const size = fstatSync(fd).size;
        const last = Buffer.alloc(1);
        if (size > 0 && readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Cannot verify archive line boundary");
        appendFileSync(fd, size > 0 && last[0] !== 10 ? "\n" + line : line);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

type Selection = { ok: true; line: string; matches: number } | { ok: false; reason: string };

// A stable copy of the log suffices while this database holds its writer reservation.
export function selectArchive(db: SqliteDatabase, file: string, sessionId: string, blockId?: string): Selection {
    if (!existsSync(file)) return { ok: false, reason: "export-missing" };
    const owner = get(db, "owner");
    const generation = get(db, key(sessionId, blockId));
    let lines: string[];
    const { target, release } = claimArchive(file);
    try { lines = readFileSync(target, "utf8").split("\n"); }
    catch { return { ok: false, reason: "export-corrupt" }; }
    finally { release(); }
    let selected: string | undefined;
    let matches = 0;
    for (const line of lines) {
        if (!line.trim()) continue;
        let head: Header | null;
        try { head = JSON.parse(line); } catch { continue; }
        if (head?.sessionId !== sessionId || head.blockId !== blockId) continue;
        if (generation === undefined) {
            // Untagged historical logs used last-complete-record wins (#6317).
            // An unrelated database may have added tagged records since then.
            if (head.archiveOwner !== undefined || head.archiveGeneration !== undefined) continue;
        } else if (!owner || head.archiveOwner !== owner || head.archiveGeneration !== generation) continue;
        selected = line;
        matches++;
    }
    if (!selected) {
        return { ok: false, reason: blockId === undefined ? "export-missing" : "not-found" };
    }
    return { ok: true, line: selected, matches };
}

// Consume in the same transaction as the import, even for a live twin.
export function consumeArchive(db: SqliteDatabase, sessionId: string, blockId?: string): void {
    db.prepare("DELETE FROM kv_store WHERE namespace = ? AND key = ?").run(ARCHIVE_NS, key(sessionId, blockId));
}

export function pruneArchive(file: string, restored: string): void {
    const target = JSON.parse(restored) as Header;
    const { target: path, release } = claimArchive(file);
    try {
        const lines = readFileSync(path, "utf8").split("\n");
        const end = lines.lastIndexOf(restored);
        if (end === -1) return;
        const kept = lines.filter((line, i) => {
            if (!line.trim()) return false;
            let head: Header | null;
            try { head = JSON.parse(line); } catch { return false; }
            return i > end || head?.sessionId !== target.sessionId || head?.blockId !== target.blockId ||
                head?.archiveOwner !== target.archiveOwner || head?.archiveSource !== target.archiveSource;
        });
        rewriteArchiveLog(path, kept.length ? kept.join("\n") + "\n" : "");
    } finally { release(); }
}

function rewriteArchiveLog(target: string, text: string): void {
    const tmp = `${target}.${randomUUID()}.tmp`;
    const mode = statSync(target).mode & 0o777;
    const fd = openSync(tmp, "wx", mode);
    try {
        try {
            fchmodSync(fd, mode);
            writeFileSync(fd, text);
            fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(tmp, target);
    } catch (error) {
        try { unlinkSync(tmp); } catch { /* preserve the original I/O failure */ }
        throw error;
    }
}
