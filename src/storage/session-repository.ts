import { existsSync } from "node:fs";
import path from "node:path";
import {
    refToIndex,
    type BlockStatus,
    type CompressionBlock,
    type CompressionState,
    type CoreMessage,
    type MessageContentStore,
} from "acp-kernel";
import type { BlockContent, Session } from "../session.js";
import { mergeState } from "../state-hydration.js";
import { log as loggerLog } from "../logger.js";
import type { SqliteEngineName } from "./driver.js";
import { StorageEngine } from "./engine.js";
import { migrateV1ToV2 } from "./migrate-v2.js";
import { isEmptyStateValue } from "./slim.js";

type LogFn = (level: "info" | "warn" | "error", msg: string) => void;

interface SessionRepositoryOptions {
    dbFilename?: string;
    engine?: SqliteEngineName;
    /** Optional 32-byte AES-256-GCM key for native encrypted SQLite v2 at rest. */
    encryptionKey?: Buffer | null;
    /** Optional zstd pre-compression when encryption is enabled. */
    compress?: boolean;
    /** Automatically run a one-time lossless v1 `index.db` -> v2 `bili.db`
     *  migration if `bili.db` is absent and `index.db` exists. Default: true. */
    autoMigrateFromV1?: boolean;
    /** Optional state directory for legacy sidecar import during auto-migration. */
    legacyStateDir?: string;
    log?: LogFn;
}

function hydrateContentStore(
    rows: ReturnType<StorageEngine["getSessionCcr"]>,
    meta: unknown,
    resolveRaw: (ref: string) => string | undefined,
): MessageContentStore | undefined {
    if (!rows.length && !meta) return undefined;
    const metaCcr = meta as
        | { byRef?: MessageContentStore["byRef"]; orphanByHash?: Record<string, string> }
        | undefined;
    const byRef: MessageContentStore["byRef"] = metaCcr?.byRef ? { ...metaCcr.byRef } : {};
    const byHash: Record<string, string> = { ...metaCcr?.orphanByHash };
    for (const c of rows) {
        const existingEntry = byRef[c.ref];
        const hash = existingEntry?.hash ?? c.contentHash.toString("hex");
        if (!existingEntry) {
            byRef[c.ref] = {
                hash,
                rawId: resolveRaw(c.ref) ?? c.ref,
                kind: c.kind,
                tokens: c.tokens,
                chars: c.chars,
                head: c.head,
            };
        }
        byHash[hash] = c.content;
    }
    return {
        version: 1,
        byRef,
        byHash,
    };
}

function blockStatusOf(b: CompressionBlock): BlockStatus {
    if (b.expanded) return "expanded";
    if (b.retired) return "retired";
    if (b.active) return "active";
    return "orphaned";
}

function defaultStats(): Session["stats"] {
    return {
        requests: 0,
        tokensSaved: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        cacheSamples: 0,
        lastInputTokens: 0,
        compressCreditTokens: 0,
        contextTokens: 0,
        retrieveCalls: 0,
        retrieveHits: 0,
        retrieveMisses: 0,
        storedBytes: 0,
        storeBytesSaved: 0,
        rangeRestores: 0,
    };
}

/** Deep persistence repository over the hardened 12-table pure-SQLite v2
 *  `StorageEngine`. Owns:
 *  - Automatic one-time lossless v1 (`index.db`) -> v2 (`bili.db` + `blobs/`)
 *    migration on first open (original `index.db` stays untouched).
 *  - Native AES-256-GCM encryption at rest (`BILI_ENCRYPTION_KEY`) inside
 *    SQLite v2 blobs and state domains.
 *  - Atomic single-transaction Session commits and single-query `LEFT JOIN`
 *    Session hydration (zero N+1 blob reads).
 *  - Per-row incremental `prefix_affinity`, KV, conversations, checkpoints,
 *    and crash-safe mark-and-sweep GC. */
export class SessionRepository {
    readonly dir: string;
    readonly engine: StorageEngine;
    readonly migratedFromV1: boolean;

    private constructor(dir: string, engine: StorageEngine, migratedFromV1: boolean) {
        this.dir = dir;
        this.engine = engine;
        this.migratedFromV1 = migratedFromV1;
    }

