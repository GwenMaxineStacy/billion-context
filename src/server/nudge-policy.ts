/**
 * Unified Nudge Policy Seam (`src/server/nudge-policy.ts`).
 *
 * Single decision point consumed by ALL FOUR protocol prepare lanes
 * (`prepare-responses`, `prepare-openai`, `prepare-anthropic`,
 * `prepare-google`) so no protocol can drift on:
 *  - P1 critical override (`emergencyOverride === 1` >=95% OR compressible
 *    inline media >= 64 MiB) punching through `suppress-nudge`
 *  - Media byte-pressure ramp (`compressibleInlineMediaBytes >= 32 MiB`)
 *  - 0-block Codex early takeover pressure cap (<= 0.65)
 *  - Decide-ladder fallback override (#3004)
 *  - Emergency backoff arming (#3461) & one-shot breaker rescue (#8193/#8205)
 */

import {
    estimateMessageMediaMass,
    refToIndex,
    type CompressibleRange,
    type Config,
    type CoreMessage,
    type NudgeDecision,
} from "acp-kernel";
import type { Session } from "../session.js";
import { ladderMode, type DecideConfig } from "../nudge-decide.js";
import { nudgeSuppressed } from "../session-self-heal.js";
import { breakerRescueGrant, compressBreakerArmed } from "../stream.js";
import { autoFoldEngaged, autoFoldFloor, growthFoldingArmed } from "../external-summary-surface.js";
import { emergencyNudgeForConfig, isEmergencyNudgeEligible } from "./budget.js";
import {
    DEFAULT_TAKEOVER_POLICY,
    evaluateTakeoverGate,
    type TakeoverPolicy,
} from "./takeover-machine.js";

/** Pressure cap applied to 0-block Codex sessions so a brand-new conversation
 *  starts folding BEFORE Codex's native auto-compact steals the turn. */
const CODEX_ZERO_BLOCK_MAX_LIMIT_PCT = 0.65;

/** Compute the effective loop config for initial takeover on 0-block Codex
 *  sessions without mutating the caller's config object. Once at least one
 *  active compression block exists (or on non-Codex lanes), returns `config`
 *  unchanged. */
export function resolveInitialTakeoverConfig(
    session: Session,
    config: Config,
    opts: { codexLane: boolean },
): Config {
    if (!opts.codexLane) return config;
    const hasActiveBlock = session.state.blocks.some((b) => b.active);
    if (hasActiveBlock) return config;
    const cappedPct = Math.min(config.nudge.maxContextLimitPct, CODEX_ZERO_BLOCK_MAX_LIMIT_PCT);
    if (cappedPct === config.nudge.maxContextLimitPct) return config;
    return {
        ...config,
        nudge: {
            ...config.nudge,
            maxContextLimitPct: cappedPct,
        },
    };
}

/** Measure total decoded inline-media bytes carried by messages inside the
 *  advertised `compressibleRanges`. Resolves `startRef`/`endRef` to actual
 *  message array positions so non-monotonic refs after `#1001` history
 *  rewrites never misclassify live recent-zone images as compressible. */
function measureCompressibleInlineMediaBytes(
    messages: readonly CoreMessage[],
    ranges: readonly CompressibleRange[] | undefined,
    byRaw: Readonly<Record<string, string>> | undefined,
): number {
    if (!ranges || ranges.length === 0 || !byRaw || messages.length === 0) return 0;
    const refToPos = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
        const ref = byRaw[messages[i]!.id];
        if (ref && ref !== "BLOCKED" && !refToPos.has(ref)) refToPos.set(ref, i);
    }
    const posSpans: Array<{ lo: number; hi: number }> = [];
    const refSpans: Array<{ lo: number; hi: number }> = [];
    for (const r of ranges) {
        const s = refToPos.get(r.startRef);
        const e = refToPos.get(r.endRef);
        if (s !== undefined && e !== undefined) {
            posSpans.push({ lo: Math.min(s, e), hi: Math.max(s, e) });
        } else {
            const rs = refToIndex(r.startRef);
            const re = refToIndex(r.endRef);
            if (rs !== null && re !== null) {
                refSpans.push({ lo: Math.min(rs, re), hi: Math.max(rs, re) });
            }
        }
    }
    if (posSpans.length === 0 && refSpans.length === 0) return 0;
    let totalBytes = 0;
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]!;
        const ref = byRaw[msg.id];
        if (!ref || ref === "BLOCKED") continue;
        let inside = false;
        for (const sp of posSpans) {
            if (i >= sp.lo && i <= sp.hi) {
                inside = true;
                break;
            }
        }
        if (!inside && refSpans.length > 0) {
            const idx = refToIndex(ref);
            if (idx !== null) {
                for (const sp of refSpans) {
                    if (idx >= sp.lo && idx <= sp.hi) {
                        inside = true;
                        break;
                    }
                }
            }
        }
        if (!inside) continue;
        totalBytes += estimateMessageMediaMass(msg).inlineBytes;
    }
    return totalBytes;
}

interface EvaluateNudgePolicyInput {
    readonly session: Session;
    readonly nudge: NudgeDecision | undefined;
    readonly loopConfig: Config;
    readonly tokenCount: number;
    readonly injectNudge: boolean;
    readonly compressSurfaceOn: boolean;
    readonly compactionTrigger: boolean;
    readonly nudgeHeldAfterReject: boolean;
    readonly decide: DecideConfig | undefined;
    /** Responses Codex-intercept health window (undefined on non-Codex lanes). */
    readonly healthWindow?: number;
    /** Messages backing the current turn (used to measure compressible inline media bytes). */
    readonly messages?: readonly CoreMessage[];
    readonly policy?: TakeoverPolicy;
}

