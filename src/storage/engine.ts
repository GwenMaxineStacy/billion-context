import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { BlockStatus } from "acp-kernel";
import { decryptBytes, encryptBytes } from "../encrypt.js";
import { openSqliteDatabase, type SqliteDatabase, type SqliteEngineName } from "./driver.js";
import { applyV2Schema, STORAGE_V2_SCHEMA_VERSION } from "./schema-v2.js";
import { BlobCasStore, INLINE_BLOB_THRESHOLD_BYTES } from "./blob-cas.js";

const ENC_JSON_PREFIX = "BILIENC1:";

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

interface V2RefInput {
    ord: number;
    rawId: string;
    ref: string;
    refNum?: number | null;
    deadAt?: number | null;
}

interface V2RefRecord {
    ord: number;
    rawId: string;
    ref: string;
    refNum: number | null;
    deadAt: number | null;
}

interface V2CheckpointInput {
    cpId: string;
    sessionId: string;
    seqAt: number;
    blockSetHash: string;
    kind: string;
    createdAt?: number;
    pinned?: boolean;
    label?: string | null;
    statePayload: Buffer | Uint8Array | string;
}

interface V2CheckpointRecord {
    cpId: string;
    sessionId: string;
    seqAt: number;
    blockSetHash: string;
    kind: string;
    createdAt: number;
    pinned: boolean;
    label: string | null;
    stateHash: Buffer;
    statePayload: Buffer;
}

interface CommitTurnInput {
    session: {
        id: string;
        protocol?: string | null;
        upstreamOrigin?: string | null;
        label?: string | null;
        title?: string | null;
        hostTitle?: string | null;
        createdAt?: number;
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
    /** Full session saves retain displaced raw messages for historian reads. */
    snapshotMessages?: boolean;
    retireRids?: readonly number[];
    /** Delete/retire `session_messages` with `rid >= retireAfterRid` (full snapshot sync). */
    retireAfterRid?: number;
    upsertBlocks?: readonly V2BlockInput[];
    /** Replace the session's `session_blocks` set with `upsertBlocks` (removes dropped blocks). */
    replaceBlocks?: boolean;
    upsertCcr?: readonly V2CcrInput[];
    /** Replace the session's `session_ccr` set with `upsertCcr` (removes cleared CCR rows). */
    replaceCcr?: boolean;
    upsertRefs?: readonly V2RefInput[];
    /** Replace the session's `session_refs` set with `upsertRefs` (removes pruned refs & prevents ord-shift PK collisions). */
    replaceRefs?: boolean;
    clearStateDomains?: readonly string[];
    stateDomains?: Readonly<Record<string, unknown>>;
    conversationBinding?: { namespace: string; conversationId: string } | null;
}

interface LoadedV2Session {
    header: V2SessionHeader;
    messages: V2MessageRecord[];
    blocks: V2BlockRecord[];
    ccr: V2CcrRecord[];
    refs: V2RefRecord[];
    stateDomains: Record<string, unknown>;
}

interface StorageEngineStats {
    schemaVersion: number;
    dbPath: string;
    blobsDir: string;
    engine: SqliteEngineName;
    encrypted: boolean;
    sessions: number;
    messages: number;
    blocks: number;
    refs: number;
    checkpoints: number;
    blobs: number;
    inlineBlobs: number;
    externalBlobs: number;
    totalBlobBytes: number;
    affinities: number;
    conversations: number;
    kv: number;
}

/** First-principles pure-SQLite storage engine (12 STRICT tables + binary CAS +
 *  complete FK child indexes + native AES-256-GCM at-rest encryption).
 *  Single synchronous persistence seam with atomic turn commits, single-query
 *  LEFT JOIN hydration, crash-proof mark-and-sweep GC (including orphan files),
 *  and incremental per-row prefix-affinity updates. */
export class StorageEngine {
    readonly blobs: BlobCasStore;
    private readonly encryptionKey: Buffer | null;
    private readonly compress: boolean;

