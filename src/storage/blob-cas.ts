import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { writeAllSync } from "../write-all.js";
import path from "node:path";
import { decryptBytes, encryptBytes } from "../encrypt.js";
import type { SqliteDatabase } from "./driver.js";
import { hmacSha256Raw, sha256Raw } from "./hash.js";

/** Payloads at or above 64 KiB spill to raw binary files under
 *  `<blobsDir>/<aa>/<bb>/<sha256>` (zero base64 33% bloat, keeps SQLite B-tree
 *  pages small and cache-friendly). Smaller payloads live inline in `blobs`. */
export const INLINE_BLOB_THRESHOLD_BYTES = 64 * 1024;

/** Stale temp files older than 5 minutes are safe to sweep during GC. */
const STALE_TMP_MS = 5 * 60 * 1000;
/** Grace window protecting newly written external blobs from a concurrent sweep
 *  between atomic rename and SQLite `blobs` row commit. */
const ORPHAN_FILE_GRACE_MS = 30 * 1000;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

function normalizeHash(hash: Buffer | Uint8Array | string): Buffer {
    if (typeof hash === "string") {
        if (!HEX_64_RE.test(hash)) {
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

interface BlobCasOptions {
    inlineThreshold?: number;
    /** Optional 32-byte AES-256-GCM key: encrypts every inline & external blob
     *  at rest (`BILIENC1`) and keys content digests via HMAC-SHA256 so an
     *  untrusted host cannot confirm known plaintexts from blob hashes. */
    encryptionKey?: Buffer | null;
    /** Optional zstd pre-compression when encryption is enabled. */
    compress?: boolean;
}

/** Binary Content-Addressed Storage backed by SQLite `blobs` + external files.
 *  Uses mark-and-sweep GC (never mutable refcounts) so crashes cannot drift.
 *  Supports transparent at-rest AES-256-GCM encryption (`BILIENC1`) natively
 *  inside SQLite v2 without falling back to legacy JSON files. */
export class BlobCasStore {
    private readonly inlineThreshold: number;
    private readonly encryptionKey: Buffer | null;
    private readonly compress: boolean;

    constructor(
        private readonly db: SqliteDatabase,
        readonly blobsDir: string,
        inlineThresholdOrOpts: number | BlobCasOptions = INLINE_BLOB_THRESHOLD_BYTES,
    ) {
        if (typeof inlineThresholdOrOpts === "number") {
            this.inlineThreshold = inlineThresholdOrOpts;
            this.encryptionKey = null;
            this.compress = false;
        } else {
            this.inlineThreshold = inlineThresholdOrOpts.inlineThreshold ?? INLINE_BLOB_THRESHOLD_BYTES;
            this.encryptionKey = inlineThresholdOrOpts.encryptionKey ?? null;
            this.compress = inlineThresholdOrOpts.compress ?? false;
        }
    }

    get encrypted(): boolean {
        return this.encryptionKey !== null;
    }

    /** Decode raw bytes loaded from either `blobs.inline_data` or an external
     *  CAS file (used by `LEFT JOIN blobs` callers to avoid N+1 round-trips). */
    decodeJoinedRow(
        storageKind: string | null | undefined,
        inlineData: Uint8Array | Buffer | null | undefined,
        fileRelpath: string | null | undefined,
    ): Buffer {
        if (storageKind === "inline") {
            if (!inlineData) throw new Error("[storage-v2] missing inline blob bytes");
            const raw = Buffer.isBuffer(inlineData)
                ? inlineData
                : Buffer.from(inlineData.buffer, inlineData.byteOffset, inlineData.byteLength);
            return decryptBytes(raw, this.encryptionKey);
        }
        if (storageKind === "file" && fileRelpath) {
            const abs = path.join(this.blobsDir, fileRelpath);
            return decryptBytes(readFileSync(abs), this.encryptionKey);
        }
        throw new Error("[storage-v2] missing joined blob or file path");
    }

    /** Store bytes idempotently and return their raw 32-byte digest key. */
    put(data: Buffer | Uint8Array | string, mediaType = "application/octet-stream", now = Date.now()): Buffer {
        const plain = typeof data === "string"
            ? Buffer.from(data, "utf8")
            : Buffer.isBuffer(data)
                ? data
                : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        const hash = this.encryptionKey ? hmacSha256Raw(this.encryptionKey, plain) : sha256Raw(plain);
        const existing = this.db.prepare("SELECT storage_kind, file_relpath FROM blobs WHERE hash = ?").get(hash) as
            | { storage_kind: string; file_relpath: string | null }
            | undefined;

        if (existing) {
            // Self-heal missing external file if an earlier run or operator pruned it
            if (existing.storage_kind === "file" && existing.file_relpath) {
                const abs = path.join(this.blobsDir, existing.file_relpath);
                if (!existsSync(abs)) {
                    const stored = this.encryptionKey ? encryptBytes(plain, this.encryptionKey, this.compress) : plain;
                    this.writeExternalAtomically(abs, stored);
                }
            }
            this.db.prepare("UPDATE blobs SET last_seen_at = ? WHERE hash = ?").run(now, hash);
            return hash;
        }

        const stored = this.encryptionKey ? encryptBytes(plain, this.encryptionKey, this.compress) : plain;

        if (stored.length < this.inlineThreshold) {
            this.db
                .prepare(
                    "INSERT OR IGNORE INTO blobs (hash, size_bytes, media_type, storage_kind, inline_data, file_relpath, created_at, last_seen_at) VALUES (?, ?, ?, 'inline', ?, NULL, ?, ?)",
                )
                .run(hash, plain.length, mediaType, stored, now, now);
            return hash;
        }

        const hex = hash.toString("hex");
        const relpath = `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
        const abs = path.join(this.blobsDir, relpath);
        if (!existsSync(abs)) {
            this.writeExternalAtomically(abs, stored);
        }
        this.db
            .prepare(
                "INSERT OR IGNORE INTO blobs (hash, size_bytes, media_type, storage_kind, inline_data, file_relpath, created_at, last_seen_at) VALUES (?, ?, ?, 'file', NULL, ?, ?, ?)",
            )
            .run(hash, plain.length, mediaType, relpath, now, now);
        return hash;
    }

    has(hash: Buffer | Uint8Array | string): boolean {
        const key = normalizeHash(hash);
        const row = this.db.prepare("SELECT storage_kind, file_relpath, inline_data IS NOT NULL AS present FROM blobs WHERE hash = ?")
            .get(key) as { storage_kind: string; file_relpath: string | null; present: number } | undefined;
        if (!row) return false;
        if (row.storage_kind === "inline") return row.present === 1;
        return row.storage_kind === "file" && !!row.file_relpath && existsSync(path.join(this.blobsDir, row.file_relpath));
    }

    get(hash: Buffer | Uint8Array | string): Buffer | null {
        const key = normalizeHash(hash);
        const row = this.db
            .prepare("SELECT storage_kind, inline_data, file_relpath, size_bytes FROM blobs WHERE hash = ?")
            .get(key) as BlobRow | undefined;
        if (!row) return null;
        if (row.storage_kind === "inline") {
            if (!row.inline_data) return null;
            const raw = Buffer.isBuffer(row.inline_data)
                ? row.inline_data
                : Buffer.from(row.inline_data.buffer, row.inline_data.byteOffset, row.inline_data.byteLength);
            return decryptBytes(raw, this.encryptionKey);
        }
        if (!row.file_relpath) return null;
        const abs = path.join(this.blobsDir, row.file_relpath);
        if (!existsSync(abs)) return null;
        return decryptBytes(readFileSync(abs), this.encryptionKey);
    }

    resolvePath(hash: Buffer | Uint8Array | string): string | null {
        const key = normalizeHash(hash);
        const row = this.db
            .prepare("SELECT storage_kind, file_relpath FROM blobs WHERE hash = ?")
            .get(key) as { storage_kind: string; file_relpath: string | null } | undefined;
        if (!row || row.storage_kind !== "file" || !row.file_relpath) return null;
        const abs = path.join(this.blobsDir, row.file_relpath);
        return existsSync(abs) ? abs : null;
    }

    /** Mark-and-sweep GC: deletes every `blobs` row not referenced by any
     *  `session_messages`, `session_blocks`, `session_ccr`, `session_ops`, or
     *  `session_checkpoints` row, unlinks its external file, and also sweeps
     *  any orphaned files on disk in `blobsDir` left by rolled-back transactions. */
    sweepUnreferenced(): { deletedRows: number; deletedFiles: number; orphanFilesDeleted: number; reclaimedBytes: number } {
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
                      AND hash NOT IN (SELECT state_hash FROM session_checkpoints)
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
                    if (existsSync(abs)) {
                        rmSync(abs, { force: true });
                        deletedFiles++;
                    }
                } catch {
                    // Best-effort file unlink after DB commit
                }
            }
        }

        // Sweep orphaned external CAS files (e.g. from rolled-back transactions)
        // and stale `.tmp.` files older than STALE_TMP_MS.
        let orphanFilesDeleted = 0;
        if (existsSync(this.blobsDir)) {
            const liveRelpaths = new Set<string>();
            const liveRows = this.db
                .prepare("SELECT file_relpath FROM blobs WHERE storage_kind = 'file' AND file_relpath IS NOT NULL")
                .all() as Array<{ file_relpath: string }>;
            for (const r of liveRows) liveRelpaths.add(r.file_relpath.replace(/\\/g, "/"));

            const now = Date.now();
            const walk = (dir: string, relPrefix: string): void => {
                let entries;
                try {
                    entries = readdirSync(dir, { withFileTypes: true });
                } catch {
                    return;
                }
                for (const entry of entries) {
                    const abs = path.join(dir, entry.name);
                    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                    if (entry.isDirectory()) {
                        walk(abs, rel);
                        continue;
                    }
                    if (!entry.isFile()) continue;
                    const isTmp = entry.name.includes(".tmp.");
                    if (isTmp) {
                        try {
                            const st = statSync(abs);
                            if (now - st.mtimeMs >= STALE_TMP_MS) {
                                rmSync(abs, { force: true });
                                orphanFilesDeleted++;
                                reclaimedBytes += st.size;
                            }
                        } catch {
                            /* ignore */
                        }
                        continue;
                    }
                    if (HEX_64_RE.test(entry.name) && !liveRelpaths.has(rel)) {
                        try {
                            const st = statSync(abs);
                            // Guard against racing a concurrent put() that just renamed
                            // the external file before its SQLite row committed.
                            if (now - st.mtimeMs < ORPHAN_FILE_GRACE_MS) continue;
                            const rechecked = this.db
                                .prepare("SELECT 1 AS ok FROM blobs WHERE file_relpath = ?")
                                .get(rel) as { ok: number } | undefined;
                            if (rechecked !== undefined) continue;
                            rmSync(abs, { force: true });
                            orphanFilesDeleted++;
                            reclaimedBytes += st.size;
                        } catch {
                            /* ignore */
                        }
                    }
                }
            };
            walk(this.blobsDir, "");
        }

        return { deletedRows: dead.length, deletedFiles, orphanFilesDeleted, reclaimedBytes };
    }

    private writeExternalAtomically(absPath: string, bytes: Buffer): void {
        const dir = path.dirname(absPath);
        mkdirSync(dir, { recursive: true });
        const tmp = `${absPath}.tmp.${process.pid}.${Date.now()}`;
        const fd = openSync(tmp, "wx", 0o600);
        try {
            try {
                writeAllSync(fd, bytes);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
        } catch (err) {
            try { rmSync(tmp, { force: true }); } catch { /* preserve original error */ }
            throw err;
        }
        try {
            renameSync(tmp, absPath);
        } catch (err) {
            try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
            if (!existsSync(absPath)) throw err;
        }
    }
}
