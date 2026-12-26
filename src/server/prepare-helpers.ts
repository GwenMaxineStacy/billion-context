import http from "node:http";
import {
    deactivateBlock,
    type CompressionCore,
    type CompressionState,
    type Config,
    type CoreMessage,
    type NudgeDecision,
    type PackSurface,
    type Prompts,
    type RenderStrategy,
} from "acp-kernel";
import {
    anthropicToCore,
    coreToAnthropic,
    type AnthropicRequestBody,
    type BiliMessage,
    type ResponsesProjection,
} from "acp-kernel/wire";
import {
    APIG_RESIGN_CREDENTIAL_HEADER,
    APIG_RESIGN_HEADER,
    APIG_RESIGN_SCHEME,
    decodeApigCredential,
    type ApigCredential,
} from "../apig-resign.js";
import { learnedImageReserve } from "../cache-ledger.js";
import type { CommandcodeEnvelopeMeta } from "../commandcode-wire.js";
import { COMPRESS_TOOL_NAME } from "../compress-tool.js";
import {
    findRoute,
    resolveConfiguredOutputLimit,
    resolveResignSettings,
    type ProxyOptions,
    type ResignSettings,
} from "../config.js";
import { recordConflict } from "../conflict-watch.js";
import { estimateCoreMessagesUpper } from "../core-estimate.js";
import {
    countVisualImagesInParsedBody,
    countVisualImagesInRawBody,
    imageTokensInParsedBody,
    imageTokensInRawBody,
    resolveImageBilling,
    upstreamHost,
    type ResolvedImageBilling,
} from "../image-tokens.js";
import { renderNone as knobRenderNone } from "../knobs.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD } from "../msgid-pin.js";
import { reapOrphanBlocks } from "../orphan-gc.js";
import {
    isPluginFoldCallId,
    pluginAgentHeader,
    pluginHeadersMatchModel,
    pluginReportedMaxOutput,
    pluginRuntimeInfoFor,
    pluginRuntimeInfoForConversation,
    runtimeConversationId,
} from "../plugin.js";
import { dropCompressReasoningIds, type CompressReasoningConfig } from "../reasoning-drop.js";
import { peekRegistryOutputLimit } from "../registry.js";
import {
    postRebuildAnchorTokens,
    staleSmallAnchorFallback,
    usageAnchorCycleStale,
    type NudgeStamps,
    type PendingRetrieval,
    type Session,
} from "../session.js";
import { subagentPromptTask } from "../session-title.js";
import { ccrLoopConfig, contentStoreOf } from "../store.js";
import type { WireProtocol } from "../util.js";
import { droppedOpenaiParts } from "../wire-drop-warn.js";
import type { ZedEnvelopeMeta } from "../zed-wire.js";
import { launcherMaxOutput } from "./context-window.js";
import type { SeparatorManifest } from "./responses-ordering.js";

export type Prepared = {
    body: string | Buffer;
    parsedBody?: unknown;
    session: Session;
    processedMessages: CoreMessage[];
    originalMessages: CoreMessage[];
    judgeBaseline?: readonly CoreMessage[];
    separatorManifest?: SeparatorManifest;
    protocol: WireProtocol;
    stream: boolean;
    compressInjected: boolean;
    pluginMode?: boolean;
    mcpDialectNote?: boolean;
    responseExtraHeaders?: Record<string, string>;
    envDebug?: { cmd: "create" | "append"; anchorId?: string; entries: number };
    inboundBodyMsgIdsCount?: number;
    responsesTextProtocol?: boolean;
    resetAfterSuccess?: boolean;
    responsesProjection?: ResponsesProjection;
    responsesForgedSummaries?: readonly string[];
    anthropicSystem?: AnthropicRequestBody["system"];
    anthropicBillingBlock?: { type: "text"; text: string };
    anthropicCacheMarks?: Map<string, { type: "ephemeral" }>;
    anthropicClientCacheControls?: Map<string, unknown>;
    openaiSystemText?: string;
    model?: string;
    google?: { system?: string; model?: string };
    systemNotes?: string[];
    attachedRetrievals?: PendingRetrieval[];
    attachedRetrievalNoteIds?: string[];
    nudge?: NudgeDecision;
    nudgeOutcome?: "injected" | "vetoed" | "skipped" | "gated";
    nudgeStampsBefore?: NudgeStamps;
    renderTags?: RenderStrategy;
    dropReasoning?: (msgs: BiliMessage[]) => BiliMessage[];
    prompts?: Prompts;
    surface?: PackSurface;
    sidePassthrough?: boolean;
    codexForge?: { kind: "endpoint" | "trigger" | "prompt"; body: string; contentType: string };
    commandcode?: { meta: CommandcodeEnvelopeMeta };
    zed?: { meta: ZedEnvelopeMeta };
    autoModeForge?: { variant: "severity" | "block"; body: string; contentType: string };
    threadsLane?: boolean;
    threadsReforge?: import("./threads-lane.js").ThreadsReforgePlan;
};

