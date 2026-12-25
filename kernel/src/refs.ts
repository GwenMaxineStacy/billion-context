import type { CompressionState,  CoreMessage, MessageRefMap } from "./types.js";

// Ref tags render zero-padded to REF_WIDTH digits up to 99,999 ("m00001");
// above that they widen naturally ("m100000" … "m9999999") so every tag ever
// issued below the old cap stays byte-identical while the ceiling lifts
// (acp-kernel#483, the #191-sanctioned fix). REF_WIDTH is a padding floor,
// not a fixed width — indexToRef's padStart is a no-op for indices ≥ 10^5.
const REF_WIDTH = 5;
const MIN_INDEX = 1;
const MAX_INDEX = 9_999_999;

export const BLOCKED_REF = "BLOCKED";

export function emptyRefMap(): MessageRefMap {
  return { byRaw: {}, byRef: {} };
}

export function indexToRef(index: number): string {
  if (!Number.isInteger(index) || index < MIN_INDEX || index > MAX_INDEX) {
    throw new RangeError(
      `ref index out of bounds: ${index} (allowed ${MIN_INDEX}-${MAX_INDEX})`,
    );
  }
  return `m${String(index).padStart(REF_WIDTH, "0")}`;
}

/** Zero-regex ASCII parser matching `/^m0*(\d{1,7})$/i` after trimming. */
export function refToIndex(ref: string): number | null {
  const s = ref.trim();
  const len = s.length;
  if (len < 2) return null;
  const c0 = s.charCodeAt(0);
  if (c0 !== 109 && c0 !== 77) return null; // 'm' or 'M'
  let i = 1;
  while (i < len && s.charCodeAt(i) === 48) i++; // skip leading '0'
  if (i === len) return null; // all zeros ("m0", "m00000")
  const digits = len - i;
  if (digits > 7) return null;
  let value = 0;
  for (; i < len; i++) {
    const d = s.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return null;
    value = value * 10 + d;
  }
  if (value < MIN_INDEX || value > MAX_INDEX) return null;
  return value;
}

export function refForRaw(map: MessageRefMap, rawId: string): string | null {
  return map.byRaw[rawId] ?? null;
}

/** Canonical DISPLAY order for a positional ref pair. Direction is
 *  notational — resolveBoundaries swaps reversed pairs, so both orders select
 *  the same region and rendering may canonicalize to ascending numeric order.
 *  Under non-monotonic refs (client history rewrite #1001, subagent
 *  interleaving) a positional span's endpoint labels can be numerically
 *  descending; printing them as-is reads as a malformed range, and copy-
 *  pasted reversed pairs trip validators that reject startId > endId (#2168).
 *  Pairs with an unparseable side ("BLOCKED", bN specs) pass through. */
export function orderedRefPair(
  startRef: string,
  endRef: string,
): [string, string] {
  const a = refToIndex(startRef);
  const b = refToIndex(endRef);
  if (a !== null && b !== null && b < a) return [endRef, startRef];
  return [startRef, endRef];
}

export function rawForRef(map: MessageRefMap, ref: string): string | null {
  return map.byRef[ref] ?? null;
}

export interface AssignRefsResult {
  map: MessageRefMap;
  nextIndex: number;
  newlyAssigned: number;
  /** Ids whose stale BLOCKED entry migrated to a fresh numeric ref this pass
   *  (#2607). The caller defers their carrier re-render (#3939 ②/#3805). */
  migratedIds: string[];
}

export interface AssignRefsOptions {
  existing: MessageRefMap;
  nextIndex: number;
  isProtected?: (message: CoreMessage) => boolean;
  shouldSkip?: (message: CoreMessage) => boolean;
}

