import type { SqliteDatabase } from "./driver.js";

/** Pure-SQLite v2 storage schema (12 STRICT tables + external binary CAS +
 *  complete FK child index coverage preventing #5539 GC full-table scans).
 *  First-principles consolidation replacing legacy dual-write, shadow
 *  reconciliation, and monolithic JSON sidecars. */
export const STORAGE_V2_SCHEMA_VERSION = 2;

export const V2_TABLE_NAMES = [
    "sessions",
    "blobs",
    "session_ops",
    "session_messages",
    "session_blocks",
    "session_ccr",
    "session_refs",
    "session_checkpoints",
    "session_state",
    "conversations",
    "prefix_affinity",
    "kv",
] as const;

/** Connection PRAGMAs applied on every fresh v2 handle.
 *  auto_vacuum = 0 MUST precede journal_mode = WAL (#8215/#6323). */
const STORAGE_V2_PRAGMAS: readonly string[] = [
    "PRAGMA auto_vacuum = 0",
    "PRAGMA page_size = 8192",
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA foreign_keys = ON",
    "PRAGMA busy_timeout = 5000",
    "PRAGMA cache_size = -65536",
    "PRAGMA mmap_size = 268435456",
    "PRAGMA temp_store = MEMORY",
];

const V2_DDL = `
CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT PRIMARY KEY,
    protocol        TEXT,
    upstream_origin TEXT,
    label           TEXT,
    title           TEXT,
    host_title      TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    requests        INTEGER NOT NULL DEFAULT 0,
    next_block_id   INTEGER NOT NULL DEFAULT 1,
    next_run_id     INTEGER NOT NULL DEFAULT 1,
    next_rule_id    INTEGER NOT NULL DEFAULT 1,
    tip_op_seq      INTEGER NOT NULL DEFAULT 0,
    archived_at     INTEGER,
    flags           INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS blobs (
    hash            BLOB PRIMARY KEY,
    size_bytes      INTEGER NOT NULL,
    media_type      TEXT NOT NULL DEFAULT 'application/octet-stream',
    storage_kind    TEXT NOT NULL CHECK (storage_kind IN ('inline', 'file')),
    inline_data     BLOB,
    file_relpath    TEXT,
    created_at      INTEGER NOT NULL,
    last_seen_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS session_ops (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    op_seq          INTEGER NOT NULL,
    kind            TEXT NOT NULL,
    ref_id          TEXT,
    payload_hash    BLOB REFERENCES blobs(hash),
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (session_id, op_seq)
) STRICT;

CREATE TABLE IF NOT EXISTS session_messages (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    rid             INTEGER NOT NULL,
    pos             REAL NOT NULL,
    msgid           TEXT NOT NULL,
    role            TEXT NOT NULL,
    content_type    TEXT NOT NULL DEFAULT 'text',
    tokens          INTEGER NOT NULL DEFAULT 0,
    body_hash       BLOB NOT NULL REFERENCES blobs(hash),
    media_hash      BLOB REFERENCES blobs(hash),
    retired_at      INTEGER,
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (session_id, rid)
) STRICT;

CREATE TABLE IF NOT EXISTS session_blocks (
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    block_id          TEXT NOT NULL,
    run_id            TEXT NOT NULL,
    tier              INTEGER NOT NULL DEFAULT 1,
    status            TEXT NOT NULL CHECK (status IN ('active', 'expanded', 'retired', 'consumed', 'orphaned')),
    start_seq         INTEGER,
    end_seq           INTEGER,
    summary_hash      BLOB NOT NULL REFERENCES blobs(hash),
    detail_hash       BLOB REFERENCES blobs(hash),
    compressed_tokens INTEGER NOT NULL DEFAULT 0,
    survived_count    INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    PRIMARY KEY (session_id, block_id)
) STRICT;

CREATE TABLE IF NOT EXISTS session_ccr (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ref             TEXT NOT NULL,
    kind            TEXT NOT NULL,
    tokens          INTEGER NOT NULL DEFAULT 0,
    chars           INTEGER NOT NULL DEFAULT 0,
    head            TEXT NOT NULL DEFAULT '',
    content_hash    BLOB NOT NULL REFERENCES blobs(hash),
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (session_id, ref)
) STRICT;

-- Kernel ref ledger (#2362/#2370): monotonic ref allocation + dead tombstones.
-- Numbers are never reused and death never drops a raw_id -> ref mapping.
CREATE TABLE IF NOT EXISTS session_refs (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ord             INTEGER NOT NULL,
    raw_id          TEXT NOT NULL,
    ref             TEXT NOT NULL,
    ref_num         INTEGER,
    dead_at         INTEGER,
    PRIMARY KEY (session_id, ord),
    UNIQUE (session_id, raw_id)
) STRICT;

-- Frozen session checkpoints (#2671): pinned checkpoints keep their state_hash
-- blob alive across GC even after the originating session is pruned.
CREATE TABLE IF NOT EXISTS session_checkpoints (
    cp_id           TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    seq_at          INTEGER NOT NULL,
    block_set_hash  TEXT NOT NULL,
    kind            TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    pinned          INTEGER NOT NULL DEFAULT 0,
    label           TEXT,
    state_hash      BLOB NOT NULL REFERENCES blobs(hash)
) STRICT;

CREATE TABLE IF NOT EXISTS session_state (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    domain          TEXT NOT NULL,
    data_json       TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (session_id, domain)
) STRICT;

CREATE TABLE IF NOT EXISTS conversations (
    namespace       TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    claimed_at      INTEGER NOT NULL,
    PRIMARY KEY (namespace, conversation_id)
) STRICT;

CREATE TABLE IF NOT EXISTS prefix_affinity (
    affinity_key    TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    depth           INTEGER NOT NULL DEFAULT 0,
    payload_json    TEXT NOT NULL,
    updated_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS kv (
    namespace       TEXT NOT NULL,
    key             TEXT NOT NULL,
    value_json      TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
) STRICT;

-- Query indexes
CREATE INDEX IF NOT EXISTS idx_sessions_updated
    ON sessions(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_session_messages_live_pos
    ON session_messages(session_id, pos)
    WHERE retired_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_session_messages_msgid
    ON session_messages(session_id, msgid);

CREATE INDEX IF NOT EXISTS idx_session_blocks_status
    ON session_blocks(session_id, status);

CREATE INDEX IF NOT EXISTS idx_session_refs_raw
    ON session_refs(session_id, raw_id);

CREATE INDEX IF NOT EXISTS idx_session_checkpoints_session
    ON session_checkpoints(session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_session
    ON conversations(session_id);

CREATE INDEX IF NOT EXISTS idx_prefix_affinity_updated
    ON prefix_affinity(updated_at DESC);

-- Complete FK child indexes on blobs(hash) (#5539): with foreign_keys = ON,
-- every DELETE FROM blobs must prove no child row references the hash.
-- Without every single child index below, GC pays full table scans per blob.
CREATE INDEX IF NOT EXISTS idx_session_ops_payload_hash
    ON session_ops(payload_hash)
    WHERE payload_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_messages_body_hash
    ON session_messages(body_hash);

CREATE INDEX IF NOT EXISTS idx_session_messages_media_hash
    ON session_messages(media_hash)
    WHERE media_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_blocks_summary_hash
    ON session_blocks(summary_hash);

CREATE INDEX IF NOT EXISTS idx_session_blocks_detail_hash
    ON session_blocks(detail_hash)
    WHERE detail_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_ccr_content_hash
    ON session_ccr(content_hash);

CREATE INDEX IF NOT EXISTS idx_session_checkpoints_state_hash
    ON session_checkpoints(state_hash);
`;

export function applyV2Schema(db: SqliteDatabase): void {
    for (const pragma of STORAGE_V2_PRAGMAS) {
        db.exec(pragma);
    }
    db.exec(V2_DDL);
    db.exec(`PRAGMA user_version = ${STORAGE_V2_SCHEMA_VERSION}`);
}
