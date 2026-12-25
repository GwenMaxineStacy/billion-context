/** Single source of truth for all per-epoch fold-reconcile metadata keys.
 *  Kept in a zero-dependency leaf so both src/fold-reconcile.ts and
 *  src/session.ts (resetSessionCompression) share the exact exhaustive set
 *  without introducing an import cycle. */

export const METADATA_ANCHORS = "foldAnchors";
export const METADATA_ORDER = "foldAnchorOrder";
export const METADATA_POSITIONS = "foldPositions";
export const METADATA_SYSTEM_FP = "systemFp";
export const METADATA_CANONICAL_SYS_FP = "canonicalSysFp";
export const METADATA_LAST_RESPONSES_MODE = "lastResponsesMode";
export const METADATA_ABSENT_COVERED = "foldAbsentCovered";
export const METADATA_CLEAN_PASS = "foldCleanPass";
export const METADATA_DRIFT_STREAK = "foldDriftStreak";
export const METADATA_DRIFT_SINCE = "foldDriftSince";
export const METADATA_MARKER_CHURN_NOTED = "foldMarkerChurnNoted";
export const METADATA_DRIFT_ESCALATED = "foldDriftEscalated";
export const METADATA_EPOCH_CONFIRM = "foldEpochConfirmPending";
export const METADATA_SHAPE_NOTED = "foldShapeChurnNoted";
export const METADATA_TRUNC_NOTED = "foldTruncationNoted";
export const METADATA_TAIL_TRUNC_NOTED = "foldTailTruncationNoted";
export const METADATA_MAJORITY_LOSS_NOTED = "foldMajorityLossNoted";
export const METADATA_DRIFT_MUTATION_NOTED = "foldDriftMutationNoted";
export const METADATA_DRIFT_DELETION_NOTED = "foldDriftDeletionNoted";
export const METADATA_EPISODE_ORDER = "foldEpisodeOrder";
export const METADATA_FOLD_COVERAGE = "foldCoverageByBlock";
export const METADATA_EXPECTED_REBASE = "foldExpectedRebase";
export const METADATA_EXPECTED_REBASE_NOTED = "foldExpectedRebaseNoted";
export const METADATA_REBASE_FETCH_TRIED = "foldRebaseFetchTried";
export const METADATA_OFFLOAD_PENDING = "foldOffloadPending";

const FOLD_RECONCILE_EPOCH_KEYS: readonly string[] = [
    METADATA_ANCHORS,
    METADATA_ORDER,
    METADATA_POSITIONS,
    METADATA_ABSENT_COVERED,
    METADATA_CLEAN_PASS,
    METADATA_DRIFT_STREAK,
    METADATA_DRIFT_SINCE,
    METADATA_MARKER_CHURN_NOTED,
    METADATA_DRIFT_ESCALATED,
    METADATA_EPOCH_CONFIRM,
    METADATA_SHAPE_NOTED,
    METADATA_TRUNC_NOTED,
    METADATA_TAIL_TRUNC_NOTED,
    METADATA_MAJORITY_LOSS_NOTED,
    METADATA_DRIFT_MUTATION_NOTED,
    METADATA_DRIFT_DELETION_NOTED,
    METADATA_EPISODE_ORDER,
    METADATA_FOLD_COVERAGE,
    METADATA_EXPECTED_REBASE,
    METADATA_EXPECTED_REBASE_NOTED,
    METADATA_REBASE_FETCH_TRIED,
    METADATA_OFFLOAD_PENDING,
];

/** Clear every fold-reconcile epoch key on a full session compression reset
 *  (native compaction / rebase) so pre-compaction anchors, drift streaks,
 *  and per-block coverage maps cannot leak into the new generation. */
export function clearFoldReconcileEpochMetadata(metadata: Record<string, unknown> | undefined): void {
    if (!metadata) return;
    for (const key of FOLD_RECONCILE_EPOCH_KEYS) {
        delete metadata[key];
    }
}
