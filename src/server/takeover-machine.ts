/**
 * Pure Compaction & Takeover State Machine (`src/server/takeover-machine.ts`).
 *
 * Consolidates the scattered takeover latches (`selfHeal`, `emergencyNudgeGate`,
 * `compressFailStreak`, `nudgeDecide*`, and in-memory WeakMap streaks) into one
 * explicit `TakeoverEpoch` + pure priority-lattice transition & gate engine.
 *
 * Priority Lattice (highest -> lowest):
 *   P0 Rebase / CompactionBoundary — atomically increments generation and
 *      wipes ALL pre-compaction latches so billion-context always takes over
 *      cleanly after native compaction.
 *   P1 Critical Override — imminent token overflow (>=95%, kernel
 *      `emergencyOverride === 1`) OR massive compressible inline media
 *      (>= 64 MiB) punches through `suppress-nudge` (never silently blinded).
 *   P2 Plugin Zombie — dead plugin lane (no header & no declared bili tools
 *      for `selfHealWindow` pressured rounds) degrades to proxy mode.
 *   P3 AutoFold — active growth-folding auto-fold suppresses ordinary nudges.
 *   P4 Pressure / Growth / Media-Byte Ramp — kernel `shouldInject`, host
 *      emergency escalation (>=70%), or compressible inline media (>= 32 MiB).
 *
 * Invariants:
 *   - D1 `idleStreak` increments ONLY on `nudgeDelivered === true` (never on
 *     backoff-`"gated"`, `"vetoed"`, or `"skipped"` rounds).
 *   - D2 `zombieStreak` observes both `nudgeDelivered` and `nudgeGated` rounds
 *     so a dead plugin lane pinned under backoff still degrades promptly.
 *   - Zero I/O, zero `Date.now()` calls inside transitions: deterministic and
 *     exhaustively property-testable.
 */

export const MEDIA_BYTE_RAMP_BYTES = 32 * 1024 * 1024;
export const MEDIA_BYTE_CRITICAL_BYTES = 64 * 1024 * 1024;

export interface NudgeGateInputs {
    /** opts.compress.injectNudge — the config-level master switch. */
    readonly injectNudge: boolean;
    /** !!turn.nudge — the kernel produced a nudge plan this turn. */
    readonly hasNudgePlan: boolean;
    /** laneDecisions.compressSurfaceOn. */
    readonly compressSurfaceOn: boolean;
    /** responses: hasCompactionTrigger(parsed.input); others: false. */
    readonly compactionTrigger: boolean;
    /** !nudgeSuppressed(session) || decideFallbackOverride — the decide
     * ladder's fallback is the ONE exception that punches through the
     * suppression latch (#3004 dead-lock guard). */
    readonly suppressionBypassed: boolean;
    /** compressBreakerArmed(session). */
    readonly breakerArmed: boolean;
    /** #8193/#8205: one-shot rescue permission — an armed breaker may still
     * inject ONE nudge when the nudge channel has something to say. */
    readonly breakerRescue?: boolean;
    /** autoFoldEngaged(loopConfig, session). */
    readonly autoFoldEngaged: boolean;
    /** growthFoldingArmed(loopConfig, healthWindow?) — precomputed with the
     * lane's health window. */
    readonly growthFoldingArmed: boolean;
    /** turn.nudge.shouldInject || emergencyNudge(turn.nudge, …). */
    readonly modelWantsIt: boolean;
}

export function nudgeOn(i: NudgeGateInputs): boolean {
    return i.injectNudge && i.hasNudgePlan && i.compressSurfaceOn && !i.compactionTrigger
        && i.suppressionBypassed && (!i.breakerArmed || i.breakerRescue === true)
        && !(i.autoFoldEngaged && i.growthFoldingArmed)
        && i.modelWantsIt;
}

interface TakeoverSelfHealState {
    readonly detected: "plugin-lane-gone" | "nudge-idle";
    readonly action: "degrade-to-proxy" | "suppress-nudge";
    readonly since: number;
}

export interface TakeoverEpoch {
    readonly generation: number;
    readonly startedAt: number;
    readonly lastReductionKey?: string;
    readonly idleStreak: number;
    readonly zombieStreak: number;
    readonly selfHeal?: TakeoverSelfHealState;
}

export interface TakeoverPolicy {
    readonly selfHealWindow: number;
    readonly suppressCapMs: number;
    readonly mediaByteRampBytes: number;
    readonly mediaByteCriticalBytes: number;
}

export const DEFAULT_TAKEOVER_POLICY: TakeoverPolicy = {
    selfHealWindow: 5,
    suppressCapMs: 10 * 60 * 1000,
    mediaByteRampBytes: MEDIA_BYTE_RAMP_BYTES,
    mediaByteCriticalBytes: MEDIA_BYTE_CRITICAL_BYTES,
};