const warnedWireDropKeys = new Set<string>();
const WARNED_WIREDROP_KEY_CAP = 4096;

export function _resetWireDropWarningsForTest(): void {
    warnedWireDropKeys.clear();
}

export function warnDroppedOpenaiParts(parsed: unknown, sessionId: string, log: (level: string, msg: string) => void): void {
    const report = droppedOpenaiParts(parsed);
    if (!report) return;
    const key = `${sessionId}:${report.types.join(",")}`;
    if (warnedWireDropKeys.has(key)) return;
    warnedWireDropKeys.add(key);
    if (warnedWireDropKeys.size > WARNED_WIREDROP_KEY_CAP) {
        warnedWireDropKeys.delete(warnedWireDropKeys.values().next().value as string);
    }
    log("warn", `[${sessionId}] wire codec will drop ${report.count} non-user content part(s) with unrecognized type(s) [${report.types.join(", ")}] (first at message #${report.firstIndex}) — kernel 0.0.85+ preserves all user-message parts (DeepSeek Files API refs included, #1205/#1188) and mid-conversation system/developer messages ride verbatim (#4166), but parts riding assistant/tool messages and the leading system/developer run still reduce to text-only`);
}

export function imageBillingFor(opts: ProxyOptions, upstreamUrl: string | undefined): ResolvedImageBilling {
    const env = process.env.BILI_IMAGE_BILLING;
    const configured = env === "pixels" || env === "bytes" ? env : findRoute(opts.routes, upstreamUrl)?.imageBilling ?? opts.imageBilling ?? "auto";
    return resolveImageBilling(configured, upstreamUrl);
}

export function imageTokenCapFor(opts: ProxyOptions, upstreamUrl: string | undefined): number {
    return findRoute(opts.routes, upstreamUrl)?.imageTokenCap ?? opts.imageTokenCap ?? 0;
}

export function resignSettingsFor(opts: ProxyOptions, upstreamUrl: string | undefined, scheme: string = APIG_RESIGN_SCHEME): ResignSettings {
    return resolveResignSettings(process.env, findRoute(opts.routes, upstreamUrl)?.resign, scheme);
}

export function inboundResignCredential(
    reqHeaders: http.IncomingHttpHeaders,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): ApigCredential | undefined {
    const marker = String(Array.isArray(reqHeaders[APIG_RESIGN_HEADER]) ? reqHeaders[APIG_RESIGN_HEADER][0] ?? "" : reqHeaders[APIG_RESIGN_HEADER] ?? "");
    if (!resignSettingsFor(opts, upstreamUrl).enabled || marker !== APIG_RESIGN_SCHEME) return undefined;
    const encoded = Array.isArray(reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER]) ? reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER][0] : reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER];
    return decodeApigCredential(encoded);
}

export function imagePriorTokensFor(
    protocol: "anthropic" | "openai" | "responses" | "google",
    body: unknown,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): number {
    const billing = imageBillingFor(opts, upstreamUrl);
    const cap = imageTokenCapFor(opts, upstreamUrl);
    const raw = typeof body === "string" || Buffer.isBuffer(body);
    return raw
        ? imageTokensInRawBody(protocol, body as string | Buffer, billing, cap)
        : imageTokensInParsedBody(protocol, body, billing, cap);
}

