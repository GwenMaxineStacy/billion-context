import type {
  BlockStatus,
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "./types.js";

/** Derive the single unambiguous lifecycle status of a block from its
 *  persisted flags and tier-consumption set. */
export function blockStatusOf(
  block: CompressionBlock,
  consumedBlockIds?: ReadonlySet<string>,
): BlockStatus {
  if (consumedBlockIds?.has(block.blockId)) return "consumed";
  if (block.expanded) return "expanded";
  if (block.retired) return "retired";
  return block.active ? "active" : "orphaned";
}

export function createInitialState(): CompressionState {
  return {
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
    tokenSnapshot: {},
    nudge: {
      lastPerMessageNudgeTokens: 0,
      lastNudgeShownTokens: 0,
      baselineTokens: 0,
      anchors: {},
      lastShownByTier: {},
    },
    stats: {
      tokensCompressed: 0,
      compressionCount: 0,
      absorbedTokens: 0,
      storedCount: 0,
      retrievalCount: 0,
    },
    absorbed: [],
    rules: [],
    nextRuleId: 1,
    nextBlockId: 1,
    nextRunId: 1,
  };
}

export function allocateBlockId(state: CompressionState): string {
  const id = state.nextBlockId;
  state.nextBlockId = Math.max(1, id) + 1;
  return `b${id}`;
}

export function allocateRunId(state: CompressionState): string {
  const id = state.nextRunId;
  state.nextRunId = Math.max(1, id) + 1;
  return `r${id}`;
}

export function blockById(
  state: CompressionState,
  blockId: string,
): CompressionBlock | undefined {
  return state.blocks.find((block) => block.blockId === blockId);
}

export function activeBlocks(state: CompressionState): CompressionBlock[] {
  return state.blocks.filter((block) => block.active);
}

export function coveredMessageIds(state: CompressionState): Set<string> {
  const covered = new Set<string>();
  for (const block of state.blocks) {
    if (!block.active) continue;
    for (const id of block.effectiveMessageIds) covered.add(id);
  }
  return covered;
}

/** #2663: single source of truth for "live host checkpoint carrier" (#335) —
 *  a message that renders the visible summary of a still-active block. The
 *  selector (recommend.ts) and the applier (compress.ts) must judge this with
 *  the SAME predicate or they advertise spans the apply side structurally
 *  rejects (a plain range bridging a live carrier resolves to zero foldable
 *  messages once the covering block is consumed). Stale carriers — block
 *  inactive or id unknown — are NOT live and fold like ordinary messages. */
export function isLiveCheckpointCarrier(
  message: Pick<CoreMessage, "summaryOfBlockId">,
  state: CompressionState,
): boolean {
  const carrierOf = message.summaryOfBlockId;
  return carrierOf !== undefined && blockById(state, carrierOf)?.active === true;
}

export function highestActiveTier(state: CompressionState): 0 | 1 | 2 | 3 {
  let highest: 0 | 1 | 2 | 3 = 0;
  for (const block of state.blocks) {
    if (block.active && block.tier > highest) highest = block.tier;
  }
  return highest;
}

export function advanceSurvival(
  state: CompressionState,
  promotionThreshold: number,
): void {
  for (const block of state.blocks) {
    if (!block.active) continue;
    block.survivedCount += 1;
    if (block.survivedCount >= promotionThreshold) {
      block.generation = "old";
    }
  }
}

/** Single-owner exhaustive deep clone of CompressionState shared by syncBlocks
 *  and applyCompression so schema additions (latches, timestamps, alignment
 *  gates) can never silently vanish on one clone path while surviving another. */
export function cloneCompressionState(
  state: CompressionState,
): CompressionState {
  const out: CompressionState = {
    blocks: state.blocks.map((block) => ({
      ...block,
      directMessageIds: [...block.directMessageIds],
      effectiveMessageIds: [...block.effectiveMessageIds],
      directBlockIds: [...block.directBlockIds],
    })),
    messageRefs: {
      byRaw: { ...state.messageRefs.byRaw },
      byRef: { ...state.messageRefs.byRef },
    },
    tokenSnapshot: { ...(state.tokenSnapshot ?? {}) },
    nudge: {
      ...state.nudge,
      anchors: { ...state.nudge.anchors },
      ...(state.nudge.lastShownByTier !== undefined
        ? { lastShownByTier: { ...state.nudge.lastShownByTier } }
        : {}),
    },
    stats: { ...state.stats },
    absorbed: (state.absorbed ?? []).map((record) => ({ ...record })),
    rules: (state.rules ?? []).map((rule) => ({ ...rule })),
    nextRuleId: state.nextRuleId,
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    deadRefs: state.deadRefs ? [...state.deadRefs] : undefined,
    hiddenOrphanRefs: state.hiddenOrphanRefs
      ? [...state.hiddenOrphanRefs]
      : undefined,
    sweptOrphanCallIds: state.sweptOrphanCallIds
      ? [...state.sweptOrphanCallIds]
      : undefined,
    pendingOrphanSweepMinRef: state.pendingOrphanSweepMinRef,
    emergencyTruncateLatch: state.emergencyTruncateLatch
      ? state.emergencyTruncateLatch.map((e) => ({ ref: e.ref, text: e.text }))
      : undefined,
    renderDeferredRefs: state.renderDeferredRefs
      ? [...state.renderDeferredRefs]
      : undefined,
    viewLatches: state.viewLatches
      ? Object.fromEntries(
          Object.entries(state.viewLatches).map(([k, v]) => [k, { ...v }]),
        )
      : undefined,
    viewLatchConfigDigest: state.viewLatchConfigDigest,
    refLedgerAligned: state.refLedgerAligned,
    lastPassIds: state.lastPassIds ? [...state.lastPassIds] : undefined,
    tsStamps: state.tsStamps ? { ...state.tsStamps } : undefined,
    ...(state.timestampsHighWaterRefSeq !== undefined
      ? { timestampsHighWaterRefSeq: state.timestampsHighWaterRefSeq }
      : {}),
    ...(state.suppressMintingOnce !== undefined
      ? { suppressMintingOnce: state.suppressMintingOnce }
      : {}),
  };
  // Compile-time exhaustiveness guard: adding a field to CompressionState
  // without cloning it above fails tsc immediately.
  const _exhaustive: Record<keyof CompressionState, true> = {
    blocks: true,
    messageRefs: true,
    tokenSnapshot: true,
    nudge: true,
    stats: true,
    absorbed: true,
    terminalStreak: true,
    rules: true,
    nextRuleId: true,
    hiddenOrphanRefs: true,
    sweptOrphanCallIds: true,
    pendingOrphanSweepMinRef: true,
    emergencyTruncateLatch: true,
    refLedgerAligned: true,
    timestampsHighWaterRefSeq: true,
    suppressMintingOnce: true,
    renderDeferredRefs: true,
    viewLatches: true,
    viewLatchConfigDigest: true,
    deadRefs: true,
    tsStamps: true,
    lastPassIds: true,
    nextBlockId: true,
    nextRunId: true,
  };
  void _exhaustive;
  return out;
}
