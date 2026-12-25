import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { BlockStatus } from "acp-kernel";
import { openSqliteDatabase, type SqliteDatabase, type SqliteEngineName } from "./driver.js";
import { StorageEngine } from "./engine.js";

interface MigrateV1ToV2Options {
    /** Path to the legacy v1 SQLite database (opened STRICTLY read-only). */
    legacyIndexPath: string;
    /** Optional legacy state directory containing `prefix-affinity.json`,
     *  `plugin-conversations.json`, and `retrieve/img/`. */
    legacyStateDir?: string;
    /** Destination directory where `bili.db` and `blobs/` will be materialized. */
    targetDir: string;
    /** Optional backup copy of `legacyIndexPath` to `<targetDir>/index.db.pre-v2.bak`. Default: true. */
    keepBackup?: boolean;
    /** Optional SQLite engine override. */
    engine?: SqliteEngineName;
}

interface MigrationReport {
    ok: true;
    targetDbPath: string;
    blobsDir: string;
    backupPath: string | null;
    sessionsMigrated: number;
    messagesMigrated: number;
    blocksMigrated: number;
    ccrMigrated: number;
    conversationsMigrated: number;
    kvMigrated: number;
    affinitiesMigrated: number;
    mediaFilesMigrated: number;
    mediaDirsSkipped: number;
    durationMs: number;
}

const TEST_TEMP_DIR_PATTERN = /^(bili-test|tmp-|vitest|node-test|jest-)/i;

function tableExists(db: SqliteDatabase, name: string): boolean {
    const row = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) as { ok: number } | undefined;
    return row !== undefined;
}

function legacyBlockStatus(active: number, payloadJson: string | null): BlockStatus {
    if (payloadJson) {
        try {
            const parsed = JSON.parse(payloadJson) as { expanded?: boolean; retired?: boolean };
            if (parsed.expanded) return "expanded";
            if (parsed.retired) return "retired";
        } catch {
            // Fall through to active flag
        }
    }
    return active ? "active" : "orphaned";
}

function inferMediaType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    if (ext === ".gif") return "image/gif";
    if (ext === ".json") return "application/json";
    if (ext === ".txt") return "text/plain";
    return "application/octet-stream";
}

/** Atomic, zero-data-loss v1 → v2 pure-SQLite migrator.
 *  Never mutates `legacyIndexPath`: opens it strictly read-only, builds
 *  `<targetDir>/bili.v2.db.migrating`, verifies row counts + foreign keys +
 *  `PRAGMA quick_check`, and atomically promotes to `<targetDir>/bili.db`. */