    static open(dir: string, opts?: SessionRepositoryOptions): SessionRepository {
        const dbFilename = opts?.dbFilename ?? "bili.db";
        const dbPath = path.join(dir, dbFilename);
        const legacyPath = path.join(dir, "index.db");
        const log = opts?.log ?? loggerLog;
        let migratedFromV1 = false;

        if (opts?.autoMigrateFromV1 !== false && !existsSync(dbPath) && existsSync(legacyPath)) {
            const report = migrateV1ToV2({
                legacyIndexPath: legacyPath,
                legacyStateDir: opts?.legacyStateDir,
                targetDir: dir,
                keepBackup: true,
                engine: opts?.engine,
                encryptionKey: opts?.encryptionKey ?? null,
                compress: opts?.compress ?? false,
            });
            migratedFromV1 = true;
            log(
                "info",
                `[storage-v2] auto-migrated v1 index.db -> ${report.targetDbPath} (${report.sessionsMigrated} sessions, ${report.messagesMigrated} messages, ${report.blocksMigrated} blocks, ${report.refsMigrated} refs, ${report.checkpointsMigrated} checkpoints in ${report.durationMs}ms)`,
            );
        }

        const engine = StorageEngine.open(dir, {
            dbFilename,
            engine: opts?.engine,
            encryptionKey: opts?.encryptionKey ?? null,
            compress: opts?.compress ?? false,
        });
        return new SessionRepository(dir, engine, migratedFromV1);
    }

    get encrypted(): boolean {
        return this.engine.encrypted;
    }

