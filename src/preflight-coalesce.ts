import {
    effectiveMessageChars,
    effectiveMessageTokens,
    hasUnrecoverableMediaPayload,
    type CompressibleRange,
    type CompressionState,
    type CoreMessage,
} from "acp-kernel";

/**
 * Pure Preflight Range Coalescer (`src/preflight-coalesce.ts`).
 *
 * Multi-image inputs (e.g. Codex `-i` attaching 28-50 images) arrive as dozens
 * of individual small user messages (`[image]` / `<image>` / `</image>`),
 * which the kernel emits as 20-50 separate ~1.5K-2.5K token ranges. Walking
 * them one-by-one caused 19+ sequential LLM summary calls (~126s) and created
 * 35 fragmented tiny blocks that immediately triggered T2 distillation cascades.
 *
 * This module coalesces tightly adjacent small ranges into bounded macro-ranges
 * (<= 48K tok / 180K chars) while strictly respecting:
 *  - soft recent-zone boundaries (never merges tier-1 outside-zone with tier-2 inside-zone);
 *  - BLOCKED / system / summary-anchor / tool-call / already-covered gap barriers;
 *  - natural boundaries of already-large turns (>= 16K tok stays standalone).
 */

interface CoalesceOptions {
    /** Highest ref number outside the soft recent zone (null = no zone split). */
    readonly zoneBoundaryRefNum?: number | null;
    /** Minimum number of candidate ranges before coalescing engages (default 6). */
    readonly minRangesToCoalesce?: number;
    /** Ranges smaller than this are eligible to merge with adjacent small ranges. */
    readonly smallRangeMaxTokens?: number;
    /** Maximum combined token budget for one coalesced batch range. */
    readonly maxBatchTokens?: number;
    /** Maximum combined char budget for one coalesced batch range. */
    readonly maxBatchChars?: number;
    /** Maximum intervening safe wrapper messages allowed between two merged ranges. */
    readonly maxGapMessages?: number;
}

interface CoalesceResult {
    readonly ranges: CompressibleRange[];
    /** Number of raw ranges absorbed into a macro-range (`input.length - ranges.length`). */
    readonly mergedCount: number;
}

const DEFAULT_MIN_RANGES_TO_COALESCE = 6;
const DEFAULT_SMALL_RANGE_MAX_TOKENS = 4_000;
const DEFAULT_MAX_BATCH_TOKENS = 48_000;
const DEFAULT_MAX_BATCH_CHARS = 180_000;
const DEFAULT_MAX_GAP_MESSAGES = 8;

function refNum(ref: string): number {
    const n = Number.parseInt(ref.slice(1), 10);
    return Number.isFinite(n) ? n : 0;
}

function isSafeGapMessage(
    m: CoreMessage,
    state: CompressionState,
    coveredIds: ReadonlySet<string>,
    deadRefs: ReadonlySet<string>,
): boolean {
    if (m.role === "system") return false;
    if (typeof m.id === "string" && (m.id.startsWith("acp_summary_") || m.id.startsWith("acp_chain_checkpoint_"))) return false;
    const ref = state.messageRefs.byRaw[m.id];
    if (ref === "BLOCKED") return false;
    if (ref !== undefined && deadRefs.has(ref)) return false;
    if (coveredIds.has(m.id)) return false;
    if (m.contentType === "tool-call" || m.contentType === "tool-result") return false;
    if (hasUnrecoverableMediaPayload(m)) return false;
    return true;
}

