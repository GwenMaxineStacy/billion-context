import type { CoreMessage } from "./types.js";

/** A transport id may be reused after an answer (#3046). Keep re-echoes
 * with the same call (#5751); overlapping calls or mismatched names cannot
 * safely authorize an exemption or destructive absorption. Keys never leave
 * this history and never change the provider's id. */
export class ToolExchanges {
  private readonly keys = new Map<string, string>();
  readonly calls = new Map<string, CoreMessage>();
  readonly ambiguous = new Set<string>();
  readonly repeatedResults = new Set<string>();

  constructor(messages: readonly CoreMessage[]) {
    const current = new Map<string, string>();
    const answered = new Set<string>();
    const wireIds = new Set(messages.map(m => m?.toolCallId));
    let serial = 0;
    for (const m of messages) {
      const id = m?.toolCallId;
      if (!id) continue;
      let key = current.get(id) ?? id;
      if (m.contentType === "tool-call") {
        if (answered.has(key)) {
          do { key = "\0exchange:" + serial++; } while (wireIds.has(key));
          current.set(id, key);
        }
        if (this.calls.has(key)) this.ambiguous.add(key);
        this.calls.set(key, m);
      } else if (m.contentType === "tool-result") {
        if (answered.has(key)) this.repeatedResults.add(key);
        answered.add(key);
        const name = this.calls.get(key)?.toolName;
        if (name && m.toolName && m.toolName !== name) this.ambiguous.add(key);
      }
      if (key !== id) this.keys.set(m.id, key);
    }
  }

  key(m: CoreMessage): string {
    return this.keys.get(m.id) ?? m.toolCallId ?? m.id;
  }

  callFor(m: CoreMessage): CoreMessage | undefined {
    const key = this.key(m);
    return this.ambiguous.has(key) ? undefined : this.calls.get(key);
  }
}

/** Retain Set compatibility for callers using unique wire ids. */
export class ExchangeIds extends Set<string> {
  constructor(readonly exchanges: ToolExchanges) {
    super();
  }
}

export function hasExchange(ids: ReadonlySet<string> | undefined, m: CoreMessage): boolean {
  return !!m.toolCallId && !!ids?.has(ids instanceof ExchangeIds ? ids.exchanges.key(m) : m.toolCallId);
}

/** Per-exchange [lowest, highest] position over the WHOLE array (#5751).
 *  One O(n) pass: a legal history can interleave arbitrarily many messages
 *  between a call and its result (parallel tool bursts, host-injected
 *  system/attachment messages), so pairing is id-exact, never
 *  distance-scanned. Positions are indexed for EVERY message carrying the id
 *  — including compress halves (#4348: aged compress results do seed, they
 *  carry no toolName; the compress half of an aged pair must widen INTO the
 *  range) — and a result echoed across messages (host re-echoes a result
 *  on retry) widens to its extremes so every message claiming the id folds on
 *  the same side of the boundary.
 *
 *  Cost contract: callers screening many units against one immutable array
 *  must build ONCE per pass and share via
 *  ProjectionShared.toolPairExtremes — rebuilding per unit is the #5337
 *  quadratic class (U units x O(n)). */
export function buildToolPairExtremes(
  messages: CoreMessage[],
  exchanges = new ToolExchanges(messages),
): Map<string, [number, number]> {
  const extremes = new Map<string, [number, number]>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || !msg.toolCallId) continue;
    const key = exchanges.key(msg);
    const cur = extremes.get(key);
    if (cur === undefined) {
      extremes.set(key, [i, i]);
    } else {
      if (i < cur[0]) cur[0] = i;
      if (i > cur[1]) cur[1] = i;
    }
  }
  return extremes;
}

/** Index lookup for the min-range gate. A later occurrence of the same
 * wire id must not inflate the selected range's character count. */
export function toolPairBoundsByIndex(messages: CoreMessage[]) {
  const exchanges = new ToolExchanges(messages);
  const extremes = buildToolPairExtremes(messages, exchanges);
  return messages.map(m => m?.toolCallId ? extremes.get(exchanges.key(m)) : undefined);
}

/**
 * Adjust compression range boundaries to include tool-call/result pairs.
 *
 * PREVENTIVE approach (adapted from opencode-acp PR #248): before compression
 * is applied, find tool-call or tool-result messages whose matching half (the
 * result for a call in range, or the call for a result in range) sits outside
 * the requested range. Pull the orphan half INTO the range so the pair is
 * compressed together — zero information loss.
 *
 * Pairing resolves through {@link buildToolPairExtremes}; when screening many
 * units against one immutable array, pass the pre-built map (per-unit rebuild
 * would pay O(n) each — the #5337 quadratic class).
 *
 * Only MESSAGE-boundary ranges are adjusted. Block-boundary ranges (bN) are
 * left untouched to preserve tier-detection correctness.
 *
 * @returns Adjusted { startIndex, endIndex } — may be wider than input.
 */
export interface AdjustToolPairOptions {
  exchanges?: ToolExchanges;
  isCompressTool?: (toolName: string) => boolean;
  foldableCompressCallIds?: ReadonlySet<string>;
}

export function adjustBoundariesForToolPairs(
  startIndex: number,
  endIndex: number,
  messages: CoreMessage[],
  extremes?: Map<string, [number, number]>,
  options?: AdjustToolPairOptions,
): { startIndex: number; endIndex: number } {
  const exchanges = options?.exchanges ?? new ToolExchanges(messages);
  const pairExtremes = extremes ?? buildToolPairExtremes(messages, exchanges);
  const isCompress =
    options?.isCompressTool ??
    ((name: string) => name === "compress" || name === "mcp__bili__compress");
  const foldableCompress = options?.foldableCompressCallIds;

  // Widen to a fixed point: pulling a mate in can expose callIds whose own
  // mates sit further out (chains of interleaved pairs). Iterations are
  // bounded by distinct callIds — every iteration must process a new id to
  // change anything, else the loop ends.
  let newStartIndex = startIndex;
  let newEndIndex = endIndex;
  const settled = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = newStartIndex; i <= newEndIndex && i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || !msg.toolCallId) continue;
      const key = exchanges.key(msg);
      if (settled.has(key)) continue;
      if (
        typeof msg.toolName === "string" &&
        isCompress(msg.toolName) &&
        !foldableCompress?.has(key)
      ) {
        continue;
      }
      settled.add(key);
      const ext = pairExtremes.get(key)!;
      if (ext[0] < newStartIndex) {
        newStartIndex = ext[0];
        changed = true;
      }
      if (ext[1] > newEndIndex) {
        newEndIndex = ext[1];
        changed = true;
      }
    }
  }

  return { startIndex: newStartIndex, endIndex: newEndIndex };
}
