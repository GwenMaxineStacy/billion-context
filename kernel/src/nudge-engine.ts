import { activeBlockSpans } from "./block-map.js";
import { isToolMessage } from "./message-kind.js";
import { activeBlocks } from "./state.js";
import { countMessageTokens } from "./tokenize.js";
import type {
  CompressionBlock,
  CompressionState,
  CompressionTier,
  Config,
  ContextBreakdown,
  CoreMessage,
  NudgeConfig,
  NudgeDecision,
  Recommendation,
} from "./types.js";

export interface NudgeInput {
  tokenCount: number;
  tokenCountSource?: "usage" | "estimate";
  config: Config;
  state: CompressionState;
  messages: CoreMessage[];
  recommendation?: Recommendation;
  countTokens: (t: string) => number;
}

export function resolveAdaptiveGrowth(
  modelContextLimit: number,
  nudge: NudgeConfig,
): number {
  if (!modelContextLimit || modelContextLimit <= 0) return nudge.growthFloor;
  return Math.min(
    nudge.growthCap,
    Math.max(
      nudge.growthFloor,
      Math.round(modelContextLimit * nudge.growthRatio),
    ),
  );
}

/** Minimum reclaimable tokens for a pressure-band nudge to be worth injecting.
 *  A sub-threshold rewrite (e.g. re-distilling a 232-token summary at near-
 *  equal size) resets the nudge baselines on success, re-arming the still-hot
 *  band next turn — a zero-yield loop (#198). Scales with the window so an
 *  inflated host tokenCount can never make a tiny pending look actionable:
 *  max(5000, round(limit × 0.01)); explicit 0 restores legacy any-pending. */
export function resolveMinPressureBenefit(
  modelContextLimit: number,
  nudge: NudgeConfig,
): number {
  return (
    nudge.minPressureBenefitTokens ??
    Math.max(5000, Math.round(modelContextLimit * 0.01))
  );
}

/** Compressible amount for each tier. T1 = EFFECTIVE merged-range tokens —
 *  only ranges whose real char count >= minCompressRange count (avoids
 *  inflation from fragmentation; matches the apply-side gate, which counts
 *  raw `msg.text.length`, so a nudge never offers a range the kernel would
 *  atomically reject — see CompressibleRange.chars); T2 = total summary
 *  tokens of all active tier-1 blocks; T3 = total summary tokens of all
 *  active tier-2 blocks. */
export function pendingByTier(
  state: CompressionState,
  recommendation: Recommendation | undefined,
  countTokens: (t: string) => number,
  minCompressRange: number,
): Record<number, { pending: number; targetBlocks: CompressionBlock[] }> {
  const out: Record<
    number,
    { pending: number; targetBlocks: CompressionBlock[] }
  > = {};
  const merged = recommendation?.recommendedRanges ?? [];
  const effective =
    minCompressRange > 0
      ? merged.filter((r) => (r.chars ?? r.tokens * 4) >= minCompressRange)
      : merged;
  out[1] = {
    pending: effective.reduce((s, r) => s + r.tokens, 0),
    targetBlocks: [],
  };
  // #5765: retired summaries are not resident mass and their blocks are not
  // foldable targets — counting them here would nudge distillation ranges the
  // apply side refuses.
  const active = activeBlocks(state).filter((b) => !b.retired);
  const t1 = active.filter((b) => b.tier === 1);
  const t2 = active.filter((b) => b.tier === 2);
  out[2] = {
    pending: t1.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t1,
  };
  out[3] = {
    pending: t2.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t2,
  };
  return out;
}

/** Pure nudge arbitration engine. Never mutates `input.state` in place;
 *  returns the complete `NudgeDecision` + `breakdown` for the turn pipeline. */
