import { markDirty, type Session } from "../session.js";
import {
    applyEstimateCalibration,
    CALIBRATION_PROVENANCE_TEXT_ONLY,
    currentCalibrationFactor,
    normalizeUpstreamOrigin,
} from "../util.js";

// #1933 F1: estimator calibration constants. The local chars/4 estimate is a
// proxy whose ratio to real billing varies per upstream (observed 1.3–2.5× on
// one relay vs ~1.0× on another in the same session; CJK-heavy content on
// llama-family tokenizers runs 2.4–4.0× ABOVE it, #2366), so k̂ is learned per
// route and only applied on that route. Samples below MIN are noise (tiny
// requests), clamps bound a single pathological sample from wrecking the mean.
const CALIBRATION_MIN_ESTIMATE = 2000;
export const CALIBRATION_SAMPLE_MIN = 0.2;
export const CALIBRATION_SAMPLE_MAX = 5;
export const CALIBRATION_CLAMP_MIN = 0.25;
export const CALIBRATION_CLAMP_MAX = 4;
export const CALIBRATION_SAMPLE_WINDOW = 3;
const CALIBRATION_CONSISTENCY_RATIO = 2;

export interface LearnedImageCostEntry {
    /** EMA of observed billed tokens per image for this host (and model). */
    cost: number;
    /** Samples absorbed into the EMA. */
    seen: number;
    /** Last sample wall-clock ms — entries older than the TTL are ignored. */
    ts: number;
    /** `${billing}:${cap}` fingerprint captured with the sample. */
    fp: string;
    /** Model active when this EMA was learned (prevents cross-model poisoning
     *  behind shared relay gateways while keeping `learnedImageCosts[host]`
     *  backward-compatible). */
    model?: string;
}

export interface ForwardedImageFacts {
    nImages: number;
    /** Text-side estimate of the forwarded payload (messages + wire overhead) —
     *  whatever the usage total bills besides the images. */
    textSide: number;
    host: string;
    fp: string;
    /** Optional model identifier so models behind a shared relay host never cross-poison each other. */
    model?: string;
}

function imageCostKey(host: string, model?: string): string {
    return typeof model === "string" && model.length > 0 ? `${host}::${model}` : host;
}

export interface CalibrationPair {
    estimate: number;
    imageTokens: number;
    origin?: string;
    model?: string;
}

const LEARNED_IMAGE_COST_TTL_MS = 24 * 60 * 60 * 1000;
const LEARNED_IMAGE_COST_ALPHA = 0.5;
const LEARNED_PER_IMAGE_MAX = 100_000;
const LEARNED_VARIANCE_BAND = 15;

/** Previous settled image-bearing turn baseline for adjacent-turn delta
 *  calibration: when a session carries images from turn 1 onward, single-turn
 *  `billed / localTextEst` is contaminated by image tokens so `k̂_text` would
 *  otherwise stay deadlocked at 1.0 forever. Comparing two consecutive turns on
 *  the same route+model with identical image mass cancels the constant image
 *  term (`Δbilled / ΔlocalText = k̂_text`), yielding a pure text-only sample. */
interface DeltaCalibrationBaseline {
    billed: number;
    localTextEst: number;
    imageTokens: number;
    origin: string;
    model?: string;
}

const lastImageCalibrationBaseline = new WeakMap<Session, DeltaCalibrationBaseline>();