interface NudgePolicyDecision {
    readonly decideTier1Arm: boolean;
    readonly decideFallbackOverride: boolean;
    readonly emergencyOverrideActive: boolean;
    readonly mediaCriticalOverride: boolean;
    readonly mediaBytePressureActive: boolean;
    readonly compressibleInlineMediaBytes: number;
    readonly nudgeEligible: boolean;
    readonly emergencyPressureHeld: boolean;
    readonly modelWantsIt: boolean;
    readonly willInjectNudge: boolean;
    /** True when the emergency backoff gate should be stamped ONCE delivery is
     *  actually confirmed (`resolveTurnNudge === "injected"`), preventing vetoed
     *  or skipped turns from burning the 10-minute / 50K-token backoff window. */
    readonly stampEmergencyGate: boolean;
}

/** Single unified nudge-policy evaluation for all four protocol prepare lanes. */
export function evaluateNudgePolicy(input: EvaluateNudgePolicyInput): NudgePolicyDecision {
    const {
        session,
        nudge,
        loopConfig,
        tokenCount,
        injectNudge,
        compressSurfaceOn,
        compactionTrigger,
        nudgeHeldAfterReject,
        decide,
        healthWindow,
        messages,
    } = input;
    const policy = input.policy ?? DEFAULT_TAKEOVER_POLICY;

    const minRange = loopConfig.compress.minCompressRange;
    const hasViableRange = Boolean(
        nudge &&
        nudge.compressibleRanges.some((r) => minRange <= 0 || (r.chars ?? r.tokens * 4) >= minRange),
    );
    const compressibleInlineMediaBytes =
        nudge && messages
            ? measureCompressibleInlineMediaBytes(messages, nudge.compressibleRanges, session.state.messageRefs.byRaw)
            : 0;

    const tokenCriticalOverride = nudge?.breakdown.emergencyOverride === 1;
    const mediaCriticalOverride = hasViableRange && compressibleInlineMediaBytes >= policy.mediaByteCriticalBytes;
    const emergencyOverrideActive = tokenCriticalOverride || mediaCriticalOverride;
    const mediaBytePressureActive = hasViableRange && compressibleInlineMediaBytes >= policy.mediaByteRampBytes;

    const decideTier1Arm =
        decide !== undefined &&
        !!nudge &&
        nudge.tier === 1 &&
        !emergencyOverrideActive;
    const decideFallbackOverride = decideTier1Arm && ladderMode(session.metadata) === "fallback";

    const suppressed = nudgeSuppressed(session);
    const breakerArmed = compressBreakerArmed(session);
    const autoFoldActive =
        autoFoldEngaged(loopConfig, session) &&
        growthFoldingArmed(loopConfig, healthWindow, autoFoldFloor(session));

    // Pure eligibility check before delivery-gate evaluation: never mutate
    // session.metadata.emergencyNudgeGate on rounds blocked by
    // nudgeHeldAfterReject, compressSurfaceOn=false, compactionTrigger, etc.
    const nudgeEmergency =
        nudge === undefined || nudge.shouldInject
            ? false
            : isEmergencyNudgeEligible(
                  session,
                  nudge,
                  loopConfig.compress.minCompressRange,
                  tokenCount,
                  loopConfig.nudge.growthFloor,
                  loopConfig.nudge.maxContextLimitPct,
              );

    // Media-byte ramp (>=32 MiB) or critical (>=64 MiB) also constitutes host pressure!
    const modelWantsIt =
        nudge !== undefined &&
        (nudge.shouldInject || nudgeEmergency || mediaBytePressureActive || mediaCriticalOverride);

    const breakerRescue = breakerRescueGrant(session, modelWantsIt);

    // Single pure priority-lattice gate evaluation (no redundant nudgeOn double pass).
    const gate = evaluateTakeoverGate({
        injectNudge,
        hasNudgePlan: !!nudge,
        compressSurfaceOn,
        compactionTrigger,
        nudgeHeldAfterReject,
        nudgeSuppressed: suppressed,
        decideFallbackOverride,
        tokenCriticalOverride,
        compressibleInlineMediaBytes,
        hasViableRange,
        breakerArmed,
        breakerRescue,
        autoFoldActive,
        kernelWantsIt: nudge?.shouldInject === true,
        hostEmergencyArmed: nudgeEmergency,
        policy,
    });

    const willInjectNudge = gate.willInjectNudge;
    const stampEmergencyGate = willInjectNudge && nudgeEmergency;

    const nudgeEligible = gate.standingEligible;
    const emergencyPressureHeld =
        nudgeEligible &&
        !!nudge &&
        !nudge.shouldInject &&
        !willInjectNudge &&
        (emergencyNudgeForConfig(nudge, loopConfig) || mediaBytePressureActive);

    return {
        decideTier1Arm,
        decideFallbackOverride,
        emergencyOverrideActive,
        mediaCriticalOverride,
        mediaBytePressureActive,
        compressibleInlineMediaBytes,
        nudgeEligible,
        emergencyPressureHeld,
        modelWantsIt,
        willInjectNudge,
        stampEmergencyGate,
    };
}