export function assignRefs(
  messages: CoreMessage[],
  options: AssignRefsOptions,
): AssignRefsResult {
  const existingByRaw = options.existing?.byRaw;
  const existingByRef = options.existing?.byRef;
  let cursor =
    Number.isInteger(options.nextIndex) && options.nextIndex >= MIN_INDEX
      ? options.nextIndex
      : MIN_INDEX;

  // #3945: a BLOCKED binding is keyed by id but SHARED by every message
  // carrying that id, while protection is decided per message.
  const siblingProtected = new Set<string>();
  let needsMutation = !existingByRaw || !existingByRef;
  for (const message of messages) {
    if (!message.id || options.shouldSkip?.(message)) continue;
    const isProt = options.isProtected?.(message) ?? false;
    if (isProt) siblingProtected.add(message.id);
    const prev = existingByRaw?.[message.id];
    if (!prev || (prev === BLOCKED_REF && !isProt)) {
      needsMutation = true;
    }
  }

  // Copy-on-write fast path: when every live message already holds its stable
  // ref (common on re-renders, previews, and replay turns), skip cloning the
  // entire 30K-entry byRaw/byRef dictionaries.
  if (!needsMutation) {
    return {
      map: options.existing,
      nextIndex: cursor,
      newlyAssigned: 0,
      migratedIds: [],
    };
  }

  const map: MessageRefMap = {
    byRaw: { ...(existingByRaw ?? {}) },
    byRef: { ...(existingByRef ?? {}) },
  };
  let newlyAssigned = 0;
  const migratedIds: string[] = [];

  for (const message of messages) {
    if (!message.id || options.shouldSkip?.(message)) continue;

    const protectedNow = options.isProtected?.(message) ?? false;
    const prev = map.byRaw[message.id];
    if (prev) {
      if (
        prev === BLOCKED_REF &&
        !protectedNow &&
        !siblingProtected.has(message.id)
      ) {
        delete map.byRaw[message.id];
        migratedIds.push(message.id);
      } else continue;
    }

    if (protectedNow) {
      map.byRaw[message.id] = BLOCKED_REF;
      continue;
    }

    const ledgerSeq: number | undefined = message.ledgerSeq;
    if (
      typeof ledgerSeq === "number" &&
      Number.isInteger(ledgerSeq) &&
      ledgerSeq >= MIN_INDEX &&
      ledgerSeq <= MAX_INDEX
    ) {
      const text = indexToRef(ledgerSeq);
      if (!map.byRef[text]) {
        map.byRaw[message.id] = text;
        map.byRef[text] = message.id;
        newlyAssigned++;
        if (ledgerSeq >= cursor) cursor = ledgerSeq + 1;
        continue;
      }
    }

    const ref = allocateFreeRef(map, cursor);
    cursor = ref.index + 1;
    map.byRaw[message.id] = ref.text;
    map.byRef[ref.text] = message.id;
    newlyAssigned++;
  }

  return { map, nextIndex: cursor, newlyAssigned, migratedIds };
}

function allocateFreeRef(
  map: MessageRefMap,
  start: number,
): { text: string; index: number } {
  let candidate = Math.max(start, MIN_INDEX);
  while (candidate <= MAX_INDEX) {
    const text = indexToRef(candidate);
    if (!map.byRef[text]) {
      return { text, index: candidate };
    }
    candidate++;
  }
  throw new Error(
    `ref capacity exhausted: cannot allocate beyond ${indexToRef(MAX_INDEX)}`,
  );
}

export function rebuildRefIndex(map: MessageRefMap): MessageRefMap {
  const byRef: Record<string, string> = {};
  for (const [rawId, ref] of Object.entries(map.byRaw)) {
    if (ref !== BLOCKED_REF && rawId !== "bili:ref-floor") byRef[ref] = rawId;
  }
  return { byRaw: { ...map.byRaw }, byRef };
}

export interface RefRestampOutcome {
  /** Row-backed refs that already equalled seq+1 — untouched. */
  kept: number;
  /** Row-backed refs re-pointed onto seq+1. */
  restamped: number;
  /** Unbacked refs displaced by a stamp and re-homed onto fresh numbers. */
  rehomed: number;
  /** BLOCKED entries — protected messages keep taking no number. */
  blocked: number;
  /** Old ref → rawId for EVERY mapping that changed hands. Hosts keep this
   *  for the process lifetime so a compress call replaying pre-restart refs
   *  (a resent in-flight tool call) is honestly rejected instead of silently
   *  folding whatever message now owns the number. */
  superseded: Map<string, string>;
}

