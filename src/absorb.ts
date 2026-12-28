import {
    ABSORB_TOOL_NAME,
    ABSORB_PROMPT_MARKER,
    buildAbsorbPrompt,
    applyAbsorb,
    appendAbsorbPrompts,
    defaultCountTokens,
    hideAbsorbedMessages,
    parseAbsorbInput,
    RETRIEVE_TOOL_NAME,
    type AbsorbConfig,
    type AbsorbOutcome,
    type CompressionState,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { READ_ORIGINAL_IMAGE_TOOL_NAME, RULE_TOOL_NAME } from "./compress-tool.js";
import { effectiveBlockOpsConfig } from "./acp-block-ops.js";
import { effectiveRulesEnabled } from "./rules-feature.js";
import { ccrEnabled, retrieveToolName } from "./store.js";
import { log as loggerLog } from "./logger.js";
import type { Session } from "./session.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";

const EFFECTIVE_ABSORB_KEY = "effectiveAbsorb";

export function absorbEnabled(config: Config): boolean {
    return config.absorb?.enabled === true;
}

export function absorbToolName(config: Config): string {
    return config.absorb?.toolName ?? ABSORB_TOOL_NAME;
}

// The kernel's ACP_TOOL_NAMES deliberately excludes absorb (hosts register it
// opt-in), so adjudication must check the resolved config alongside the static
// set. Two config sources exist: wire paths carry the per-request resolved
// Config, while the plugin tool API resolves sessions without a request
// context and falls back to the base kernel Config — prepare* therefore stores
// the last resolved absorb block per session for that path to read.
export function effectiveAbsorbConfig(session: Session | undefined, fallback: Config): AbsorbConfig | undefined {
    const meta = session?.metadata[EFFECTIVE_ABSORB_KEY];
    if (meta && typeof meta === "object" && typeof (meta as AbsorbConfig).enabled === "boolean") {
        return meta as AbsorbConfig;
    }
    return fallback.absorb;
}

export function storeEffectiveAbsorb(session: Session, config: Config): void {
    session.metadata[EFFECTIVE_ABSORB_KEY] = config.absorb ?? null;
}

interface ProxyToolIdentityOptions {
    absorbName?: string;
    retrieveName?: string;
    isProxyTool?: (name: string) => boolean;
}

type ProxyToolKind =
    | "compress"
    | "decompress"
    | "search_context"
    | "acp_status"
    | "acp_cache"
    | "read_original_image"
    | "acp_retire"
    | "acp_restore"
    | "acp_rewrite"
    | "absorb"
    | "rule"
    | "retrieve";

export interface ProxyToolResolution {
    kind: ProxyToolKind;
    /** Whether the feature gate allows execution. Unarmed opt-in tools still
     *  carry a known identity (block ops answer a "not enabled" receipt;
     *  disabled absorb/rule/retrieve answer Unknown for legacy parity). */
    armed: boolean;
}

const CORE_PROXY_TOOL_KINDS = new Map<string, ProxyToolKind>([
    ["compress", "compress"],
    ["decompress", "decompress"],
    ["search_context", "search_context"],
    ["acp_status", "acp_status"],
    ["acp_cache", "acp_cache"],
]);

const BLOCK_OP_KINDS = new Map<string, ProxyToolKind>([
    ["acp_retire", "acp_retire"],
    ["acp_restore", "acp_restore"],
    ["acp_rewrite", "acp_rewrite"],
]);

function staticProxyToolKind(name: string, options: ProxyToolIdentityOptions = {}): ProxyToolKind | undefined {
    const coreKind = CORE_PROXY_TOOL_KINDS.get(name);
    if (coreKind !== undefined) return coreKind;
    if (name === READ_ORIGINAL_IMAGE_TOOL_NAME) return "read_original_image";
    const blockKind = BLOCK_OP_KINDS.get(name);
    if (blockKind !== undefined) return blockKind;
    if (name === RULE_TOOL_NAME) return "rule";
    if (name === RETRIEVE_TOOL_NAME || (options.retrieveName !== undefined && name === options.retrieveName)) return "retrieve";
    if (options.absorbName !== undefined && name === options.absorbName) return "absorb";
    return undefined;
}

// Single source of truth for proxy-tool names on wire adapters. Unlike
// isProxyToolFor below (which adjudicates whether an opt-in feature is
// armed), adapters must recognize every proxy-capable name so a call can never
// raw-replay to the client; core then returns the feature-disabled receipt.
export function isProxyToolIdentity(name: string, options: ProxyToolIdentityOptions = {}): boolean {
    return staticProxyToolKind(name, options) !== undefined || options.isProxyTool?.(name) === true;
}

export function resolveProxyToolFor(name: string, session: Session | undefined, config: Config): ProxyToolResolution | undefined {
    const coreKind = CORE_PROXY_TOOL_KINDS.get(name);
    if (coreKind !== undefined) return { kind: coreKind, armed: true };
    // #3400: acp_read_original_image executes server-side on EVERY lane — even
    // where it is not registered in the manifest (codex) a hallucinated call
    // must never reach the client as an unsupported tool.
    if (name === READ_ORIGINAL_IMAGE_TOOL_NAME) return { kind: "read_original_image", armed: true };
    const absorb = effectiveAbsorbConfig(session, config);
    if (absorb?.enabled === true && name === (absorb.toolName ?? ABSORB_TOOL_NAME)) return { kind: "absorb", armed: true };
    // #5765: opt-in block ops (config.blockOps.enabled) — same adjudication
    // pattern as absorb above.
    const blockKind = BLOCK_OP_KINDS.get(name);
    if (blockKind !== undefined) {
        return { kind: blockKind, armed: effectiveBlockOpsConfig(session, config)?.enabled === true };
    }
    if (name === RULE_TOOL_NAME) {
        return { kind: "rule", armed: effectiveRulesEnabled(session, config) };
    }
    if (name === retrieveToolName(session)) {
        return { kind: "retrieve", armed: ccrEnabled(session) };
    }
    return undefined;
}

export function isProxyToolFor(name: string, session: Session | undefined, config: Config): boolean {
    return resolveProxyToolFor(name, session, config)?.armed === true;
}

// Per-turn view transform: drop absorbed tool-call/result pairs, then append
// the forced [ACP absorb] instruction to every eligible large tool result.
// Hiding is unconditional so recorded absorptions stay hidden even if the
// feature is disabled mid-session; prompting self-gates inside the kernel on
// config.absorb.enabled (processTurn already injects markers from the same
// config — the append here is an idempotent safety net). Returns a new array
// that shares message refs with the input.
export function applyAbsorbView(messages: CoreMessage[], state: CompressionState, config: Config, tokenCount: number): CoreMessage[] {
    const hidden = hideAbsorbedMessages(messages, state);
    const prompted = appendAbsorbPrompts(hidden, state, config, tokenCount, defaultCountTokens);
    return prompted.messages;
}

// The wire judge needs the exact expected instruction, never a text-based
// exemption. Only project a suffix when this turn emitted the SAME result,
// call, original bytes, ref, token estimate and configured tool name.
export function absorbJudgeBaseline(
    baseline: readonly CoreMessage[] | undefined,
    entry: readonly CoreMessage[],
    visible: readonly CoreMessage[],
    state: CompressionState,
    config: Config,
    renderTailStart?: number,
): { judgeBaseline?: readonly CoreMessage[]; renderTailStart?: number } {
    // The renderer hides recorded pairs even after prompting is disabled.
    // Use the kernel's exchange proof again on the independent baseline, and
    // keep both halves in the comparison if either half is still visible.
    if (state.absorbed?.length) {
        const shown = new Set(visible.map(m => m.id));
        const absorbed = state.absorbed.filter(r => !shown.has(r.callMessageId) && !shown.has(r.resultMessageId));
        const before = baseline ?? entry;
        if (absorbed.length) {
            const kept = hideAbsorbedMessages(before.slice(), { ...state, absorbed });
            if (kept.length !== before.length) {
                if (renderTailStart !== undefined) {
                    let pos = 0;
                    for (let i = 0; i < renderTailStart && i < before.length; i++) {
                        if (kept[pos] === before[i]) pos++;
                    }
                    renderTailStart = pos;
                }
                baseline = kept;
            }
        }
    }
    if (!absorbEnabled(config)) return { judgeBaseline: baseline, renderTailStart };
    const candidates = new Map<string, CoreMessage>();
    for (const m of visible) {
        if (m.contentType === "tool-result" && m.text?.includes(ABSORB_PROMPT_MARKER)) candidates.set(m.id, m);
    }
    if (!candidates.size) return { judgeBaseline: baseline, renderTailStart };
    const source = baseline ?? entry;
    let result: CoreMessage[] | undefined;
    for (let i = 0; i < source.length; i++) {
        const m = source[i];
        const shown = candidates.get(m.id);
        if (!shown || m.contentType !== "tool-result" || !m.toolCallId || m.toolCallId !== shown.toolCallId) continue;
        const ref = state.messageRefs.byRaw[m.id];
        const raw = m.text ?? "";
        if (!ref || raw.includes(ABSORB_PROMPT_MARKER)) continue;
        const expected = raw + "\n\n" + buildAbsorbPrompt(ref, defaultCountTokens(raw), absorbToolName(config));
        if (shown.text === expected) (result ??= source.slice())[i] = { ...m, text: expected };
    }
    return { judgeBaseline: result ?? baseline, renderTailStart };
}

type AbsorbExecCtx = {
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log?: (msg: string) => void;
};

// Execute one absorb call against the session (streaming loop, JSON rewrite
// and the plugin tool API share this). Returns model-facing result text;
// failures carry FAILED so visibility markers render ❌ and the loop's
// repeat-failure guard reasons about them uniformly with compress failures.
export function executeAbsorb(args: unknown, callId: string | undefined, absorb: AbsorbConfig, ctx: AbsorbExecCtx): ProxyToolResult {
    const log = ctx.log ?? ((msg: string) => loggerLog("info", msg));
    const parsed = parseAbsorbInput(args, callId, (w) => log(`[acp-absorb] ${w}`));
    if (!parsed) {
        return toolFail('[absorb FAILED: invalid input — expected { ref: "mNNNNN", summary: "..." }]');
    }
    const before = ctx.session.state.absorbed?.length ?? 0;
    let outcome: AbsorbOutcome;
    try {
        outcome = applyAbsorb({
            ref: parsed.ref,
            summary: parsed.summary,
            absorbCallId: parsed.absorbCallId,
            messages: ctx.messages,
            state: ctx.session.state,
            config: { ...ctx.config, absorb },
        });
    } catch (err) {
        log(`[acp-absorb] error: ${String(err)}`);
        return toolFail(`[absorb FAILED: ${String(err)}]`);
    }
    ctx.session.state = outcome.state;
    if (!outcome.ok) {
        log(`[acp-absorb] ${outcome.resultText}`);
        // #false-ad-audit: resultText already opens with its own verb
        // ("absorb failed: …") — the old `[absorb FAILED: absorb failed: …]`
        // double prefix made models read the surface twice.
        return toolFail(outcome.resultText.toLowerCase().startsWith("absorb failed") ? outcome.resultText : `[absorb FAILED: ${outcome.resultText}]`);
    }
    // ok=true also covers the no-op re-absorb ("already absorbed"); detect a
    // real absorption by the appended record so credits net exactly once.
    const records = outcome.state.absorbed ?? [];
    const record = records.length > before ? records[records.length - 1] : undefined;
    if (record) {
        // Same credit netting as compress (#252): the re-request re-sends the
        // unfolded history, so usage reports over-report until the next
        // prepare hides the pair.
        ctx.session.stats.compressCreditTokens = (ctx.session.stats.compressCreditTokens ?? 0) + record.tokensReclaimed;
        ctx.session.stats.lastInputTokens = Math.max(0, ctx.session.stats.lastInputTokens - record.tokensReclaimed);
        log(`[acp-absorb] ${outcome.resultText} (credit -${record.tokensReclaimed} tok)`);
    } else {
        log(`[acp-absorb] ${outcome.resultText}`);
    }
    return toolOk(outcome.resultText);
}
