import type { Session } from "../session.js";

/**
 * Pure Preflight Admission & Abort-Livelock Guard (`src/server/preflight-admission.ts`).
 *
 * Single owner of the preflight gate decision, replacing scattered one-shot /
 * takeover booleans in `preflight-orchestrator.ts`.
 *
 * Design invariants (first principles):
 *  1. Prevent abort-livelock (2026-11-22 log-32 incident: repeated 300s aborts
 *     on the exact same unshrunk payload) via a time-bounded, progress-aware
 *     cooldown — NEVER by permanently bricking Codex proactive takeover or
 *     extreme backlog recovery for the rest of a session's lifetime after a
 *     single user cancel / client disconnect.
 *  2. Any successful preflight commit clears the abort guard immediately.
 *  3. Growth of >= 15% of the model window beyond the aborted payload's size
 *     proves a genuinely new turn (not an identical-payload retry) and re-arms
 *     proactive takeover cleanly.
 *  4. Non-Codex ordinary one-shot gate semantics remain intact for standard
 *     compression-managed sessions (`tests/preflight-one-shot-gate.test.ts`).
 */

interface PreflightAbortGuard {
    readonly streak: number;
    readonly lastAbortAt: number;
    readonly payloadTokens: number;
}

const ABORT_COOLDOWN_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const ABORT_GROWTH_REARM_RATIO = 0.15;