export function imageReserveFor(
    session: Session,
    protocol: "anthropic" | "openai" | "responses" | "google",
    body: unknown,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
    model?: string,
): number {
    const billing = imageBillingFor(opts, upstreamUrl);
    const cap = imageTokenCapFor(opts, upstreamUrl);
    const raw = typeof body === "string" || Buffer.isBuffer(body);
    const prior = raw
        ? imageTokensInRawBody(protocol, body as string | Buffer, billing, cap)
        : imageTokensInParsedBody(protocol, body, billing, cap);
    if (prior <= 0) return prior;
    // Align consume side with training (`countVisualImagesIn*Body`): opaque
    // non-image parts (redacted_thinking, files, custom JSON) must never be
    // multiplied by the visual per-image EMA.
    const nImages = raw
        ? countVisualImagesInRawBody(protocol, body as string | Buffer)
        : countVisualImagesInParsedBody(protocol, body);
    if (nImages <= 0) return prior;
    const bodyModel = !raw && body && typeof body === "object" && typeof (body as { model?: unknown }).model === "string"
        ? (body as { model: string }).model
        : undefined;
    const effectiveModel =
        (typeof model === "string" && model.length > 0 ? model : undefined)
        ?? (bodyModel && bodyModel.length > 0 ? bodyModel : undefined)
        ?? (typeof session.metadata?.lastModel === "string" && session.metadata.lastModel.length > 0 ? session.metadata.lastModel : undefined);
    return learnedImageReserve(session, upstreamHost(upstreamUrl), nImages, `${billing}:${cap}`, cap, prior, effectiveModel) ?? prior;
}

class BoundedWarnSet extends Set<string> {
    constructor(private readonly cap = 2048) { super(); }
    override add(value: string): this {
        super.add(value);
        if (this.size > this.cap) {
            const oldest = this.values().next().value;
            if (oldest !== undefined) super.delete(oldest);
        }
        return this;
    }
}

export const headroomFallbackLogged: Set<string> = new BoundedWarnSet();
export const headroomEffectiveLogged: Set<string> = new BoundedWarnSet();
export const armJudgingWallLogged: Set<string> = new BoundedWarnSet();

export function resolveKnownOutputCeiling(
    headers: Record<string, string | string[] | undefined>,
    parsed: Record<string, unknown>,
    routes: ProxyOptions["routes"],
    upstreamUrl: string | undefined,
    sessionHeaderName?: string,
    resolvedModel?: string,
): number | undefined {
    const model = resolvedModel !== undefined && resolvedModel.length > 0
        ? resolvedModel
        : typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : undefined;
    if (!model) return undefined;
    const agent = pluginAgentHeader(headers);
    const runtimeMax = (pluginHeadersMatchModel(headers, model) ? pluginReportedMaxOutput(headers) : undefined)
        ?? (agent !== undefined
            ? pluginRuntimeInfoFor(agent, model)?.maxOutput
            : pluginRuntimeInfoForConversation(runtimeConversationId(headers, parsed, sessionHeaderName), model)?.maxOutput);
    if (typeof runtimeMax === "number" && runtimeMax > 0) return runtimeMax;
    const launcherMax = launcherMaxOutput(model);
    if (typeof launcherMax === "number" && launcherMax > 0) return launcherMax;
    const cfgOut = resolveConfiguredOutputLimit(routes, upstreamUrl, model);
    if (cfgOut !== undefined && cfgOut > 0) return cfgOut;
    let host: string | undefined;
    try { host = upstreamUrl !== undefined ? new URL(upstreamUrl).host : undefined; } catch { host = undefined; }
    return peekRegistryOutputLimit(model, host);
}

const ACP_TAG_MARK = "\x3cacp ";

function hasSignedThinkingBlock(m: BiliMessage): boolean {
    if (m.contentType === "reasoning") return typeof m.thinkingSignature === "string" && m.thinkingSignature.length > 0;
    const raw = m.rawAnthropicBlock as { type?: unknown } | undefined;
    return raw?.type === "redacted_thinking";
}

export function planReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    strictEcho: boolean,
): Set<string> {
    if (strictEcho) return new Set();
    if (msgs.some(hasSignedThinkingBlock)) return new Set();
    return dropCompressReasoningIds(msgs, reasoning);
}

export function applyReasoningDrop(
    msgs: BiliMessage[],
    plan: Set<string>,
    log: (level: string, msg: string) => void,
    sessionId: string,
): BiliMessage[] {
    if (plan.size === 0) return msgs;
    const out = msgs.filter((m) => !plan.has(m.id));
    if (out.length !== msgs.length) {
        log("info", `[${sessionId}] compress-reasoning: dropped ${msgs.length - out.length} reasoning message(s) from closed compress turns (#651)`);
    }
    return out;
}

export function withReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    log: (level: string, msg: string) => void,
    sessionId: string,
    strictEcho: boolean,
): BiliMessage[] {
    return applyReasoningDrop(msgs, planReasoningDrop(msgs, reasoning, strictEcho), log, sessionId);
}