export function migrateV1ToV2(opts: MigrateV1ToV2Options): MigrationReport {
    const t0 = Date.now();
    if (!existsSync(opts.legacyIndexPath)) {
        throw new Error(`[migrate-v2] legacy index.db not found: ${opts.legacyIndexPath}`);
    }
    mkdirSync(opts.targetDir, { recursive: true });
    const stagingName = `bili.v2.db.migrating.${process.pid}.${t0}`;
    const stagingPath = path.join(opts.targetDir, stagingName);
    const finalPath = path.join(opts.targetDir, "bili.db");

    const legacy = openSqliteDatabase(opts.legacyIndexPath, opts.engine, { readOnly: true });
    const v2 = StorageEngine.open(opts.targetDir, { dbFilename: stagingName, engine: opts.engine });

    let sessionsMigrated = 0;
    let messagesMigrated = 0;
    let blocksMigrated = 0;
    let ccrMigrated = 0;
    let conversationsMigrated = 0;
    let kvMigrated = 0;
    let affinitiesMigrated = 0;
    let mediaFilesMigrated = 0;
    let mediaDirsSkipped = 0;

    try {
        const src = legacy.db;
        const hasContent = tableExists(src, "content");
        const hasMessages = tableExists(src, "messages");
        const hasBlocks = tableExists(src, "blocks");
        const hasCcr = tableExists(src, "ccr_entries");
        const hasConversations = tableExists(src, "conversations");
        const hasKv = tableExists(src, "kv_store");
        const hasSessionExt = tableExists(src, "session_ext");

        const contentCache = new Map<string, Buffer>();
        const readLegacyContent = (hash: string | null): Buffer => {
            if (!hash || !hasContent) return Buffer.alloc(0);
            const hit = contentCache.get(hash);
            if (hit) return hit;
            const row = src.prepare("SELECT bytes FROM content WHERE hash = ?").get(hash) as
                | { bytes: Uint8Array | Buffer | string | null }
                | undefined;
            if (!row || row.bytes === null || row.bytes === undefined) return Buffer.alloc(0);
            const buf = typeof row.bytes === "string"
                ? Buffer.from(row.bytes, "utf8")
                : Buffer.isBuffer(row.bytes)
                    ? row.bytes
                    : Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
            if (contentCache.size < 4096) contentCache.set(hash, buf);
            return buf;
        };

        const sessionRows = tableExists(src, "sessions")
            ? (src.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>)
            : [];

        for (const s of sessionRows) {
            const sid = String(s.session_id);
            const updatedAt = Number(s.updated_at ?? s.saved_at ?? t0);

            const msgInputs = hasMessages
                ? (src
                      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC")
                      .all(sid) as Array<Record<string, unknown>>)
                      .map((m, idx) => {
                          const seq = Number(m.seq ?? idx);
                          const body = readLegacyContent(typeof m.content_hash === "string" ? m.content_hash : null);
                          return {
                              rid: seq,
                              pos: (seq + 1) * 1024,
                              msgid: String(m.msg_id ?? `m-${seq}`),
                              role: String(m.role ?? "user"),
                              contentType: String(m.kind ?? m.content_type ?? "text"),
                              tokens: Number(m.tokens ?? 0),
                              body,
                              retiredAt: m.retired_at === null || m.retired_at === undefined ? null : Number(m.retired_at),
                              createdAt: Number(m.created_at ?? m.ts ?? updatedAt),
                          };
                      })
                : [];

            const blkInputs = hasBlocks
                ? (src
                      .prepare("SELECT * FROM blocks WHERE session_id = ? ORDER BY ord ASC")
                      .all(sid) as Array<Record<string, unknown>>)
                      .map((b) => {
                          const rawSummary = b.summary_bytes;
                          const summaryText = typeof rawSummary === "string"
                              ? rawSummary
                              : rawSummary instanceof Uint8Array
                                  ? Buffer.from(rawSummary).toString("utf8")
                                  : readLegacyContent(typeof b.summary_hash === "string" ? b.summary_hash : null).toString("utf8");
                          const payloadJson = typeof b.payload_json === "string" ? b.payload_json : null;
                          return {
                              blockId: String(b.block_id),
                              runId: String(b.run_id ?? "r1"),
                              tier: Number(b.tier ?? 1),
                              status: legacyBlockStatus(Number(b.active ?? 0), payloadJson),
                              startSeq: b.start_seq === null || b.start_seq === undefined ? null : Number(b.start_seq),
                              endSeq: b.end_seq === null || b.end_seq === undefined ? null : Number(b.end_seq),
                              summary: summaryText,
                              detail: payloadJson,
                              compressedTokens: Number(b.compressed_tokens ?? 0),
                              survivedCount: Number(b.survived_count ?? 0),
                              createdAt: Number(b.created_at ?? updatedAt),
                          };
                      })
                : [];

            const ccrInputs = hasCcr
                ? (src
                      .prepare("SELECT * FROM ccr_entries WHERE session_id = ?")
                      .all(sid) as Array<Record<string, unknown>>)
                      .map((c) => {
                          const origHash = typeof c.orig_hash === "string" ? c.orig_hash : (typeof c.content_hash === "string" ? c.content_hash : null);
                          const content = readLegacyContent(origHash).toString("utf8");
                          return {
                              ref: String(c.ccr_key ?? c.ref ?? c.entry_key ?? ""),
                              kind: String(c.kind ?? "text"),
                              tokens: Number(c.tokens ?? 0),
                              chars: Number(c.chars ?? content.length),
                              head: String(c.head ?? content.slice(0, 120)),
                              content,
                              createdAt: Number(c.created_at ?? updatedAt),
                          };
                      })
                      .filter((c) => c.ref.length > 0)
                : [];

            const stateDomains: Record<string, unknown> = {};
            for (const [col, domain] of [
                ["meta_json", "meta"],
                ["stats_json", "stats"],
                ["metadata_json", "metadata"],
                ["kstate_json", "kstate"],
            ] as const) {
                const raw = s[col];
                if (typeof raw === "string" && raw.length > 0) {
                    try { stateDomains[domain] = JSON.parse(raw); } catch { stateDomains[domain] = raw; }
                }
            }
            if (hasSessionExt) {
                const extRows = src
                    .prepare("SELECT key, value_json FROM session_ext WHERE session_id = ?")
                    .all(sid) as Array<{ key: string; value_json: string }>;
                if (extRows.length > 0) {
                    const extObj: Record<string, unknown> = {};
                    for (const row of extRows) {
                        try { extObj[row.key] = JSON.parse(row.value_json); } catch { extObj[row.key] = row.value_json; }
                    }
                    stateDomains.ext = extObj;
                }
            }

            v2.commitTurn({
                session: {
                    id: sid,
                    protocol: typeof s.protocol === "string" ? s.protocol : null,
                    upstreamOrigin: typeof s.origin === "string" ? s.origin : null,
                    label: typeof s.label === "string" ? s.label : null,
                    title: typeof s.title === "string" ? s.title : null,
                    hostTitle: typeof s.host_title === "string" ? s.host_title : null,
                    requests: Number(s.requests ?? 0),
                    nextBlockId: Number(s.next_block_id ?? 1),
                    archivedAt: s.archived_at === null || s.archived_at === undefined ? null : Number(s.archived_at),
                },
                now: updatedAt,
                opKind: "migrate-v1",
                upsertMessages: msgInputs,
                upsertBlocks: blkInputs,
                upsertCcr: ccrInputs,
                stateDomains,
            });

            sessionsMigrated++;
            messagesMigrated += msgInputs.length;
            blocksMigrated += blkInputs.length;
            ccrMigrated += ccrInputs.length;
        }

        if (hasConversations) {
            const convRows = src
                .prepare("SELECT namespace, conversation_id, session_id, claimed_at FROM conversations")
                .all() as Array<{ namespace: string; conversation_id: string; session_id: string; claimed_at: number }>;
            for (const c of convRows) {
                const exists = v2.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(c.session_id);
                if (!exists) continue;
                v2.bindConversation(c.namespace, c.conversation_id, c.session_id, Number(c.claimed_at ?? t0));
                conversationsMigrated++;
            }
        }

        if (hasKv) {
            const kvRows = src
                .prepare("SELECT namespace, key, value_json, updated_at FROM kv_store")
                .all() as Array<{ namespace: string; key: string; value_json: string; updated_at: number }>;
            for (const row of kvRows) {
                let parsed: unknown = row.value_json;
                try { parsed = JSON.parse(row.value_json); } catch { /* keep string */ }
                v2.setKv(row.namespace, row.key, parsed, Number(row.updated_at ?? t0));
                kvMigrated++;
            }
        }

        if (opts.legacyStateDir && existsSync(opts.legacyStateDir)) {
            // Import prefix-affinity.json into per-row prefix_affinity table
            const affinityFile = path.join(opts.legacyStateDir, "prefix-affinity.json");
            if (existsSync(affinityFile)) {
                try {
                    const parsed = JSON.parse(readFileSync(affinityFile, "utf8")) as unknown;
                    const entries: Array<[string, unknown]> = Array.isArray(parsed)
                        ? parsed.map((item, idx) => [String((item as { sessionId?: string })?.sessionId ?? `entry-${idx}`), item])
                        : parsed && typeof parsed === "object" && "entries" in parsed && Array.isArray((parsed as { entries: unknown[] }).entries)
                            ? (parsed as { entries: Array<{ sessionId?: string; tailHash?: string }> }).entries.map((item, idx) => [String(item.tailHash ?? item.sessionId ?? `entry-${idx}`), item])
                            : parsed && typeof parsed === "object"
                                ? Object.entries(parsed as Record<string, unknown>)
                                : [];
                    for (const [key, item] of entries) {
                        const obj = (item && typeof item === "object" ? item : {}) as { sessionId?: string; depth?: number; updatedAt?: number };
                        v2.putAffinity(key, String(obj.sessionId ?? key), Number(obj.depth ?? 0), item, Number(obj.updatedAt ?? t0));
                        affinitiesMigrated++;
                    }
                } catch {
                    // Malformed legacy affinity cache never blocks session migration
                }
            }

            // Import plugin-conversations.json bindings into kv/conversations
            const pluginConvFile = path.join(opts.legacyStateDir, "plugin-conversations.json");
            if (existsSync(pluginConvFile)) {
                try {
                    const parsed = JSON.parse(readFileSync(pluginConvFile, "utf8")) as unknown;
                    v2.setKv("legacy", "plugin-conversations", parsed, t0);
                    kvMigrated++;
                } catch {
                    // Non-fatal
                }
            }

            // Deduplicate valid retrieve/img files into binary CAS (skipping leaked test temp dirs)
            const imgRoot = path.join(opts.legacyStateDir, "retrieve", "img");
            if (existsSync(imgRoot)) {
                const walkMedia = (dir: string): void => {
                    for (const entry of readdirSync(dir, { withFileTypes: true })) {
                        if (entry.isDirectory()) {
                            if (TEST_TEMP_DIR_PATTERN.test(entry.name)) {
                                mediaDirsSkipped++;
                                continue;
                            }
                            walkMedia(path.join(dir, entry.name));
                        } else if (entry.isFile()) {
                            const full = path.join(dir, entry.name);
                            const st = statSync(full);
                            if (st.size === 0) continue;
                            const bytes = readFileSync(full);
                            const hash = v2.putBlob(bytes, inferMediaType(full));
                            v2.setKv("migrated-media", path.relative(imgRoot, full).replace(/\\/g, "/"), hash.toString("hex"), t0);
                            mediaFilesMigrated++;
                        }
                    }
                };
                walkMedia(imgRoot);
            }
        }

        // Strict pre-promotion verification (row counts + FK + quick_check)
        const v2Stats = v2.stats();
        if (v2Stats.sessions !== sessionsMigrated || v2Stats.messages !== messagesMigrated || v2Stats.blocks !== blocksMigrated) {
            throw new Error(
                `[migrate-v2] row-count verification failed: expected (${sessionsMigrated}, ${messagesMigrated}, ${blocksMigrated}), got (${v2Stats.sessions}, ${v2Stats.messages}, ${v2Stats.blocks})`,
            );
        }
        const fkViolations = v2.db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
            throw new Error(`[migrate-v2] foreign_key_check failed with ${fkViolations.length} violation(s)`);
        }
        const qcRows = v2.db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: string }>;
        const verdict = qcRows.map((r) => String(r.quick_check ?? "")).join(" ").trim();
        if (verdict !== "ok") {
            throw new Error(`[migrate-v2] quick_check failed: ${verdict}`);
        }

        // Flush WAL into staging file cleanly before atomic rename
        v2.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        v2.close();
        legacy.db.close();

        // Optional safety backup of legacy index.db (never modifies original)
        let backupPath: string | null = null;
        if (opts.keepBackup !== false) {
            backupPath = path.join(opts.targetDir, "index.db.pre-v2.bak");
            copyFileSync(opts.legacyIndexPath, backupPath);
        }

        // Remove stale WAL/SHM next to target finalPath before atomic swap
        for (const suffix of ["-wal", "-shm"]) {
            try { rmSync(`${finalPath}${suffix}`, { force: true }); } catch { /* ignore */ }
            try { rmSync(`${stagingPath}${suffix}`, { force: true }); } catch { /* ignore */ }
        }
        renameSync(stagingPath, finalPath);

        return {
            ok: true,
            targetDbPath: finalPath,
            blobsDir: path.join(opts.targetDir, "blobs"),
            backupPath,
            sessionsMigrated,
            messagesMigrated,
            blocksMigrated,
            ccrMigrated,
            conversationsMigrated,
            kvMigrated,
            affinitiesMigrated,
            mediaFilesMigrated,
            mediaDirsSkipped,
            durationMs: Date.now() - t0,
        };
    } catch (err) {
        try { v2.close(); } catch { /* ignore */ }
        try { legacy.db.close(); } catch { /* ignore */ }
        for (const suffix of ["", "-wal", "-shm"]) {
            try { rmSync(`${stagingPath}${suffix}`, { force: true }); } catch { /* ignore */ }
        }
        throw err;
    }
}