export function decideNudge(input: NudgeInput): NudgeDecision {
  const { config, state, tokenCount, recommendation, countTokens } = input;
  const limit = config.modelContextLimit;
  const bandBase = config.bandBaseLimit ?? limit;
  const usage = bandBase > 0 ? tokenCount / bandBase : 0;

  const nudgeGrowthTokens = resolveAdaptiveGrowth(limit, config.nudge);
  const minPressureBenefit = resolveMinPressureBenefit(limit, config.nudge);

  const overLimit = usage >= config.nudge.maxContextLimitPct;
  const emergencyOverride = usage >= config.nudge.emergencyThresholdPct;
  const pressure = overLimit || emergencyOverride;

  const estimateHoldStreak =
    input.tokenCountSource === "estimate"
      ? (state.nudge.estimateHoldStreak ?? 0) + 1
      : 0;
  const maxEstimateHoldRounds = Math.max(
    0,
    Math.floor(config.nudge.maxEstimateHoldRounds ?? 2),
  );
  const pressureDeferredNoSample =
    pressure &&
    input.tokenCountSource === "estimate" &&
    config.nudge.requireUsageSampleForPressure !== false &&
    estimateHoldStreak <= maxEstimateHoldRounds &&
    usage < 2.0;

  const baseline = state.nudge.lastPerMessageNudgeTokens;
  const hadPendingNudge = state.nudge.lastNudgeShownTokens > 0;

  const hasPendingNudge = hadPendingNudge;
  const effectiveThreshold = hasPendingNudge
    ? Math.floor(nudgeGrowthTokens / 2)
    : nudgeGrowthTokens;

  const growthReference =
    state.nudge.lastNudgeShownTokens > 0
      ? state.nudge.lastNudgeShownTokens
      : baseline > 0
        ? baseline
        : tokenCount;

  const growthFloor = Math.max(
    config.nudge.minGrowthFloor,
    config.nudge.minGrowthRatio * nudgeGrowthTokens,
  );

  const growthSinceReference = tokenCount - growthReference;

  const rec = recommendation;
  const tiers = pendingByTier(
    state,
    rec,
    countTokens,
    config.compress.minCompressRange,
  );

  const tier2Threshold = Math.round(
    nudgeGrowthTokens * (config.nudge.tier2GrowthMultiplier ?? 1.5),
  );
  const tierThresholds: Record<CompressionTier, number> = {
    1: config.nudge.tierGrowthTokens?.t1 ?? nudgeGrowthTokens,
    2: config.nudge.tierGrowthTokens?.t2 ?? tier2Threshold,
    3: config.nudge.tierGrowthTokens?.t3 ?? tier2Threshold,
  };
  let injectedTier: CompressionTier | null = null;
  let injectedReason = "";
  let bestPending = 0;
  const t1Eff = tiers[1]?.pending ?? 0;
  const t2Pen = tiers[2]?.pending ?? 0;
  const t3Pen = tiers[3]?.pending ?? 0;
  const maxPending = Math.max(0, t1Eff, t2Pen, t3Pen);
  const t1HarvestStall =
    config.tiers.enabled && state.nudge.t1HarvestStall === true;
  let stallEscalated = false;
  const escalationBandActive =
    !pressure &&
    config.tiers.enabled &&
    usage >= config.nudge.maxContextLimitPct - 0.05 &&
    usage < config.nudge.maxContextLimitPct;
  let escalationBand = false;
  const firstSightMassReady =
    state.nudge.lastNudgeShownTokens === 0 &&
    baseline === 0 &&
    usage >= config.nudge.minContextLimitPct &&
    Math.max(t1Eff, t2Pen, t3Pen) >= nudgeGrowthTokens;
  const absorbedDebt = state.nudge.absorbedDebt ?? 0;
  const absorbCount = state.nudge.absorbCount ?? 0;
  const repeatAbsorbs = absorbCount >= 2;
  const payableDebt = repeatAbsorbs ? absorbedDebt : 0;
  const backlogDrainReady =
    repeatAbsorbs &&
    absorbedDebt > 0 &&
    state.nudge.lastNudgeShownTokens === 0 &&
    Math.max(t1Eff, t2Pen, t3Pen) >= 2 * tierThresholds[1] &&
    usage >= config.nudge.minContextLimitPct;
  const growthReady =
    firstSightMassReady ||
    backlogDrainReady ||
    growthSinceReference + payableDebt >= growthFloor;
  const t2Count = tiers[2]?.targetBlocks.length ?? 0;
  const t3Count = tiers[3]?.targetBlocks.length ?? 0;

  const t2CountReady = t2Count >= config.tiers.tier2Trigger;
  const t3CountReady = t3Count >= config.tiers.tier3Trigger;
  if (pressure) {
    const candidates: CompressionTier[] = [];
    const distillPending = Math.max(t2Pen, t3Pen);
    const distillMaterialFloor = Math.min(
      tierThresholds[2],
      Math.max(minPressureBenefit, Math.round(limit * 0.1)),
    );
    const distillCanRelievePressure =
      config.tiers.enabled &&
      distillPending >= distillMaterialFloor &&
      !(emergencyOverride && t1Eff >= limit && distillPending < t1Eff * 0.15);
    if (!(t1HarvestStall && distillCanRelievePressure)) {
      candidates.push(1);
    }
    if (config.tiers.enabled) {
      candidates.push(2, 3);
    }
    let best: CompressionTier | null = null;
    for (const t of candidates) {
      const p = tiers[t]?.pending ?? 0;
      if (p > bestPending) {
        bestPending = p;
        best = t;
      }
    }
    if (
      best !== null &&
      bestPending >= minPressureBenefit &&
      !pressureDeferredNoSample
    ) {
      injectedTier = best;
      stallEscalated = t1HarvestStall && best !== 1;
      const label = emergencyOverride ? "EMERGENCY" : "OVER-LIMIT";
      injectedReason =
        best === 1
          ? `${label} T1: max effective pending ${bestPending}, usage ${Math.round(usage * 100)}%`
          : `${label} T${best} distill: max pending ${bestPending} (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}), usage ${Math.round(usage * 100)}%`;
    }
  } else if (growthReady) {
    if (t1HarvestStall && t3Pen >= tierThresholds[3] && t3Pen > t2Pen) {
      const lastShown = state.nudge.lastShownByTier[3] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 3;
        stallEscalated = true;
        injectedReason = `T3 condense ready: ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= ${tierThresholds[3]}${config.nudge.tierGrowthTokens?.t3 === undefined ? " (1.5x)" : ""} and > T2 ${t2Pen}, usage ${Math.round(usage * 100)}%`;
      }
    }
    if (
      injectedTier === null &&
      t1HarvestStall &&
      t2Pen >= tierThresholds[2]
    ) {
      const lastShown = state.nudge.lastShownByTier[2] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 2;
        stallEscalated = true;
        injectedReason = `T2 distill ready: ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= ${tierThresholds[2]}${config.nudge.tierGrowthTokens?.t2 === undefined ? " (1.5x)" : ""}, usage ${Math.round(usage * 100)}%`;
      }
    }
    if (injectedTier === null && t1Eff >= tierThresholds[1]) {
      injectedTier = 1;
      injectedReason = `T1 effective ${t1Eff} >= ${tierThresholds[1]}, growth ${growthSinceReference}, usage ${Math.round(usage * 100)}%`;
    } else if (
      injectedTier === null &&
      config.tiers.enabled &&
      (t2CountReady || (t2Pen >= tierThresholds[2] && t2Pen > t1Eff))
    ) {
      const lastShown = state.nudge.lastShownByTier[2] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 2;
        injectedReason = t2CountReady
          ? `T2 distill ready: ${t2Count} tier-1 blocks >= tier2Trigger ${config.tiers.tier2Trigger} (${t2Pen} tokens), usage ${Math.round(usage * 100)}%`
          : `T2 distill ready: ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= ${tierThresholds[2]}${config.nudge.tierGrowthTokens?.t2 === undefined ? " (1.5x)" : ""} and > T1 effective ${t1Eff}, usage ${Math.round(usage * 100)}%`;
      }
    } else if (
      injectedTier === null &&
      config.tiers.enabled &&
      (t3CountReady ||
        (t3Pen >= tierThresholds[3] && t3Pen > t2Pen && t3Pen > t1Eff))
    ) {
      const lastShown = state.nudge.lastShownByTier[3] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 3;
        injectedReason = t3CountReady
          ? `T3 condense ready: ${t3Count} tier-2 blocks >= tier3Trigger ${config.tiers.tier3Trigger} (${t3Pen} tokens), usage ${Math.round(usage * 100)}%`
          : `T3 condense ready: ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= ${tierThresholds[3]}${config.nudge.tierGrowthTokens?.t3 === undefined ? " (1.5x)" : ""} and > T2 ${t2Pen} and > T1 effective ${t1Eff}, usage ${Math.round(usage * 100)}%`;
      }
    }
  }

  if (injectedTier === null && escalationBandActive) {
    const halfT1 = Math.round(tierThresholds[1] * 0.5);
    const t2ok = t2Pen >= halfT1;
    const t3ok = t3Pen >= halfT1;
    if (t2ok || t3ok) {
      const best: CompressionTier = t3ok && t3Pen >= t2Pen ? 3 : 2;
      injectedTier = best;
      escalationBand = true;
      injectedReason =
        best === 3
          ? `ESCALATION T3 condense: usage ${Math.round(usage * 100)}% in the escalation band (>= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%), ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= half of T1 threshold ${halfT1} (T1 effective ${t1Eff}, T2 ${t2Pen})`
          : `ESCALATION T2 distill: usage ${Math.round(usage * 100)}% in the escalation band (>= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%), ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= half of T1 threshold ${halfT1} (T1 effective ${t1Eff}, T3 ${t3Pen})`;
    }
  }

  const shouldInject = injectedTier !== null;
  if (shouldInject && firstSightMassReady) {
    injectedReason += " [first-sight mass]";
  }
  if (shouldInject && stallEscalated) {
    injectedReason += " [T1 harvest stall]";
  }
  if (shouldInject && escalationBand) {
    injectedReason += " [escalation band]";
  }

  let reason: string;
  if (injectedTier !== null) {
    reason = injectedReason;
  } else if (pressure && pressureDeferredNoSample) {
    const label = emergencyOverride ? "EMERGENCY" : "OVER-LIMIT";
    reason = `${label}: usage ${Math.round(usage * 100)}% but the meter reading is estimate-grade (no billing sample landed this cycle, max pending ${maxPending}) — pressure injection held (estimate round ${estimateHoldStreak} of ${maxEstimateHoldRounds}) until a usage-grade reading decides or the estimate-hold backstop elapses; hard-overflow backstop unaffected`;
  } else if (pressure) {
    const label = emergencyOverride ? "EMERGENCY" : "OVER-LIMIT";
    reason =
      bestPending === 0
        ? `${label}: usage ${Math.round(usage * 100)}% but no tier has effective compressible content (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}) — nudge suppressed to avoid offering ranges below minCompressRange`
        : `${label}: usage ${Math.round(usage * 100)}% but max pending ${bestPending} < min benefit ${minPressureBenefit} tokens (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}) — suppressed: rewriting below the benefit floor reclaims almost nothing while usage stays high; truncate.threshold remains the safety valve`;
  } else {
    const tiersList = [1, 2, 3] as const;
    const eligible = tiersList.filter((t) => config.tiers.enabled || t === 1);
    const countReady = (t: 1 | 2 | 3) =>
      t === 2
        ? t2Count >= config.tiers.tier2Trigger
        : t === 3
          ? t3Count >= config.tiers.tier3Trigger
          : false;
    const ready = eligible
      .filter((t) => (tiers[t]?.pending ?? 0) >= tierThresholds[t])
      .map((t) => `T${t} ${tiers[t]!.pending}`);
    const readyCount = eligible
      .filter(
        (t) => (tiers[t]?.pending ?? 0) < tierThresholds[t] && countReady(t),
      )
      .map((t) => `T${t} ${t === 2 ? t2Count : t3Count} blocks (count)`);
    const readyAll = [...ready, ...readyCount];
    const readyHint =
      readyAll.length > 0 ? `, ready: ${readyAll.join(", ")}` : "";
    const blocked = eligible
      .filter(
        (t) =>
          ((tiers[t]?.pending ?? 0) >= tierThresholds[t] || countReady(t)) &&
          (state.nudge.lastShownByTier[t] ?? 0) > 0 &&
          tokenCount - (state.nudge.lastShownByTier[t] ?? 0) < growthFloor,
      )
      .map((t) => `T${t} (cadence)`);
    const blockedHint =
      blocked.length > 0 ? `, blocked: ${blocked.join(", ")}` : "";
    const minTierThreshold = Math.min(
      tierThresholds[1],
      tierThresholds[2],
      tierThresholds[3],
    );
    const pendingShort = maxPending < minTierThreshold;
    const growthShort = growthSinceReference < growthFloor;
    const parts: string[] = [];
    if (pendingShort)
      parts.push(`max compressible ${maxPending} < threshold ${minTierThreshold}`);
    if (growthShort)
      parts.push(
        absorbedDebt > 0 && !repeatAbsorbs
          ? `growth ${growthSinceReference} + absorbed ${absorbedDebt} held (single abort, #5293) < floor ${growthFloor}`
          : payableDebt > 0
            ? `growth ${growthSinceReference} + absorbed ${absorbedDebt} across ${absorbCount} aborts < floor ${growthFloor}`
            : `growth ${growthSinceReference} < floor ${growthFloor}`,
      );
    if (escalationBandActive)
      parts.push(
        `in escalation band (usage >= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%) but T2 ${t2Pen} / T3 ${t3Pen} pending < half of T1 threshold ${Math.round(tierThresholds[1] * 0.5)} — no distill target to name`,
      );
    if (parts.length === 0)
      parts.push(
        `max compressible ${maxPending}, growth ${growthSinceReference}`,
      );
    reason = `${parts.join("; ")}${readyHint}${blockedHint}`;
  }

  const ctxBreakdown = computeContextBreakdown(
    input.messages,
    tokenCount,
    growthSinceReference,
    countTokens,
  );

  return {
    shouldInject,
    reason,
    compressibleRanges: rec?.recommendedRanges ?? [],
    protectedRanges: rec?.contextRanges.protected ?? [],
    activeBlockSpans: activeBlockSpans(state),
    tierTargetBlocks: injectedTier ? tiers[injectedTier]!.targetBlocks : [],
    contextUsage: usage,
    tier: injectedTier,
    breakdown: {
      usage,
      growth: growthSinceReference,
      growthReference,
      effectiveThreshold,
      nudgeGrowthTokens,
      growthFloor,
      hasPendingNudge: hasPendingNudge ? 1 : 0,
      overLimit: overLimit ? 1 : 0,
      emergencyOverride: emergencyOverride ? 1 : 0,
      pressureDeferredNoSample: pressureDeferredNoSample ? 1 : 0,
      escalationBand: escalationBand ? 1 : 0,
      estimateHoldStreak,
      minPressureBenefit,
      pendingT1: tiers[1]!.pending,
      pendingT2: tiers[2]!.pending,
      pendingT3: tiers[3]!.pending,
      maxPending,
    },
    contextBreakdown: ctxBreakdown,
  };
}

export function computeContextBreakdown(
  messages: CoreMessage[],
  total: number,
  growth: number,
  countTokens: (t: string) => number,
): ContextBreakdown {
  const count = countTokens ?? ((t: string) => Math.ceil(t.length / 4));
  let system = 0,
    tool = 0,
    summaries = 0,
    code = 0,
    text = 0;
  for (const msg of messages) {
    const tokens = countMessageTokens(msg, count);
    if (msg.text?.startsWith("[Compressed conversation section]")) {
      summaries += tokens;
    } else if (isToolMessage(msg)) {
      tool += tokens;
    } else if (msg.role === "system") {
      system += tokens;
    } else if (msg.text?.includes("```")) {
      code += tokens;
    } else {
      text += tokens;
    }
  }
  return { system, tool, summaries, code, text, total, growth };
}
