import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_CONFIG_FILE = path.join(os.tmpdir(), `bili-wse-absent-${process.pid}.json`);

import { createInitialState, type CoreMessage } from "acp-kernel";
import { UnifiedStore, dbFileIsAlreadyWal } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
  EGRESS_SYSTEM_MSGID,
  egressAppendTurn,
  egressRebuildState,
  egressStateRead,
} from "../src/storage/egress-state.ts";
import {
  diffBlockSet,
  egressBlockAppend,
  egressBlockView,
  type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { BatchedViewVerification } from "../src/storage/shadow.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { matchWindow, windowOf } from "../src/snapshot/identity.ts";
import { SessionStore } from "../src/persist.ts";
import { isDroppedContentStore, isDroppedMetadata, LazyBlockContents, type Session } from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { restoreExportDirName } from "../src/image-restore.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mkLegacySession(id: string, messages: CoreMessage[]): LegacySessionLike {
  const state = createInitialState();
  for (let i = 0; i < messages.length; i++) {
    const ref = `m${String(i + 1).padStart(5, "0")}`;
    state.messageRefs.byRaw[messages[i].id] = ref;
    state.messageRefs.byRef[ref] = messages[i].id;
  }
  return {
    id,
    createdAt: 1_700_000_000_000,
    lastSeen: 1_700_000_001_000,
    meta: { protocol: "responses", upstreamOrigin: "https://example.test" },
    stats: { requests: 1, contextTokens: 1000 },
    metadata: { customKey: "preserved-meta-value" },
    state: state as unknown as LegacySessionLike["state"],
    blockContents: new Map(),
    lastMessages: messages,
    lastMessagesFolded: false,
  };
}

// ---------------------------------------------------------------------------
// WS-E1: dbFileIsAlreadyWal checks real SQLite WAL bytes (0x02, 0x02) with
//        100-byte read, and getMessages(seqs > 1000) chunks safely
// ---------------------------------------------------------------------------

