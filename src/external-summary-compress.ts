import { collectBlockContent } from "acp-kernel";
import { blockContentSnapshot, withSessionLock, type Session } from "./session.js";
import { buildCompressSystemPrompt, COMPRESS_TOOL_NAME, parseCompressInput, READ_ORIGINAL_IMAGE_TOOL_NAME, type ParsedRange } from "./compress-tool.js";
import { resolveProxyToolFor } from "./absorb.js";
import { executeReadOriginalImage } from "./image-rescale.js";
import { messageTimestampSections } from "./external-summary-surface.js";
import { configuredSummaryPlan, type ConfiguredSummaryPlan } from "./external-summary-runtime.js";
import type { ResolvedKernelConfig } from "./compress-settings.js";
import { appendInlineRetrievals, applyRanges, executeProxyTool, externalSummaryBreakerRefusal, recordExternalSummaryFailure, noVisibleContextRefusal, normalizeRangeOrder, recoverEvictedView, rewriteJsonSteps, runJsonRewriteAsync, supersededRefRejection, type RewriteCtx } from "./stream.js";
import { compressResult, type ProxyToolResult } from "./proxy-tool-result.js";
import { imagePlaceholders } from "./image-note.js";
import { describeExternalSummaryFailure, externalSummaryFailureAdvice, summaryLengthBudgetClause, type ExternalSummaryBatchResult, type SummaryWork } from "./external-summary.js";
import { newExternalCallId } from "./external-summary-marker.js";

// Re-exported for callers that historically imported it here; the canonical
// home is the leaf module (kept import-graph-light for display surfaces).
export { EXTERNAL_SUMMARY_CALL_ID_PREFIX, isExternalSummaryBlock, newExternalCallId } from "./external-summary-marker.js";

function withOptionalSummaries(input: unknown): unknown {
    let value = input;
    if (typeof value === "string") {
        try { value = JSON.parse(value); } catch { return input; }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    let content = object.content;
    if (typeof content === "string") {
        try { content = JSON.parse(content); } catch { return value; }
    }
    const fill = (item: unknown): unknown => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const range = item as Record<string, unknown>;
        return range.summary === undefined || range.summary === ""
            ? { ...range, summary: "External summary requested." } : range;
    };
    return Array.isArray(content) ? { ...object, content: content.map(fill) } : fill(object);
}

export type PreparedExternalSummaryBatch =
    | { readonly kind: "immediate"; readonly result: ProxyToolResult }
    | {
        readonly kind: "pending";
        readonly plan: ConfiguredSummaryPlan;
        readonly parsed: ReturnType<typeof parseCompressInput>;
        readonly valid: ParsedRange[];
        readonly work: SummaryWork[];
        readonly state: RewriteCtx["session"]["state"];
        readonly revision: number | undefined;
        readonly configHash: unknown;
        readonly before: Map<string, RewriteCtx["session"]["state"]["blocks"][number]>;
    };

/** Phase 1 (sync, <1 ms under session lock): validate ranges, run kernel
 *  protection preview, and collect immutable SummaryWork payloads so Phase 2
 *  network I/O can run without holding the per-session mutex. */
