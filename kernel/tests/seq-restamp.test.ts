import assert from "node:assert/strict";
import test from "node:test";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { createInitialState } from "../src/state.js";
import { restampRefsToLedger, indexToRef, refToIndex, highestUsedIndex } from "../src/refs.js";
import type { CompressionState } from "../src/types.js";

/** #4316 layer 3 PR3/3 — legacy ref re-stamp to the ledger seq.
 *
 * The counter path numbers messages in arrival order but SKIPS protected
 * messages (BLOCKED takes no number) while the unified store still gives them
 * a row seq — so every ref minted after a protected message runs one ahead of
 * seq+1. The re-stamp aligns refs with (row seq + 1) exactly once per state:
 * refs become the ledger numbers the stamped lanes already use, and the model
 * citation space matches the storage truth.
 */

function stateWith(
  byRaw: Record<string, string>,
  extra?: { deadRefs?: string[]; nextIndex?: number },
): CompressionState {
  const state = createInitialState();
  state.messageRefs = { byRaw: { ...byRaw }, byRef: {} };
  for (const [rawId, ref] of Object.entries(byRaw)) {
    if (ref !== "BLOCKED") state.messageRefs.byRef[ref] = rawId;
  }
  if (extra?.deadRefs) state.deadRefs = [...extra.deadRefs];
  if (extra?.nextIndex !== undefined) state.messageRefs.nextIndex = extra.nextIndex;
  return state;
}

test("S13a: re-stamp aligns refs to seq+1, BLOCKED stays, once, superseded recorded", () => {
  // Rows: seq0=a, seq1=b, seq2=c(protected), seq3=d, seq4=e.
  // Legacy counter refs: c is BLOCKED (no number), so d/e run one ahead of seq+1.
  const state = stateWith(
    { a: "m00001", b: "m00002", c: "BLOCKED", d: "m00003", e: "m00004" },
    { nextIndex: 5 },
  );
  const seqByRaw = new Map<string, number>([
    ["a", 0],
    ["b", 1],
    ["c", 2],
    ["d", 3],
    ["e", 4],
  ]);
  state.tokenSnapshot = { m00003: 30, m00004: 40 };
  const out = restampRefsToLedger(state, seqByRaw);
  assert.deepEqual(state.tokenSnapshot, { m00006: 30, m00005: 40 });
  assert.equal(out.rehomed, 1);
  // a/b were already aligned (seq+1); d parks, e aligns; c stays BLOCKED.
  assert.equal(state.messageRefs.byRaw.a, "m00001");
  assert.equal(state.messageRefs.byRaw.b, "m00002");
  assert.equal(state.messageRefs.byRaw.c, "BLOCKED");
  assert.equal(state.messageRefs.byRaw.d, "m00006");
  assert.equal(state.messageRefs.byRaw.e, "m00005");
  // byRef mirrors the new ownership.
  assert.equal(state.messageRefs.byRef.m00004, undefined);
  assert.equal(state.messageRefs.byRef.m00006, "d");
  assert.equal(state.messageRefs.byRef.m00005, "e");
  assert.equal(state.messageRefs.byRef.m00003, undefined);
  // counters: 2 aligned before, 1 re-stamped, 1 parked, 1 blocked.
  assert.equal(out.kept, 2);
  assert.equal(out.restamped, 1);
  assert.equal(out.blocked, 1);
  assert.equal(out.superseded.get("m00003"), "d");
  assert.equal(out.superseded.get("m00004"), "e");
  // once-flag set; a second call is a no-op.
  assert.equal(state.refLedgerAligned, true);
  const again = restampRefsToLedger(state, seqByRaw);
  assert.equal(again.restamped, 0);
  assert.equal(again.kept, 0);
  // The derived cursor (highestUsedIndex+1, the compress.ts:1047 pattern)
  assert.equal(highestUsedIndex(state.messageRefs), 6);
});

test("S13b: swapped refs re-stamp — both park (#5196)", () => {
  const state = stateWith({ a: "m00002", b: "m00001" }, { nextIndex: 3 });
  const seqByRaw = new Map<string, number>([
    ["a", 0],
    ["b", 1],
  ]);
  const out = restampRefsToLedger(state, seqByRaw);
  assert.equal(state.messageRefs.byRaw.a, "m00003");
  assert.equal(state.messageRefs.byRef.m00001, undefined);
  assert.equal(state.messageRefs.byRef.m00003, "a");
  // b must NOT take m2 — parked fresh, alias m1 still names b.
  assert.notEqual(state.messageRefs.byRaw.b, "m00002");
  assert.match(state.messageRefs.byRaw.b!, /^m\d{5,}$/);
  assert.equal(refToIndex(state.messageRefs.byRaw.b!)!, 4);
  assert.equal(state.messageRefs.byRef.m00002, undefined);
  assert.equal(out.restamped, 0);
  assert.equal(out.rehomed, 2);
  assert.equal(out.superseded.get("m00001"), "b");
  assert.equal(out.superseded.get("m00002"), "a");
});

test("S13c: unbacked raw ids keep their refs; dead refs stay reserved; a conflicting mover parks", () => {
  const state = stateWith(
    { e: "m00004", f: "m00007", g: "m00005" },
    { deadRefs: ["m00009"], nextIndex: 8 },
  );
  const seqByRaw = new Map<string, number>([["e", 4]]);
  const out = restampRefsToLedger(state, seqByRaw);
  assert.equal(state.messageRefs.byRaw.e, "m00008");
  assert.equal(state.messageRefs.byRef.m00005, "g");
  // f untouched (unbacked, not displaced).
  assert.equal(state.messageRefs.byRaw.f, "m00007");
  assert.equal(state.messageRefs.byRaw.g, "m00005");
  assert.match(state.messageRefs.byRaw.g!, /^m\d{5,}$/);
  assert.equal(out.rehomed, 1);
  assert.deepEqual(state.deadRefs?.slice().sort(), ["m00004", "m00009"]);
});