const reasoningViolationState = new Map<string, { seq: number; entries: Map<string, { count: number; lastSeen: number }> }>();
const REASONING_VIOLATION_KEY_CAP = 512;
const REASONING_VIOLATION_ENTRY_CAP = 4096;

export function _resetReasoningViolationReportsForTest(): void {
    reasoningViolationState.clear();
}

function fnv1aHex(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

function violationIdentity(wire: string, ids: string[], fallback: unknown): { key: string; display: string } {
    const clean = [...new Set(ids.filter((i) => i.length > 0))].sort();
    if (clean.length > 0) {
        const shown = clean.slice(0, 3).join(", ") + (clean.length > 3 ? ` (+${clean.length - 3})` : "");
        return { key: `${wire}|${clean.join("|")}`, display: shown };
    }
    const digest = fnv1aHex(JSON.stringify(fallback ?? null).slice(0, 8192));
    return { key: `${wire}|~${digest}`, display: `~${digest}` };
}

function trackViolationEpisode(sessionKey: string, current: Array<{ key: string; display: string }>): { fresh: Array<{ display: string; revived: boolean }>; ongoing: number; maxRepeat: number } {
    let state = reasoningViolationState.get(sessionKey);
    if (!state) {
        state = { seq: 0, entries: new Map() };
        reasoningViolationState.set(sessionKey, state);
        if (reasoningViolationState.size > REASONING_VIOLATION_KEY_CAP) {
            const oldest = reasoningViolationState.keys().next().value;
            if (oldest !== undefined) reasoningViolationState.delete(oldest);
        }
    }
    state.seq += 1;
    const fresh: Array<{ display: string; revived: boolean }> = [];
    let ongoing = 0;
    let maxRepeat = 0;
    for (const c of current) {
        const e = state.entries.get(c.key);
        if (e && e.lastSeen === state.seq - 1) {
            e.count += 1;
            e.lastSeen = state.seq;
            ongoing += 1;
            if (e.count > maxRepeat) maxRepeat = e.count;
            continue;
        }
        const revived = e !== undefined;
        if (revived) {
            e!.count = 1;
            e!.lastSeen = state.seq;
        } else {
            state.entries.set(c.key, { count: 1, lastSeen: state.seq });
            if (state.entries.size > REASONING_VIOLATION_ENTRY_CAP) {
                const oldestEntry = state.entries.keys().next().value;
                if (oldestEntry !== undefined) state.entries.delete(oldestEntry);
            }
        }
        fresh.push({ display: c.display, revived });
    }
    return { fresh, ongoing, maxRepeat };
}

function violationTail(ongoing: number, maxRepeat: number): string {
    return ongoing > 0
        ? `; ${ongoing} already reported (up to ×${maxRepeat} repeats)`
        : "";
}

function violationNamed(fresh: Array<{ display: string; revived: boolean }>, ongoing: number, maxRepeat: number): string {
    const named = fresh.slice(0, 3).map((f) => f.display).join(", ") + (fresh.length > 3 ? `, …+${fresh.length - 3}` : "");
    return `${named}${fresh.some((f) => f.revived) ? " (re-violating after recovery)" : ""}${violationTail(ongoing, maxRepeat)} (window: since this proxy started)`;
}

export function warnReasoningPairs(
    wireMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withRc = 0;
    const violators: Array<{ key: string; display: string }> = [];
    for (const m of wireMessages) {
        const msg = m as { role?: string; tool_calls?: unknown; reasoning_content?: unknown };
        if (msg?.role !== "assistant") continue;
        if (typeof msg.reasoning_content === "string") {
            withRc++;
            continue;
        }
        const tcs = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<{ id?: unknown }>) : undefined;
        if (!tcs || tcs.length === 0) continue;
        violators.push(violationIdentity("openai", tcs.map((t) => (typeof t?.id === "string" ? t.id : "")), tcs));
    }
    if (withRc === 0) return;
    const tracked = trackViolationEpisode(`${sessionId}|openai`, violators);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${violators.length} assistant tool-call message(s) lack reasoning_content while ${withRc} carry it — strict-echo upstreams (DeepSeek thinking mode) will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#762/#2864)`);
}