export function readPreflightAbortGuard(session: Session): PreflightAbortGuard | undefined {
    const raw = session.metadata["preflightAbortGuard"];
    if (!raw || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    const streak = typeof rec["streak"] === "number" && Number.isFinite(rec["streak"]) && rec["streak"] > 0 ? Math.floor(rec["streak"]) : 0;
    const lastAbortAt = typeof rec["lastAbortAt"] === "number" && Number.isFinite(rec["lastAbortAt"]) ? rec["lastAbortAt"] : 0;
    const payloadTokens = typeof rec["payloadTokens"] === "number" && Number.isFinite(rec["payloadTokens"]) ? rec["payloadTokens"] : 0;
    if (streak <= 0 || lastAbortAt <= 0) return undefined;
    return { streak, lastAbortAt, payloadTokens };
}

export function recordPreflightAbort(session: Session, payloadTokens: number, now = Date.now()): PreflightAbortGuard {
    const prev = readPreflightAbortGuard(session);
    const guard: PreflightAbortGuard = {
        streak: (prev?.streak ?? 0) + 1,
        lastAbortAt: now,
        payloadTokens: Math.max(0, Math.round(payloadTokens)),
    };
    session.metadata["preflightAbortGuard"] = guard;
    session.stats.preflightRuns = (session.stats.preflightRuns ?? 0) + 1;
    return guard;
}

export function clearPreflightAbortGuard(session: Session, clearLegacyRuns = false): void {
    delete session.metadata["preflightAbortGuard"];
    if (clearLegacyRuns && session.stats.preflightRuns !== undefined) {
        delete session.stats.preflightRuns;
    }
}

interface PreflightAdmissionInput {
    readonly limit: number;
    readonly tokenCount: number;
    readonly textChannel: number;
    readonly resolvedNativeWindow?: number;
    readonly epochReplaced: boolean;
    readonly compressionCount: number;
    readonly legacyPreflightRuns: number;
    readonly abortGuard?: PreflightAbortGuard;
    readonly isOverflowRefold: boolean;
    readonly compactionTakeover: boolean;
    readonly codexProactiveEligible: boolean;
    readonly now?: number;
}

interface PreflightAdmissionDecision {
    readonly allow: boolean;
    readonly bypassReason?: string;
    readonly blockReason?: "compression-managed" | "prior-abort" | "abort-cooldown";
    readonly retryAfterMs?: number;
}

function abortCooldownRemainingMs(
    guard: PreflightAbortGuard | undefined,
    tokenCount: number,
    limit: number,
    now: number,
): number {
    if (!guard || guard.streak <= 0) return 0;
    const idx = Math.min(guard.streak - 1, ABORT_COOLDOWN_MS.length - 1);
    const cooldownMs = ABORT_COOLDOWN_MS[idx]!;
    const elapsed = Math.max(0, now - guard.lastAbortAt);
    if (elapsed >= cooldownMs) return 0;
    // Material new growth proves this is a fresh heavier turn, not an identical
    // retry of the aborted payload.
    const growthRearmDelta = Math.max(10_000, Math.round(limit * ABORT_GROWTH_REARM_RATIO));
    if (tokenCount >= guard.payloadTokens + growthRearmDelta) return 0;
    return cooldownMs - elapsed;
}

export function evaluatePreflightAdmission(input: PreflightAdmissionInput): PreflightAdmissionDecision {
    const now = input.now ?? Date.now();
    const compressionCommitted = !input.epochReplaced && input.compressionCount > 0;
    const legacySpent = input.legacyPreflightRuns > 0;
    const priorSpent = compressionCommitted || legacySpent || (input.abortGuard?.streak ?? 0) > 0;

    // P0: explicit recovery / native compaction takeover always runs.
    if (input.compactionTakeover) {
        return {
            allow: true,
            ...(priorSpent ? { bypassReason: "Codex compaction takeover fold" } : {}),
        };
    }
    if (input.isOverflowRefold) {
        return {
            allow: true,
            ...(priorSpent ? { bypassReason: "#1195 overflow refold" } : {}),
        };
    }

    const cooldownRemaining = abortCooldownRemainingMs(input.abortGuard, input.tokenCount, input.limit, now);

    // P1: Codex proactive takeover (#321) stays armed across turns so bili
    // folds into reversible SQLite blocks before Codex triggers irreversible
    // native auto-compact — bounded ONLY by the progress-aware abort cooldown
    // (never permanently bricked by a single client disconnect).
    if (input.codexProactiveEligible) {
        if (cooldownRemaining > 0) {
            return {
                allow: false,
                blockReason: "abort-cooldown",
                retryAfterMs: cooldownRemaining,
            };
        }
        return {
            allow: true,
            ...(priorSpent ? { bypassReason: "Codex proactive takeover (preventing native auto-compact)" } : {}),
        };
    }

    // P2: Extreme unfolded text backlog catch-up for non-Codex hosts (#1921):
    // fires only on real full-size model windows (>= 64K) when unfolded core
    // text exceeds BOTH 2x the configured window AND 1.05x the known native
    // window (preserving standard one-shot gate tests on small windows).
    const extremeUnfoldedTextBacklog =
        compressionCommitted &&
        input.limit >= 64_000 &&
        input.resolvedNativeWindow !== undefined &&
        input.resolvedNativeWindow >= 64_000 &&
        input.textChannel >= Math.max(input.limit * 2, input.resolvedNativeWindow * 1.05);
    if (extremeUnfoldedTextBacklog) {
        if (cooldownRemaining > 0) {
            return {
                allow: false,
                blockReason: "abort-cooldown",
                retryAfterMs: cooldownRemaining,
            };
        }
        // Preserve legacy static preflightRuns block when no structured abort
        // guard is present (e.g. legacy persisted state or test seeding).
        if (!legacySpent || input.abortGuard !== undefined) {
            return {
                allow: true,
                bypassReason: `extreme unfolded backlog (~${Math.round(input.textChannel)} text tok)`,
            };
        }
    }

    // P3: Standard non-Codex one-shot gate (prevents repeated multi-minute
    // proxy self-summaries when the model's compress tool owns steady growth).
    if (compressionCommitted) {
        return { allow: false, blockReason: "compression-managed" };
    }
    if (cooldownRemaining > 0) {
        return {
            allow: false,
            blockReason: "abort-cooldown",
            retryAfterMs: cooldownRemaining,
        };
    }
    if (legacySpent) {
        return { allow: false, blockReason: "prior-abort" };
    }
    return { allow: true };
}
