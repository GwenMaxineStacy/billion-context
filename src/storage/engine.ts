import { mkdirSync } from "node:fs";
import path from "node:path";
import type { BlockStatus } from "acp-kernel";
import { openSqliteDatabase, type SqliteDatabase, type SqliteEngineName } from "./driver.js";
import { applyV2Schema, STORAGE_V2_SCHEMA_VERSION } from "./schema-v2.js";
import { BlobCasStore, INLINE_BLOB_THRESHOLD_BYTES } from "./blob-cas.js";

interface V2SessionHeader {
    id: string;
    protocol: string | null;
    upstreamOrigin: string | null;
    label: string | null;
    title: string | null;
    hostTitle: string | null;
    createdAt: number;
    updatedAt: number;
    requests: number;
    nextBlockId: number;
    nextRunId: number;
    nextRuleId: number;
    tipOpSeq: number;
    archivedAt: number | null;
    flags: number;
}

interface V2MessageInput {
    rid: number;
    pos: number;
    msgid: string;
    role: string;
    contentType?: string;
    tokens?: number;
    body: Buffer | Uint8Array | string;
    bodyMediaType?: string;
    media?: { data: Buffer | Uint8Array; mediaType: string } | null;
    retiredAt?: number | null;
    createdAt?: number;
}

interface V2MessageRecord {
    rid: number;
    pos: number;
    msgid: string;
    role: string;
    contentType: string;
    tokens: number;
    bodyHash: Buffer;
    body: Buffer;
    mediaHash: Buffer | null;
    retiredAt: number | null;
    createdAt: number;
}

interface V2BlockInput {
    blockId: string;
    runId: string;
    tier: number;
    status: BlockStatus;
    startSeq?: number | null;
    endSeq?: number | null;
    summary: string;
    detail?: string | null;
    compressedTokens?: number;
    survivedCount?: number;
    createdAt?: number;
}

interface V2BlockRecord {
    blockId: string;
    runId: string;
    tier: number;
    status: BlockStatus;
    startSeq: number | null;
    endSeq: number | null;
    summaryHash: Buffer;
    summary: string;
    detailHash: Buffer | null;
    detail: string | null;
    compressedTokens: number;
    survivedCount: number;
    createdAt: number;
}

interface V2CcrInput {
    ref: string;
    kind: string;
    tokens: number;
    chars: number;
    head: string;
    content: string;
    createdAt?: number;
}

interface V2CcrRecord {
    ref: string;
    kind: string;
    tokens: number;
    chars: number;
    head: string;
    contentHash: Buffer;
    content: string;
    createdAt: number;
}

interface CommitTurnInput {
    session: {
        id: string;
        protocol?: string | null;
        upstreamOrigin?: string | null;
        label?: string | null;
        title?: string | null;
        hostTitle?: string | null;
        requests?: number;
        nextBlockId?: number;
        nextRunId?: number;
        nextRuleId?: number;
        archivedAt?: number | null;
        flags?: number;
    };
    now?: number;
    opKind?: string;
    opRefId?: string | null;
    opPayload?: Buffer | string | null;
    upsertMessages?: readonly V2MessageInput[];
    retireRids?: readonly number[];
    upsertBlocks?: readonly V2BlockInput[];
    upsertCcr?: readonly V2CcrInput[];
    stateDomains?: Readonly<Record<string, unknown>>;
    conversationBinding?: { namespace: string; conversationId: string } | null;
}

interface LoadedV2Session {
    header: V2SessionHeader;
    messages: V2MessageRecord[];
    blocks: V2BlockRecord[];
    ccr: V2CcrRecord[];
    stateDomains: Record<string, unknown>;
}

interface StorageEngineStats {
    schemaVersion: number;
    dbPath: string;
    blobsDir: string;
    engine: SqliteEngineName;
    sessions: number;
    messages: number;
    blocks: number;
    blobs: number;
    inlineBlobs: number;
    externalBlobs: number;
    totalBlobBytes: number;
    affinities: number;
    conversations: number;
    kv: number;
}