test("S13d: no-op for an already-aligned state (kept only, superseded empty)", () => {
  const state = stateWith({ a: "m00001", b: "m00002" }, { nextIndex: 3 });
  const seqByRaw = new Map<string, number>([
    ["a", 0],
    ["b", 1],
  ]);
  const out = restampRefsToLedger(state, seqByRaw);
  assert.equal(out.kept, 2);
  assert.equal(out.restamped, 0);
  assert.equal(out.rehomed, 0);
  assert.equal(out.superseded.size, 0);
  assert.equal(state.refLedgerAligned, true);
});

test("#5196: an intra-pass seat reuse is refused — the vacated slot stays owned by its pre-restart message", () => {
  // Issue shape exactly: A holds m00007 over row seq4 → target m00005; B holds
  // m00009 over row seq6 → target m00007. Legacy code stamped A m7→m5 first,
  // then B straight into the just-vacated m7 while superseded[m7]=A still
  // stood — the live-first host resolver then re-targeted every stale cite of
  // m7 at B (silent wrong-message fold, 0.1.209 field repro).
  const state = stateWith(
    { a: "m00007", b: "m00009" },
    { nextIndex: 10 },
  );
  const seqByRaw = new Map<string, number>([
    ["a", 4],
    ["b", 6],
  ]);
  const out = restampRefsToLedger(state, seqByRaw);
  // A lands on its ledger seat.
  assert.equal(state.messageRefs.byRaw.a, "m00005");
  assert.equal(state.messageRefs.byRef.m00005, "a");
  // B must NOT take over m7 — it parks on a fresh number at/after the cursor.
  assert.notEqual(state.messageRefs.byRaw.b, "m00007");
  assert.ok(
    refToIndex(state.messageRefs.byRaw.b!) !== null &&
      refToIndex(state.messageRefs.byRaw.b!) >= 10,
  );
  // m7 remains permanently retired: alias to A only, no live owner.
  assert.equal(state.messageRefs.byRef.m00007, undefined);
  assert.equal(out.superseded.get("m00007"), "a");
  assert.equal(out.superseded.get("m00009"), "b");
  assert.equal(out.rehomed, 1);
  assert.equal(state.refLedgerAligned, true);
});

test("#5196: a vacate chain parks the follower of a retired seat; untouched seats stay reusable", () => {
  const state = stateWith(
    { x: "m00002", y: "m00003", z: "m00004" },
    { nextIndex: 5 },
  );
  const seqByRaw = new Map<string, number>([
    ["x", 0],
    ["y", 1],
    ["z", 2],
  ]);
  const out = restampRefsToLedger(state, seqByRaw);
  assert.equal(state.messageRefs.byRaw.x, "m00001");
  // y's seat m2 was retired by x's stamp → y parks fresh, keeps superseded[m3]=y.
  assert.notEqual(state.messageRefs.byRaw.y, "m00002");
  assert.equal(out.superseded.get("m00003"), "y");
  assert.equal(state.messageRefs.byRaw.z, "m00006");
  assert.equal(state.messageRefs.byRef.m00003, undefined);
  assert.equal(out.rehomed, 2);
});

test("#5196: the parked layout survives the next cold load untouched", () => {
  // Rebuild the same state AS IF loaded from storage after the pass above:
  // x at m1, y parked high, z at m3 — a second restamp must be a pure no-op
  // (refLedgerAligned guards it), which is what makes parking permanent
  // instead of a slow renumbering drip.
  const state = stateWith({ x: "m00001", y: "m00010", z: "m00003" }, {
    nextIndex: 11,
  });
  (state as CompressionState & { refLedgerAligned?: boolean }).refLedgerAligned =
    true;
  const seqByRaw = new Map<string, number>([
    ["x", 0],
    ["y", 1],
    ["z", 2],
  ]);
  const out = restampRefsToLedger(state, seqByRaw);
  assert.equal(out.kept + out.restamped + out.rehomed, 0);
  assert.equal(state.messageRefs.byRaw.y, "m00010");
  assert.equal(state.messageRefs.byRaw.z, "m00003");
});

test("dead slots stay reserved through restamp and later ledger and counter allocation", () => {
  const state = stateWith({ a: "m00001" }, { deadRefs: ["m00002", "m00004"] });
  const out = restampRefsToLedger(state, new Map([["a", 1]]));
  assert.equal(out.rehomed, 1);
  assert.equal(state.messageRefs.byRaw.a, "m00003");
  const next = createCore().processTurn({
    messages: [1, 2, 4, 8].map((ledgerSeq) => ({
      id: "id" + ledgerSeq, ledgerSeq, role: "user", contentType: "text", text: "hello",
    })),
    state: structuredClone(state), config: defaultConfig(200000), tokenCount: 10,
  }).state;
  for (const n of [1, 2, 4]) assert.equal(next.messageRefs.byRef[indexToRef(n)], undefined);
  assert.equal(next.messageRefs.byRaw.id8, "m00008");
});

test("capacity failure leaves every pre-alignment binding and snapshot intact", () => {
  const state = stateWith({ a: "m00001", b: "m00002", last: "m9999999" });
  state.tokenSnapshot = { m00001: 30, m00002: 40 };
  const before = structuredClone(state);
  assert.throws(() => restampRefsToLedger(state, new Map([["a", 2], ["b", 0]])), /capacity exhausted/);
  assert.deepEqual(state, before);
});