test("WS-E1: dbFileIsAlreadyWal detects real WAL header (0x02,0x02) and getMessages handles >1000 seqs without SQLITE_MAX_VARIABLE_NUMBER error", () => {
  const dir = tmpDir("bili-wse1-");
  try {
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
      // UnifiedStore opens in WAL mode -> header bytes 18 and 19 are both 0x02
      assert.equal(
        dbFileIsAlreadyWal(dbPath),
        true,
        "dbFileIsAlreadyWal must return true for a real WAL-mode SQLite file (header bytes 18=0x02, 19=0x02)",
      );

      // Ingest 1,200 messages and query all 1,200 via opts.seqs (> SQLite's 999 var limit)
      const msgs: CoreMessage[] = Array.from({ length: 1200 }, (_, i) => ({
        id: `msg_${i + 1}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `message body ${i + 1}`,
      }));
      const legacy = mkLegacySession("wse1-1200", msgs);
      store.ingestSession(planIngest(legacy), undefined, { completeLog: true });

      const seqs = Array.from({ length: 1200 }, (_, i) => i);
      const rows = store.getMessages("wse1-1200", { seqs });
      assert.equal(rows.length, 1200, "getMessages must chunk >999 seqs and return all 1,200 rows");
      assert.equal(rows[0].seq, 0);
      assert.equal(rows[1199].seq, 1199);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E2: egress-state applyRow allows U on rid=0 (egress-system) and
//        egressMaterializeState preserves sys_in across rebuild/walk-back
// ---------------------------------------------------------------------------

test("WS-E2: egressRebuildState replays U op on rid=0 (egress-system) and preserves sys_in", () => {
  const dir = tmpDir("bili-wse2-");
  try {
    const { db } = openSqliteDatabase(path.join(dir, "egress.db"));
    try {
      migrateSchema(db);
      const sid = "wse2-sys";
      egressAppendTurn(
        db,
        sid,
        [
          {
            type: "I",
            rid: 0,
            msgid: EGRESS_SYSTEM_MSGID,
            after: null,
            tokens: 10,
            typeTag: "system",
            role: "system",
            bytes: "sys v1",
            sysIn: "raw-sys-in-v1",
          },
          {
            type: "I",
            rid: 1,
            msgid: "u1",
            after: 0,
            tokens: 5,
            typeTag: "text",
            role: "user",
            bytes: JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "hi" }),
          },
        ],
        Date.now(),
        { baseSeq: 0 },
      );
      // Now update the system prompt (rid = 0!)
      egressAppendTurn(
        db,
        sid,
        [
          {
            type: "U",
            rid: 0,
            msgid: EGRESS_SYSTEM_MSGID,
            role: "system",
            bytes: "sys v2",
            sysIn: "raw-sys-in-v2",
          },
        ],
        Date.now(),
        { baseSeq: 2 },
      );

      // Rebuild state from flow — must NOT reject rid=0 U op and must preserve sys_in!
      const rebuilt = egressRebuildState(db, sid);
      assert.equal(rebuilt.length, 2);
      assert.equal(rebuilt[0].rid, 0);
      assert.equal(rebuilt[0].bytes, "sys v2");
      const sysRow = db
        .prepare("SELECT sys_in FROM egress_state WHERE session_id = ? AND rid = 0")
        .get(sid) as { sys_in: string | null } | undefined;
      assert.equal(
        sysRow?.sys_in,
        "raw-sys-in-v2",
        "egressMaterializeState must preserve sys_in on rebuild instead of overwriting it with NULL",
      );
      const live = egressStateRead(db, sid);
      assert.equal(live[0].bytes, "sys v2");
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E3: egress-block snapshotEqual compares all PR-B fields and
//        blockViewCache is scoped per SqliteDatabase (no cross-DB leakage)
// ---------------------------------------------------------------------------

test("WS-E3: diffBlockSet detects PR-B field changes and blockViewCache isolates separate SqliteDatabase instances", () => {
  const base: EgressBlockSnapshot = {
    tier: 1,
    startMsgid: "m1",
    startSeq: 1,
    endMsgid: "m10",
    endSeq: 10,
    supersedesBlockId: null,
    active: true,
    reaped: false,
    one: "short",
    full: "full summary",
    summaryText: "full summary",
    runId: "r1",
    effectiveMessageIds: ["m1", "m2"],
    directMessageIds: ["m1", "m2"],
    directBlockIds: [],
    compressedTokens: 500,
    createdAt: 1000,
    survivedCount: 1,
    generation: "young",
    expanded: false,
  };
  const updated: EgressBlockSnapshot = {
    ...base,
    expanded: true,
    survivedCount: 2,
    effectiveMessageIds: ["m1", "m2", "m3"],
  };
  const ops = diffBlockSet(new Map([["b1", base]]), new Map([["b1", updated]]));
  assert.equal(ops.length, 1, "diffBlockSet must emit a U op when PR-B fields (expanded/survivedCount/effectiveMessageIds) change");
  assert.equal(ops[0].type, "U");

  // Two distinct DBs using the exact same sessionId must NEVER share blockViewCache entries!
  const dir = tmpDir("bili-wse3-");
  try {
    const { db: db1 } = openSqliteDatabase(path.join(dir, "db1.db"));
    const { db: db2 } = openSqliteDatabase(path.join(dir, "db2.db"));
    try {
      migrateSchema(db1);
      migrateSchema(db2);
      const sharedSid = "same-session-id";
      egressBlockAppend(db1, sharedSid, [{ type: "I", blockId: "b1", snapshot: { ...base, full: "DB1 SUMMARY" } }], null, Date.now());
      egressBlockAppend(db2, sharedSid, [{ type: "I", blockId: "b1", snapshot: { ...base, full: "DB2 SUMMARY" } }], null, Date.now());

      const v1 = egressBlockView(db1, sharedSid);
      const v2 = egressBlockView(db2, sharedSid);
      assert.equal(v1.get("b1")?.full, "DB1 SUMMARY");
      assert.equal(
        v2.get("b1")?.full,
        "DB2 SUMMARY",
        "blockViewCache leaked DB1's cached view into DB2 for identical sessionId/count/opSeq!",
      );
    } finally {
      db1.close();
      db2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E4 & WS-E5: persist.ts writeNow clears saveWritesInFlight on success,
//                and pure-SQLite mode drops resident blockContents/metadata/
//                contentStore and transparently re-materializes from SQLite
// ---------------------------------------------------------------------------

test("WS-E4 & WS-E5: pure-SQLite mode drops resident metadata/blockContents/contentStore and transparently re-materializes from SQLite", async () => {
  const dir = tmpDir("bili-wse5-");
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";

  try {
    const store = new SessionStore({ enabled: true, dir });
    try {
      const state = createInitialState();
      state.blocks.push({
        blockId: "b1",
        runId: "r1",
        tier: 1,
        startRef: "m00001",
        endRef: "m00002",
        summary: "summary b1",
        directMessageIds: ["u1", "a1"],
        directBlockIds: [],
        effectiveMessageIds: ["u1", "a1"],
        compressedTokens: 100,
        createdAt: Date.now(),
        active: true,
        survivedCount: 0,
        generation: "young",
      });
      state.nextBlockId = 2;
      const session: Session = {
        id: "wse5-pure-sqlite",
        createdAt: Date.now(),
        lastSeen: Date.now(),
        meta: { protocol: "responses", upstreamOrigin: "https://example.test" },
        stats: { requests: 2, contextTokens: 500, tokensSaved: 900, outputTokens: 50, inputTokens: 500, cachedTokens: 0, cacheSamples: 0, lastInputTokens: 500, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: { heavyKey: "reclaimable-metadata-value" },
        state,
        blockContents: new Map([
          ["b1", { one: null, full: { text: "full summary b1 original transcript", count: 2 } }],
        ]),
        contentStore: {
          version: 1,
          byHash: { h1: "huge tool output payload" },
          byRef: { m00003: { hash: "h1", bytes: 24, tool: "shell", summary: "tool output" } },
        },
        contentStoreDirty: true,
        lastMessages: [{ id: "u1", role: "user", contentType: "text", text: "original text" }],
        pendingRetrievals: [],
        inFlight: 0,
        persisted: false,
        revisionEpoch: 1,
      } as unknown as Session;

      await store.writeNow(session);

      assert.equal(
        session.blockContents instanceof LazyBlockContents && (session.blockContents as LazyBlockContents).isDropped,
        true,
        "pure-SQLite mode must drop resident blockContents to LazyBlockContents when idle",
      );
      assert.equal(
        isDroppedMetadata(session.metadata),
        true,
        "pure-SQLite mode must drop resident metadata to lazy proxy when idle",
      );
      assert.equal(
        isDroppedContentStore(session.contentStore),
        true,
        "pure-SQLite mode must drop resident contentStore to lazy proxy when idle",
      );

      // Transparent re-materialization from SQLite on read
      assert.equal(session.metadata.heavyKey, "reclaimable-metadata-value");
      assert.equal(session.blockContents.get("b1")?.full.text, "full summary b1 original transcript");
      const refEntry = session.contentStore?.byRef["m00003"];
      assert.equal(refEntry ? session.contentStore?.byHash[refEntry.hash] : undefined, "huge tool output payload");
    } finally {
      store.closeQuietly();
    }
  } finally {
    if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
    else process.env.BILI_STORAGE_UNIFIED = prevUnified;
    if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
    else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E6: BatchedViewVerification does NOT report false DIGEST DRIFT on m.ts
// ---------------------------------------------------------------------------

test("WS-E6: BatchedViewVerification matches messages carrying ts timestamps without false DIGEST DRIFT", () => {
  const dir = tmpDir("bili-wse6-");
  try {
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    try {
      const msgs: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "hello", ts: 1_798_000_001_000 },
        { id: "a1", role: "assistant", contentType: "text", text: "world", ts: 1_798_000_002_000 },
      ];
      const legacy = mkLegacySession("wse6-ts", msgs);
      store.ingestSession(planIngest(legacy), undefined, { completeLog: true });

      const sessionRow = store.getSessionRow("wse6-ts")!;
      const verifier = new BatchedViewVerification(
        legacy,
        sessionRow,
        store.getRefs("wse6-ts"),
        store.getDeadRefs("wse6-ts"),
        store.getCcrEntries("wse6-ts"),
        store.getStateFields("wse6-ts"),
        store.getOrphanViews("wse6-ts") ?? {},
      );
      verifier.addBlocks(store.getBlocks("wse6-ts"));
      verifier.addMessages(store.getMessages("wse6-ts", { seqs: verifier.messageSeqs, rawSplit: true }));
      const verified = verifier.finish();
      assert.equal(
        verified.matches,
        true,
        `false DIGEST DRIFT on m.ts: ${JSON.stringify(verified.diagnostics)}`,
      );
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E7: snapshot/identity matchWindow works past WORLD_TAIL_K = 512
// ---------------------------------------------------------------------------

test("WS-E7: matchWindow handles echo, extend, head-drop shrink, and monotonic maxPos past WORLD_TAIL_K=512", () => {
  const ids600 = Array.from({ length: 600 }, (_, i) => `id_${i + 1}`);
  const stored = windowOf(ids600, 600);

  // 1. Exact echo of 600 messages (> 512)
  const echo = matchWindow({ stored, issuedAt: 1000, incoming: ids600, sessRaw: "s", ledgerId: "s", now: 2000 });
  assert.equal(echo.mode, "echo", `expected echo past WORLD_TAIL_K=512, got ${echo.mode} (${echo.witness})`);

  // 2. Extend by 2 messages (600 -> 602)
  const ids602 = [...ids600, "id_601", "id_602"];
  const ext = matchWindow({ stored, issuedAt: 1000, incoming: ids602, sessRaw: "s", ledgerId: "s", now: 2000 });
  assert.equal(ext.mode, "extend", `expected extend past WORLD_TAIL_K=512, got ${ext.mode} (${ext.witness})`);
  assert.deepEqual(ext.newIdPos, [
    { id: "id_601", pos: 601 },
    { id: "id_602", pos: 602 },
  ]);
  assert.equal(ext.window.maxPos, 602);

  // 3. Head-drop shrink from 600 -> 580 (> 512!)
  const ids580 = ids600.slice(20);
  const shrunk = matchWindow({ stored, issuedAt: 1000, incoming: ids580, sessRaw: "s", ledgerId: "s", now: 2000 });
  assert.equal(shrunk.mode, "shrink", `expected shrink for 600->580 head drop, got ${shrunk.mode} (${shrunk.witness})`);
  assert.equal(shrunk.window.maxPos, 600);

  // 4. Extend AFTER shrink (count=580, maxPos=600 -> 581 msgs): pos MUST continue from maxPos+1 = 601!
  const afterShrink = matchWindow({
    stored: shrunk.window,
    issuedAt: 1000,
    incoming: [...ids580, "id_601"],
    sessRaw: "s",
    ledgerId: "s",
    now: 2000,
  });
  assert.equal(afterShrink.mode, "extend");
  assert.deepEqual(afterShrink.newIdPos, [{ id: "id_601", pos: 601 }]);
  assert.equal(afterShrink.window.maxPos, 601);
});

// ---------------------------------------------------------------------------
// WS-E8: Covering egress indexes exist on UnifiedStore schema
// ---------------------------------------------------------------------------

test("WS-E8: UnifiedStore creates covering egress indexes (egress_state_pos, egress_block_state_pos, egress_flow_rid_type_seq)", () => {
  const dir = tmpDir("bili-wse8-");
  try {
    const { db } = openSqliteDatabase(path.join(dir, "schema.db"));
    try {
      migrateSchema(db);
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>;
      const names = new Set(rows.map((r) => r.name));
      assert.ok(names.has("idx_egress_state_pos"), "missing idx_egress_state_pos");
      assert.ok(names.has("idx_egress_block_state_pos"), "missing idx_egress_block_state_pos");
      assert.ok(names.has("idx_egress_flow_rid_type_seq"), "missing idx_egress_flow_rid_type_seq");
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// WS-E9: session-gc protects active SQLite sessions' retrieve/img directories
// ---------------------------------------------------------------------------

test("WS-E9: gcSessionFiles does NOT delete retrieve/img dir belonging to an active pure-SQLite session", async () => {
  const dir = tmpDir("bili-wse9-");
  const imgRoot = path.join(dir, "img-root");
  const sessionsRoot = path.join(dir, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
  fs.mkdirSync(imgRoot, { recursive: true });

  const prevGc = process.env.BILI_SESSION_GC;
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  process.env.BILI_SESSION_GC = "1";
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";

  try {
    const store = new SessionStore({ enabled: true, dir: sessionsRoot });
    try {
      const liveSid = "wse9-live-sqlite-session";
      const legacy = mkLegacySession(liveSid, [{ id: "u1", role: "user", contentType: "text", text: "hi" }]);
      // Persist via writeNow so the session lives in index.db (with NO .json envelope file!)
      const liveSession: Session = {
        ...legacy,
        stats: { requests: 1, contextTokens: 100, tokensSaved: 0, outputTokens: 0, inputTokens: 100, cachedTokens: 0, cacheSamples: 0, lastInputTokens: 100, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        pendingRetrievals: [],
        inFlight: 0,
        persisted: false,
        revisionEpoch: 1,
      } as unknown as Session;
      await store.writeNow(liveSession);

      // Create an image spill dir for liveSid and one for an orphaned dead session,
      // both with mtime > 10 days old
      const liveImgDir = path.join(imgRoot, restoreExportDirName(liveSid));
      const orphanImgDir = path.join(imgRoot, restoreExportDirName("wse9-dead-orphan-session"));
      fs.mkdirSync(liveImgDir, { recursive: true });
      fs.mkdirSync(orphanImgDir, { recursive: true });
      fs.writeFileSync(path.join(liveImgDir, "m00001-12345678.png"), "live");
      fs.writeFileSync(path.join(orphanImgDir, "m00001-deadbeef.png"), "dead");
      const oldDate = new Date(Date.now() - 10 * 86_400_000);
      fs.utimesSync(liveImgDir, oldDate, oldDate);
      fs.utimesSync(orphanImgDir, oldDate, oldDate);

      const res = await gcSessionFiles({ dir: sessionsRoot, store, imgRoot, now: Date.now() });
      assert.equal(fs.existsSync(liveImgDir), true, "active pure-SQLite session's retrieve/img dir MUST NOT be deleted by GC!");
      assert.equal(fs.existsSync(orphanImgDir), false, "genuinely orphaned stale retrieve/img dir should still be cleaned up");
      assert.equal(res.imgDirsRemoved, 1);
    } finally {
      store.closeQuietly();
    }
  } finally {
    if (prevGc === undefined) delete process.env.BILI_SESSION_GC;
    else process.env.BILI_SESSION_GC = prevGc;
    if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
    else process.env.BILI_STORAGE_UNIFIED = prevUnified;
    if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
    else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