/** #4316 layer 3 PR3/3 — align the existing citation space with the unified
 *  ledger, exactly once per state. The counter path numbers messages in
 *  arrival order but skips protected messages (BLOCKED takes no number) while
 *  the store still gives them a row seq, so refs minted after a protected
 *  message drift ahead of seq+1; edits and churn widen the gap. After this
 *  call every row-backed, currently-mapped raw id holds ref = seq+1 — the
 *  same numbers the stamped lanes (assignRefs' ledgerSeq path) mint — so the
 *  model citation space and the storage truth agree and churn cannot renumber
 *  citations anymore.
 *
 *  Scope honesty: raw ids with NO current mapping are left to assignRefs (the
 *  stamp path aligns them on next sight); BLOCKED entries stay BLOCKED; dead
 *  refs stay reserved; an unbacked ref displaced by a stamp is re-homed onto a
 *  fresh number (the id-never-reused contract holds — it keeps A ref).
 *
 *  Slot retirement (#5196): a stamp permanently retires the vacated slot — no
 *  other message may take it during this pass (or ever: the slot sits below
 *  the allocation cursor). Without this, message A vacating m7 earlier in the
 *  same loop lets message B stamp onto m7 while superseded[m7] still names A:
 *  one number carries two identities, and the host's live-first resolver
 *  (src/stream.ts supersededRefRejection) then silently re-targets any
 *  pre-restart citation of m7 at B instead of translating it back to A.
 *  Retiring the slot breaks the alias permanently: A keeps superseded[m7]=A
 *  as a pure translation, B parks on a fresh high number (allocateFreeRef),
 *  and the citation space may carry a sparse gap — refs are display labels,
 *  sparseness has no functional cost, and the #4316 invariant survives as
 *  "one stable pass": every aligned id holds seq+1, every parked id holds a
 *  fresh number that assignRefs' ledgerSeq path will never mint over, so the
 *  next cold load finds nothing to move. */