export function warnAnthropicThinkingPairs(
    inboundMessages: unknown[],
    outboundMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    const signedThinking = (b: { type?: string; signature?: unknown }) =>
        b?.type === "thinking" && typeof b.signature === "string" && b.signature.length > 0;
    const thinkingIds = new Set<string>();
    for (const m of inboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string; signature?: unknown }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (!msg.content.some(signedThinking)) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string") thinkingIds.add(b.id);
        }
    }
    if (thinkingIds.size === 0) return;
    const lost: Array<{ key: string; display: string }> = [];
    for (const m of outboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (msg.content.some((b) => b?.type === "thinking")) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string" && thinkingIds.has(b.id)) {
                lost.push(violationIdentity("anthropic", [b.id], b));
            }
        }
    }
    const tracked = trackViolationEpisode(`${sessionId}|anthropic`, lost);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] thinking-pair-violated: ${lost.length} tool_use block(s) lost their inbound thinking block in the outbound rebuild — a stripped signature pair is rejected by the API; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1327/#2864)`);
}

export function warnResponsesReasoningPairs(
    input: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withReasoning = 0;
    let split = 0;
    let runs = 0;
    const orphans: Array<{ key: string; display: string }> = [];
    let runCalls = 0;
    let runReasoning = 0;
    let runIdents: Array<{ key: string; display: string }> = [];
    const closeRun = (): void => {
        if (runCalls > 0 && runReasoning === 0) {
            split += runCalls;
            runs++;
            orphans.push(...runIdents);
        }
        runCalls = 0;
        runReasoning = 0;
        runIdents = [];
    };
    for (const item of input) {
        const it = item as { type?: string; role?: string; call_id?: string };
        const t = it?.type;
        if (t === "reasoning") {
            withReasoning++;
            runReasoning++;
            continue;
        }
        if (t === "function_call" || t === "custom_tool_call") {
            runCalls++;
            runIdents.push(violationIdentity("responses", typeof it.call_id === "string" ? [it.call_id] : [], it));
            continue;
        }
        if (t === "function_call_output" || t === "custom_tool_call_output") continue;
        if (t === "message" && it.role === "assistant") continue;
        closeRun();
    }
    closeRun();
    if (withReasoning === 0) return;
    const tracked = trackViolationEpisode(`${sessionId}|responses`, orphans);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${split} tool-call item(s) in ${runs} assistant run(s) lack any reasoning item while ${withReasoning} exist — strict-echo upstreams will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1479/#2864)`);
}

const LINE_CARRIER_PAIR_RE = /(?:^|\s)(m\d+)(?:[\s\u2013\u2014-]+|\.\.)(m\d+)(?=\s|:|$)/gm;
const STALE_POINTER_BLOCKS_RE = /\[stale compress\b[^\]]*?\bin block\(s\)\s+(b\d+(?:,\s*b\d+)*)/;

function isCompressCarrierToolName(name: string | undefined): boolean {
    return name === COMPRESS_TOOL_NAME || name === "mcp__bili__compress";
}

