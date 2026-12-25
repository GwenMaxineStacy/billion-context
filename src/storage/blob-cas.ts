import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SqliteDatabase } from "./driver.js";
import { sha256Raw } from "./hash.js";

/** Payloads at or above 64 KiB spill to raw binary files under
 *  `<blobsDir>/<aa>/<bb>/<sha256>` (zero base64 33% bloat, keeps SQLite B-tree
 *  pages small and cache-friendly). Smaller payloads live inline in `blobs`. */
export const INLINE_BLOB_THRESHOLD_BYTES = 64 * 1024;

function normalizeHash(hash: Buffer | Uint8Array | string): Buffer {
    if (typeof hash === "string") {
        if (!/^[0-9a-f]{64}$/i.test(hash)) {
            throw new Error(`[blob-cas] invalid sha256 hex digest: ${hash.slice(0, 16)}`);
        }
        return Buffer.from(hash, "hex");
    }
    const buf = Buffer.isBuffer(hash) ? hash : Buffer.from(hash.buffer, hash.byteOffset, hash.byteLength);
    if (buf.length !== 32) {
        throw new Error(`[blob-cas] invalid sha256 byte length: ${buf.length} (expected 32)`);
    }
    return buf;
}

interface BlobRow {
    storage_kind: "inline" | "file";
    inline_data: Uint8Array | Buffer | null;
    file_relpath: string | null;
    size_bytes: number;
}

/** Binary Content-Addressed Storage backed by SQLite `blobs` + external files.
 *  Uses mark-and-sweep GC (never mutable refcounts) so crashes cannot drift. */
export class BlobCasStore {
    constructor(
        private readonly db: SqliteDatabase,
        readonly blobsDir: string,
        private readonly inlineThreshold = INLINE_BLOB_THRESHOLD_BYTES,
    ) {}

