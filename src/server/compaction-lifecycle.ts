/**
 * Unified Compaction Lifecycle Seam (`src/server/compaction-lifecycle.ts`).
 *
 * Single owner across ALL FOUR wire protocols (`responses`, `openai`,
 * `anthropic`, `google`) for:
 *  1. Classifying compaction requests (Codex trigger-form, Codex prompt-form,
 *     Responses `/responses/compact` endpoint).
 *  2. Reconciling pending native-compaction boundaries at turn entry so no
 *     protocol lane can silently drop a scheduled rebase.
 *  3. Declarative compaction reset (`resetSessionForCompaction`) that advances
 *     `session.metadata.epoch` atomically and clears ALL pre-compaction
 *     latches (including `compressFailStreak`, `compressLoopStreak`,
 *     `selfHeal`, `emergencyNudgeGate`, `nudgeDecide*`,
 *     `foldEpochConfirmPending`) while preserving `session.metadata.egressAuthority`
 *     (KDD#25) and the ref high-water mark (#2592/F5).
 *  4. Reconciling unannounced history rewrites + compaction archives post-turn
 *     uniformly across all four lanes (including `prepare-responses`).
 */

import type http from "node:http";
import type { CoreMessage } from "acp-kernel";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import {
    hasCompactionPrompt,
    hasCompactionTrigger,
    isCodexHost,
} from "../codex-compact.js";
import { dshNativeCompactionWitness, recordConflict } from "../conflict-watch.js";
import { carriesDshLocalCompactionSummary, DSH_LOCAL_COMPACTION_MIN_MISSING } from "./dsh-compaction-guard.js";
import { carriesBiliSnapshotCheckpoint } from "./dsh-authored-compaction.js";
import {
    applyCompactionArchive,
    coveredRealHistoryIds,
    detectUnannouncedHistoryRewrite,
    foldCoverage,
    markCompactionBoundary,
    markDirty,
    markNativeCompactionBoundary,
    reconcileNativeCompactionBoundary,
    resetSessionCompression,
    type Session,
} from "../session.js";

type CompactionRequestKind =
    | "none"
    | "codex-trigger"
    | "codex-prompt"
    | "responses-compact-endpoint";

/** Classify whether an inbound request is a client-initiated compaction turn. */
export function classifyCompactionRequest(
    protocol: string | null,
    parsed: unknown,
    headers: http.IncomingHttpHeaders,
    responsesCompactEndpoint = false,
): CompactionRequestKind {
    if (protocol !== "responses") return "none";
    if (responsesCompactEndpoint) return "responses-compact-endpoint";
    if (!isCodexHost(headers)) return "none";
    if (!parsed || typeof parsed !== "object") return "none";
    const input = (parsed as ResponsesRequestBody).input;
    if (hasCompactionTrigger(input)) return "codex-trigger";
    if (hasCompactionPrompt(input)) return "codex-prompt";
    return "none";
}

/** Declarative compaction reset: resets kernel/session compression state,
 *  atomically advances `session.metadata.epoch`, and clears EVERY legacy flat
 *  suppression latch (`compressFailStreak`, `compressLoopStreak`, `selfHeal`,
 *  `emergencyNudgeGate`, `foldEpochConfirmPending`, decide-ladder streak).
 *  Preserves `session.metadata.egressAuthority` (KDD#25). */
export function resetSessionForCompaction(
    session: Session,
    opts?: { reason?: string; clearForgedSummaries?: boolean },
): void {
    const preservedEgressAuthority = session.metadata["egressAuthority"];
    // resetSessionCompression resets kernel state, atomically advances
    // session.metadata.epoch by +1 (P0 Rebase), clears selfHeal, breaker
    // (compressFailStreak + compressLoopStreak), emergencyNudgeGate, and
    // decide-ladder streak.
    resetSessionCompression(session);
    if (opts?.clearForgedSummaries) {
        delete session.metadata["codexForgedSummaries"];
    }
    if (preservedEgressAuthority !== undefined) {
        session.metadata["egressAuthority"] = preservedEgressAuthority;
    }
    markDirty(session);
}

/** Pre-turn compaction boundary reconciliation shared by ALL FOUR prepare
 *  lanes. Consumes any pending `nativeCompactionBoundary` scheduled by an
 *  upstream compaction response (`resetAfterSuccess: true`). */
export function reconcilePreTurnCompaction(
    session: Session,
    protocol: "responses" | "openai" | "anthropic" | "google",
    log: (level: string, msg: string) => void,
): boolean {
    if (!reconcileNativeCompactionBoundary(session)) return false;
    log("info", `[${session.id}] reconciled ACP state after native ${protocol} compact boundary`);
    return true;
}