function buildCarrierIndex(messages: BiliMessage[]): {
    callIds: Set<string>;
    compressCalls: BiliMessage[];
    ensurePluginIndex: () => { rangeCallIds: Map<string, Set<string>>; retiredBlockIds: Set<string> };
} {
    const callIds = new Set<string>();
    const compressCalls: BiliMessage[] = [];
    for (const m of messages) {
        if (m.contentType !== "tool-call") continue;
        if (m.toolCallId) callIds.add(m.toolCallId);
        if (isCompressCarrierToolName(m.toolName)) {
            compressCalls.push(m);
        }
    }
    let pluginIndex: { rangeCallIds: Map<string, Set<string>>; retiredBlockIds: Set<string> } | null = null;
    const ensurePluginIndex = (): { rangeCallIds: Map<string, Set<string>>; retiredBlockIds: Set<string> } => {
        if (!pluginIndex) {
            const rangeCallIds = new Map<string, Set<string>>();
            const retiredBlockIds = new Set<string>();
            const addRange = (startId: string, endId: string, claimantId: string): void => {
                const key = `${startId}\u0000${endId}`;
                let claimants = rangeCallIds.get(key);
                if (!claimants) { claimants = new Set<string>(); rangeCallIds.set(key, claimants); }
                claimants.add(claimantId);
            };
            for (let ci = 0; ci < compressCalls.length; ci++) {
                const c = compressCalls[ci]!;
                const claimantId = c.toolCallId || c.id || `#${ci}`;
                const raw = c.text ?? "";
                const staleMatch = STALE_POINTER_BLOCKS_RE.exec(raw);
                if (staleMatch) {
                    for (const bid of staleMatch[1]!.split(",")) retiredBlockIds.add(bid.trim());
                    continue;
                }
                const braceIdx = raw.indexOf("{");
                if (braceIdx < 0) continue;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(braceIdx === 0 ? raw : raw.slice(braceIdx));
                } catch {
                    continue;
                }
                if (!parsed || typeof parsed !== "object") continue;
                const obj = parsed as { startId?: unknown; endId?: unknown; messageId?: unknown; content?: unknown };
                let content = obj.content;
                if (typeof content === "string") {
                    const trimmed = content.trimStart();
                    if (trimmed.startsWith("[")) {
                        try { content = JSON.parse(trimmed); } catch { /* non-JSON string */ }
                    } else {
                        LINE_CARRIER_PAIR_RE.lastIndex = 0;
                        let lm: RegExpExecArray | null;
                        while ((lm = LINE_CARRIER_PAIR_RE.exec(content)) !== null) {
                            addRange(lm[1]!, lm[2]!, claimantId);
                        }
                    }
                }
                const ranges: Array<{ startId?: unknown; endId?: unknown; messageId?: unknown }> = Array.isArray(content)
                    ? (content as Array<{ startId?: unknown; endId?: unknown; messageId?: unknown }>)
                    : [obj];
                for (const r of ranges) {
                    const s = typeof r?.startId === "string" ? r.startId : typeof r?.messageId === "string" ? r.messageId : "";
                    const e = typeof r?.endId === "string" ? r.endId : typeof r?.messageId === "string" ? r.messageId : "";
                    if (!s || !e) continue;
                    addRange(s, e, claimantId);
                }
            }
            pluginIndex = { rangeCallIds, retiredBlockIds };
        }
        return pluginIndex;
    };
    return { callIds, compressCalls, ensurePluginIndex };
}

export function stripKernelSummaries(messages: BiliMessage[], state: CompressionState): BiliMessage[] {
    const { callIds, compressCalls, ensurePluginIndex } = buildCarrierIndex(messages);
    const activeBlocksByRange = new Map<string, number>();
    for (const b of state.blocks) {
        if (!b.active || !b.startRef || !b.endRef) continue;
        const rk = `${b.startRef}\u0000${b.endRef}`;
        activeBlocksByRange.set(rk, (activeBlocksByRange.get(rk) ?? 0) + 1);
    }
    const carried = new Set<string>();
    for (const b of state.blocks) {
        if (!b.active || !b.compressCallId) continue;
        let present = false;
        if (isPluginFoldCallId(b.compressCallId)) {
            if (!b.startRef || !b.endRef) {
                present = compressCalls.length > 0;
            } else {
                // #8082: claim-uniqueness invariant — when multiple resent calls
                // quote the same range (or multiple active blocks share it), nothing
                // is guessed and the kernel anchor stays intact.
                const idx = ensurePluginIndex();
                const rk = `${b.startRef}\u0000${b.endRef}`;
                const claimants = idx.rangeCallIds.get(rk);
                const uniqueRangeCarrier = claimants !== undefined && claimants.size === 1 && (activeBlocksByRange.get(rk) ?? 0) === 1;
                present = uniqueRangeCarrier || idx.retiredBlockIds.has(b.blockId);
            }
        } else {
            present = callIds.has(b.compressCallId);
        }
        if (present) {
            carried.add(`acp_summary_${b.blockId}`);
        }
    }
    return messages.filter((m) => !(m.id ?? "").startsWith("acp_summary_") || !carried.has(m.id));
}

export function diagTagSummary(messages: CoreMessage[], sessionId: string, strategy: string): string {
    let textTagged = 0;
    let toolTagged = 0;
    for (const m of messages) {
        const hasTag = (m.text ?? "").includes(ACP_TAG_MARK);
        if (!hasTag) continue;
        if (m.contentType === "tool-call" || m.contentType === "tool-result") toolTagged++;
        else textTagged++;
    }
    const expectNote =
        strategy === "text-only" ? "should be 0 tool tagged"
        : strategy === "text-plus-tool-result" ? "tool-tagged = tool-result count (tool-call must stay 0)"
        : "";
    return `[${sessionId}] processTurn: ${messages.length} msgs, renderTags=${strategy}, ${textTagged} text tagged, ${toolTagged} tool tagged${expectNote ? ` (${expectNote})` : ""}`;
}