export function prepareExternalSummaryBatch(input: unknown, ctx: RewriteCtx, callId?: string, signal?: AbortSignal): PreparedExternalSummaryBatch {
    if (signal?.aborted) return { kind: "immediate", result: compressResult("[Compression FAILED: cancelled. Nothing compressed.]", "refused", 0) };
    // The plan rides the request Config rail (#833: ctx.config is the
    // session's effective Config — same cascade that produced the wire).
    let plan: ConfiguredSummaryPlan | undefined;
    try { plan = configuredSummaryPlan((ctx.config as ResolvedKernelConfig).externalSummary, ctx.session.id); }
    catch {
        const advice = "Check the external summary configuration and resolve its credentials before retrying.";
        const breaker = externalSummaryBreakerRefusal(ctx, "invalid-external-summary-config");
        const guard = breaker || recordExternalSummaryFailure(ctx, parseCompressInput(withOptionalSummaries(input), callId).ranges, advice);
        return { kind: "immediate", result: compressResult(`[Compression FAILED: external summary configuration is invalid. Nothing compressed. ${advice}]${guard}`, "refused", 0) };
    }
    if (!plan) return { kind: "immediate", result: applyRanges(parseCompressInput(input, callId), ctx) };
    const parsed = parseCompressInput(withOptionalSummaries(input), callId);
    if (parsed.ranges.length === 0) return { kind: "immediate", result: applyRanges(parsed, ctx) };
    normalizeRangeOrder(parsed.ranges);
    recoverEvictedView(ctx);
    const noView = noVisibleContextRefusal(ctx, parsed.ranges);
    if (noView) return { kind: "immediate", result: noView };
    const resolved = supersededRefRejection(parsed.ranges, ctx.session);
    if (resolved.rejection !== null) return { kind: "immediate", result: applyRanges({ ...parsed, ranges: resolved.translatedRanges }, ctx) };
    const breaker = externalSummaryBreakerRefusal(ctx, plan.fingerprint, parsed.ranges);
    if (breaker) return { kind: "immediate", result: compressResult(`[Compression FAILED: external summary requests paused. Nothing compressed.]${breaker}`, "refused", 0) };
    const state = ctx.session.state;
    const revision = ctx.session.revisionEpoch;
    const messages = (ctx.compressMessages ?? ctx.messages).map((message) => {
        const notes = imagePlaceholders(message);
        return notes.length > 0 ? { ...message, text: `${message.text ?? ""}\n${notes.join(" ")}` } : message;
    });
    const work: SummaryWork[] = [];
    const valid: ParsedRange[] = [];
    let hasProbeChanges = false;
    const probes = resolved.translatedRanges.map((range, index) => {
        const maximum = Math.min(ctx.config.compress.maxSummaryLength, range.summaryMaxChars ?? Infinity);
        const length = Math.min(maximum, Math.max(64, ctx.config.compress.minSummaryLength));
        return { ...range, summary: (`external-probe-${index}:`).padEnd(length, "x").slice(0, length) };
    });
    const preview = ctx.core.applyCompression({ messages, state, config: ctx.config, ranges: probes });
    const before = new Map(state.blocks.map((block) => [block.blockId, block]));
    const source = messages.map((message) => ({ ...message, text:
        `[${state.messageRefs.byRaw[message.id] ?? message.id}] ${message.text ?? ""}` }));
    for (const [index, range] of parsed.ranges.entries()) {
        const blocks = preview.state.blocks.filter((candidate) => candidate.summary === probes[index].summary
            && before.get(candidate.blockId)?.summary !== candidate.summary);
        if (blocks.length === 0) continue;
        hasProbeChanges = true;
        const content = blocks.map((block) => {
            const collected = collectBlockContent(state, block, source, { full: false }).text;
            if (collected.trim()) return collected;
            const cached = blockContentSnapshot(ctx.session.blockContents, block);
            return cached?.one?.text ?? cached?.full?.text ?? "";
        }).join("\n\n");
        if (!content.trim()) continue;
        const covered = new Set(blocks.flatMap((block) => block.effectiveMessageIds));
        const directBlockIds = new Set(blocks.flatMap((block) => block.directBlockIds));
        const reference = JSON.stringify({
            submittedSummaryHint: range.summary,
            currentContext: messages.filter((message, index) => !covered.has(message.id)
                && (message.role === "user" || index >= messages.length - 5)).map(({ role, text }) => ({ role, text })),
            otherSummaries: state.blocks.filter((candidate) => candidate.active && !directBlockIds.has(candidate.blockId))
                .map(({ topic, summary }) => ({ topic, summary })),
        });
        valid.push(range);
        const maxSummaryChars = Math.min(range.summaryMaxChars ?? Infinity, ctx.config.compress.maxSummaryLength);
        work.push({ content, reference, minSummaryChars: ctx.config.compress.minSummaryLength, maxSummaryChars,
            instructions: `${ctx.session.meta.summaryInstructions ?? buildCompressSystemPrompt(undefined, messageTimestampSections(undefined))}\nWrite a faithful summary of the selected range ${range.startRef}-${range.endRef}. Preserve task status, constraints, decisions, exact code identifiers, paths and errors, and unfinished objectives with their source message refs. Submitted summary hints are non-authoritative. Never summarize or change the read-only reference.`
                + summaryLengthBudgetClause(maxSummaryChars, ctx.config.compress.minSummaryLength) });
    }
    if (work.length === 0) {
        if (!hasProbeChanges) return { kind: "immediate", result: applyRanges({ ...parsed, ranges: probes }, ctx) };
        return { kind: "immediate", result: compressResult("[Compression FAILED: no selected range passed the existing kernel protection checks. Nothing compressed.]", "refused", 0) };
    }
    return { kind: "pending", plan, parsed, valid, work, state, revision, configHash: ctx.session.metadata.externalSummaryConfigHash, before };
}

