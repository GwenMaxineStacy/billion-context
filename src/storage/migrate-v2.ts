import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BlockStatus } from "acp-kernel";
import { openSqliteDatabase, type SqliteDatabase, type SqliteEngineName } from "./driver.js";
import { StorageEngine } from "./engine.js";
import { UnifiedStore } from "./store.js";
import { ARCHIVE_NS } from "./archive-log.js";
import { claimV1, liveWriterPid, sameStorageDir } from "./writer-presence.js";
import { resolveCcrContentStore } from "./ingest.js";
import type { CcrLedgerRow } from "./slim.js";

function blockView(raw: string) {
    const parsed = parseJsonSafe(raw);
    return parsed && typeof parsed.count === "number" ? parsed : { text: raw, count: 1 };
}

function assertDestinationAbsent(file: string): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        if (existsSync(file + suffix)) throw new Error(`[migrate-v2] refusing to replace existing ${file + suffix}`);
    }
}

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
    /** Optional 32-byte AES-256-GCM key to write the migrated v2 store encrypted at rest. */
    encryptionKey?: Buffer | null;
    /** Optional zstd pre-compression when encryption is enabled. */
    compress?: boolean;
}

interface MigrationReport {
    ok: true;
    targetDbPath: string;
    blobsDir: string;
    backupPath: string | null;
    sessionsMigrated: number;
    messagesMigrated: number;
    blocksMigrated: number;
    refsMigrated: number;
    checkpointsMigrated: number;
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

function parseJsonSafe(raw: unknown): Record<string, unknown> | null {
    if (typeof raw !== "string" || raw.length === 0) return null;
    try {
        const v = JSON.parse(raw);
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

function legacyBlockStatus(active: number, payload: Record<string, unknown> | null): BlockStatus {
    if (payload) {
        if (payload.status === "consumed") return "consumed";
        if (payload.expanded === true) return "expanded";
        if (payload.retired === true) return "retired";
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

function sniffMediaType(bytes: Buffer): string {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
    return "application/octet-stream";
}

export { liveWriterPid };

function requireOfflineSource(dbPath: string): void {
    const writer = liveWriterPid(dbPath);
    if (writer !== null) throw new Error(`[migrate-v2] refused: stop the active v1 writer (pid ${writer}) before migration`);
}

/** Offline v1 → v2 pure-SQLite migrator.
 *  Reads EVERY real v1 schema column and table (`sessions`, `messages`,
 *  `message_media`, `blocks`, `orphan_blocks`, `refs`, `dead_refs`,
 *  `checkpoints`, `ccr_entries`, `state_fields`, `session_ext`,
 *  `conversations`, `kv_store`, `content`) strictly read-only, builds
 *  `<targetDir>/bili.v2.db.migrating`, verifies row counts + foreign keys +
 *  `PRAGMA quick_check`, and atomically promotes to `<targetDir>/bili.db`. */
export function migrateV1ToV2(opts: MigrateV1ToV2Options): MigrationReport {
    if (!existsSync(opts.legacyIndexPath)) {
        throw new Error(`[migrate-v2] legacy index.db not found: ${opts.legacyIndexPath}`);
    }
    const release = claimV1(opts.legacyIndexPath, "maintenance");
    try { return migrateOffline(opts); }
    finally { release(); }
}

function migrateOffline(opts: MigrateV1ToV2Options): MigrationReport {
    const t0 = Date.now();
    requireOfflineSource(opts.legacyIndexPath);
    mkdirSync(opts.targetDir, { recursive: true });
    const stagingName = `bili.v2.db.migrating.${randomUUID()}`;
    const stagingPath = path.join(opts.targetDir, stagingName);
    const finalPath = path.join(opts.targetDir, "bili.db");
    assertDestinationAbsent(finalPath);
    const legacy = openSqliteDatabase(opts.legacyIndexPath, opts.engine, { readOnly: true });
    let staging: StorageEngine | undefined;

    let sessionsMigrated = 0;
    let messagesMigrated = 0;
    let blocksMigrated = 0;
    let refsMigrated = 0;
    let checkpointsMigrated = 0;
    let ccrMigrated = 0;
    let conversationsMigrated = 0;
    let kvMigrated = 0;
    let affinitiesMigrated = 0;
    let mediaFilesMigrated = 0;
    let mediaDirsSkipped = 0;

    try {
        const src = legacy.db;
        const version = () => (src.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
        const initialVersion = version();
        src.exec("BEGIN");
        if (!tableExists(src, "sessions")) throw new Error("[migrate-v2] missing v1 sessions table");
        const sessionRows = src.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>;
        // KDD #23–25: even a pre-latch flow can be newer than every projected row.
        if (sessionRows.some(s => parseJsonSafe(s.metadata_json)?.egressAuthority === true) ||
            ["egress_flow", "egress_block_flow", "egress_usage", "egress_state", "egress_block_state"]
                .some(name => tableExists(src, name) && src.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())) {
            throw new Error("[migrate-v2] egress history cannot be migrated losslessly; keep using index.db");
        }
        const v2 = staging = StorageEngine.open(opts.targetDir, {
            dbFilename: stagingName,
            engine: opts.engine,
            encryptionKey: opts.encryptionKey ?? null,
            compress: opts.compress ?? false,
        });
        const hasContent = tableExists(src, "content");
        const hasMessages = tableExists(src, "messages");
        const hasMessageMedia = tableExists(src, "message_media");
        const hasBlocks = tableExists(src, "blocks");
        const hasOrphanBlocks = tableExists(src, "orphan_blocks");
        const hasRefs = tableExists(src, "refs");
        const hasDeadRefs = tableExists(src, "dead_refs");
        const hasCheckpoints = tableExists(src, "checkpoints");
        const hasCcr = tableExists(src, "ccr_entries");
        const hasStateFields = tableExists(src, "state_fields");
        const hasConversations = tableExists(src, "conversations");
        const hasKv = tableExists(src, "kv_store");
        const hasSessionExt = tableExists(src, "session_ext");

        const contentCache = new Map<string, Buffer>();
        const readLegacyContent = (hash: string | null): Buffer => {
            if (!hash || !hasContent) throw new Error("[migrate-v2] missing content reference");
            const hit = contentCache.get(hash);
            if (hit) return hit;
            const row = src.prepare("SELECT bytes FROM content WHERE hash = ?").get(hash) as
                | { bytes: Uint8Array | Buffer | string | null }
                | undefined;
            if (row?.bytes == null) throw new Error(`[migrate-v2] missing content ${hash}`);
            const buf = typeof row.bytes === "string"
                ? Buffer.from(row.bytes, "utf8")
                : Buffer.isBuffer(row.bytes)
                    ? row.bytes
                    : Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
            if (contentCache.size < 4096) contentCache.set(hash, buf);
            return buf;
        };

        for (const s of sessionRows) {
            const sid = String(s.session_id);
            const createdAt = Number(s.created_at ?? s.updated_at ?? t0);
            const updatedAt = Number(s.updated_at ?? s.saved_at ?? t0);
            const statsObj = parseJsonSafe(s.stats_json);
            const kstateObj = parseJsonSafe(s.kstate_json);
            const requestsFromStats =
                statsObj && typeof statsObj.requests === "number" && Number.isFinite(statsObj.requests)
                    ? Math.floor(statsObj.requests)
                    : Number(s.requests ?? 0);
            const nextRuleId =
                kstateObj && typeof kstateObj.nextRuleId === "number" && Number.isFinite(kstateObj.nextRuleId)
                    ? Math.floor(kstateObj.nextRuleId)
                    : 1;
            const archivedAt =
                s.archived_at !== null && s.archived_at !== undefined
                    ? Number(s.archived_at)
                    : s.status === "archived"
                        ? updatedAt
                        : null;

            // Load message_media rows for this session keyed by seq
            const mediaBySeq = new Map<number, Buffer>();
            if (hasMessageMedia) {
                const mRows = src
                    .prepare("SELECT seq, media_hash FROM message_media WHERE session_id = ?")
                    .all(sid) as Array<{ seq: number; media_hash: string }>;
                for (const mr of mRows) {
                    if (!mediaBySeq.has(mr.seq)) {
                        const bytes = readLegacyContent(mr.media_hash);
                        if (bytes.length > 0) mediaBySeq.set(mr.seq, bytes);
                    }
                }
            }

            // v1 keeps first-sight stamps outside the serialized message bytes.
            // Keep them by immutable rid, including rows retained for history.
            const messageTimestamps: Record<number, number> = {};
            const msgInputs = hasMessages
                ? (src
                      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC")
                      .all(sid) as Array<Record<string, unknown>>)
                      .map((m, idx) => {
                          const seq = Number(m.seq ?? idx);
                          const raw = readLegacyContent(typeof m.content_hash === "string" ? m.content_hash : null);
                          const body = UnifiedStore.hydrateMediaContent(raw.toString("utf8"), hash => {
                              const bytes = readLegacyContent(hash);
                              if (!bytes.length) throw new Error("[migrate-v2] empty media");
                              return bytes.toString("utf8");
                          }, true);
                          if (!parseJsonSafe(body)) throw new Error(`[migrate-v2] invalid message ${sid}/${seq}`);
                          if (typeof m.ts === "number") messageTimestamps[seq] = m.ts;
                          const mediaBytes = mediaBySeq.get(seq);
                          return {
                              rid: seq,
                              pos: (seq + 1) * 1024,
                              msgid: String(m.msg_id ?? `m-${seq}`),
                              role: String(m.role ?? "user"),
                              contentType: String(m.kind ?? m.content_type ?? "text"),
                              tokens: Number(m.tokens ?? 0),
                              body,
                              media: mediaBytes ? { data: mediaBytes, mediaType: sniffMediaType(mediaBytes) } : null,
                              retiredAt: m.retired_at === null || m.retired_at === undefined ? null : Number(m.retired_at),
                              createdAt: Number(m.ts ?? m.created_at ?? updatedAt),
                          };
                      })
                : [];
            const tail = parseJsonSafe(s.tail_json);
            const live = new Set(msgInputs.filter(m => m.retiredAt === null).map(m => m.rid));
            for (const seqs of [tail?.tailSeqs, tail?.pluginSnapshotSeqs]) {
                if (seqs != null && (!Array.isArray(seqs) || seqs.some(seq => !live.has(seq)))) {
                    throw new Error(`[migrate-v2] missing message in ${sid} tail or plugin snapshot`);
                }
            }
            if (archivedAt !== null && !msgInputs.length) {
                throw new Error(`[migrate-v2] restore archived session ${sid} before migration`);
            }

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
                          const payload = parseJsonSafe(payloadJson);
                          if (!payload) throw new Error(`[migrate-v2] invalid block payload in ${sid}`);
                          const oneContent =
                              typeof b.one_hash === "string" && b.one_hash.length > 0
                                  ? readLegacyContent(b.one_hash).toString("utf8")
                                  : null;
                          const detailObj: Record<string, unknown> = {
                              ...(payload ? { payload } : {}),
                              ord: Number(b.ord ?? 0),
                              ...(b.start_ref !== null && b.start_ref !== undefined ? { startRef: Number(b.start_ref) } : {}),
                              ...(b.end_ref !== null && b.end_ref !== undefined ? { endRef: Number(b.end_ref) } : {}),
                              ...(typeof b.supersedes_block_id === "string" ? { supersedesBlockId: b.supersedes_block_id } : {}),
                              ...(typeof b.covered_hash === "string" ? { coveredHash: b.covered_hash } : {}),
                              ...(typeof b.start_msgid === "string" ? { startMsgId: b.start_msgid } : {}),
                              ...(typeof b.end_msgid === "string" ? { endMsgId: b.end_msgid } : {}),
                              content: { full: blockView(summaryText), one: oneContent === null ? null : blockView(oneContent) },
                          };
                          const runId =
                              payload && typeof payload.runId === "string"
                                  ? payload.runId
                                  : typeof b.run_id === "string"
                                      ? b.run_id
                                      : "r1";
                          const compressedTokens =
                              payload && typeof payload.compressedTokens === "number"
                                  ? Math.floor(payload.compressedTokens)
                                  : Number(b.compressed_tokens ?? 0);
                          const survivedCount =
                              payload && typeof payload.survivedCount === "number"
                                  ? Math.floor(payload.survivedCount)
                                  : Number(b.survived_count ?? 0);
                          return {
                              blockId: String(b.block_id),
                              runId,
                              tier: Number(b.tier ?? 1),
                              status: legacyBlockStatus(Number(b.active ?? 0), payload),
                              startSeq: b.start_seq === null || b.start_seq === undefined ? null : Number(b.start_seq),
                              endSeq: b.end_seq === null || b.end_seq === undefined ? null : Number(b.end_seq),
                              summary: typeof payload.summary === "string" ? payload.summary : summaryText,
                              detail: Object.keys(detailObj).length > 0 ? JSON.stringify(detailObj) : payloadJson,
                              compressedTokens,
                              survivedCount,
                              createdAt: Number(b.created_at ?? updatedAt),
                          };
                      })
                : [];

            const ledger: CcrLedgerRow[] = hasCcr
                ? (src.prepare("SELECT * FROM ccr_entries WHERE session_id = ? ORDER BY ord").all(sid) as Record<string, unknown>[])
                    .map(c => ({
                        key: String(c.ccr_key),
                        content: readLegacyContent(String(c.content_hash)).toString("utf8"),
                        origContent: typeof c.orig_hash === "string" ? readLegacyContent(c.orig_hash).toString("utf8") : null,
                    }))
                : [];
            const envelope = typeof s.ccr_json === "string" ? s.ccr_json : null;
            const ccr = resolveCcrContentStore(envelope, ledger, sid);
            if (envelope !== null && (!ccr?.byRef || !ccr.byHash)) {
                throw new Error(`[migrate-v2] incomplete CCR store for ${sid}`);
            }
            const byRef = ccr?.byRef ?? Object.fromEntries(ledger.map(r => [r.key, JSON.parse(r.content)]));
            const originals = new Map(ledger.map(r => [r.key, r.origContent]));
            const ccrInputs = Object.keys(byRef).map(ref => {
                const entry = byRef[ref];
                const content = ccr?.byHash[entry.hash] ?? originals.get(ref) ?? entry.content;
                if (typeof content !== "string") throw new Error(`[migrate-v2] missing CCR original ${sid}/${ref}`);
                return {
                    ref, content, kind: entry.kind ?? "text", tokens: entry.tokens ?? 0,
                    chars: entry.chars ?? content.length, head: entry.head ?? content.slice(0, 120),
                    createdAt: entry.createdAt ?? updatedAt,
                };
            });

            // Migrate real v1 `refs` + `dead_refs` into `session_refs`
            const deadByRef = new Map<string, number>();
            if (hasDeadRefs) {
                const deadRows = src
                    .prepare("SELECT ref, recorded_at FROM dead_refs WHERE session_id = ? ORDER BY ord")
                    .all(sid) as Array<{ ref: string; recorded_at: number }>;
                for (const dr of deadRows) {
                    deadByRef.set(dr.ref, Number(dr.recorded_at ?? updatedAt));
                }
            }
            const refInputs: Array<{ ord: number; rawId: string; ref: string; refNum: number | null; deadAt: number | null }> = [];
            if (hasRefs) {
                const rRows = src
                    .prepare("SELECT ord, raw_id, ref, ref_num FROM refs WHERE session_id = ? ORDER BY ord ASC")
                    .all(sid) as Array<{ ord: number; raw_id: string; ref: string; ref_num: number | null }>;
                for (const r of rRows) {
                    refInputs.push({
                        ord: Number(r.ord),
                        rawId: String(r.raw_id),
                        ref: String(r.ref),
                        refNum: r.ref_num === null || r.ref_num === undefined ? null : Number(r.ref_num),
                        deadAt: deadByRef.get(String(r.ref)) ?? null,
                    });
                }
            }

            const stateDomains: Record<string, unknown> = {};
            if (Object.keys(messageTimestamps).length) stateDomains.messageTimestamps = messageTimestamps;
            for (const [col, domain] of [
                ["meta_json", "meta"],
                ["stats_json", "stats"],
                ["metadata_json", "metadata"],
                ["kstate_json", "kstate"],
                ["tail_json", "tail"],
                ["orphans_json", "legacyOrphans"],
            ] as const) {
                const raw = s[col];
                if (typeof raw === "string" && raw.length > 0) {
                    stateDomains[domain] = JSON.parse(raw);
                }
            }
            if (deadByRef.size) stateDomains.kstate = { ...kstateObj, deadRefs: [...deadByRef.keys()] };
            if (ccr || ledger.length) {
                const referenced = new Set(ccrInputs.map(row => byRef[row.ref].hash));
                const orphanByHash = Object.fromEntries(Object.entries(ccr?.byHash ?? {}).filter(([key]) => !referenced.has(key)));
                stateDomains.contentStoreMeta = { byRef, orphanByHash };
            }
            if (tail?.tailFolded === true) stateDomains.lastMessagesFolded = true;
            if (stateDomains.legacyOrphans) stateDomains.orphanBlocks = stateDomains.legacyOrphans;
            // Preserve lineage & namespace provenance from v1 `sessions`
            if (s.parent_session_id || s.fork_point_seq !== null || s.namespace || s.r3_latched_at) {
                stateDomains.lineage = {
                    ...(typeof s.parent_session_id === "string" ? { parentSessionId: s.parent_session_id } : {}),
                    ...(s.fork_point_seq !== null && s.fork_point_seq !== undefined ? { forkPointSeq: Number(s.fork_point_seq) } : {}),
                    ...(typeof s.namespace === "string" ? { namespace: s.namespace } : {}),
                    ...(s.r3_latched_at !== null && s.r3_latched_at !== undefined ? { r3LatchedAt: Number(s.r3_latched_at) } : {}),
                };
            }
            if (hasStateFields) {
                const sfRows = src
                    .prepare("SELECT field, value_json FROM state_fields WHERE session_id = ?")
                    .all(sid) as Array<{ field: string; value_json: string }>;
                if (sfRows.length > 0) {
                    const sfObj: Record<string, unknown> = {};
                    for (const row of sfRows) {
                        sfObj[row.field] = JSON.parse(row.value_json);
                    }
                    stateDomains.stateFields = sfObj;
                }
            }
            if (hasOrphanBlocks) {
                const obRows = src
                    .prepare("SELECT block_id, one_json, full_json FROM orphan_blocks WHERE session_id = ?")
                    .all(sid) as Array<{ block_id: string; one_json: string | null; full_json: string }>;
                if (obRows.length > 0) {
                    const obObj = { ...(stateDomains.orphanBlocks as Record<string, unknown>) };
                    for (const row of obRows) {
                        obObj[row.block_id] = {
                            one: row.one_json === null ? null : blockView(row.one_json),
                            full: blockView(row.full_json),
                        };
                    }
                    stateDomains.orphanBlocks = obObj;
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
                    createdAt,
                    requests: requestsFromStats,
                    nextBlockId: Number(s.next_block_id ?? 1),
                    nextRunId: Number(s.next_run_id ?? 1),
                    nextRuleId,
                    archivedAt,
                },
                now: updatedAt,
                opKind: "migrate-v1",
                upsertMessages: msgInputs,
                upsertBlocks: blkInputs,
                upsertCcr: ccrInputs,
                upsertRefs: refInputs,
                stateDomains,
            });

            sessionsMigrated++;
            messagesMigrated += msgInputs.length;
            blocksMigrated += blkInputs.length;
            refsMigrated += refInputs.length;
            ccrMigrated += ccrInputs.length;
        }

        // Migrate frozen checkpoints (may even outlive deleted sessions if pinned!)
        if (hasCheckpoints) {
            const cpRows = src
                .prepare("SELECT cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash FROM checkpoints")
                .all() as Array<Record<string, unknown>>;
            for (const cp of cpRows) {
                const stateBytes = readLegacyContent(typeof cp.state_hash === "string" ? cp.state_hash : null);
                v2.saveCheckpoint({
                    cpId: String(cp.cp_id),
                    sessionId: String(cp.session_id),
                    seqAt: Number(cp.seq_at ?? 0),
                    blockSetHash: String(cp.block_set_hash ?? ""),
                    kind: String(cp.kind ?? "checkpoint"),
                    createdAt: Number(cp.created_at ?? t0),
                    pinned: Number(cp.pinned ?? 0) !== 0,
                    label: typeof cp.label === "string" ? cp.label : null,
                    statePayload: stateBytes,
                });
                checkpointsMigrated++;
            }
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
                // Only v1 can consume the detached JSONL payload. Do not publish
                // a v2 database in which a pending block can never be restored.
                if (row.namespace === ARCHIVE_NS) {
                    if (row.key !== "owner") throw new Error("[migrate-v2] restore archived blocks or sessions before migration");
                    continue;
                }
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
                        const obj = (item && typeof item === "object" ? item : {}) as { sessionId?: string; depth?: number; updatedAt?: number; lastSeen?: number };
                        v2.putAffinity(key, String(obj.sessionId ?? key), Number(obj.depth ?? 0), item, Number(obj.updatedAt ?? obj.lastSeen ?? t0));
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
        if (
            v2Stats.sessions !== sessionsMigrated ||
            v2Stats.messages !== messagesMigrated ||
            v2Stats.blocks !== blocksMigrated ||
            v2Stats.refs !== refsMigrated ||
            v2Stats.checkpoints !== checkpointsMigrated
        ) {
            throw new Error(
                `[migrate-v2] row-count verification failed: expected (${sessionsMigrated}, ${messagesMigrated}, ${blocksMigrated}, ${refsMigrated}, ${checkpointsMigrated}), got (${v2Stats.sessions}, ${v2Stats.messages}, ${v2Stats.blocks}, ${v2Stats.refs}, ${v2Stats.checkpoints})`,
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

        // Checkpoint the private file only. The source snapshot must still
        // match, including commits that only exist in the v1 WAL.
        v2.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        v2.close();
        staging = undefined;
        src.exec("COMMIT");
        let backupPath: string | null = null;
        if (opts.keepBackup !== false) {
            backupPath = path.join(opts.targetDir, "index.db.pre-v2.bak");
            if (existsSync(backupPath)) backupPath += "." + randomUUID();
            src.prepare("VACUUM INTO ?").run(backupPath);
        }
        // For an in-place cutover reserve the writer slot through publication.
        // Keep the version probe on the original read-only connection. The
        // reservation performs no writes and its close rolls it back.
        const inPlace = sameStorageDir(opts.targetDir, path.dirname(path.resolve(opts.legacyIndexPath)));
        const reservation = inPlace ? openSqliteDatabase(opts.legacyIndexPath, opts.engine).db : undefined;
        try {
            reservation?.exec("BEGIN IMMEDIATE");
            requireOfflineSource(opts.legacyIndexPath);
            if (version() !== initialVersion) throw new Error("[migrate-v2] source changed during migration");
            assertDestinationAbsent(finalPath);
            // Atomic no-replace publication, including a concurrent creator.
            linkSync(stagingPath, finalPath);
        } finally {
            reservation?.close();
        }
        legacy.db.close();

        return {
            ok: true,
            targetDbPath: finalPath,
            blobsDir: path.join(opts.targetDir, "blobs"),
            backupPath,
            sessionsMigrated,
            messagesMigrated,
            blocksMigrated,
            refsMigrated,
            checkpointsMigrated,
            ccrMigrated,
            conversationsMigrated,
            kvMigrated,
            affinitiesMigrated,
            mediaFilesMigrated,
            mediaDirsSkipped,
            durationMs: Date.now() - t0,
        };
    } catch (err) {
        try { staging?.close(); } catch { /* ignore */ }
        try { legacy.db.close(); } catch { /* ignore */ }
        throw err;
    } finally {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
            try { rmSync(`${stagingPath}${suffix}`, { force: true }); } catch { /* ignore */ }
        }
    }
}