export function diagNudge(turn: { nudge?: { shouldInject: boolean; reason: string; contextUsage: number; tier: number | null; breakdown?: Record<string, number> } | null }, sessionId: string, tokenCount: number, limit: number, model: string | undefined, willInject: boolean, decidePending = false, surfaceOff?: string): string {
    const n = turn.nudge;
    if (!n) return `[${sessionId}] nudge: unavailable`;
    const b = n.breakdown ?? {};
    const pct = limit > 0 ? `${Math.round((tokenCount / limit) * 100)}%` : "?";
    const growth = b["growth"] ?? 0;
    const floor = b["growthFloor"] ?? 0;
    const interval = b["nudgeGrowthTokens"] ?? 0;
    const pendingT1 = b["pendingT1"] ?? 0;
    const ref = b["growthReference"] ?? 0;
    const inject = willInject
        ? (decidePending ? `INJECT-PENDING T${n.tier ?? "?"}` : (n.shouldInject ? `INJECT T${n.tier ?? "?"}` : `INJECT-ESC T${n.tier ?? "?"}`))
        : (n.shouldInject ? `ARMED-SUPPRESSED T${n.tier ?? "?"}` : "idle");
    const modelTag = model ? ` model=${model}` : "";
    const offTag = surfaceOff ? `, ${surfaceOff}` : "";
    return `[${sessionId}] nudge ${inject}: usage=${pct} (${tokenCount}/${limit}), growth=${growth}/${floor} (ref=${ref}, interval=${interval}), pendingT1=${pendingT1}/${interval}${modelTag}${offTag}, reason="${n.reason.slice(0, 120)}"`;
}

const SIDE_LANE_ANCHOR_MIN_ABS_DELTA = 25_000;
const SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO = 8;
const CLIPPED_REPORT_MIN_OUTBOUND = 500_000;
const CLIPPED_REPORT_MIN_RATIO = 16;