export function restampRefsToLedger(
  state: CompressionState,
  seqByRawId: Map<string, number>,
): RefRestampOutcome {
  const out: RefRestampOutcome = {
    kept: 0,
    restamped: 0,
    rehomed: 0,
    blocked: 0,
    superseded: new Map(),
  };
  if (state.refLedgerAligned === true) return out;
  const refs = state.messageRefs;
  if (!refs || !refs.byRaw || !refs.byRef) return out;

  // Scratch copies — the state is swapped only after the full pass computes
  // without throwing (a mid-way failure must not leave a half-renumbered map).
  const byRaw: Record<string, string> = { ...refs.byRaw };
  const byRef: Record<string, string> = { ...refs.byRef };
  const scratch: MessageRefMap = { byRaw, byRef };
  const displaced: string[] = [];
  const retiredThisPass = new Set<string>();
  const leftovers: string[] = [];
  // MessageRefMap carries no cursor field — the caller recomputes it from the
  // highest used index (compress.ts:1047 pattern). We still track a local
  // cursor for free-number allocation during this pass.
  let nextIndex = highestUsedIndex(refs) + 1;

  for (const [rawId, seq] of seqByRawId) {
    const current = byRaw[rawId];
    // Unmapped ids (never rendered, or already dead) are assignRefs'
    // business, not ours.
    if (current === undefined) continue;
    if (current === BLOCKED_REF) {
      out.blocked++;
      continue;
    }
    const targetIndex = seq + 1;
    if (targetIndex < MIN_INDEX || targetIndex > MAX_INDEX) continue;
    const target = indexToRef(targetIndex);
    if (current === target) {
      out.kept++;
      if (targetIndex + 1 > nextIndex) nextIndex = targetIndex + 1;
      continue;
    }
    // #5196: if this pass already retired the target slot (another mover
    // vacated it into its own seq+1), stamping here would put us in a slot
    // whose superseded mapping still names its previous occupant — a stale
    // citation would resolve live-first to US. Park on a fresh number instead
    // and retire nothing extra: our own from-slot simply goes live-free and
    // below the cursor, exactly like every normal move.
    if (retiredThisPass.has(target)) {
      leftovers.push(rawId);
      continue;
    }
    const occupant = byRef[target];
    if (occupant !== undefined && occupant !== rawId) displaced.push(occupant);
    if (byRef[current] === rawId) delete byRef[current];
    out.superseded.set(current, rawId);
    byRaw[rawId] = target;
    byRef[target] = rawId;
    out.restamped++;
    retiredThisPass.add(current);
    if (targetIndex + 1 > nextIndex) nextIndex = targetIndex + 1;
  }

  // #5196 two-phase settlement: first restore MASTER'S EXACT displaced
  // semantics (a stamped-over occupant loses its number; note master never
  // cleared byRef[held] here because `held` may have been re-occupied by a
  // new owner this very pass — S13c relies on that: deleting it would
  // destroy the mover that just stamped). Parked ids dedupe via `parked`
  // (a rawId could in principle be named in both lists); leftovers are
  // movers who STILL hold their pre-pass numbers (their park happened in
  // memory only) — for them `held` is authoritative, and clearing
  // byRef[held] is safe: their own slot cannot be any other row's ledger
  // seat (seq+1), so nobody stamped onto it.
  const parked = new Set<string>();
  for (const rawId of displaced) {
    const held = byRaw[rawId];
    if (held === undefined) continue;
    if (byRef[held] === rawId) continue; // back where we found it (no-op guard)
    const free = allocateFreeRef(scratch, nextIndex);
    out.superseded.set(held, rawId);
    byRaw[rawId] = free.text;
    byRef[free.text] = rawId;
    nextIndex = free.index + 1;
    out.rehomed++;
    parked.add(rawId);
  }
  for (const rawId of leftovers) {
    if (parked.has(rawId)) continue;
    const held = byRaw[rawId];
    if (held === undefined) continue;
    if (byRef[held] === rawId) delete byRef[held];
    const free = allocateFreeRef(scratch, nextIndex);
    out.superseded.set(held, rawId);
    byRaw[rawId] = free.text;
    byRef[free.text] = rawId;
    nextIndex = free.index + 1;
    out.rehomed++;
    parked.add(rawId);
  }

  state.messageRefs = { byRaw, byRef };
  state.refLedgerAligned = true;
  // Atomically remap every ref-keyed structure on CompressionState whenever
  // restamp moved an existing ref to a new seat so view latches, emergency
  // clips, deferred renders, token snapshots, dead/orphan refs, and block
  // bounds never silently detach mid-prefix.
  if (out.superseded.size > 0) {
    const oldToNew = new Map<string, string>();
    for (const [oldRef, rawId] of out.superseded) {
      const newRef = byRaw[rawId];
      if (newRef !== undefined && newRef !== oldRef) {
        oldToNew.set(oldRef, newRef);
      }
    }
    if (oldToNew.size > 0) {
      const mapRef = (r: string): string => oldToNew.get(r) ?? r;
      if (state.tokenSnapshot && Object.keys(state.tokenSnapshot).length > 0) {
        const nextSnap: Record<string, number> = {};
        for (const [k, v] of Object.entries(state.tokenSnapshot)) {
          nextSnap[mapRef(k)] = v;
        }
        state.tokenSnapshot = nextSnap;
      }
      if (state.viewLatches && Object.keys(state.viewLatches).length > 0) {
        const nextLatches: NonNullable<CompressionState["viewLatches"]> = {};
        for (const [k, v] of Object.entries(state.viewLatches)) {
          nextLatches[mapRef(k)] = v;
        }
        state.viewLatches = nextLatches;
      }
      if (state.emergencyTruncateLatch && state.emergencyTruncateLatch.length > 0) {
        state.emergencyTruncateLatch = state.emergencyTruncateLatch.map((e) => ({
          ...e,
          ref: mapRef(e.ref),
        }));
      }
      if (state.renderDeferredRefs && state.renderDeferredRefs.length > 0) {
        state.renderDeferredRefs = [...new Set(state.renderDeferredRefs.map(mapRef))];
      }
      if (state.deadRefs && state.deadRefs.length > 0) {
        state.deadRefs = [...new Set(state.deadRefs.map(mapRef))];
      }
      if (state.hiddenOrphanRefs && state.hiddenOrphanRefs.length > 0) {
        state.hiddenOrphanRefs = [...new Set(state.hiddenOrphanRefs.map(mapRef))];
      }
      if (state.blocks && state.blocks.length > 0) {
        state.blocks = state.blocks.map((b) => {
          const nextStart = b.startRef !== undefined ? (oldToNew.get(b.startRef) ?? b.startRef) : undefined;
          const nextEnd = b.endRef !== undefined ? (oldToNew.get(b.endRef) ?? b.endRef) : undefined;
          return nextStart !== b.startRef || nextEnd !== b.endRef
            ? { ...b, ...(nextStart !== undefined ? { startRef: nextStart } : {}), ...(nextEnd !== undefined ? { endRef: nextEnd } : {}) }
            : b;
        });
      }
    }
  }
  // #5608-C: alignment moves OLD refs up onto higher ledger seats (seq+1);
  // raise the visibility mark so none of them suddenly gains a time attribute
  // without a real fold (that would rewrite cached prefix bytes — exactly the
  // class of cliff #5608 eliminates).
  const alignedMax = highestUsedIndex({ byRaw, byRef });
  if (alignedMax > (state.timestampsHighWaterRefSeq ?? 0)) {
    state.timestampsHighWaterRefSeq = alignedMax;
  }
  return out;
}

export function highestUsedIndex(map: MessageRefMap): number {
  let highest = 0;
  for (const ref of Object.values(map.byRaw)) {
    const index = ref === BLOCKED_REF ? null : refToIndex(ref);
    if (index !== null && index > highest) highest = index;
  }
  return highest;
}