    private constructor(
        readonly db: SqliteDatabase,
        readonly dbPath: string,
        readonly blobsDir: string,
        readonly engineName: SqliteEngineName,
        inlineThreshold: number,
        encryptionKey: Buffer | null,
        compress: boolean,
        private readonly readOnly = false,
    ) {
        this.encryptionKey = encryptionKey;
        this.compress = compress;
        this.blobs = new BlobCasStore(db, blobsDir, {
            inlineThreshold,
            encryptionKey,
            compress,
        });
    }

    get encrypted(): boolean {
        return this.encryptionKey !== null;
    }

    static open(
        dataDir: string,
        opts?: {
            dbFilename?: string;
            engine?: SqliteEngineName;
            inlineThresholdBytes?: number;
            encryptionKey?: Buffer | null;
            compress?: boolean;
            readOnly?: boolean;
        },
    ): StorageEngine {
        if (!opts?.readOnly) mkdirSync(dataDir, { recursive: true });
        const dbPath = path.join(dataDir, opts?.dbFilename ?? "bili.db");
        const blobsDir = path.join(dataDir, "blobs");
        const existing = existsSync(dbPath);
        const opened = openSqliteDatabase(dbPath, opts?.engine, { readOnly: opts?.readOnly });
        try {
            if (opts?.readOnly || existing) {
                const version = opened.db.prepare("PRAGMA user_version").get() as { user_version: number };
                if (version.user_version !== STORAGE_V2_SCHEMA_VERSION) throw new Error("Not a supported v2 database");
                opened.db.prepare("SELECT tip_op_seq FROM sessions LIMIT 0").all();
            }
            if (!opts?.readOnly) applyV2Schema(opened.db);
        } catch (err) {
            opened.db.close();
            throw err;
        }
        return new StorageEngine(
            opened.db,
            dbPath,
            blobsDir,
            opened.engine,
            opts?.inlineThresholdBytes ?? INLINE_BLOB_THRESHOLD_BYTES,
            opts?.encryptionKey ?? null,
            opts?.compress ?? false,
            opts?.readOnly,
        );
    }

    private encodeJsonField(value: unknown): string {
        const raw = JSON.stringify(value);
        if (!this.encryptionKey) return raw;
        const enc = encryptBytes(Buffer.from(raw, "utf8"), this.encryptionKey, this.compress);
        return `${ENC_JSON_PREFIX}${enc.toString("base64")}`;
    }

    private decodeJsonField<T = unknown>(raw: string): T {
        let jsonStr = raw;
        if (raw.startsWith(ENC_JSON_PREFIX)) {
            const buf = Buffer.from(raw.slice(ENC_JSON_PREFIX.length), "base64");
            jsonStr = decryptBytes(buf, this.encryptionKey).toString("utf8");
        }
        try {
            return JSON.parse(jsonStr) as T;
        } catch {
            return jsonStr as unknown as T;
        }
    }

