# SQLite ownership, migration and projections

[← Request and storage paths](../architecture.md)

![Unified storage module](./assets/storage.en.svg)
(bitmap fallback: [storage.en.png](./assets/storage.en.png))

## SQLite writer claims, transcript versions and self-contained replicas

When the v1 SQLite index is the sole writer, a resident view can discard inline images after the raw rows commit. On reload, supported Responses items need only the image header, payload length and padding to reproduce the size estimate. A metadata save checks the ordered transcript under the writer lock. A replica reads the original rows in order and verifies each media digest before export.

```mermaid
flowchart LR
    A[SQLite] -->|media header| B[Resident view]
    B -->|ordered transcript key| C{Current?}
    C -->|yes| D[Save metadata]
    C -->|no| E[Reject stale save]
    A -->|ordered rows| F[Verify media] --> G[Replica]
```

## Who can write

Every writable v1 open publishes a unique claim in `index.db.opens` before it checks for maintenance. The first process also holds the compatibility file `index.db.lock`. Other writers can outlive it. An offline repair or migration must exclude every participating writer. Stop older processes too, since they may only know the compatibility file.

Each shared SQLite handle keeps its writer claim until process exit, including handles reached via junctions. A private handle releases its claim after a successful close. Full `VACUUM` checks all other writer handles on admission and before each attempt, including those in the same process. Use incremental vacuum for online work.

`src/storage/writer-presence.ts` · `src/storage/store.ts` · `src/storage-backup-repair.ts`

## Restoring a shared archive

Two databases can share a directory and use the same session and block IDs. Each v1 sweep writes its database ID and a fresh record ID into the JSONL log. SQLite commits the matching receipt in a private part of `kv_store` with the sweep. An interrupted commit can leave a complete line without a valid receipt. A separate file claim protects append, read and replacement across databases. Restore commits before cleanup. If cleanup is busy, the imported data remains live and the log can retain a consumed record.

Restore the session before restoring any of its blocks. Restore pending archives before migrating to v2. Keep a matching copy of both logs with each database backup and give restored copies separate directories. A database snapshot alone excludes the external logs. Older untagged records cannot identify their database. Keep legacy logs separate and restore the last complete matching entry.

`src/storage/archive-log.ts` · `src/storage/migrate-v2.ts`

## Which bytes survive

A fresh schema v12 `index.db` has three core tables and five egress tables. Enabling legacy projections adds twelve tables. Enabling egressPlane adds `egress_debug`, bringing the default count to nine with the plane enabled and twenty with it disabled. The separate v2 `bili.db` schema has twelve STRICT tables. Opening an existing database preserves its tables. A session row alone cannot certify a complete transcript. Only use a verified message projection for a WS checkpoint or to release resident media. A separate verified image export can supply the original bytes.

To verify a folded snapshot, apply kernel pruning to the stored raw tail before aligning the newest retained messages. A generated summary must match exactly and can be matched only once. Missing rows and changed content still fail verification.

Before publishing `bili.db` in place, migration checks source ownership, rejects unsupported egress data, reserves the SQLite write slot and rechecks the data version. Publication uses a hard link and refuses to replace a destination. Filesystems without hard links cannot publish through this path.

`src/storage/schema.ts` · `src/storage/shadow.ts` · `src/storage/ingest.ts` · `src/persist.ts` · `src/storage/migrate-v2.ts`