function pushCalibrationSample(
    session: Session,
    rawSample: number,
    settleOrigin: string,
    settleModel: string | undefined,
    sampleProvenance: typeof CALIBRATION_PROVENANCE_TEXT_ONLY | undefined,
    calibPolicy: Session["stats"]["lastCalibrationPolicy"],
): void {
    let ring = session.stats.calibrationRing;
    if (!ring || ring.origin !== settleOrigin || (ring.model !== undefined && settleModel !== undefined && ring.model !== settleModel)) {
        ring = { origin: settleOrigin, model: settleModel, values: [] };
    } else if (ring.model === undefined && settleModel !== undefined) {
        ring.model = settleModel;
    }
    if (rawSample >= CALIBRATION_SAMPLE_MIN && rawSample <= CALIBRATION_SAMPLE_MAX) {
        ring.values.push(rawSample);
        if (ring.provenances === undefined) ring.provenances = [];
        while (ring.provenances.length < ring.values.length - 1) ring.provenances.push(undefined);
        ring.provenances.push(sampleProvenance);
        if (ring.values.length > CALIBRATION_SAMPLE_WINDOW) {
            ring.values.shift();
            ring.provenances.shift();
        }
        const spread = Math.max(...ring.values) / Math.min(...ring.values);
        if (ring.values.length >= 2 && spread <= CALIBRATION_CONSISTENCY_RATIO) {
            const mean = ring.values.reduce((a, b) => a + b, 0) / ring.values.length;
            if (calibPolicy?.disabled === true) {
                delete session.stats.calibratedEstimate;
                delete session.stats.calibratedEstimateOrigin;
                delete session.stats.calibratedEstimateModel;
                delete session.stats.calibratedEstimateProvenance;
            } else {
                const clamped = Math.min(CALIBRATION_CLAMP_MAX, Math.max(CALIBRATION_CLAMP_MIN, mean));
                session.stats.calibratedEstimate = calibPolicy?.max !== undefined ? Math.min(clamped, calibPolicy.max) : clamped;
                session.stats.calibratedEstimateOrigin = settleOrigin;
                session.stats.calibratedEstimateModel = ring.model;
                const ringProvenance =
                    ring.provenances !== undefined &&
                    ring.provenances.length === ring.values.length &&
                    ring.provenances.every((p) => p === CALIBRATION_PROVENANCE_TEXT_ONLY)
                        ? CALIBRATION_PROVENANCE_TEXT_ONLY
                        : undefined;
                if (ringProvenance !== undefined) session.stats.calibratedEstimateProvenance = ringProvenance;
                else delete session.stats.calibratedEstimateProvenance;
            }
        } else {
            delete session.stats.calibratedEstimate;
            delete session.stats.calibratedEstimateOrigin;
            delete session.stats.calibratedEstimateModel;
            delete session.stats.calibratedEstimateProvenance;
        }
    }
    session.stats.calibrationRing = ring;
}

/** #1933 F1 + #3900/#4079 + adjacent-turn delta calibration:
 *  Ingest one billed-total-vs-pending-local-estimate pair into the per-origin+
 *  model calibration ring and publish/clear `k̂` per the ring discipline.
 *
 *  For pure-text turns (`imageTokens === 0`), feeds `billed / pendingEst`.
 *  For image-bearing turns (`imageTokens > 0`), never feeds the contaminated
 *  single-turn ratio — instead checks whether the previous turn on the same
 *  origin+model carried the EXACT same `imageTokens`, and if text grew by at
 *  least `CALIBRATION_MIN_ESTIMATE` tokens, feeds the image-cancelled delta
 *  `Δbilled / ΔlocalText` with `CALIBRATION_PROVENANCE_TEXT_ONLY`. */