    /** Atomically commit a session turn (header, op log, messages, blocks, CCR,
     *  ref ledger, state domains, conversation binding) in one SQLite transaction. */
    commitTurn(input: CommitTurnInput): { opSeq: number } {
        const now = input.now ?? Date.now();
        return this.db.transaction(() => {
            const s = input.session;
            const existing = this.db
                .prepare("SELECT tip_op_seq, created_at FROM sessions WHERE id = ?")
                .get(s.id) as { tip_op_seq: number; created_at: number } | undefined;
            const nextOpSeq = (existing?.tip_op_seq ?? 0) + 1;
            const createdAt = existing?.created_at ?? s.createdAt ?? now;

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
                // Never overwrite a different original just because its old
                // ordinal is reused by a shortened/reordered tail.
                type Previous = { rid: number; pos: number; body_hash: Uint8Array };
                const previous = new Map<number, Previous>();
                let nextRid = 0;
                if (input.snapshotMessages) {
                    const max = this.db.prepare("SELECT MAX(rid) AS high FROM session_messages WHERE session_id = ?")
                        .get(s.id) as { high: number | null };
                    nextRid = (max.high ?? -1) + 1;
                    const rows = this.db.prepare(`SELECT rid, pos, body_hash FROM session_messages
                        WHERE session_id = ? AND retired_at IS NULL ORDER BY pos, rid`).all(s.id) as Previous[];
                    rows.forEach((row, i) => previous.set(i, row));
                }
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
                    let rid = m.rid;
                    if (input.snapshotMessages) {
                        const prior = previous.get(m.rid);
                        if (prior && bodyHash.equals(prior.body_hash)) {
                            if (prior.pos !== m.pos) {
                                this.db.prepare("UPDATE session_messages SET pos = ? WHERE session_id = ? AND rid = ?")
                                    .run(m.pos, s.id, prior.rid);
                            }
                            previous.delete(m.rid);
                            continue;
                        }
                        rid = nextRid++;
                    }
                    const mediaHash = m.media ? this.blobs.put(m.media.data, m.media.mediaType, now) : null;
                    stmt.run(
                        s.id,
                        rid,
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
                if (previous.size) {
                    const retire = this.db.prepare("UPDATE session_messages SET retired_at = ? WHERE session_id = ? AND rid = ?");
                    for (const row of previous.values()) retire.run(now, s.id, row.rid);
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

            if (input.retireAfterRid !== undefined) {
                this.db
                    .prepare("DELETE FROM session_messages WHERE session_id = ? AND rid >= ?")
                    .run(s.id, input.retireAfterRid);
            }

            if (input.replaceBlocks) {
                const keepIds = new Set((input.upsertBlocks ?? []).map((b) => b.blockId));
                if (keepIds.size === 0) {
                    this.db.prepare("DELETE FROM session_blocks WHERE session_id = ?").run(s.id);
                } else {
                    const existingIds = this.db
                        .prepare("SELECT block_id FROM session_blocks WHERE session_id = ?")
                        .all(s.id) as Array<{ block_id: string }>;
                    const delBlk = this.db.prepare("DELETE FROM session_blocks WHERE session_id = ? AND block_id = ?");
                    for (const row of existingIds) {
                        if (!keepIds.has(row.block_id)) delBlk.run(s.id, row.block_id);
                    }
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

            if (input.replaceCcr) {
                const keepRefs = new Set((input.upsertCcr ?? []).map((c) => c.ref));
                if (keepRefs.size === 0) {
                    this.db.prepare("DELETE FROM session_ccr WHERE session_id = ?").run(s.id);
                } else {
                    const existingRefs = this.db
                        .prepare("SELECT ref FROM session_ccr WHERE session_id = ?")
                        .all(s.id) as Array<{ ref: string }>;
                    const delCcr = this.db.prepare("DELETE FROM session_ccr WHERE session_id = ? AND ref = ?");
                    for (const row of existingRefs) {
                        if (!keepRefs.has(row.ref)) delCcr.run(s.id, row.ref);
                    }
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

            if (input.replaceRefs) {
                this.db.prepare("DELETE FROM session_refs WHERE session_id = ?").run(s.id);
                if (input.upsertRefs && input.upsertRefs.length > 0) {
                    const insRef = this.db.prepare(`
                        INSERT INTO session_refs (session_id, ord, raw_id, ref, ref_num, dead_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                    `);
                    for (const r of input.upsertRefs) {
                        insRef.run(s.id, r.ord, r.rawId, r.ref, r.refNum ?? null, r.deadAt ?? null);
                    }
                }
            } else if (input.upsertRefs && input.upsertRefs.length > 0) {
                // Guard against dual PK(session_id, ord) + UNIQUE(session_id, raw_id)
                // collisions when an incoming ref reuses an existing `ord` with a
                // different `raw_id` or shifts an existing `raw_id` to a new `ord`.
                const delByOrd = this.db.prepare("DELETE FROM session_refs WHERE session_id = ? AND ord = ? AND raw_id != ?");
                const delByRaw = this.db.prepare("DELETE FROM session_refs WHERE session_id = ? AND raw_id = ? AND ord != ?");
                const refStmt = this.db.prepare(`
                    INSERT INTO session_refs (session_id, ord, raw_id, ref, ref_num, dead_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, raw_id) DO UPDATE SET
                        ord     = excluded.ord,
                        ref     = excluded.ref,
                        ref_num = COALESCE(excluded.ref_num, session_refs.ref_num),
                        dead_at = COALESCE(excluded.dead_at, session_refs.dead_at)
                `);
                for (const r of input.upsertRefs) {
                    delByOrd.run(s.id, r.ord, r.rawId);
                    delByRaw.run(s.id, r.rawId, r.ord);
                    refStmt.run(s.id, r.ord, r.rawId, r.ref, r.refNum ?? null, r.deadAt ?? null);
                }
            }

            if (input.clearStateDomains?.length) {
                const clear = this.db.prepare("DELETE FROM session_state WHERE session_id = ? AND domain = ?");
                for (const domain of input.clearStateDomains) clear.run(s.id, domain);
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
                    stStmt.run(s.id, domain, this.encodeJsonField(value), now);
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

    /** Single consistent read snapshot of a session using LEFT JOIN blobs to
     *  eliminate N+1 blob lookup round-trips on inline payloads (<64 KiB). */
    loadSession(sessionId: string, opts?: { includeRetired?: boolean }): LoadedV2Session | null {
        return this.db.readTransaction(() => {
            const h = this.db
                .prepare("SELECT * FROM sessions WHERE id = ?")
                .get(sessionId) as Record<string, unknown> | undefined;
            if (!h) return null;

            const header = mapHeader(h);

            const msgSql = opts?.includeRetired
                ? `SELECT m.rid, m.pos, m.msgid, m.role, m.content_type, m.tokens,
                          m.body_hash, m.media_hash, m.retired_at, m.created_at,
                          b.storage_kind AS body_kind, b.inline_data AS body_inline, b.file_relpath AS body_path
                   FROM session_messages m
                   LEFT JOIN blobs b ON b.hash = m.body_hash
                   WHERE m.session_id = ?
                   ORDER BY m.pos ASC, m.rid ASC`
                : `SELECT m.rid, m.pos, m.msgid, m.role, m.content_type, m.tokens,
                          m.body_hash, m.media_hash, m.retired_at, m.created_at,
                          b.storage_kind AS body_kind, b.inline_data AS body_inline, b.file_relpath AS body_path
                   FROM session_messages m
                   LEFT JOIN blobs b ON b.hash = m.body_hash
                   WHERE m.session_id = ? AND m.retired_at IS NULL
                   ORDER BY m.pos ASC, m.rid ASC`;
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
                    body: this.blobs.decodeJoinedRow(
                        r.body_kind as string | null,
                        r.body_inline as Uint8Array | Buffer | null,
                        r.body_path as string | null,
                    ),
                    mediaHash,
                    retiredAt: r.retired_at === null ? null : Number(r.retired_at),
                    createdAt: Number(r.created_at),
                };
            });

            const blkRows = this.db
                .prepare(`
                    SELECT k.block_id, k.run_id, k.tier, k.status, k.start_seq, k.end_seq,
                           k.summary_hash, k.detail_hash, k.compressed_tokens, k.survived_count, k.created_at,
                           bs.storage_kind AS sum_kind, bs.inline_data AS sum_inline, bs.file_relpath AS sum_path,
                           bd.storage_kind AS det_kind, bd.inline_data AS det_inline, bd.file_relpath AS det_path
                    FROM session_blocks k
                    LEFT JOIN blobs bs ON bs.hash = k.summary_hash
                    LEFT JOIN blobs bd ON bd.hash = k.detail_hash
                    WHERE k.session_id = ?
                    ORDER BY k.created_at ASC, k.block_id ASC
                `)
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
                    summary: this.blobs
                        .decodeJoinedRow(
                            r.sum_kind as string | null,
                            r.sum_inline as Uint8Array | Buffer | null,
                            r.sum_path as string | null,
                        )
                        .toString("utf8"),
                    detailHash,
                    detail: detailHash
                        ? this.blobs
                              .decodeJoinedRow(
                                  r.det_kind as string | null,
                                  r.det_inline as Uint8Array | Buffer | null,
                                  r.det_path as string | null,
                              )
                              .toString("utf8")
                        : null,
                    compressedTokens: Number(r.compressed_tokens),
                    survivedCount: Number(r.survived_count),
                    createdAt: Number(r.created_at),
                };
            });

            const ccr = this.getSessionCcr(sessionId);

            const refRows = this.db
                .prepare("SELECT ord, raw_id, ref, ref_num, dead_at FROM session_refs WHERE session_id = ? ORDER BY ord ASC")
                .all(sessionId) as Array<Record<string, unknown>>;
            const refs: V2RefRecord[] = refRows.map((r) => ({
                ord: Number(r.ord),
                rawId: String(r.raw_id),
                ref: String(r.ref),
                refNum: r.ref_num === null ? null : Number(r.ref_num),
                deadAt: r.dead_at === null ? null : Number(r.dead_at),
            }));

            const stateRows = this.db
                .prepare("SELECT domain, data_json FROM session_state WHERE session_id = ?")
                .all(sessionId) as Array<{ domain: string; data_json: string }>;
            const stateDomains: Record<string, unknown> = {};
            for (const row of stateRows) {
                stateDomains[row.domain] = this.decodeJsonField(row.data_json);
            }

            return { header, messages, blocks, ccr, refs, stateDomains };
        });
    }

    hasSession(sessionId: string): boolean {
        return this.db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?").get(sessionId) !== undefined;
    }

    getSessionHeader(sessionId: string): V2SessionHeader | null {
        const h = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
        return h ? mapHeader(h) : null;
    }

    getStateDomain<T = unknown>(sessionId: string, domain: string): T | null {
        const row = this.db
            .prepare("SELECT data_json FROM session_state WHERE session_id = ? AND domain = ?")
            .get(sessionId, domain) as { data_json: string } | undefined;
        return row ? this.decodeJsonField<T>(row.data_json) : null;
    }

    /** Fetch only the CCR rows and their original bytes. Caller owns the read snapshot. */
    getSessionCcr(sessionId: string): V2CcrRecord[] {
        const ccrRows = this.db
            .prepare(`
                SELECT c.ref, c.kind, c.tokens, c.chars, c.head, c.content_hash, c.created_at,
                       b.storage_kind AS c_kind, b.inline_data AS c_inline, b.file_relpath AS c_path
                FROM session_ccr c
                LEFT JOIN blobs b ON b.hash = c.content_hash
                WHERE c.session_id = ?
                ORDER BY c.ref ASC
            `)
            .all(sessionId) as Array<Record<string, unknown>>;
        return ccrRows.map((r) => {
            const contentHash = Buffer.from(r.content_hash as Uint8Array);
            return {
                ref: String(r.ref),
                kind: String(r.kind),
                tokens: Number(r.tokens),
                chars: Number(r.chars),
                head: String(r.head),
                contentHash,
                content: this.blobs
                    .decodeJoinedRow(
                        r.c_kind as string | null,
                        r.c_inline as Uint8Array | Buffer | null,
                        r.c_path as string | null,
                    )
                    .toString("utf8"),
                createdAt: Number(r.created_at),
            };
        });
    }

    /** Narrow read of only `session_blocks` + joined summary/detail blobs for
     *  on-demand `blockContents` hydration without decoding messages or CCR. */
    getSessionBlocks(sessionId: string): V2BlockRecord[] {
        const blkRows = this.db
            .prepare(`
                SELECT k.block_id, k.run_id, k.tier, k.status, k.start_seq, k.end_seq,
                       k.summary_hash, k.detail_hash, k.compressed_tokens, k.survived_count, k.created_at,
                       bs.storage_kind AS sum_kind, bs.inline_data AS sum_inline, bs.file_relpath AS sum_path,
                       bd.storage_kind AS det_kind, bd.inline_data AS det_inline, bd.file_relpath AS det_path
                FROM session_blocks k
                LEFT JOIN blobs bs ON bs.hash = k.summary_hash
                LEFT JOIN blobs bd ON bd.hash = k.detail_hash
                WHERE k.session_id = ?
                ORDER BY k.created_at ASC, k.block_id ASC
            `)
            .all(sessionId) as Array<Record<string, unknown>>;
        return blkRows.map((r) => {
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
                summary: this.blobs
                    .decodeJoinedRow(
                        r.sum_kind as string | null,
                        r.sum_inline as Uint8Array | Buffer | null,
                        r.sum_path as string | null,
                    )
                    .toString("utf8"),
                detailHash,
                detail: detailHash
                    ? this.blobs
                          .decodeJoinedRow(
                              r.det_kind as string | null,
                              r.det_inline as Uint8Array | Buffer | null,
                              r.det_path as string | null,
                          )
                          .toString("utf8")
                    : null,
                compressedTokens: Number(r.compressed_tokens),
                survivedCount: Number(r.survived_count),
                createdAt: Number(r.created_at),
            };
        });
    }

    /** Zero-copy fork: clones session rows (including ref ledger) up to
     *  `throughRid` while sharing all content-addressed `blobs` hashes in one
     *  atomic transaction. */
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
                    INSERT INTO session_refs (session_id, ord, raw_id, ref, ref_num, dead_at)
                    SELECT ?, ord, raw_id, ref, ref_num, dead_at
                    FROM session_refs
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

    // --- Checkpoints ---

    saveCheckpoint(input: V2CheckpointInput): Buffer {
        const now = input.createdAt ?? Date.now();
        return this.db.transaction(() => {
            const stateHash = this.blobs.put(input.statePayload, "application/json", now);
            this.db
                .prepare(`
                    INSERT INTO session_checkpoints (
                        cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(cp_id) DO UPDATE SET
                        seq_at         = excluded.seq_at,
                        block_set_hash = excluded.block_set_hash,
                        kind           = excluded.kind,
                        pinned         = excluded.pinned,
                        label          = excluded.label,
                        state_hash     = excluded.state_hash
                `)
                .run(
                    input.cpId,
                    input.sessionId,
                    input.seqAt,
                    input.blockSetHash,
                    input.kind,
                    now,
                    input.pinned ? 1 : 0,
                    input.label ?? null,
                    stateHash,
                );
            return stateHash;
        });
    }

    loadCheckpoint(cpId: string): V2CheckpointRecord | null {
        const r = this.db
            .prepare(`
                SELECT cp.cp_id, cp.session_id, cp.seq_at, cp.block_set_hash, cp.kind,
                       cp.created_at, cp.pinned, cp.label, cp.state_hash,
                       b.storage_kind AS s_kind, b.inline_data AS s_inline, b.file_relpath AS s_path
                FROM session_checkpoints cp
                LEFT JOIN blobs b ON b.hash = cp.state_hash
                WHERE cp.cp_id = ?
            `)
            .get(cpId) as Record<string, unknown> | undefined;
        if (!r) return null;
        return {
            cpId: String(r.cp_id),
            sessionId: String(r.session_id),
            seqAt: Number(r.seq_at),
            blockSetHash: String(r.block_set_hash),
            kind: String(r.kind),
            createdAt: Number(r.created_at),
            pinned: Number(r.pinned) !== 0,
            label: (r.label as string | null) ?? null,
            stateHash: Buffer.from(r.state_hash as Uint8Array),
            statePayload: this.blobs.decodeJoinedRow(
                r.s_kind as string | null,
                r.s_inline as Uint8Array | Buffer | null,
                r.s_path as string | null,
            ),
        };
    }

    listCheckpoints(sessionId: string): Array<Omit<V2CheckpointRecord, "statePayload">> {
        const rows = this.db
            .prepare("SELECT cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash FROM session_checkpoints WHERE session_id = ? ORDER BY created_at DESC")
            .all(sessionId) as Array<Record<string, unknown>>;
        return rows.map((r) => ({
            cpId: String(r.cp_id),
            sessionId: String(r.session_id),
            seqAt: Number(r.seq_at),
            blockSetHash: String(r.block_set_hash),
            kind: String(r.kind),
            createdAt: Number(r.created_at),
            pinned: Number(r.pinned) !== 0,
            label: (r.label as string | null) ?? null,
            stateHash: Buffer.from(r.state_hash as Uint8Array),
        }));
    }

    deleteCheckpoint(cpId: string): boolean {
        return this.db.prepare("DELETE FROM session_checkpoints WHERE cp_id = ?").run(cpId).changes > 0;
    }

    deleteSession(sessionId: string): boolean {
        return this.db.transaction(() => {
            this.db.prepare("DELETE FROM session_checkpoints WHERE session_id = ? AND pinned = 0").run(sessionId);
            return this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId).changes > 0;
        });
    }

    listSessions(opts?: { limit?: number; includeArchived?: boolean }): V2SessionHeader[] {
        const where = opts?.includeArchived ? "" : "WHERE archived_at IS NULL";
        const limitClause = opts?.limit !== undefined ? `LIMIT ${Math.max(0, Math.floor(opts.limit))}` : "";
        const rows = this.db
            .prepare(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC ${limitClause}`)
            .all() as Array<Record<string, unknown>>;
        return rows.map(mapHeader);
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
            .run(key, sessionId, depth, this.encodeJsonField(payload), now);
    }

    batchPutAffinities(
        entries: readonly { key: string; sessionId: string; depth: number; payload: unknown; updatedAt?: number }[],
    ): void {
        if (entries.length === 0) return;
        const now = Date.now();
        this.db.transaction(() => {
            const stmt = this.db.prepare(`
                INSERT INTO prefix_affinity (affinity_key, session_id, depth, payload_json, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(affinity_key) DO UPDATE SET
                    session_id   = excluded.session_id,
                    depth        = excluded.depth,
                    payload_json = excluded.payload_json,
                    updated_at   = excluded.updated_at
            `);
            for (const e of entries) {
                stmt.run(e.key, e.sessionId, e.depth, this.encodeJsonField(e.payload), e.updatedAt ?? now);
            }
        });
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
            payload: this.decodeJsonField(row.payload_json),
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
            payload: this.decodeJsonField(r.payload_json),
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
            .run(namespace, key, this.encodeJsonField(value), now);
    }

    getKv<T = unknown>(namespace: string, key: string): T | null {
        const row = this.db
            .prepare("SELECT value_json FROM kv WHERE namespace = ? AND key = ?")
            .get(namespace, key) as { value_json: string } | undefined;
        return row ? this.decodeJsonField<T>(row.value_json) : null;
    }

    deleteKv(namespace: string, key?: string): number {
        if (key === undefined) {
            return this.db.prepare("DELETE FROM kv WHERE namespace = ?").run(namespace).changes;
        }
        return this.db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key).changes;
    }

    listKv(namespace?: string, keyPrefix?: string): Array<{ namespace: string; key: string; value: unknown; updatedAt: number }> {
        let rows: Array<{ namespace: string; key: string; value_json: string; updated_at: number }>;
        if (namespace !== undefined && keyPrefix !== undefined) {
            rows = this.db
                .prepare("SELECT namespace, key, value_json, updated_at FROM kv WHERE namespace = ? AND key LIKE ? ORDER BY namespace ASC, key ASC")
                .all(namespace, `${keyPrefix}%`) as typeof rows;
        } else if (namespace !== undefined) {
            rows = this.db
                .prepare("SELECT namespace, key, value_json, updated_at FROM kv WHERE namespace = ? ORDER BY key ASC")
                .all(namespace) as typeof rows;
        } else {
            rows = this.db
                .prepare("SELECT namespace, key, value_json, updated_at FROM kv ORDER BY namespace ASC, key ASC")
                .all() as typeof rows;
        }
        return rows.map((r) => ({
            namespace: r.namespace,
            key: r.key,
            value: this.decodeJsonField(r.value_json),
            updatedAt: r.updated_at,
        }));
    }

    // --- Maintenance & Introspection ---

    maintain(opts?: { checkpoint?: boolean }): { deletedRows: number; deletedFiles: number; orphanFilesDeleted: number; reclaimedBytes: number } {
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
            encrypted: this.encrypted,
            sessions: countOf("sessions"),
            messages: countOf("session_messages"),
            blocks: countOf("session_blocks"),
            refs: countOf("session_refs"),
            checkpoints: countOf("session_checkpoints"),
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
            if (!this.readOnly) {
                try { this.db.exec("PRAGMA optimize"); } catch { /* best-effort */ }
            }
            this.db.close();
        }
    }
}

function mapHeader(h: Record<string, unknown>): V2SessionHeader {
    return {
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
}
