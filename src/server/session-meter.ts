import type { Session } from "../session.js";

/** Single authoritative provenance manager for `session.stats.lastInputTokens`
 *  and `session.stats.lastInputTokensSource`.
 *
 *  Provenance hierarchy (highest to lowest authority):
 *    1. `"overflow-arm"` — upstream explicitly rejected a payload with 400/413
 *       at a stated or bounded ceiling; NEVER demoted by local estimates
 *       (#2484 / #6865). Superseded only by a subsequent real `"usage"` report.
 *    2. `"usage"` — authoritative upstream billing report from a completed turn.
 *    3. `"estimate"` — local fallback estimate (failure shrink, post-rebuild
 *       anchor when no upstream-proven arm is active). */

export function isOverflowArmed(stats: Pick<Session["stats"], "lastInputTokensSource">): boolean {
    return stats.lastInputTokensSource === "overflow-arm";
}

export function hasAuthoritativeBaseline(stats: Pick<Session["stats"], "lastInputTokens" | "lastInputTokensSource">): boolean {
    return stats.lastInputTokens > 0
        && (stats.lastInputTokensSource === "usage" || stats.lastInputTokensSource === "overflow-arm");
}

interface UsageMeterUpdate {
    /** Net post-credit input tokens billed by upstream. */
    netInputTokens: number;
    /** Normalized upstream origin that issued this billing report. */
    origin?: string;
    /** Model identifier that issued this billing report. */
    model?: string;
    /** Upper-bound local payload estimate of the settled turn (for calibration anchor). */
    localPayloadUpper?: number;
    /** Wall-clock timestamp for metadata freshness. */
    nowMs?: number;
}

/** Commit an authoritative upstream usage report. Supersedes any prior
 *  `"estimate"` or `"overflow-arm"` provenance and clears stale failure-arm
 *  visibility fields (#1569, #1933 F2, #3148). */
export function recordUsageMeter(session: Session, update: UsageMeterUpdate): void {
    const net = Math.max(0, update.netInputTokens);
    session.stats.lastInputTokens = net;
    session.stats.lastUsageGradeTokens = net;
    session.stats.lastUsagePayloadUpper = update.localPayloadUpper ?? (session.stats.localInputEstimate ?? 0);
    session.stats.lastInputTokensSource = "usage";
    delete session.stats.emergencyShrinkAt;
    delete session.stats.emergencyShrinkEstimate;
    session.stats.contextTokens = net;
    session.stats.contextTokensSource = "usage";
    if (session.metadata) session.metadata.contextTokensAt = update.nowMs ?? Date.now();
    if (update.origin !== undefined) session.stats.lastInputTokensOrigin = update.origin;
    if (update.model !== undefined && update.model !== "") session.stats.lastInputTokensModel = update.model;
}

interface OverflowArmMeterUpdate {
    /** Clamped baseline that the kernel/preflight judges against (#3738/#3450). */
    armedBaseline: number;
    /** Unclamped upstream-stated or bounded ceiling for side-request guards (#1110). */
    overflowWall: number;
    /** Normalized upstream origin that rejected the payload (#2313). */
    origin?: string;
    /** Model identifier of the rejected request. */
    model?: string;
    /** Optional completion share proven against the same wall (#3450). */
    completionReserve?: number;
}

/** Commit an upstream-proven overflow rejection arm (`"overflow-arm"`). */
export function recordOverflowArmMeter(session: Session, update: OverflowArmMeterUpdate): void {
    if (!Number.isFinite(update.armedBaseline) || update.armedBaseline <= 0) return;
    session.stats.lastInputTokens = update.armedBaseline;
    session.stats.lastInputTokensSource = "overflow-arm";
    session.stats.overflowArmTokens = update.overflowWall;
    if (update.origin !== undefined) session.stats.lastInputTokensOrigin = update.origin;
    if (update.model !== undefined && update.model !== "") session.stats.lastInputTokensModel = update.model;
    if (typeof update.completionReserve === "number" && update.completionReserve > 0) {
        session.stats.overflowArmCompletionReserve = update.completionReserve;
        if (update.origin !== undefined && update.model !== undefined && update.model !== "") {
            session.stats.provenCompletionWall = update.completionReserve;
            session.stats.provenCompletionWallOrigin = update.origin;
            session.stats.provenCompletionWallModel = update.model;
        }
    }
}

interface EstimateMeterOptions {
    /** Stamp failure-shrink visibility fields (#3148) when raising the floor. */
    emergencyShrink?: boolean;
    nowMs?: number;
}

/** Raise the local estimate floor monotonically WITHOUT ever demoting an
 *  active `"overflow-arm"` baseline (#2484, #6865). Returns true iff updated. */
export function recordEstimateMeter(session: Session, estimate: number, opts?: EstimateMeterOptions): boolean {
    if (!Number.isFinite(estimate) || estimate <= 0) return false;
    if (session.stats.lastInputTokensSource === "overflow-arm") return false;
    if (estimate <= session.stats.lastInputTokens) return false;
    session.stats.lastInputTokens = estimate;
    session.stats.lastInputTokensSource = "estimate";
    if (opts?.emergencyShrink === true) {
        session.stats.emergencyShrinkAt = opts.nowMs ?? Date.now();
        session.stats.emergencyShrinkEstimate = estimate;
    }
    return true;
}

/** Net out gross compressed tokens immediately on fold commit and track them as
 *  a credit for the next usage report (#252, #1911). Preserves provenance tag. */
export function creditCompressedTokens(session: Session, tokensCompressed: number): void {
    if (!Number.isFinite(tokensCompressed) || tokensCompressed <= 0) return;
    session.stats.compressCreditTokens = (session.stats.compressCreditTokens ?? 0) + tokensCompressed;
    session.stats.lastInputTokens = Math.max(0, session.stats.lastInputTokens - tokensCompressed);
}

/** Add back the re-entering summary's cost after a preflight fold commit so the
 *  baseline tracks post-fold payload size accurately (#3450). */
export function addSummaryReentryTokens(session: Session, summaryTokens: number): void {
    if (!Number.isFinite(summaryTokens) || summaryTokens <= 0) return;
    session.stats.lastInputTokens += summaryTokens;
}