    /** Store bytes idempotently and return their raw 32-byte SHA-256 key. */
    put(data: Buffer | Uint8Array | string, mediaType = "application/octet-stream", now = Date.now()): Buffer {
        const bytes = typeof data === "string"
            ? Buffer.from(data, "utf8")
            : Buffer.isBuffer(data)
                ? data
                : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        const hash = sha256Raw(bytes);
        const existing = this.db.prepare("SELECT storage_kind, file_relpath FROM blobs WHERE hash = ?").get(hash) as
            | { storage_kind: string; file_relpath: string | null }
            | undefined;

        if (existing) {
            // Self-heal missing external file if an earlier run or operator pruned it
            if (existing.storage_kind === "file" && existing.file_relpath) {
                const abs = path.join(this.blobsDir, existing.file_relpath);
                if (!existsSync(abs)) {
                    this.writeExternalAtomically(abs, bytes);
                }
            }
            this.db.prepare("UPDATE blobs SET last_seen_at = ? WHERE hash = ?").run(now, hash);
            return hash;
        }

        if (bytes.length < this.inlineThreshold) {
            this.db
                .prepare(
                    "INSERT OR IGNORE INTO blobs (hash, size_bytes, media_type, storage_kind, inline_data, file_relpath, created_at, last_seen_at) VALUES (?, ?, ?, 'inline', ?, NULL, ?, ?)",
                )
                .run(hash, bytes.length, mediaType, bytes, now, now);
            return hash;
        }

        const hex = hash.toString("hex");
        const relpath = `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
        const abs = path.join(this.blobsDir, relpath);
        if (!existsSync(abs)) {
            this.writeExternalAtomically(abs, bytes);
        }
        this.db
            .prepare(
                "INSERT OR IGNORE INTO blobs (hash, size_bytes, media_type, storage_kind, inline_data, file_relpath, created_at, last_seen_at) VALUES (?, ?, ?, 'file', NULL, ?, ?, ?)",
            )
            .run(hash, bytes.length, mediaType, relpath, now, now);
        return hash;
    }

    has(hash: Buffer | Uint8Array | string): boolean {
        const key = normalizeHash(hash);
        const row = this.db.prepare("SELECT 1 AS ok FROM blobs WHERE hash = ?").get(key) as { ok: number } | undefined;
        return row !== undefined;
    }

    get(hash: Buffer | Uint8Array | string): Buffer | null {
        const key = normalizeHash(hash);
        const row = this.db
            .prepare("SELECT storage_kind, inline_data, file_relpath, size_bytes FROM blobs WHERE hash = ?")
            .get(key) as BlobRow | undefined;
        if (!row) return null;
        if (row.storage_kind === "inline") {
            if (!row.inline_data) return Buffer.alloc(0);
            return Buffer.isBuffer(row.inline_data)
                ? row.inline_data
                : Buffer.from(row.inline_data.buffer, row.inline_data.byteOffset, row.inline_data.byteLength);
        }
        if (!row.file_relpath) return null;
        const abs = path.join(this.blobsDir, row.file_relpath);
        if (!existsSync(abs)) return null;
        return readFileSync(abs);
    }

    resolvePath(hash: Buffer | Uint8Array | string): string | null {
        const key = normalizeHash(hash);
        const row = this.db
            .prepare("SELECT storage_kind, file_relpath FROM blobs WHERE hash = ?")
            .get(key) as { storage_kind: string; file_relpath: string | null } | undefined;
        if (!row || row.storage_kind !== "file" || !row.file_relpath) return null;
        return path.join(this.blobsDir, row.file_relpath);
    }

    /** Mark-and-sweep GC: deletes every `blobs` row not referenced by any
     *  `session_messages`, `session_blocks`, `session_ccr`, or `session_ops` row,
     *  then unlinks its external file if any. Crash-safe and drift-proof. */
    sweepUnreferenced(): { deletedRows: number; deletedFiles: number; reclaimedBytes: number } {
        const dead = this.db.transaction(() => {
            const rows = this.db
                .prepare(`
                    SELECT hash, size_bytes, storage_kind, file_relpath
                    FROM blobs
                    WHERE hash NOT IN (SELECT body_hash FROM session_messages)
                      AND hash NOT IN (SELECT media_hash FROM session_messages WHERE media_hash IS NOT NULL)
                      AND hash NOT IN (SELECT summary_hash FROM session_blocks)
                      AND hash NOT IN (SELECT detail_hash FROM session_blocks WHERE detail_hash IS NOT NULL)
                      AND hash NOT IN (SELECT content_hash FROM session_ccr)
                      AND hash NOT IN (SELECT payload_hash FROM session_ops WHERE payload_hash IS NOT NULL)
                `)
                .all() as Array<{ hash: Uint8Array; size_bytes: number; storage_kind: string; file_relpath: string | null }>;
            if (rows.length === 0) return rows;
            const del = this.db.prepare("DELETE FROM blobs WHERE hash = ?");
            for (const row of rows) {
                del.run(row.hash);
            }
            return rows;
        });

        let deletedFiles = 0;
        let reclaimedBytes = 0;
        for (const row of dead) {
            reclaimedBytes += row.size_bytes;
            if (row.storage_kind === "file" && row.file_relpath) {
                const abs = path.join(this.blobsDir, row.file_relpath);
                try {
                    rmSync(abs, { force: true });
                    deletedFiles++;
                } catch {
                    // Best-effort file unlink after DB commit
                }
            }
        }
        return { deletedRows: dead.length, deletedFiles, reclaimedBytes };
    }

    private writeExternalAtomically(absPath: string, bytes: Buffer): void {
        const dir = path.dirname(absPath);
        mkdirSync(dir, { recursive: true });
        const tmp = `${absPath}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmp, bytes);
        try {
            renameSync(tmp, absPath);
        } catch (err) {
            try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
            if (!existsSync(absPath)) throw err;
        }
    }
}