export function coalescePreflightRanges(
    ranges: readonly CompressibleRange[],
    messages: readonly CoreMessage[],
    state: CompressionState,
    opts: CoalesceOptions = {},
): CoalesceResult {
    const minRanges = opts.minRangesToCoalesce ?? DEFAULT_MIN_RANGES_TO_COALESCE;
    if (ranges.length < Math.max(2, minRanges)) {
        return { ranges: [...ranges], mergedCount: 0 };
    }

    const smallMax = opts.smallRangeMaxTokens ?? DEFAULT_SMALL_RANGE_MAX_TOKENS;
    const maxBatchTokens = opts.maxBatchTokens ?? DEFAULT_MAX_BATCH_TOKENS;
    const maxBatchChars = opts.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
    const maxGap = opts.maxGapMessages ?? DEFAULT_MAX_GAP_MESSAGES;
    const zoneBoundary = opts.zoneBoundaryRefNum ?? null;

    const refToIdx = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
        const ref = state.messageRefs.byRaw[messages[i]!.id];
        if (ref !== undefined && ref !== "BLOCKED" && !refToIdx.has(ref)) {
            refToIdx.set(ref, i);
        }
    }

    const coveredIds = new Set<string>();
    for (const block of state.blocks) {
        if (!block.active) continue;
        for (const id of block.effectiveMessageIds) coveredIds.add(id);
    }
    const deadRefs = new Set<string>(state.deadRefs ?? []);

    type IndexedRange = {
        startRef: string;
        endRef: string;
        tokens: number;
        chars: number;
        count: number;
        tier: number;
        si: number;
        ei: number;
        wasSmall: boolean;
        range: CompressibleRange;
    };

    const indexed: IndexedRange[] = [];
    const passthrough: CompressibleRange[] = [];

    for (const r of ranges) {
        const si = refToIdx.get(r.startRef);
        const ei = refToIdx.get(r.endRef);
        if (si === undefined || ei === undefined || si > ei) {
            passthrough.push(r);
            continue;
        }
        const tier = zoneBoundary !== null && refNum(r.endRef) > zoneBoundary ? 2 : 1;
        const chars = r.chars ?? r.tokens * 4;
        indexed.push({
            startRef: r.startRef,
            endRef: r.endRef,
            tokens: r.tokens,
            chars,
            count: r.count,
            tier,
            si,
            ei,
            wasSmall: r.tokens < smallMax,
            range: r,
        });
    }

    indexed.sort((a, b) => a.si - b.si || a.ei - b.ei);

    const out: IndexedRange[] = [];
    for (const next of indexed) {
        const cur = out[out.length - 1];
        if (cur === undefined) {
            out.push({ ...next });
            continue;
        }

        const gapCount = next.si - cur.ei - 1;
        // Never coalesce inside the relaxed recent zone (tier === 2) or merge
        // into the final message of the conversation: tier-2 folds must stay
        // oldest-first one range at a time so the newest turn remains verbatim.
        const canMerge =
            cur.tier === 1 &&
            next.tier === 1 &&
            cur.ei < messages.length - 1 &&
            next.ei < messages.length - 1 &&
            cur.wasSmall &&
            next.wasSmall &&
            gapCount >= 0 &&
            gapCount <= maxGap &&
            cur.tokens + next.tokens <= maxBatchTokens &&
            cur.chars + next.chars <= maxBatchChars;

        if (!canMerge) {
            out.push({ ...next });
            continue;
        }

        let gapSafe = true;
        let gapChars = 0;
        let gapTokens = 0;
        for (let k = cur.ei + 1; k < next.si; k++) {
            const m = messages[k]!;
            if (!isSafeGapMessage(m, state, coveredIds, deadRefs)) {
                gapSafe = false;
                break;
            }
            gapChars += effectiveMessageChars(m);
            gapTokens += effectiveMessageTokens(m);
        }

        if (
            !gapSafe ||
            cur.chars + next.chars + gapChars > maxBatchChars ||
            cur.tokens + next.tokens + gapTokens > maxBatchTokens
        ) {
            out.push({ ...next });
            continue;
        }

        cur.endRef = next.endRef;
        cur.ei = next.ei;
        cur.tokens += next.tokens + gapTokens;
        cur.chars += next.chars + gapChars;
        cur.count = cur.ei - cur.si + 1;
        cur.range = {
            ...cur.range,
            startRef: cur.startRef,
            endRef: cur.endRef,
            tokens: cur.tokens,
            chars: cur.chars,
            count: cur.count,
        };
    }

    const resultRanges = [...out.map((item) => item.range), ...passthrough];
    return {
        ranges: resultRanges,
        mergedCount: Math.max(0, ranges.length - resultRanges.length),
    };
}