type TakeoverEvent =
    | {
          readonly type: "Rebase";
          readonly now: number;
          readonly reason: string;
      }
    | {
          readonly type: "PluginHeaderSeen";
          readonly now: number;
      }
    | {
          readonly type: "RoundEvaluated";
          readonly now: number;
          readonly reductionKey: string;
          readonly biliToolUses: number;
          readonly pluginBound: boolean;
          readonly pluginHeaderPresent: boolean;
          readonly biliToolsDeclared: boolean;
          /** True ONLY when a nudge was actually injected into this round's wire body. */
          readonly nudgeDelivered: boolean;
          /** True when over-limit pressure was admitted by standing gates but held by backoff. */
          readonly nudgeGated: boolean;
          readonly degradeAvailable: boolean;
      };

type TakeoverTransition =
    | "none"
    | "rebased"
    | "plugin-restored"
    | "suppress-expired"
    | "suppress-lifted-evidence"
    | "armed-degrade-to-proxy"
    | "armed-suppress-zombie"
    | "armed-suppress-idle";

interface StepTakeoverResult {
    readonly epoch: TakeoverEpoch;
    readonly transition: TakeoverTransition;
    /** Previous selfHeal.since when transition === "suppress-expired" (for log formatting). */
    readonly expiredAfterMs?: number;
    /** Streak count at arming time (for log formatting). */
    readonly armedStreak?: number;
}

export function createTakeoverEpoch(now = Date.now(), generation = 0): TakeoverEpoch {
    return {
        generation,
        startedAt: now,
        idleStreak: 0,
        zombieStreak: 0,
    };
}

/** Pure, deterministic state transition for compaction takeover & self-heal. */
export function stepTakeover(
    epoch: TakeoverEpoch,
    event: TakeoverEvent,
    policy: TakeoverPolicy = DEFAULT_TAKEOVER_POLICY,
): StepTakeoverResult {
    // P0: Rebase atomically advances generation and clears ALL latches & streaks.
    if (event.type === "Rebase") {
        return {
            epoch: {
                generation: epoch.generation + 1,
                startedAt: event.now,
                idleStreak: 0,
                zombieStreak: 0,
            },
            transition: "rebased",
        };
    }

    if (event.type === "PluginHeaderSeen") {
        if (epoch.selfHeal?.action === "degrade-to-proxy") {
            return {
                epoch: {
                    generation: epoch.generation,
                    startedAt: epoch.startedAt,
                    ...(epoch.lastReductionKey !== undefined ? { lastReductionKey: epoch.lastReductionKey } : {}),
                    idleStreak: 0,
                    zombieStreak: 0,
                },
                transition: "plugin-restored",
            };
        }
        return { epoch, transition: "none" };
    }

    // RoundEvaluated
    const reduction = epoch.lastReductionKey !== undefined && event.reductionKey !== epoch.lastReductionKey;
    let selfHeal: TakeoverSelfHealState | undefined = epoch.selfHeal;
    let idleStreak = epoch.idleStreak;
    let zombieStreak = epoch.zombieStreak;
    let transition: TakeoverTransition = "none";
    let expiredAfterMs: number | undefined;

    // 1. Time cap BEFORE evidence recovery (#3004): prevents permanent circular-wait silence.
    if (selfHeal !== undefined && selfHeal.action === "suppress-nudge" && event.now - selfHeal.since >= policy.suppressCapMs) {
        expiredAfterMs = event.now - selfHeal.since;
        selfHeal = undefined;
        idleStreak = 0;
        zombieStreak = 0;
        transition = "suppress-expired";
    }

    // 2. Evidence-based recovery.
    if (selfHeal !== undefined) {
        if (selfHeal.action === "degrade-to-proxy" && event.pluginHeaderPresent) {
            selfHeal = undefined;
            idleStreak = 0;
            zombieStreak = 0;
            transition = "plugin-restored";
        } else if (selfHeal.action === "suppress-nudge" && (reduction || event.biliToolUses > 0)) {
            selfHeal = undefined;
            idleStreak = 0;
            zombieStreak = 0;
            transition = "suppress-lifted-evidence";
        }
    }

    // 3. Streak accounting:
    //    - Evidence resets idleStreak immediately on any round (#4578).
    //    - D1 idleStreak increments ONLY on `nudgeDelivered` (actual wire injection),
    //      NEVER on backoff-held `"gated"` rounds so backoff cannot starve D1 into
    //      suppressing nudges the model never received!
    //    - D2 zombieStreak observes both delivered and gated pressure rounds so a
    //      dead plugin lane still degrades promptly.
    const pressureObserved = event.nudgeDelivered || event.nudgeGated;
    const zombieSignal = event.pluginBound && !event.pluginHeaderPresent && !event.biliToolsDeclared;
    if (reduction || event.biliToolUses > 0) {
        idleStreak = 0;
        if (pressureObserved) zombieStreak = 0;
    } else {
        if (event.nudgeDelivered) {
            idleStreak += 1;
        }
        if (pressureObserved) {
            zombieStreak = zombieSignal ? zombieStreak + 1 : 0;
        }
    }

    // 4. Arm remedies only when no remedy is currently active.
    if (selfHeal === undefined) {
        if (event.pluginBound && zombieStreak >= policy.selfHealWindow) {
            const armedStreak = zombieStreak;
            const action = event.degradeAvailable ? "degrade-to-proxy" : "suppress-nudge";
            selfHeal = { detected: "plugin-lane-gone", action, since: event.now };
            idleStreak = 0;
            zombieStreak = 0;
            return {
                epoch: {
                    generation: epoch.generation,
                    startedAt: epoch.startedAt,
                    lastReductionKey: event.reductionKey,
                    idleStreak,
                    zombieStreak,
                    selfHeal,
                },
                transition: event.degradeAvailable ? "armed-degrade-to-proxy" : "armed-suppress-zombie",
                armedStreak,
            };
        }
        if (idleStreak >= policy.selfHealWindow) {
            const armedStreak = idleStreak;
            selfHeal = { detected: "nudge-idle", action: "suppress-nudge", since: event.now };
            idleStreak = 0;
            zombieStreak = 0;
            return {
                epoch: {
                    generation: epoch.generation,
                    startedAt: epoch.startedAt,
                    lastReductionKey: event.reductionKey,
                    idleStreak,
                    zombieStreak,
                    selfHeal,
                },
                transition: "armed-suppress-idle",
                armedStreak,
            };
        }
    }

    return {
        epoch: {
            generation: epoch.generation,
            startedAt: epoch.startedAt,
            lastReductionKey: event.reductionKey,
            idleStreak,
            zombieStreak,
            ...(selfHeal !== undefined ? { selfHeal } : {}),
        },
        transition,
        ...(expiredAfterMs !== undefined ? { expiredAfterMs } : {}),
    };
}