    /** Atomically persist a full `Session` snapshot in one SQLite transaction. */
    saveSession(session: Session, now = Date.now()): { opSeq: number } {
        const preserveRawMessages =
            session.lastMessagesFolded === true ||
            session.lastMessagesMediaSpilled === true ||
            !Array.isArray(session.lastMessages) ||
            session.lastMessages.length === 0;
        const msgs = !preserveRawMessages && Array.isArray(session.lastMessages) ? session.lastMessages : [];
        const upsertMessages = preserveRawMessages
            ? undefined
            : msgs.map((m, idx) => ({
                  rid: idx,
                  pos: (idx + 1) * 1024,
                  msgid: m.id,
                  role: m.role,
                  contentType: m.contentType ?? "text",
                  tokens: Math.ceil((m.text?.length ?? 0) / 4),
                  body: JSON.stringify(m),
                  createdAt: typeof m.ts === "number" ? m.ts : now,
              }));

        const upsertBlocks = session.state.blocks.map((b, idx) => {
            const content = session.blockContents.get(b.blockId);
            const detailPayload = {
                block: b,
                ord: idx,
                ...(content ? { content } : {}),
            };
            return {
                blockId: b.blockId,
                runId: b.runId ?? "r1",
                tier: b.tier ?? 1,
                status: blockStatusOf(b),
                startSeq: typeof b.startSeq === "number" ? b.startSeq : null,
                endSeq: typeof b.endSeq === "number" ? b.endSeq : null,
                summary: b.summary ?? "",
                detail: JSON.stringify(detailPayload),
                compressedTokens: b.compressedTokens ?? 0,
                survivedCount: b.survivedCount ?? 0,
                createdAt: b.createdAt ?? now,
            };
        });

        const deadSet = new Set(session.state.deadRefs ?? []);
        const byRawEntries = Object.entries(session.state.messageRefs?.byRaw ?? {});
        const upsertRefs = byRawEntries.map(([rawId, ref], ord) => {
            const refNum = refToIndex(ref);
            return {
                ord,
                rawId,
                ref,
                refNum: refNum !== null && refNum > 0 ? refNum : null,
                deadAt: deadSet.has(ref) ? now : null,
            };
        });

        const upsertCcr: Array<{
            ref: string;
            kind: string;
            tokens: number;
            chars: number;
            head: string;
            content: string;
            createdAt: number;
        }> = [];
        let contentStoreMeta: Record<string, unknown> | undefined;
        if (session.contentStore && session.contentStore.byRef) {
            const ccrEntries = Object.entries(session.contentStore.byRef);
            for (const [ref, entry] of ccrEntries) {
                const orig = session.contentStore.byHash?.[entry.hash];
                if (typeof orig !== "string") throw new Error(`[storage-v2] missing CCR original for ${ref}`);
                upsertCcr.push({
                    ref,
                    kind: entry.kind,
                    tokens: entry.tokens,
                    chars: entry.chars,
                    head: entry.head,
                    content: orig,
                    createdAt: now,
                });
            }
            const referenced = new Set(ccrEntries.map(([, entry]) => entry.hash));
            contentStoreMeta = {
                byRef: session.contentStore.byRef,
                orphanByHash: Object.fromEntries(Object.entries(session.contentStore.byHash).filter(([hash]) => !referenced.has(hash))),
            };
        }

        // Preserve orphan blockContents (blocks reaped from state.blocks)
        const activeBlockIds = new Set(session.state.blocks.map((b) => b.blockId));
        const orphanBlockContents: Record<string, BlockContent> = {};
        for (const [bid, content] of session.blockContents.entries()) {
            if (!activeBlockIds.has(bid)) orphanBlockContents[bid] = content;
        }

        const stateDomains: Record<string, unknown> = {
            meta: session.meta,
            stats: session.stats,
            metadata: session.metadata,
            kstate: session.state,
            // A retained v1 tail owns the intern-pool order, including repeats.
            // Its plugin snapshot, however, is replaced by this save.
            ...(session.pluginSnapshot || preserveRawMessages ? { pluginSnapshot: session.pluginSnapshot ?? null } : {}),
            ...(session.lastMessagesFolded && !session.lastMessagesMediaSpilled && session.lastMessages?.length
                ? { foldedTail: session.lastMessages, lastMessagesFolded: true } : {}),
            ...(Object.keys(orphanBlockContents).length > 0 ? { orphanBlocks: orphanBlockContents } : {}),
            ...(contentStoreMeta ? { contentStoreMeta } : {}),
        };

        const res = this.engine.commitTurn({
            session: {
                id: session.id,
                protocol: session.meta.protocol ?? null,
                upstreamOrigin: session.meta.upstreamOrigin ?? null,
                label: session.meta.label ?? null,
                title: session.meta.title ?? null,
                hostTitle: session.meta.hostTitle ?? null,
                createdAt: session.createdAt,
                requests: session.stats.requests,
                nextBlockId: session.state.nextBlockId,
                nextRunId: session.state.nextRunId ?? 1,
                nextRuleId: session.state.nextRuleId ?? 1,
            },
            now,
            opKind: "save",
            ...(upsertMessages !== undefined ? { upsertMessages, snapshotMessages: true } : {}),
            // Only replace domains owned by this snapshot. Keep lineage, extensions and unrelated domains.
            clearStateDomains: [
                "orphanBlocks", "legacyOrphans", "contentStoreMeta", "ccrEnvelope", "stateFields",
                "lastMessagesFolded", "foldedTail", "pluginSnapshot", ...(preserveRawMessages ? [] : ["tail"]),
            ],
            upsertBlocks,
            replaceBlocks: true,
            upsertCcr,
            replaceCcr: true,
            upsertRefs,
            replaceRefs: true,
            stateDomains,
        });
        session.persisted = true;
        session.contentStoreDirty = false;
        return res;
    }

    /** Same CCR authority as cold load, without decoding messages or blocks. */
    readContentStore(sessionId: string): MessageContentStore | null {
        return this.engine.db.readTransaction(() => {
            const rows = this.engine.getSessionCcr(sessionId);
            const meta = this.engine.getStateDomain(sessionId, "contentStoreMeta");
            let refs: Map<string, string> | undefined;
            return hydrateContentStore(rows, meta, ref => {
                // Older engine-only writes may have no byRef metadata.
                if (!refs) {
                    refs = new Map();
                    const entries = this.engine.db.prepare(
                        "SELECT raw_id, ref FROM session_refs WHERE session_id = ? ORDER BY ord",
                    ).all(sessionId) as { raw_id: string; ref: string }[];
                    for (const row of entries) {
                        if (row.raw_id !== "bili:ref-floor" && row.ref !== "BLOCKED" && !refs.has(row.ref)) refs.set(row.ref, row.raw_id);
                    }
                }
                return refs.get(ref);
            }) ?? null;
        });
    }

