import type { CompressionState } from "../types.js";
import { createInitialState } from "../state.js";

/**
 * Forward-compat: merge a parsed state with a fresh one so fields added in
 * later kernel versions get sane defaults instead of `undefined`. Nested
 * groups (nudge, stats) are shallow-merged per field so older snapshots
 * keep their values while newer counters default in.
 *
 * Keep the persisted keys aligned with the proxy's mergeState. Never re-arm
 * suppressMintingOnce on reload. Old states must lack the timestamp watermark.
 */
export function mergeCompressionState(
  parsed: CompressionState,
): CompressionState {
  const fresh = createInitialState();
  const persisted = {
    blocks: parsed.blocks ?? fresh.blocks,
    messageRefs: parsed.messageRefs ?? fresh.messageRefs,
    nudge: { ...fresh.nudge, ...(parsed.nudge ?? {}) },
    stats: { ...fresh.stats, ...(parsed.stats ?? {}) },
    nextBlockId: parsed.nextBlockId ?? fresh.nextBlockId,
    nextRunId: parsed.nextRunId ?? fresh.nextRunId,
    tokenSnapshot: parsed.tokenSnapshot ?? fresh.tokenSnapshot,
    absorbed: parsed.absorbed ?? fresh.absorbed,
    rules: parsed.rules ?? fresh.rules,
    nextRuleId: parsed.nextRuleId ?? fresh.nextRuleId,
    terminalStreak: parsed.terminalStreak ?? fresh.terminalStreak,
    lastPassIds: parsed.lastPassIds ?? fresh.lastPassIds,
    hiddenOrphanRefs: parsed.hiddenOrphanRefs ?? fresh.hiddenOrphanRefs,
    deadRefs: parsed.deadRefs ?? fresh.deadRefs,
    refLedgerAligned: parsed.refLedgerAligned ?? fresh.refLedgerAligned,
    sweptOrphanCallIds: parsed.sweptOrphanCallIds ?? fresh.sweptOrphanCallIds,
    pendingOrphanSweepMinRef:
      parsed.pendingOrphanSweepMinRef ?? fresh.pendingOrphanSweepMinRef,
    emergencyTruncateLatch:
      parsed.emergencyTruncateLatch ?? fresh.emergencyTruncateLatch,
    renderDeferredRefs: parsed.renderDeferredRefs ?? fresh.renderDeferredRefs,
    viewLatches: parsed.viewLatches ?? fresh.viewLatches,
    tsStamps: parsed.tsStamps ?? fresh.tsStamps,
    viewLatchConfigDigest:
      parsed.viewLatchConfigDigest ?? fresh.viewLatchConfigDigest,
  } satisfies Record<
    Exclude<
      keyof CompressionState,
      "suppressMintingOnce" | "timestampsHighWaterRefSeq"
    >,
    unknown
  >;
  const watermark =
    parsed.timestampsHighWaterRefSeq ?? fresh.timestampsHighWaterRefSeq;
  return watermark === undefined
    ? persisted
    : { ...persisted, timestampsHighWaterRefSeq: watermark };
}