interface TakeoverGateInput {
    readonly injectNudge: boolean;
    readonly hasNudgePlan: boolean;
    readonly compressSurfaceOn: boolean;
    readonly compactionTrigger: boolean;
    readonly nudgeHeldAfterReject: boolean;
    readonly nudgeSuppressed: boolean;
    readonly decideFallbackOverride: boolean;
    /** P1 Critical token override (kernel breakdown.emergencyOverride === 1, >=95%). */
    readonly tokenCriticalOverride: boolean;
    /** Total decoded bytes of compressible inline media inside recommended ranges. */
    readonly compressibleInlineMediaBytes: number;
    /** True when at least one compressible range meets minCompressRange. */
    readonly hasViableRange: boolean;
    readonly breakerArmed: boolean;
    readonly breakerRescue: boolean;
    readonly autoFoldActive: boolean;
    readonly kernelWantsIt: boolean;
    readonly hostEmergencyArmed: boolean;
    readonly policy?: TakeoverPolicy;
}

interface TakeoverGateVerdict {
    readonly willInjectNudge: boolean;
    /** True when P1 critical override (token >=95% OR compressible inline media >=64 MiB) is active. */
    readonly criticalOverride: boolean;
    /** True when compressible inline media >=32 MiB triggers byte-pressure ramp. */
    readonly mediaBytePressureActive: boolean;
    /** Standing gates admitted the round (ignoring backoff/modelWantsIt). */
    readonly standingEligible: boolean;
}

/** Pure priority-lattice gate answering whether THIS turn should inject a nudge. */
export function evaluateTakeoverGate(input: TakeoverGateInput): TakeoverGateVerdict {
    const policy = input.policy ?? DEFAULT_TAKEOVER_POLICY;
    const mediaBytePressureActive =
        input.hasViableRange && input.compressibleInlineMediaBytes >= policy.mediaByteRampBytes;
    const mediaCriticalOverride =
        input.hasViableRange && input.compressibleInlineMediaBytes >= policy.mediaByteCriticalBytes;
    const criticalOverride = input.tokenCriticalOverride || mediaCriticalOverride;

    const suppressionBypassed =
        !input.nudgeSuppressed || input.decideFallbackOverride || criticalOverride;
    const standingEligible =
        input.injectNudge &&
        input.hasNudgePlan &&
        input.compressSurfaceOn &&
        !input.compactionTrigger &&
        suppressionBypassed &&
        !input.breakerArmed &&
        !input.autoFoldActive;

    const modelWantsIt =
        input.kernelWantsIt || input.hostEmergencyArmed || mediaBytePressureActive || mediaCriticalOverride;

    const willInjectNudge =
        !input.nudgeHeldAfterReject &&
        nudgeOn({
            injectNudge: input.injectNudge,
            hasNudgePlan: input.hasNudgePlan,
            compressSurfaceOn: input.compressSurfaceOn,
            compactionTrigger: input.compactionTrigger,
            suppressionBypassed,
            breakerArmed: input.breakerArmed,
            breakerRescue: input.breakerRescue,
            autoFoldEngaged: input.autoFoldActive,
            growthFoldingArmed: input.autoFoldActive,
            modelWantsIt,
        });

    return {
        willInjectNudge,
        criticalOverride,
        mediaBytePressureActive,
        standingEligible,
    };
}