export function ingestCalibrationPair(
    session: Session,
    billed: number,
    upstream: string | undefined,
    capturePair?: CalibrationPair,
    captureSuppressed = false,
): void {
    const settleOrigin = normalizeUpstreamOrigin(upstream);
    const pendingCalibOrigin =
        session.stats.lastCalibrationPolicyOrigin !== undefined
            ? normalizeUpstreamOrigin(session.stats.lastCalibrationPolicyOrigin)
            : undefined;
    const calibPolicy = pendingCalibOrigin === settleOrigin ? session.stats.lastCalibrationPolicy : undefined;

    if (captureSuppressed) return;

    const settleModel =
        capturePair?.model !== undefined
            ? capturePair.model
            : typeof session.metadata?.lastModel === "string" && session.metadata.lastModel !== ""
              ? session.metadata.lastModel
              : undefined;

    // Image-bearing turn: break the turn-1 CJK+image deadlock via adjacent-turn
    // delta calibration when two consecutive turns hold identical image mass.
    if (capturePair !== undefined && capturePair.imageTokens > 0) {
        const pairOrigin = normalizeUpstreamOrigin(capturePair.origin);
        if (settleOrigin !== undefined && pairOrigin === settleOrigin && billed > 0 && capturePair.estimate > 0) {
            const prev = lastImageCalibrationBaseline.get(session);
            if (
                prev !== undefined &&
                prev.origin === settleOrigin &&
                (prev.model === undefined || settleModel === undefined || prev.model === settleModel) &&
                prev.imageTokens === capturePair.imageTokens
            ) {
                const deltaText = capturePair.estimate - prev.localTextEst;
                const deltaBilled = billed - prev.billed;
                if (deltaText >= CALIBRATION_MIN_ESTIMATE && deltaBilled > 0) {
                    pushCalibrationSample(
                        session,
                        deltaBilled / deltaText,
                        settleOrigin,
                        settleModel,
                        CALIBRATION_PROVENANCE_TEXT_ONLY,
                        calibPolicy,
                    );
                }
            }
            lastImageCalibrationBaseline.set(session, {
                billed,
                localTextEst: capturePair.estimate,
                imageTokens: capturePair.imageTokens,
                origin: settleOrigin,
                model: settleModel,
            });
        }
        return;
    }

    lastImageCalibrationBaseline.delete(session);
    const pendingEst = capturePair !== undefined ? capturePair.estimate : session.stats.lastLocalTextEstimate;
    const pendingOrigin =
        capturePair !== undefined
            ? normalizeUpstreamOrigin(capturePair.origin)
            : normalizeUpstreamOrigin(session.stats.lastLocalTextEstimateOrigin);
    if (pendingEst !== undefined && pendingEst >= CALIBRATION_MIN_ESTIMATE && settleOrigin !== undefined && pendingOrigin === settleOrigin) {
        const rawSample = billed / pendingEst;
        const sampleProvenance = capturePair !== undefined ? CALIBRATION_PROVENANCE_TEXT_ONLY : undefined;
        pushCalibrationSample(session, rawSample, settleOrigin, settleModel, sampleProvenance, calibPolicy);
    }
}

/** #4383: relay main-lane send stamp for per-send context evidence. */
export function noteOutboundContextEstimates(
    session: Session,
    est: { upperBound: number; scaledText: number; imageTokens: number; calibrated: boolean },
): void {
    session.stats.localInputEstimate = est.upperBound;
    session.stats.contextEstimateTokens = Math.round(est.scaledText + est.imageTokens);
    session.stats.contextEstimateCalibrated = est.calibrated;
    session.stats.contextTokens = est.upperBound;
    session.stats.contextTokensSource = "estimate";
}

/** #1843 L1: settle per-route visual image cost EMA using calibrated textSide
 *  so CJK/divergent text error never contaminates learned image costs. */