[KDD 23–25](../egress-plane.md) · [#8167](../../tests/issue8167-lock-lifecycle.test.ts) · [v1 → v2](../../tests/storage-v2-authority.test.ts)

**Egress plane (KDD #23/#24, discussions #7439/#7577/#7591/#7773 — the outbound conversation op log).** `egress_flow` (SQLite lane only, gate `rollout.features.egressPlane`) holds the **append-only** I/D/U op log of each session's outbound view; rows are self-contained (bytes ride the row, no content CAS). The flow keys on `(session_id, op_seq)` (dense row cursor, recovery/truncation key) and I rows additionally carry `rid` — the canonical, one-shot message number; the frontier is `MAX(rid)` on the flow. **`egress_state` is the MATERIALIZED live view** (#7773): PK `(session_id, rid)`, `pos`-ordered; every append applies its ops to the rows in the same transaction (I inserts + shifts, U in-place, D physically deletes + shifts), so the serving copy is bounded by the live view's size by construction — there is no base row, no compaction, no op mirror. Row addressing in the log and the state key is the dense, never-reissued `rid`, never a msgid (owner ruling 2026-11-27, #7773 follow-up: msgids are kernel identities — content-hash-proxied, collision-prone, occurrence-ambiguous after folds — while rids are ours; D endpoints / U targets / I anchors all reference rids, `idx_egress_state_msgid` serves the msgid lookups). For egress-on sessions the op log is the SOLE canonical message authority: outbound bytes are served from it, the pin channel reads the materialized state instead of the messages ledger, the per-turn unified ingest stops (messages demoted to a LAZY projection, rebuilt one-time on rollback/web-read/restore) and the session JSON envelope freezes at bootstrap. Recovery: a damaged state copy is **rebuilt by full-history replay** and served as-is (the flow is the authority); if the flow itself does not replay, `recoverEgressBase` does ONE full-history walk (`egressFlowWalkBack`) — the newest healthy prefix truncates the tail; no healthy point ⇒ the turn hard-fails (ruling 7439-5), never degrades to client bytes. Ruling 7439-2 lands the read/write side on the blocks table itself: `summary_bytes` inlines the block summary (readers prefer it, the content CAS keeps its role only as the legacy fallback), and `start_msgid`/`end_msgid` align the block to the flow's msgid coordinates once at fold time — for flow-recorded sessions, NULL otherwise. **#7581 added the block lifecycle log** (`egress_block_flow`/`egress_block_state`) on **dual clocks** — the block tables number themselves, each row pointing at the flow clock via `flow_op_seq`; reap is a `D` row carrying the block's full terminal snapshot with the state row physically deleted (#7773); a point fork at flow watermark W copies flow rows `op_seq <= W` and block rows `flow_op_seq <= W`, then **materializes both state tables by replay to W** (any point — the "below the newest base" gate is gone); checkpoints for egress-on retired in favor of this point-fork. **#7617 consolidated identity**: egress-on stage-0 is stateless (frontiers from `MAX(op_seq)` / the flow's `MAX(rid)`, no l1 cursor, no resync), the R3 fault latch lives in `sessions.r3_latched_at` (dual-carrier read/clear with the legacy l1 column), and egress-on sessions are excluded from age GC and refused on manual archive until the archive format carries the op log. **Numbering (2026-11-28 ruling, 2026-11-29 re-cut, [egress-plane.md](../egress-plane.md) §10):** the `rid` IS the kernel citation number (`mNNNNN` = m + rid, derived at render; the system row is **sentinel rid 0** — not addressable, it consumes no number) — the 2026-11-25 `log_seq`/`num` citation pair is gone (two number issuers could collide and freeze the op log forever; see the incident in §10). Every request also **stamps the kernel's numbers from the rid space** (`stampEgressRids`, all four lanes) before render, so the live path and the cold rebuild are the same numbering and a restart rewrites zero bytes; `egress_state.op_seq` records each row's producing flow op (checkpoint-ready: it may point at any historical op); multi-part messages carry an explicit `part_num` (INT part ordinal, `NULL` for the head / single-part row; the wire id `<element>#pN` is rendered on read, 2026-12-02 re-cut) and the cold-load overlay keys both the element id and the rendered wire id, so a restarted part-suffixed message is never renumbered (2026-11-29 ruling, INT since 2026-12-02); the arm-time one-shot backfill makes the op log the complete history, so the `refs` write path retires for egress-on and the kstate overlay's ref rebuild is the legitimate path. **Structural invariants after every write, both planes (#7773 §6):** flow row count never shrinks · state row count == live view length · largest value == historical max SINGLE row · row alphabet exactly I/D/U (message) / I/U/D (block) — suite `tests/egress-invariants-7773.test.ts`. **Usage stream (owner ruling 2026-11-27):** `egress_usage` (5th egress table, own clock) records the in-memory cache ledger's mutations as an append-only M/S/F event stream so an egress-on session rebuilds its ledger by replay after a restart (detail: [egress-plane.md](../egress-plane.md) §12). Full walkthrough: [PR #6785 doc §6](../pr-6785-unified-storage-and-flows.md#6-round-2) · blocks: [egress-block-flow.md](../egress-block-flow.md) · one-stop: [egress-plane.md](../egress-plane.md).

## Hard invariants (see AGENTS.md before touching this)

- Message ids are never reused (kernel contract); `messages.msgId` is the canonical id — with the KDD #23 carve-out: for egress-on sessions the op log's I rows (`egress_flow.msgid` + `rid`) are the canonical message authority and the messages rows are a lazy projection.
- Row order = identity carrier; fold = inactive mark, never physical delete.
- Upgrades are purely additive; rollback drill before any breaking change.

## Key entries

`src/storage/schema.ts` (the single DDL source of truth) · `src/storage/store.ts` (row read/write) · `src/storage/ingest.ts` (batch entry) · `src/persist.ts` (StateStore wrapper) · `src/state-hydration.ts` (surviving field list)

## Related

[message-identity](../message-identity.md) · [session-identity](../session-identity.md) · [egress-plane.md](../egress-plane.md) · [deprecations.md](../deprecations.md) · [#5643 evolution proposal (PR #5873)](https://github.com/ranxianglei/billion-context/issues/5643)