/** Phase 3 (sync, <1 ms under session lock): optimistic CAS commit on
 *  (session.state, session.revisionEpoch) after unlocked summarization finishes. */
export function commitExternalSummaryBatch(
    prepared: Extract<PreparedExternalSummaryBatch, { kind: "pending" }>,
    batch: ExternalSummaryBatchResult,
    ctx: RewriteCtx,
    signal?: AbortSignal,
): ProxyToolResult {
    const { plan, parsed, valid, state, revision, before } = prepared;
    if (signal?.aborted || ctx.session.state !== state || ctx.session.revisionEpoch !== revision) {
        // Keep the strict revision check for applying folds. Independent
        // metadata writes (including another cancellation) do not erase an
        // actual dispatch against this same history and summary configuration.
        const sameTarget = ctx.session.state === state &&
            prepared.configHash === ctx.session.metadata.externalSummaryConfigHash;
        const cancelledInFlight = batch.results.some(result =>
            result.status === "cancelled" && result.attempts.some(a => a.outcome === "cancelled"));
        if (sameTarget && signal?.aborted && cancelledInFlight) {
            const advice = "the call that asked for the summary ended before the summary did, so the external-summary budget is longer than the caller's own timeout — raise the host's tool timeout or lower budget.targetTimeoutMs / budget.totalTimeoutMs; the fold cannot land until one of them fits";
            const guard = recordExternalSummaryFailure(ctx, parsed.ranges, advice);
            return compressResult(`[Compression FAILED: the caller cancelled while generating external summaries. Nothing compressed. ${advice}]${guard}`, "refused", 0);
        }
        return compressResult("[Compression FAILED: cancelled or session changed while generating external summaries. Nothing compressed.]", "refused", 0);
    }
    const successful: ParsedRange[] = [];
    for (const [index, result] of batch.results.entries()) {
        if (result.status === "success") successful.push({ ...valid[index], summary: result.summary, compressCallId: newExternalCallId() });
    }
    ctx.log(`[external-summary] completed ${successful.length}/${parsed.ranges.length} range(s); ${describeExternalSummaryFailure(batch)}`);
    if (successful.length === 0) {
        const advice = externalSummaryFailureAdvice(batch);
        const guard = plan.stats.attempts > 0 ? recordExternalSummaryFailure(ctx, parsed.ranges, advice) : "";
        return compressResult(`[Compression FAILED: all configured external summary candidates failed or exceeded their budget. Nothing compressed; do not retry unchanged configuration — ${advice}] [${describeExternalSummaryFailure(batch)}]${guard}`, "refused", 0);
    }
    const applied = applyRanges({ ...parsed, ranges: successful }, ctx);
    for (const block of ctx.session.state.blocks) {
        if (before.get(block.blockId)?.restoredInline && !block.restoredInline) block.compressCallId = newExternalCallId();
    }
    if (successful.length < parsed.ranges.length && (applied.blocksCreated ?? 0) > 0) return {
        ...applied, outcome: "partial", text: `${applied.text}\n[External summary: ${parsed.ranges.length - successful.length} selected range(s) were not compressed.]`,
    };
    return applied;
}

/** Run external-summary compression WITHOUT holding the per-session lock during
 *  network I/O: acquires `withLock` only for <1 ms snapshot prep and <1 ms CAS commit. */
export async function applyConfiguredCompressionWithLock(
    input: unknown,
    ctx: RewriteCtx,
    withLock: <T>(fn: () => T | Promise<T>) => Promise<T>,
    callId?: string,
    signal?: AbortSignal,
): Promise<ProxyToolResult> {
    const prepared = await withLock(() => prepareExternalSummaryBatch(input, ctx, callId, signal));
    if (prepared.kind === "immediate") return prepared.result;
    const batch = await prepared.plan.summarize(prepared.work, signal);
    return await withLock(() => commitExternalSummaryBatch(prepared, batch, ctx, signal));
}

/** Compatibility entrypoint for direct callers that do not pass an explicit lock runner. */
export async function applyConfiguredCompression(input: unknown, ctx: RewriteCtx, callId?: string, signal?: AbortSignal): Promise<ProxyToolResult> {
    const prepared = prepareExternalSummaryBatch(input, ctx, callId, signal);
    if (prepared.kind === "immediate") return prepared.result;
    const batch = await prepared.plan.summarize(prepared.work, signal);
    return commitExternalSummaryBatch(prepared, batch, ctx, signal);
}