/** Guard against non-conversational 0-message requests (e.g. `generate: false`
 *  prefix-cache prewarms carrying only `developer`/`system`/`additional_tools`
 *  items, or empty `input: []` / `messages: []` probes) wiping active
 *  compression blocks (`syncBlocks` deactivating every block when `messages`
 *  is empty) or clobbering `session.lastMessages` with `[]`. */
export function shouldPreserveStateOnEmptyTurn(
    renderMsgs: readonly CoreMessage[],
    originalMsgs: readonly CoreMessage[],
    session: Session,
    alreadyRebased: boolean,
): boolean {
    if (renderMsgs.length > 0 || originalMsgs.length > 0 || alreadyRebased) return false;
    if (session.state.blocks.some((b) => b.active)) return true;
    return Array.isArray(session.lastMessages) && session.lastMessages.length > 0;
}

// The coverage test, the novelty test and the author must refer to the
// same input. A quoted tag on a retained message proves nothing about
// the new checkpoint that displaced the missing part of the fold.
export function reconcileDshCheckpoint(
    session: Session,
    incoming: readonly CoreMessage[],
    knownBefore: ReadonlySet<string>,
    log: (level: string, msg: string) => void,
    gap = foldCoverage(coveredRealHistoryIds(session.state.blocks), incoming.map(m => m.id)),
): boolean {
    if (!gap) return false;
    const missing = gap.expected - gap.matched;
    if (missing < DSH_LOCAL_COMPACTION_MIN_MISSING || missing * 2 < gap.expected) return false;
    const authored = carriesBiliSnapshotCheckpoint(incoming, knownBefore);
    if (!authored && !carriesDshLocalCompactionSummary(incoming, knownBefore)) return false;
    if (authored) session.metadata.dshAuthoredCheckpointLanded = true;
    recordConflict(session, "native-compaction", `dsh native compaction: ${missing}/${gap.expected} covered id(s) replaced by the compacted history; ACP state rebased (#2432)`);
    log(authored ? "info" : "warn", `[${session.id}] dsh ${authored ? "AUTHORED checkpoint landed" : "native compaction detected"} (${gap.matched}/${gap.expected} covered id(s) retained, checkpoint framing in resent history) — ${authored ? "rebasing ACP state onto the authored bili-snapshot checkpoint (#3733)" : "rebasing ACP state onto the compacted history (#2432)"}`);
    markNativeCompactionBoundary(session);
    return reconcileNativeCompactionBoundary(session);
}

interface PostTurnRewriteInput {
    readonly session: Session;
    readonly sessionId: string;
    readonly knownRefsBefore: Set<string>;
    readonly incomingMsgs: readonly CoreMessage[];
    readonly activeBefore: Set<string>;
    readonly reconcileOutcome: Parameters<typeof detectUnannouncedHistoryRewrite>[3];
    readonly alreadyRebased: boolean;
    readonly skipArchive?: boolean;
    readonly attributeDshWitness?: boolean;
    readonly log: (level: string, msg: string) => void;
}

/** Post-turn unannounced-rewrite detection & compaction archive shared across
 *  all four prepare lanes (including `prepare-responses`). */
export function reconcilePostTurnCompaction(input: PostTurnRewriteInput): void {
    const {
        session,
        sessionId,
        knownRefsBefore,
        incomingMsgs,
        activeBefore,
        reconcileOutcome,
        alreadyRebased,
        skipArchive,
        attributeDshWitness,
        log,
    } = input;

    const incomingIds = incomingMsgs.map((m) => m.id);
    if (!alreadyRebased) {
        const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, incomingIds, reconcileOutcome);
        if (rewrite.churnExplained) {
            recordConflict(
                session,
                "id-churn-adoption",
                `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`,
            );
            log(
                "info",
                `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${rewrite.knownIncoming}/${rewrite.incomingTotal} pre-turn refs of ${rewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`,
            );
        } else if (rewrite.detected) {
            const dshWitness = attributeDshWitness
                ? dshNativeCompactionWitness(session, {
                      incomingTotal: rewrite.incomingTotal,
                      knownBefore: rewrite.knownBefore,
                  })
                : undefined;
            log(
                "warn",
                `[${sessionId}] ${dshWitness !== undefined ? "client-native compaction landing (framing absent; attributed from refusal ledger)" : "unannounced client history rewrite"} detected (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known) — marking compaction boundary (#1001${dshWitness !== undefined ? "/#2709" : ""})`,
            );
            if (dshWitness !== undefined) {
                recordConflict(
                    session,
                    "native-compaction-inferred",
                    `framing absent on replay; bili refused ${dshWitness} client-native compaction call(s) this session (#1729/#2028) — attributed to client-native compaction [inferred] (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known, #2709)`,
                );
            } else {
                recordConflict(
                    session,
                    "unannounced-rewrite",
                    `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known`,
                );
            }
            markCompactionBoundary(session);
        }
    }

    if (!skipArchive) {
        applyCompactionArchive(session, activeBefore, new Set(incomingIds), log);
    }
}