    /** Load and hydrate a full `Session` in one read transaction (zero N+1 blob reads). */
    loadSession(sessionId: string): Session | null {
        const loaded = this.engine.loadSession(sessionId);
        if (!loaded) return null;

        const domains = loaded.stateDomains;
        const rawKstate = (domains.kstate && typeof domains.kstate === "object"
            ? domains.kstate
            : {}) as CompressionState;

        // Reconstruct any split v1 state_fields migrated into stateDomains.stateFields
        const stateFields =
            domains.stateFields && typeof domains.stateFields === "object"
                ? (domains.stateFields as Record<string, unknown>)
                : null;
        const mergedInput = { ...rawKstate };
        for (const [key, value] of Object.entries(stateFields ?? {})) {
            const column = rawKstate[key as keyof CompressionState];
            if (column === undefined || isEmptyStateValue(column)) Object.assign(mergedInput, { [key]: value });
        }
        mergedInput.nextBlockId = loaded.header.nextBlockId;
        mergedInput.nextRunId = loaded.header.nextRunId;
        mergedInput.nextRuleId = loaded.header.nextRuleId;

        // Rebuild blocks from relational session_blocks when kstate.blocks is absent/empty
        const blockContents = new Map<string, BlockContent>();
        const hydratedBlocks: CompressionBlock[] = [];
        const order = new Map<string, number>();
        for (const blk of loaded.blocks) {
            if (blk.detail) {
                try {
                    const det = JSON.parse(blk.detail) as {
                        ord?: number;
                        block?: CompressionBlock;
                        payload?: CompressionBlock;
                        content?: BlockContent;
                        one?: string;
                    };
                    if (typeof det.ord === "number") order.set(blk.blockId, det.ord);
                    if (det.block) hydratedBlocks.push(det.block);
                    else if (det.payload) hydratedBlocks.push(det.payload);
                    if (det.content) {
                        blockContents.set(blk.blockId, det.content);
                    } else if (typeof det.one === "string") {
                        blockContents.set(blk.blockId, {
                            one: { text: det.one, count: 1 },
                            full: { text: blk.summary, count: 1 },
                        });
                    }
                } catch {
                    /* ignore malformed detail */
                }
            }
        }
        // Only fall back to relational session_blocks when kstate itself did not
        // persist a `blocks` array (e.g. legacy migrated rows); an explicit empty
        // `kstate.blocks: []` (post-compaction reset) must never be resurrected.
        if (!Array.isArray(mergedInput.blocks) && hydratedBlocks.length > 0) {
            mergedInput.blocks = hydratedBlocks.sort((a, b) => (order.get(a.blockId) ?? 0) - (order.get(b.blockId) ?? 0));
        }

        // Rebuild messageRefs + deadRefs from session_refs if present
        if (loaded.refs.length > 0) {
            const byRaw: Record<string, string> = {};
            const byRef: Record<string, string> = {};
            const deadRefs: string[] = [];
            for (const r of loaded.refs) {
                byRaw[r.rawId] = r.ref;
                if (r.ref !== "BLOCKED" && r.rawId !== "bili:ref-floor" && byRef[r.ref] === undefined) byRef[r.ref] = r.rawId;
                if (r.deadAt !== null) deadRefs.push(r.ref);
            }
            if (!mergedInput.messageRefs || Object.keys(mergedInput.messageRefs.byRaw ?? {}).length === 0) {
                mergedInput.messageRefs = { byRaw, byRef };
            }
            if (deadRefs.length > 0 && (!mergedInput.deadRefs || mergedInput.deadRefs.length === 0)) {
                mergedInput.deadRefs = deadRefs;
            }
        }

        // Restore orphan blockContents
        const orphans = domains.orphanBlocks;
        if (orphans && typeof orphans === "object") {
            for (const [bid, bc] of Object.entries(orphans as Record<string, BlockContent>)) {
                if (!blockContents.has(bid) && bc && typeof bc === "object" && "full" in bc) {
                    blockContents.set(bid, bc);
                }
            }
        }

        const state = mergeState(mergedInput);

        // The v1 message table is an intern pool, not a serialized tail.
        const tail = domains.tail as { tailSeqs?: number[] | null; tailFolded?: boolean; pluginSnapshotSeqs?: number[] | null } | undefined;
        const stamps = domains.messageTimestamps as Record<number, number> | undefined;
        const messages = new Map<number, CoreMessage>();
        for (const m of loaded.messages) {
            const parsed = JSON.parse(m.body.toString("utf8")) as CoreMessage;
            if (typeof parsed.id !== "string") parsed.id = m.msgid;
            if (stamps?.[m.rid] !== undefined) parsed.ts = stamps[m.rid];
            messages.set(m.rid, parsed);
        }
        const resolve = (ids: number[]) => ids.map(rid => {
            const message = messages.get(rid);
            if (!message) throw new Error(`[storage-v2] missing message ${sessionId}/${rid}`);
            return message;
        });
        // Keep each view's provenance with its bytes. An idle save may
        // replace foldedTail without changing either the v1 pointers or
        // the raw v2 rows. A plugin-only intern pool is not a raw tail.
        const migrated = tail && "tailSeqs" in tail;
        const retained = migrated
            ? (tail.tailSeqs ? resolve(tail.tailSeqs) : undefined)
            : messages.size ? [...messages.values()] : undefined;
        const lastMessages = retained ?? (domains.foldedTail as CoreMessage[] | undefined);
        const folded = retained !== undefined
            ? migrated && tail.tailFolded === true
            : !!lastMessages?.length && domains.lastMessagesFolded === true;
        const pluginSnapshot = "pluginSnapshot" in domains
            ? (domains.pluginSnapshot as CoreMessage[] | null) ?? undefined
            : tail?.pluginSnapshotSeqs ? resolve(tail.pluginSnapshotSeqs) : undefined;

        const contentStore = hydrateContentStore(loaded.ccr, domains.contentStoreMeta, ref => state.messageRefs.byRef[ref]);

        const savedMeta = (domains.meta && typeof domains.meta === "object" ? domains.meta : {}) as Session["meta"];
        const meta: Session["meta"] = {
            ...savedMeta,
            ...(loaded.header.protocol ? { protocol: loaded.header.protocol as Session["meta"]["protocol"] } : {}),
            ...(loaded.header.upstreamOrigin ? { upstreamOrigin: loaded.header.upstreamOrigin } : {}),
            ...(loaded.header.label ? { label: loaded.header.label } : {}),
            ...(loaded.header.title ? { title: loaded.header.title } : {}),
            ...(loaded.header.hostTitle ? { hostTitle: loaded.header.hostTitle } : {}),
        };

        const savedStats = (domains.stats && typeof domains.stats === "object" ? domains.stats : {}) as Partial<Session["stats"]>;
        const stats: Session["stats"] = {
            ...defaultStats(),
            ...savedStats,
            requests: Math.max(loaded.header.requests, savedStats.requests ?? 0),
        };

        const metadata: Record<string, unknown> =
            domains.metadata && typeof domains.metadata === "object"
                ? { ...(domains.metadata as Record<string, unknown>) }
                : {};

        return {
            id: loaded.header.id,
            meta,
            stats,
            metadata,
            state,
            createdAt: loaded.header.createdAt,
            lastSeen: loaded.header.updatedAt,
            blockContents,
            restored: true,
            ccrReconcilePending: true,
            ...(lastMessages ? { lastMessages } : {}),
            ...(pluginSnapshot ? { pluginSnapshot } : {}),
            ...(folded ? { lastMessagesFolded: true } : {}),
            ...(contentStore ? { contentStore } : {}),
            inFlight: 0,
            persisted: true,
            pendingRetrievals: [],
            revisionEpoch: 0,
        };
    }