export function settleImageLearningFromFacts(
    session: Session,
    facts: ForwardedImageFacts | undefined,
    billedTotal: number,
    upstreamOrigin?: string,
): void {
    if (!facts || facts.nImages <= 0 || billedTotal <= 0) return;
    const effectiveModel =
        typeof facts.model === "string" && facts.model.length > 0
            ? facts.model
            : typeof session.metadata?.lastModel === "string" && session.metadata.lastModel.length > 0
              ? session.metadata.lastModel
              : undefined;
    const kFactor = currentCalibrationFactor(session.stats, effectiveModel);
    const calibratedTextSide = applyEstimateCalibration(
        facts.textSide,
        kFactor,
        session.stats.calibratedEstimateOrigin,
        normalizeUpstreamOrigin(upstreamOrigin),
    );
    const modelKey = imageCostKey(facts.host, effectiveModel);
    const store = (session.metadata.learnedImageCosts ?? {}) as Record<string, LearnedImageCostEntry>;
    const byModel = (session.metadata.learnedImageCostsByModel ?? {}) as Record<string, LearnedImageCostEntry>;
    const prevHost = store[facts.host];
    const prev = (effectiveModel ? byModel[modelKey] : undefined)
        ?? (prevHost && (!effectiveModel || !prevHost.model || prevHost.model === effectiveModel) ? prevHost : undefined);
    const observed = billedTotal - calibratedTextSide;
    if (observed <= 0) {
        // Never latch an over-inflated EMA one-way for 24h when billed total is
        // already at or below calibrated textSide: decay the stale entry down.
        if (prev && typeof prev.cost === "number" && prev.fp === facts.fp) {
            const decayed = prev.cost * (1 - LEARNED_IMAGE_COST_ALPHA);
            if (decayed < 1) {
                if (effectiveModel) delete byModel[modelKey];
                if (!effectiveModel || !prevHost?.model || prevHost.model === effectiveModel) delete store[facts.host];
            } else {
                const updated: LearnedImageCostEntry = { ...prev, cost: decayed, ts: Date.now(), ...(effectiveModel ? { model: effectiveModel } : {}) };
                if (effectiveModel) byModel[modelKey] = updated;
                store[facts.host] = updated;
            }
            session.metadata.learnedImageCosts = store;
            if (effectiveModel) session.metadata.learnedImageCostsByModel = byModel;
            markDirty(session);
        }
        return;
    }
    const per = observed / facts.nImages;
    if (!(per >= 1 && per <= LEARNED_PER_IMAGE_MAX)) return;
    // Guard against uncalibrated large-text residual poisoning a pixel-billed
    // model on a few-image turn: when textSide is large (>= 8K) and k̂ is not
    // yet calibrated, dividing text underestimation by a few images fabricates
    // 10k-50k tok/image. Skip admitting noisy high spikes until k̂ converges.
    if (kFactor === undefined && facts.textSide >= 8_000 && facts.fp.startsWith("pixels:") && per > 4_000) {
        return;
    }
    const fresh = !prev || typeof prev.cost !== "number" || prev.fp !== facts.fp;
    const cost = fresh ? per : prev.cost * (1 - LEARNED_IMAGE_COST_ALPHA) + per * LEARNED_IMAGE_COST_ALPHA;
    const nextEntry: LearnedImageCostEntry = {
        cost,
        seen: fresh ? 1 : (prev.seen ?? 0) + 1,
        ts: Date.now(),
        fp: facts.fp,
        ...(effectiveModel ? { model: effectiveModel } : {}),
    };
    store[facts.host] = nextEntry;
    session.metadata.learnedImageCosts = store;
    if (effectiveModel) {
        byModel[modelKey] = nextEntry;
        session.metadata.learnedImageCostsByModel = byModel;
    }
    markDirty(session);
}

/** Consume side of L1: learned reserve for THIS payload (`cost * nImages`),
 *  clamped to `LEARNED_VARIANCE_BAND × prior` when prior is supplied (#4153). */
export function learnedImageReserve(
    session: Session,
    host: string,
    nImages: number,
    fp: string,
    cap: number,
    prior?: number,
    model?: string,
): number | undefined {
    if (nImages <= 0) return undefined;
    const effectiveModel = typeof model === "string" && model.length > 0 ? model : undefined;
    const byModel = session.metadata.learnedImageCostsByModel as Record<string, LearnedImageCostEntry> | undefined;
    const hostStore = session.metadata.learnedImageCosts as Record<string, LearnedImageCostEntry> | undefined;
    const hostEntry = hostStore?.[host];
    // Prefer exact (host, model) entry; fall back to legacy host-only entry ONLY
    // when it carries no conflicting model tag (preserves unit tests and single-
    // model legacy sessions while blocking cross-model poisoning behind shared relays).
    const entry = (effectiveModel ? byModel?.[imageCostKey(host, effectiveModel)] : undefined)
        ?? (hostEntry && (!effectiveModel || !hostEntry.model || hostEntry.model === effectiveModel) ? hostEntry : undefined);
    if (!entry || typeof entry.cost !== "number" || entry.seen < 1) return undefined;
    if (Date.now() - entry.ts > LEARNED_IMAGE_COST_TTL_MS) return undefined;
    if (entry.fp !== fp) return undefined;
    let per = cap > 0 ? Math.min(entry.cost, cap) : entry.cost;
    if (typeof prior === "number" && prior > 0) {
        per = Math.min(per, (LEARNED_VARIANCE_BAND * prior) / nImages);
    } else {
        per = Math.min(per, LEARNED_PER_IMAGE_MAX);
    }
    return Math.round(per * nImages);
}