/** First-principles pure-SQLite storage engine (10 STRICT tables + binary CAS).
 *  Single synchronous persistence seam with atomic turn commits, crash-proof
 *  mark-and-sweep GC, and incremental per-row prefix-affinity updates. */
export class StorageEngine {
    readonly blobs: BlobCasStore;

    private constructor(
        readonly db: SqliteDatabase,
        readonly dbPath: string,
        readonly blobsDir: string,
        readonly engineName: SqliteEngineName,
        inlineThreshold: number,
    ) {
        this.blobs = new BlobCasStore(db, blobsDir, inlineThreshold);
    }

    static open(
        dataDir: string,
        opts?: {
            dbFilename?: string;
            engine?: SqliteEngineName;
            inlineThresholdBytes?: number;
        },
    ): StorageEngine {
        mkdirSync(dataDir, { recursive: true });
        const dbPath = path.join(dataDir, opts?.dbFilename ?? "bili.db");
        const blobsDir = path.join(dataDir, "blobs");
        const opened = openSqliteDatabase(dbPath, opts?.engine);
        applyV2Schema(opened.db);
        return new StorageEngine(
            opened.db,
            dbPath,
            blobsDir,
            opened.engine,
            opts?.inlineThresholdBytes ?? INLINE_BLOB_THRESHOLD_BYTES,
        );
    }

