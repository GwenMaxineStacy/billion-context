import { markDirty, type Session } from "./session.js";

const COMPRESS_LOOP_KEY = "compressFailStreak";
export const COMPRESS_LOOP_THRESHOLD = 3;
export const COMPRESS_LOOP_DECAY_MS = 10 * 60 * 1000;
export const COMPRESS_LOOP_DISCHARGE_MIN_TOKENS = 500;

type CompressLoopStreak = { n: number; lastAt: number; cause?: string; rescued?: boolean };

export function readCompressLoopStreak(session: Session): CompressLoopStreak | undefined {
    const v = session.metadata[COMPRESS_LOOP_KEY];
    if (!v || typeof v !== "object") return undefined;
    const o = v as Record<string, unknown>;
    if (typeof o["n"] !== "number" || !Number.isFinite(o["n"]) || typeof o["lastAt"] !== "number") return undefined;
    return {
        n: Math.max(0, Math.floor(o["n"] as number)),
        lastAt: o["lastAt"] as number,
        ...(typeof o["cause"] === "string" && (o["cause"] as string).length > 0 ? { cause: o["cause"] as string } : {}),
        ...(o["rescued"] === true ? { rescued: true } : {}),
    };
}

export function writeCompressLoopStreak(session: Session, s: CompressLoopStreak | undefined): void {
    if (s === undefined) delete session.metadata[COMPRESS_LOOP_KEY];
    else session.metadata[COMPRESS_LOOP_KEY] = s;
    markDirty(session);
}

export function clearCompressLoopStreak(session: Session, tokensCompressed: number): void {
    if (tokensCompressed < COMPRESS_LOOP_DISCHARGE_MIN_TOKENS) return;
    if (readCompressLoopStreak(session)) writeCompressLoopStreak(session, undefined);
}

/** #2432: armed-breaker state for surfaces outside the receipt (acp_status,
 *  nudge injection gates). */
export function compressBreakerDetail(session: Session): { n: number; threshold: number; decayMinutes: number; cause?: string } | undefined {
    const s = readCompressLoopStreak(session);
    if (!s || s.n < COMPRESS_LOOP_THRESHOLD) return undefined;
    if (Date.now() - s.lastAt > COMPRESS_LOOP_DECAY_MS) return undefined;
    return { n: s.n, threshold: COMPRESS_LOOP_THRESHOLD, decayMinutes: Math.round(COMPRESS_LOOP_DECAY_MS / 60000), ...(s.cause !== undefined ? { cause: s.cause } : {}) };
}

export function compressBreakerArmed(session: Session): boolean {
    return compressBreakerDetail(session) !== undefined;
}

/** #2432: last recorded compress-failure cause while within decay window. */
export function compressLastFailureCause(session: Session): string | undefined {
    const s = readCompressLoopStreak(session);
    if (!s || Date.now() - s.lastAt > COMPRESS_LOOP_DECAY_MS) return undefined;
    return s.cause;
}

const BREAKER_RESCUE_SUFFIX = ` [BREAKER RESCUE: the compress circuit breaker is still armed from earlier failures. This nudge overrides its STOP order for ONE call: compress one of the ranges it names. One substantial fold clears the breaker (a trivial one that saves almost nothing does not count); if that call fails, stop compressing and continue your task.]`;

export function breakerRescueAvailable(session: Session): boolean {
    return compressBreakerDetail(session) !== undefined && readCompressLoopStreak(session)?.rescued !== true;
}

export function markBreakerRescued(session: Session): void {
    const s = readCompressLoopStreak(session);
    if (!s || s.n < COMPRESS_LOOP_THRESHOLD || s.rescued) return;
    writeCompressLoopStreak(session, { ...s, rescued: true });
}

export function breakerRescueGrant(session: Session, modelWantsIt: boolean): boolean {
    if (readCompressLoopStreak(session)?.cause?.startsWith("substrate-destruction")) return false;
    return modelWantsIt && breakerRescueAvailable(session);
}

export function withBreakerRescueSuffix(session: Session, wireText: string): string {
    if (!breakerRescueAvailable(session)) return wireText;
    markBreakerRescued(session);
    return `${wireText}${BREAKER_RESCUE_SUFFIX}`;
}