export function effectiveTokenCount(session: Session, msgs: CoreMessage[], inboundImageTokens = 0): { tokens: number; source: "usage" | "estimate" } {
    const anchorStale = usageAnchorCycleStale(session.stats);
    const activeBlocks = session.state?.blocks?.filter((b) => b.active) ?? [];
    let payloadUpperNow: number;
    if (activeBlocks.length > 0) {
        const coveredIds = new Set<string>();
        let blockSummaryUpper = 0;
        for (const b of activeBlocks) {
            const ids = b.effectiveMessageIds ?? [];
            for (const id of ids) coveredIds.add(id);
            blockSummaryUpper += Math.ceil((b.summary?.length ?? 0) / 3);
        }
        const uncoveredMsgs = msgs.filter((m) => !coveredIds.has(m.id));
        const uncoveredRatio = msgs.length > 0 ? uncoveredMsgs.length / msgs.length : 1;
        payloadUpperNow = estimateCoreMessagesUpper(uncoveredMsgs) + blockSummaryUpper + Math.ceil(inboundImageTokens * uncoveredRatio);
    } else {
        payloadUpperNow = estimateCoreMessagesUpper(msgs) + inboundImageTokens;
    }
    const anchorImpossible = session.stats.lastInputTokens > 0
        && (session.stats.lastUsagePayloadUpper ?? 0) > 0
        && payloadUpperNow >= session.stats.lastInputTokens * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow >= session.stats.lastUsagePayloadUpper! * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow - session.stats.lastInputTokens > SIDE_LANE_ANCHOR_MIN_ABS_DELTA;
    const reportClipped = session.stats.lastInputTokens > 0
        && (session.stats.localInputEstimate ?? 0) >= session.stats.lastInputTokens * CLIPPED_REPORT_MIN_RATIO
        && (session.stats.localInputEstimate ?? 0) >= CLIPPED_REPORT_MIN_OUTBOUND;
    if (session.stats.lastInputTokensSource === "usage" && (session.stats.compressCreditTokens ?? 0) > 0 && session.stats.lastInputTokens >= 0) return { tokens: session.stats.lastInputTokens, source: "usage" };
    if (!anchorStale && !anchorImpossible && !reportClipped && session.stats.lastInputTokens > 0 && (session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") && staleSmallAnchorFallback(session.stats, session.stats.lastInputTokens) === null) return { tokens: session.stats.lastInputTokens, source: "usage" };
    const anchored = postRebuildAnchorTokens(session);
    if (anchored > 0) return { tokens: anchored, source: "estimate" };
    const raw = payloadUpperNow;
    const grade = session.stats.lastUsageGradeTokens;
    if (!anchorStale && !reportClipped && grade !== undefined && grade > 0) {
        const fallback = staleSmallAnchorFallback(session.stats, grade);
        if (fallback !== null) return { tokens: fallback, source: "estimate" };
        return { tokens: grade, source: "usage" };
    }
    if (session.metadata.anonymousPrefixAffinity) return { tokens: raw, source: "estimate" };
    const est = session.stats.localInputEstimate ?? 0;
    if (est <= 0) return { tokens: 0, source: "estimate" };
    return { tokens: Math.min(est, raw), source: "estimate" };
}

export function usageGradeInputBaseline(session: Session): number {
    return session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : 0;
}

export function prepareCountTokens(
    parsed: AnthropicRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
): Prepared {
    const sessionId = session.id;
    try {
        const { msgs, cacheControls } = anthropicToCore(parsed);
        const turn = core.processTurn({ messages: msgs, state: session.state, config: ccrLoopConfig(session, config), tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        const stripped = stripKernelSummaries(turn.messages as BiliMessage[], turn.state);
        const rebuiltMessages = coreToAnthropic(stripped, cacheControls);
        log("info", `[${sessionId}] count_tokens pruned: ${msgs.length} → ${stripped.length} msgs`);
        const rebuilt: AnthropicRequestBody = { ...parsed, messages: rebuiltMessages };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key;
        delete (rebuilt as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
        delete (rebuilt as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: msgs,
            protocol: "anthropic",
            stream: false,
            compressInjected: false,
        };
    } catch (err) {
        log("warn", `[${sessionId}] count_tokens prune failed, forwarding unchanged: ${String(err)}`);
        const fallback: AnthropicRequestBody = { ...parsed };
        delete (fallback as Record<string, unknown>).prompt_cache_key;
        delete (fallback as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
        delete (fallback as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(fallback),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "anthropic",
            stream: false,
            compressInjected: false,
        };
    }
}

const CONTEXTUAL_USER_FRAGMENT_MARKERS: ReadonlyArray<readonly [string, string]> = [
    ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
    ["<environment_context>", "</environment_context>"],
];

function asciiCI(hay: string, needle: string): boolean {
    if (hay.length !== needle.length) return false;
    for (let i = 0; i < hay.length; i++) {
        const h = hay.charCodeAt(i);
        const n = needle.charCodeAt(i);
        if (h === n) continue;
        const hl = h >= 65 && h <= 90 ? h + 32 : h;
        const nl = n >= 65 && n <= 90 ? n + 32 : n;
        if (hl !== nl) return false;
    }
    return true;
}

export function isContextualUserFragment(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return CONTEXTUAL_USER_FRAGMENT_MARKERS.some(([open, close]) =>
        asciiCI(t.slice(0, open.length), open) && asciiCI(t.slice(t.length - close.length), close));
}

const AUTO_INJECTED_NOTIFICATION_PREFIXES: ReadonlyArray<string> = [
    "The approval policy changed from",
    "Current runtime context",
    "Time sampled while preparing turn",
    "\x3csystem-reminder\x3e",
];

export function isAutoInjectedNotification(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return AUTO_INJECTED_NOTIFICATION_PREFIXES.some((p) => asciiCI(t.slice(0, p.length), p));
}

export function deriveTitle(messages: CoreMessage[]): string | undefined {
    for (const m of messages) {
        if (m.role !== "user" || m.contentType !== "text") continue;
        const raw = m.text ?? "";
        if (!raw.trim()) continue;
        if (isContextualUserFragment(raw)) continue;
        if (isAutoInjectedNotification(raw)) continue;
        const task = subagentPromptTask(raw);
        const clean = (task === undefined ? raw : task).replace(/\s+/g, " ").trim();
        if (!clean) continue;
        return clean.length > 60 ? clean.slice(0, 57) + "\u2026" : clean;
    }
    return undefined;
}

export function reapOrphansLogged(session: Session, msgs: CoreMessage[], log: (level: string, msg: string) => void, sessionId: string): void {
    const { reaped } = reapOrphanBlocks(session, msgs, deactivateBlock);
    if (reaped.length === 0) return;
    log("warn", `[${sessionId}] orphan-gc deactivated ${reaped.length} block(s) whose source messages left the client history (${reaped.join(", ")}) — the client or another compression plugin deleted summarized content; those summaries can no longer be decompressed (#1206)`);
    recordConflict(session, "orphan-reap", `${reaped.length} block(s) deactivated: ${reaped.join(", ")}`);
}