    /** Narrow on-demand read of dropped resident fields (`metadata` and/or
     *  `blockContents`) without hydrating messages or CCR payloads. */
    readResidentFields(
        sessionId: string,
        fields: { metadata?: boolean; blockContents?: boolean },
    ): { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null {
        // Keep metadata, normal blocks and orphaned details on one generation.
        // A second connection may publish between any two narrow queries.
        return this.engine.db.readTransaction(() => {
            if (!this.engine.hasSession(sessionId)) return null;
            const out: { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } = {};
            if (fields.metadata) {
                const meta = this.engine.getStateDomain<Record<string, unknown>>(sessionId, "metadata");
                out.metadata = meta && typeof meta === "object" ? { ...meta } : {};
            }
            if (fields.blockContents) {
                const contents: Record<string, BlockContent> = {};
                for (const blk of this.engine.getSessionBlocks(sessionId)) {
                    if (!blk.detail) continue;
                    try {
                        const det = JSON.parse(blk.detail) as { content?: BlockContent; one?: string };
                        if (det.content) {
                            contents[blk.blockId] = det.content;
                        } else if (typeof det.one === "string") {
                            contents[blk.blockId] = {
                                one: { text: det.one, count: 1 },
                                full: { text: blk.summary, count: 1 },
                            };
                        }
                    } catch {
                        /* ignore malformed detail */
                    }
                }
                const orphans = this.engine.getStateDomain<Record<string, BlockContent>>(sessionId, "orphanBlocks");
                if (orphans && typeof orphans === "object") {
                    for (const [bid, bc] of Object.entries(orphans)) {
                        if (!(bid in contents) && bc && typeof bc === "object" && "full" in bc) {
                            contents[bid] = bc;
                        }
                    }
                }
                out.blockContents = contents;
            }
            return out;
        });
    }

    listSessionIds(): string[] {
        return this.engine.listSessions({ limit: 100_000, includeArchived: true }).map((s) => s.id);
    }

    hasSession(sessionId: string): boolean {
        return this.engine.hasSession(sessionId);
    }

    deleteSession(sessionId: string): boolean {
        return this.engine.deleteSession(sessionId);
    }

    listSessions(opts?: { limit?: number; includeArchived?: boolean }) {
        return this.engine.listSessions(opts);
    }

    forkSession(parentId: string, childId: string, throughRid?: number, now = Date.now()): boolean {
        return this.engine.forkSession(parentId, childId, throughRid, now);
    }

    saveCheckpoint(input: {
        cpId: string;
        sessionId: string;
        seqAt: number;
        blockSetHash: string;
        kind: string;
        pinned?: boolean;
        label?: string | null;
        statePayload: Buffer | Uint8Array | string;
    }): Buffer {
        return this.engine.saveCheckpoint(input);
    }

    loadCheckpoint(cpId: string) {
        return this.engine.loadCheckpoint(cpId);
    }

    listCheckpoints(sessionId: string) {
        return this.engine.listCheckpoints(sessionId);
    }

    deleteCheckpoint(cpId: string): boolean {
        return this.engine.deleteCheckpoint(cpId);
    }

    // --- KV & Incremental Prefix Affinity ---

    setKv(namespace: string, key: string, value: unknown): void {
        this.engine.setKv(namespace, key, value);
    }

    getKv<T = unknown>(namespace: string, key: string): T | null {
        return this.engine.getKv<T>(namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string) {
        return this.engine.listKv(namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        return this.engine.deleteKv(namespace, key);
    }

    putAffinity(key: string, sessionId: string, depth: number, payload: unknown, now = Date.now()): void {
        this.engine.putAffinity(key, sessionId, depth, payload, now);
    }

    batchPutAffinities(
        entries: readonly { key: string; sessionId: string; depth: number; payload: unknown; updatedAt?: number }[],
    ): void {
        this.engine.batchPutAffinities(entries);
    }

    listAffinities(limit = 1024) {
        return this.engine.listAffinities(limit);
    }

    pruneAffinities(maxRows: number): number {
        return this.engine.pruneAffinities(maxRows);
    }

    bindConversation(namespace: string, conversationId: string, sessionId: string): void {
        this.engine.bindConversation(namespace, conversationId, sessionId);
    }

    lookupConversation(namespace: string, conversationId: string): string | null {
        return this.engine.lookupConversation(namespace, conversationId);
    }

    maintain(opts?: { checkpoint?: boolean }) {
        return this.engine.maintain(opts);
    }

    stats() {
        return this.engine.stats();
    }

    close(): void {
        this.engine.close();
    }
}