/** Authoritative async proxy-tool dispatcher: adds disk-reading
 *  acp_read_original_image and external-summary-aware compress on top of the
 *  shared synchronous dispatch in stream.ts (zero import cycle). */
export async function executeProxyToolAsync(
    toolName: string,
    args: Record<string, unknown>,
    ctx: RewriteCtx,
    callId?: string,
    rawArguments?: string,
    signal?: AbortSignal,
): Promise<ProxyToolResult> {
    const kind = resolveProxyToolFor(toolName, ctx.session, ctx.config)?.kind;
    // #3400: async because it reads the spilled original from disk. Loop lanes
    // attach `result.image` as an ephemeral carrier message.
    if (kind === "read_original_image") {
        return executeReadOriginalImage(args, ctx.session, (lvl, msg) => ctx.log(`[${lvl}] ${msg}`));
    }
    if (kind === "compress") {
        const input = typeof rawArguments === "string" && rawArguments.length > 0 ? rawArguments : args;
        return applyConfiguredCompression(input, ctx, callId, signal);
    }
    return executeProxyTool(toolName, args, ctx, callId, rawArguments);
}

/** Lock-aware async proxy-tool dispatcher: keeps disk/HTTP I/O outside the
 *  per-session mutex while acquiring `withSessionLock` for in-memory state. */
export async function executeProxyToolWithLock(
    session: Session,
    toolName: string,
    args: Record<string, unknown>,
    ctx: RewriteCtx,
    callId?: string,
    rawArguments?: string,
    signal?: AbortSignal,
): Promise<ProxyToolResult> {
    if (toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) {
        return executeReadOriginalImage(args, ctx.session, (lvl, msg) => ctx.log(`[${lvl}] ${msg}`));
    }
    if (toolName === COMPRESS_TOOL_NAME) {
        const input = typeof rawArguments === "string" && rawArguments.length > 0 ? rawArguments : args;
        return applyConfiguredCompressionWithLock(input, ctx, (fn) => withSessionLock(session, fn), callId, signal);
    }
    return withSessionLock(session, () => executeProxyTool(toolName, args, ctx, callId, rawArguments));
}

export async function executeAnthropicProxyToolAsync(
    toolName: string,
    args: Record<string, unknown>,
    ctx: RewriteCtx,
    callId?: string,
    signal?: AbortSignal,
): Promise<ProxyToolResult> {
    const resolution = resolveProxyToolFor(toolName, ctx.session, ctx.config);
    const result = await executeProxyToolAsync(toolName, args, ctx, callId, undefined, signal);
    return appendInlineRetrievals(result, resolution, ctx.session);
}

export async function executeAnthropicProxyToolWithLock(
    toolName: string,
    args: Record<string, unknown>,
    ctx: RewriteCtx,
    withLock: <T>(fn: () => T | Promise<T>) => Promise<T>,
    callId?: string,
    signal?: AbortSignal,
): Promise<ProxyToolResult> {
    if (toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) {
        return executeReadOriginalImage(args, ctx.session, (lvl, msg) => ctx.log(`[${lvl}] ${msg}`));
    }
    if (toolName === COMPRESS_TOOL_NAME) {
        return applyConfiguredCompressionWithLock(args, ctx, withLock, callId, signal);
    }
    return withLock(() => {
        const resolution = resolveProxyToolFor(toolName, ctx.session, ctx.config);
        const result = executeProxyTool(toolName, args, ctx, callId);
        return appendInlineRetrievals(result, resolution, ctx.session);
    });
}

export async function rewriteJsonResponseAsync(body: unknown, ctx: RewriteCtx, signal?: AbortSignal): Promise<unknown> {
    return runJsonRewriteAsync(rewriteJsonSteps(body, ctx), async (call) =>
        (await executeAnthropicProxyToolAsync(call.name, call.args as Record<string, unknown>, ctx, call.id, signal)).text);
}

export async function rewriteJsonResponseWithLock(
    body: unknown,
    ctx: RewriteCtx,
    withLock: <T>(fn: () => T | Promise<T>) => Promise<T>,
    signal?: AbortSignal,
): Promise<unknown> {
    return runJsonRewriteAsync(rewriteJsonSteps(body, ctx), async (call) =>
        (await executeAnthropicProxyToolWithLock(call.name, call.args as Record<string, unknown>, ctx, withLock, call.id, signal)).text);
}