    /** Atomically commit a session turn (header, op log, messages, blocks, CCR,
     *  state domains, conversation binding) in one SQLite transaction. */
    commitTurn(input: CommitTurnInput): { opSeq: number } {
        const now = input.now ?? Date.now();
        return this.db.transaction(() => {
            const s = input.session;
            const existing = this.db
                .prepare("SELECT tip_op_seq, created_at FROM sessions WHERE id = ?")
                .get(s.id) as { tip_op_seq: number; created_at: number } | undefined;
            const nextOpSeq = (existing?.tip_op_seq ?? 0) + 1;
            const createdAt = existing?.created_at ?? now;

            this.db
                .prepare(`
                    INSERT INTO sessions (
                        id, protocol, upstream_origin, label, title, host_title,
                        created_at, updated_at, requests, next_block_id, next_run_id,
                        next_rule_id, tip_op_seq, archived_at, flags
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        protocol        = COALESCE(excluded.protocol, sessions.protocol),
                        upstream_origin = COALESCE(excluded.upstream_origin, sessions.upstream_origin),
                        label           = COALESCE(excluded.label, sessions.label),
                        title           = COALESCE(excluded.title, sessions.title),
                        host_title      = COALESCE(excluded.host_title, sessions.host_title),
                        updated_at      = excluded.updated_at,
                        requests        = COALESCE(?, sessions.requests),
                        next_block_id   = COALESCE(?, sessions.next_block_id),
                        next_run_id     = COALESCE(?, sessions.next_run_id),
                        next_rule_id    = COALESCE(?, sessions.next_rule_id),
                        tip_op_seq      = excluded.tip_op_seq,
                        archived_at     = COALESCE(?, sessions.archived_at),
                        flags           = COALESCE(?, sessions.flags)
                `)
                .run(
                    s.id,
                    s.protocol ?? null,
                    s.upstreamOrigin ?? null,
                    s.label ?? null,
                    s.title ?? null,
                    s.hostTitle ?? null,
                    createdAt,
                    now,
                    s.requests ?? 0,
                    s.nextBlockId ?? 1,
                    s.nextRunId ?? 1,
                    s.nextRuleId ?? 1,
                    nextOpSeq,
                    s.archivedAt ?? null,
                    s.flags ?? 0,
                    s.requests ?? null,
                    s.nextBlockId ?? null,
                    s.nextRunId ?? null,
                    s.nextRuleId ?? null,
                    s.archivedAt ?? null,
                    s.flags ?? null,
                );

            const opPayloadHash = input.opPayload !== undefined && input.opPayload !== null
                ? this.blobs.put(input.opPayload, "application/json", now)
                : null;
            this.db
                .prepare("INSERT INTO session_ops (session_id, op_seq, kind, ref_id, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
                .run(s.id, nextOpSeq, input.opKind ?? "turn", input.opRefId ?? null, opPayloadHash, now);

            if (input.upsertMessages && input.upsertMessages.length > 0) {
                const stmt = this.db.prepare(`
                    INSERT INTO session_messages (
                        session_id, rid, pos, msgid, role, content_type, tokens,
                        body_hash, media_hash, retired_at, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, rid) DO UPDATE SET
                        pos          = excluded.pos,
                        msgid        = excluded.msgid,
                        role         = excluded.role,
                        content_type = excluded.content_type,
                        tokens       = excluded.tokens,
                        body_hash    = excluded.body_hash,
                        media_hash   = excluded.media_hash,
                        retired_at   = excluded.retired_at
                `);
                for (const m of input.upsertMessages) {
                    const bodyHash = this.blobs.put(m.body, m.bodyMediaType ?? "application/json", now);
                    const mediaHash = m.media ? this.blobs.put(m.media.data, m.media.mediaType, now) : null;
                    stmt.run(
                        s.id,
                        m.rid,
                        m.pos,
                        m.msgid,
                        m.role,
                        m.contentType ?? "text",
                        m.tokens ?? 0,
                        bodyHash,
                        mediaHash,
                        m.retiredAt ?? null,
                        m.createdAt ?? now,
                    );
                }
            }

            if (input.retireRids && input.retireRids.length > 0) {
                const retireStmt = this.db.prepare(
                    "UPDATE session_messages SET retired_at = ? WHERE session_id = ? AND rid = ? AND retired_at IS NULL",
                );
                for (const rid of input.retireRids) {
                    retireStmt.run(now, s.id, rid);
                }
            }

            if (input.upsertBlocks && input.upsertBlocks.length > 0) {
                const blkStmt = this.db.prepare(`
                    INSERT INTO session_blocks (
                        session_id, block_id, run_id, tier, status, start_seq, end_seq,
                        summary_hash, detail_hash, compressed_tokens, survived_count, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, block_id) DO UPDATE SET
                        run_id            = excluded.run_id,
                        tier              = excluded.tier,
                        status            = excluded.status,
                        start_seq         = excluded.start_seq,
                        end_seq           = excluded.end_seq,
                        summary_hash      = excluded.summary_hash,
                        detail_hash       = excluded.detail_hash,
                        compressed_tokens = excluded.compressed_tokens,
                        survived_count    = excluded.survived_count
                `);
                for (const b of input.upsertBlocks) {
                    const summaryHash = this.blobs.put(b.summary, "text/markdown", now);
                    const detailHash = b.detail !== undefined && b.detail !== null
                        ? this.blobs.put(b.detail, "application/json", now)
                        : null;
                    blkStmt.run(
                        s.id,
                        b.blockId,
                        b.runId,
                        b.tier,
                        b.status,
                        b.startSeq ?? null,
                        b.endSeq ?? null,
                        summaryHash,
                        detailHash,
                        b.compressedTokens ?? 0,
                        b.survivedCount ?? 0,
                        b.createdAt ?? now,
                    );
                }
            }

            if (input.upsertCcr && input.upsertCcr.length > 0) {
                const ccrStmt = this.db.prepare(`
                    INSERT INTO session_ccr (
                        session_id, ref, kind, tokens, chars, head, content_hash, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, ref) DO UPDATE SET
                        kind         = excluded.kind,
                        tokens       = excluded.tokens,
                        chars        = excluded.chars,
                        head         = excluded.head,
                        content_hash = excluded.content_hash
                `);
                for (const c of input.upsertCcr) {
                    const contentHash = this.blobs.put(c.content, "text/plain", now);
                    ccrStmt.run(s.id, c.ref, c.kind, c.tokens, c.chars, c.head, contentHash, c.createdAt ?? now);
                }
            }

            if (input.stateDomains) {
                const stStmt = this.db.prepare(`
                    INSERT INTO session_state (session_id, domain, data_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(session_id, domain) DO UPDATE SET
                        data_json  = excluded.data_json,
                        updated_at = excluded.updated_at
                `);
                for (const [domain, value] of Object.entries(input.stateDomains)) {
                    stStmt.run(s.id, domain, JSON.stringify(value), now);
                }
            }

            if (input.conversationBinding) {
                this.db
                    .prepare(`
                        INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(namespace, conversation_id) DO UPDATE SET
                            session_id = excluded.session_id,
                            claimed_at = excluded.claimed_at
                    `)
                    .run(input.conversationBinding.namespace, input.conversationBinding.conversationId, s.id, now);
            }

            return { opSeq: nextOpSeq };
        });
    }

    /** Single consistent read snapshot of a session (header, ordered live
     *  messages, blocks, CCR entries, and state domains). */
    loadSession(sessionId: string, opts?: { includeRetired?: boolean }): LoadedV2Session | null {
        return this.db.readTransaction(() => {
            const h = this.db
                .prepare("SELECT * FROM sessions WHERE id = ?")
                .get(sessionId) as Record<string, unknown> | undefined;
            if (!h) return null;

            const header: V2SessionHeader = {
                id: String(h.id),
                protocol: (h.protocol as string | null) ?? null,
                upstreamOrigin: (h.upstream_origin as string | null) ?? null,
                label: (h.label as string | null) ?? null,
                title: (h.title as string | null) ?? null,
                hostTitle: (h.host_title as string | null) ?? null,
                createdAt: Number(h.created_at),
                updatedAt: Number(h.updated_at),
                requests: Number(h.requests),
                nextBlockId: Number(h.next_block_id),
                nextRunId: Number(h.next_run_id),
                nextRuleId: Number(h.next_rule_id),
                tipOpSeq: Number(h.tip_op_seq),
                archivedAt: h.archived_at === null ? null : Number(h.archived_at),
                flags: Number(h.flags),
            };

            const msgSql = opts?.includeRetired
                ? "SELECT rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at FROM session_messages WHERE session_id = ? ORDER BY pos ASC, rid ASC"
                : "SELECT rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at FROM session_messages WHERE session_id = ? AND retired_at IS NULL ORDER BY pos ASC, rid ASC";
            const msgRows = this.db.prepare(msgSql).all(sessionId) as Array<Record<string, unknown>>;
            const messages: V2MessageRecord[] = msgRows.map((r) => {
                const bodyHash = Buffer.from(r.body_hash as Uint8Array);
                const mediaHash = r.media_hash ? Buffer.from(r.media_hash as Uint8Array) : null;
                return {
                    rid: Number(r.rid),
                    pos: Number(r.pos),
                    msgid: String(r.msgid),
                    role: String(r.role),
                    contentType: String(r.content_type),
                    tokens: Number(r.tokens),
                    bodyHash,
                    body: this.blobs.get(bodyHash) ?? Buffer.alloc(0),
                    mediaHash,
                    retiredAt: r.retired_at === null ? null : Number(r.retired_at),
                    createdAt: Number(r.created_at),
                };
            });

            const blkRows = this.db
                .prepare("SELECT block_id, run_id, tier, status, start_seq, end_seq, summary_hash, detail_hash, compressed_tokens, survived_count, created_at FROM session_blocks WHERE session_id = ? ORDER BY created_at ASC, block_id ASC")
                .all(sessionId) as Array<Record<string, unknown>>;
            const blocks: V2BlockRecord[] = blkRows.map((r) => {
                const summaryHash = Buffer.from(r.summary_hash as Uint8Array);
                const detailHash = r.detail_hash ? Buffer.from(r.detail_hash as Uint8Array) : null;
                return {
                    blockId: String(r.block_id),
                    runId: String(r.run_id),
                    tier: Number(r.tier),
                    status: r.status as BlockStatus,
                    startSeq: r.start_seq === null ? null : Number(r.start_seq),
                    endSeq: r.end_seq === null ? null : Number(r.end_seq),
                    summaryHash,
                    summary: (this.blobs.get(summaryHash) ?? Buffer.alloc(0)).toString("utf8"),
                    detailHash,
                    detail: detailHash ? (this.blobs.get(detailHash)?.toString("utf8") ?? null) : null,
                    compressedTokens: Number(r.compressed_tokens),
                    survivedCount: Number(r.survived_count),
                    createdAt: Number(r.created_at),
                };
            });

            const ccrRows = this.db
                .prepare("SELECT ref, kind, tokens, chars, head, content_hash, created_at FROM session_ccr WHERE session_id = ? ORDER BY ref ASC")
                .all(sessionId) as Array<Record<string, unknown>>;
            const ccr: V2CcrRecord[] = ccrRows.map((r) => {
                const contentHash = Buffer.from(r.content_hash as Uint8Array);
                return {
                    ref: String(r.ref),
                    kind: String(r.kind),
                    tokens: Number(r.tokens),
                    chars: Number(r.chars),
                    head: String(r.head),
                    contentHash,
                    content: (this.blobs.get(contentHash) ?? Buffer.alloc(0)).toString("utf8"),
                    createdAt: Number(r.created_at),
                };
            });

            const stateRows = this.db
                .prepare("SELECT domain, data_json FROM session_state WHERE session_id = ?")
                .all(sessionId) as Array<{ domain: string; data_json: string }>;
            const stateDomains: Record<string, unknown> = {};
            for (const row of stateRows) {
                try {
                    stateDomains[row.domain] = JSON.parse(row.data_json);
                } catch {
                    stateDomains[row.domain] = row.data_json;
                }
            }

            return { header, messages, blocks, ccr, stateDomains };
        });
    }

    /** Zero-copy fork: clones session rows up to `throughRid` while sharing all
     *  content-addressed `blobs` hashes in one atomic transaction. */
    forkSession(parentId: string, childId: string, throughRid?: number, now = Date.now()): boolean {
        return this.db.transaction(() => {
            const parent = this.db
                .prepare("SELECT * FROM sessions WHERE id = ?")
                .get(parentId) as Record<string, unknown> | undefined;
            if (!parent) return false;

            const existingChild = this.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(childId);
            if (existingChild) return false;

            this.db
                .prepare(`
                    INSERT INTO sessions (
                        id, protocol, upstream_origin, label, title, host_title,
                        created_at, updated_at, requests, next_block_id, next_run_id,
                        next_rule_id, tip_op_seq, archived_at, flags
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)
                `)
                .run(
                    childId,
                    parent.protocol ?? null,
                    parent.upstream_origin ?? null,
                    parent.label ?? null,
                    parent.title ?? null,
                    parent.host_title ?? null,
                    now,
                    now,
                    Number(parent.requests),
                    Number(parent.next_block_id),
                    Number(parent.next_run_id),
                    Number(parent.next_rule_id),
                    Number(parent.flags),
                );

            if (throughRid !== undefined) {
                this.db
                    .prepare(`
                        INSERT INTO session_messages (session_id, rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at)
                        SELECT ?, rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at
                        FROM session_messages
                        WHERE session_id = ? AND rid <= ?
                    `)
                    .run(childId, parentId, throughRid);
            } else {
                this.db
                    .prepare(`
                        INSERT INTO session_messages (session_id, rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at)
                        SELECT ?, rid, pos, msgid, role, content_type, tokens, body_hash, media_hash, retired_at, created_at
                        FROM session_messages
                        WHERE session_id = ?
                    `)
                    .run(childId, parentId);
            }

            this.db
                .prepare(`
                    INSERT INTO session_blocks (session_id, block_id, run_id, tier, status, start_seq, end_seq, summary_hash, detail_hash, compressed_tokens, survived_count, created_at)
                    SELECT ?, block_id, run_id, tier, status, start_seq, end_seq, summary_hash, detail_hash, compressed_tokens, survived_count, created_at
                    FROM session_blocks
                    WHERE session_id = ?
                `)
                .run(childId, parentId);

            this.db
                .prepare(`
                    INSERT INTO session_ccr (session_id, ref, kind, tokens, chars, head, content_hash, created_at)
                    SELECT ?, ref, kind, tokens, chars, head, content_hash, created_at
                    FROM session_ccr
                    WHERE session_id = ?
                `)
                .run(childId, parentId);

            this.db
                .prepare(`
                    INSERT INTO session_state (session_id, domain, data_json, updated_at)
                    SELECT ?, domain, data_json, ?
                    FROM session_state
                    WHERE session_id = ?
                `)
                .run(childId, now, parentId);

            this.db
                .prepare("INSERT INTO session_ops (session_id, op_seq, kind, ref_id, payload_hash, created_at) VALUES (?, 1, 'fork', ?, NULL, ?)")
                .run(childId, parentId, now);

            return true;
        });
    }

    deleteSession(sessionId: string): boolean {
        const res = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
        return res.changes > 0;
    }

    listSessions(opts?: { limit?: number; includeArchived?: boolean }): V2SessionHeader[] {
        const where = opts?.includeArchived ? "" : "WHERE archived_at IS NULL";
        const limitClause = opts?.limit !== undefined ? `LIMIT ${Math.max(0, Math.floor(opts.limit))}` : "";
        const rows = this.db
            .prepare(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC ${limitClause}`)
            .all() as Array<Record<string, unknown>>;
        return rows.map((h) => ({
            id: String(h.id),
            protocol: (h.protocol as string | null) ?? null,
            upstreamOrigin: (h.upstream_origin as string | null) ?? null,
            label: (h.label as string | null) ?? null,
            title: (h.title as string | null) ?? null,
            hostTitle: (h.host_title as string | null) ?? null,
            createdAt: Number(h.created_at),
            updatedAt: Number(h.updated_at),
            requests: Number(h.requests),
            nextBlockId: Number(h.next_block_id),
            nextRunId: Number(h.next_run_id),
            nextRuleId: Number(h.next_rule_id),
            tipOpSeq: Number(h.tip_op_seq),
            archivedAt: h.archived_at === null ? null : Number(h.archived_at),
            flags: Number(h.flags),
        }));
    }

    // --- Direct CAS access ---

    putBlob(data: Buffer | Uint8Array | string, mediaType?: string): Buffer {
        return this.blobs.put(data, mediaType);
    }

    readBlob(hash: Buffer | Uint8Array | string): Buffer | null {
        return this.blobs.get(hash);
    }

    resolveBlobPath(hash: Buffer | Uint8Array | string): string | null {
        return this.blobs.resolvePath(hash);
    }

    // --- Incremental prefix-affinity store (replaces 3.61 MiB JSON rewrite) ---

    putAffinity(key: string, sessionId: string, depth: number, payload: unknown, now = Date.now()): void {
        this.db
            .prepare(`
                INSERT INTO prefix_affinity (affinity_key, session_id, depth, payload_json, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(affinity_key) DO UPDATE SET
                    session_id   = excluded.session_id,
                    depth        = excluded.depth,
                    payload_json = excluded.payload_json,
                    updated_at   = excluded.updated_at
            `)
            .run(key, sessionId, depth, JSON.stringify(payload), now);
    }

    getAffinity(key: string): { affinityKey: string; sessionId: string; depth: number; payload: unknown; updatedAt: number } | null {
        const row = this.db
            .prepare("SELECT affinity_key, session_id, depth, payload_json, updated_at FROM prefix_affinity WHERE affinity_key = ?")
            .get(key) as { affinity_key: string; session_id: string; depth: number; payload_json: string; updated_at: number } | undefined;
        if (!row) return null;
        return {
            affinityKey: row.affinity_key,
            sessionId: row.session_id,
            depth: row.depth,
            payload: JSON.parse(row.payload_json),
            updatedAt: row.updated_at,
        };
    }

    listAffinities(limit = 1024): Array<{ affinityKey: string; sessionId: string; depth: number; payload: unknown; updatedAt: number }> {
        const rows = this.db
            .prepare("SELECT affinity_key, session_id, depth, payload_json, updated_at FROM prefix_affinity ORDER BY updated_at DESC LIMIT ?")
            .all(limit) as Array<{ affinity_key: string; session_id: string; depth: number; payload_json: string; updated_at: number }>;
        return rows.map((r) => ({
            affinityKey: r.affinity_key,
            sessionId: r.session_id,
            depth: r.depth,
            payload: JSON.parse(r.payload_json),
            updatedAt: r.updated_at,
        }));
    }

    pruneAffinities(maxRows: number): number {
        const cap = Math.max(0, Math.floor(maxRows));
        const res = this.db
            .prepare(`
                DELETE FROM prefix_affinity
                WHERE affinity_key NOT IN (
                    SELECT affinity_key FROM prefix_affinity ORDER BY updated_at DESC LIMIT ?
                )
            `)
            .run(cap);
        return res.changes;
    }

    // --- Conversations & KV ---

    bindConversation(namespace: string, conversationId: string, sessionId: string, now = Date.now()): void {
        this.db
            .prepare(`
                INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(namespace, conversation_id) DO UPDATE SET
                    session_id = excluded.session_id,
                    claimed_at = excluded.claimed_at
            `)
            .run(namespace, conversationId, sessionId, now);
    }

    lookupConversation(namespace: string, conversationId: string): string | null {
        const row = this.db
            .prepare("SELECT session_id FROM conversations WHERE namespace = ? AND conversation_id = ?")
            .get(namespace, conversationId) as { session_id: string } | undefined;
        return row ? row.session_id : null;
    }

    setKv(namespace: string, key: string, value: unknown, now = Date.now()): void {
        this.db
            .prepare(`
                INSERT INTO kv (namespace, key, value_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(namespace, key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at
            `)
            .run(namespace, key, JSON.stringify(value), now);
    }

    getKv<T = unknown>(namespace: string, key: string): T | null {
        const row = this.db
            .prepare("SELECT value_json FROM kv WHERE namespace = ? AND key = ?")
            .get(namespace, key) as { value_json: string } | undefined;
        return row ? (JSON.parse(row.value_json) as T) : null;
    }

    deleteKv(namespace: string, key: string): boolean {
        return this.db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key).changes > 0;
    }

    // --- Maintenance & Introspection ---

    maintain(opts?: { checkpoint?: boolean }): { deletedRows: number; deletedFiles: number; reclaimedBytes: number } {
        const sweep = this.blobs.sweepUnreferenced();
        this.db.exec("PRAGMA optimize");
        if (opts?.checkpoint) {
            this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
        }
        return sweep;
    }

    stats(): StorageEngineStats {
        const countOf = (table: string): number =>
            Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
        const blobAgg = this.db
            .prepare(`
                SELECT
                    COUNT(*) AS total,
                    SUM(CASE WHEN storage_kind = 'inline' THEN 1 ELSE 0 END) AS inline_n,
                    SUM(CASE WHEN storage_kind = 'file' THEN 1 ELSE 0 END) AS file_n,
                    COALESCE(SUM(size_bytes), 0) AS total_bytes
                FROM blobs
            `)
            .get() as { total: number; inline_n: number | null; file_n: number | null; total_bytes: number };
        return {
            schemaVersion: STORAGE_V2_SCHEMA_VERSION,
            dbPath: this.dbPath,
            blobsDir: this.blobsDir,
            engine: this.engineName,
            sessions: countOf("sessions"),
            messages: countOf("session_messages"),
            blocks: countOf("session_blocks"),
            blobs: Number(blobAgg.total),
            inlineBlobs: Number(blobAgg.inline_n ?? 0),
            externalBlobs: Number(blobAgg.file_n ?? 0),
            totalBlobBytes: Number(blobAgg.total_bytes),
            affinities: countOf("prefix_affinity"),
            conversations: countOf("conversations"),
            kv: countOf("kv"),
        };
    }

    close(): void {
        if (this.db.open) {
            try { this.db.exec("PRAGMA optimize"); } catch { /* best-effort */ }
            this.db.close();
        }
    }
}
