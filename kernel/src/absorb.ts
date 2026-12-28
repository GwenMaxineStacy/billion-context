import { ExchangeIds, ToolExchanges } from "./tool-pairs.js";
import { hasGoogleSignature } from "./wire/bili-message.js";
import { rawForRef, refForRaw, BLOCKED_REF } from "./refs.js";
import { ACP_TOOL_NAMES, ABSORB_TOOL_NAME, BLOCK_OP_TOOL_NAMES } from "./compress-tools.js";
import { isStoredPlaceholderText } from "./ccr.js";
import {
  collectFailedCompressCallIds,
  collectLatestProtected,
  collectProtectedToolCallIds,
  hasMediaPayload,
  isMessageLatestProtected,
  isMessageProtectedWithPairing,
  matchToolPattern,
  type LatestProtected,
} from "./protected.js";
import type {
  AbsorbConfig,
  AbsorbRecord,
  Config,
  CompressionState,
  CoreMessage,
} from "./types.js";

/**
 * Instant tool-result absorption ("absorb") — the middle layer between
 * "let output pile up until a 50K-token nudge fires" and "the model can't
 * work at a 10K window". When enabled, the kernel appends a FORCED prompt to
 * every eligible large tool result demanding the model immediately distill it
 * via absorb({ ref, summary }); the original tool-call + tool-result pair is
 * then hidden from all subsequent turns, leaving the model's absorb call as
 * the durable record. Absorb calls are ordinary messages: the regular
 * compression pipeline can fold them later (orthogonal by design).
 */

export const ABSORB_PROMPT_MARKER = "[ACP absorb]";

export const DEFAULT_ABSORB_CONFIG: AbsorbConfig = {
  enabled: false,
  toolName: ABSORB_TOOL_NAME,
  // Raised 1000 → 4000 (issue #352): lossless CCR takes over large-result
  // handling; absorb's forced distillation only fires above the new bar.
  minToolTokens: 4000,
  contextThresholdPct: 0,
  excludeTools: [],
};

export function resolveAbsorbConfig(config: Config): AbsorbConfig {
  return { ...DEFAULT_ABSORB_CONFIG, ...(config.absorb ?? {}) };
}

function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 10000) return (tokens / 1000).toFixed(1) + "K";
  return Math.round(tokens / 1000) + "K";
}

export function buildAbsorbPrompt(
  ref: string,
  tokens: number,
  toolName: string = ABSORB_TOOL_NAME,
): string {
  return (
    `${ABSORB_PROMPT_MARKER} This tool result (~${formatTokenCount(tokens)} tokens) will be REMOVED from context. ` +
    `Your IMMEDIATE next action: call ${toolName}({ ref: "${ref}", summary: "..." }) — summary = distilled essentials only ` +
    `(outcome, key values, exact paths:lines, error text verbatim, decisions). ` +
    `Afterwards work from your summary; do NOT re-run this tool. ` +
    `If the result contains nothing you need, call ${toolName} with summary "(nothing needed)".`
  );
}

/** System-prompt section for adapters with absorb enabled. */
export function buildAbsorbSystemPrompt(
  toolName: string = ABSORB_TOOL_NAME,
): string {
  return `INSTANT TOOL-RESULT ABSORPTION (${toolName})

Some tool results end with a ${ABSORB_PROMPT_MARKER} instruction. When you see one, your IMMEDIATE next action must be calling ${toolName}({ ref, summary }) — distill that tool result's essentials into summary: outcome, key values, exact paths:lines, error text verbatim, decisions. The original output is then removed from context; your ${toolName} summary becomes the only durable record of it, so distill carefully. Never call another tool or answer the user before absorbing a marked result. Do not re-run the original tool afterwards — work from your summary. ${toolName} calls are ordinary context: the regular compression system may fold them later like any other message.`;
}

function isAcpOrConfiguredTool(
  toolName: string | undefined,
  cfg: AbsorbConfig,
): boolean {
  if (!toolName) return false;
  if (toolName === cfg.toolName) return true;
  // #5765: opt-in block ops are out of ACP_TOOL_NAMES but still bili-owned —
  // their receipts must not become absorb candidates when the feature is on.
  return ACP_TOOL_NAMES.has(toolName) || BLOCK_OP_TOOL_NAMES.has(toolName);
}

const NO_PROTECTED_CALLS = new Set<string>();

/** True when a tool-result message is in scope for absorption prompting:
 *  a tool-result of a non-ACP, non-excluded, non-protected tool. */
export function isAbsorbCandidate(
  msg: CoreMessage,
  config: Config,
  latest?: LatestProtected,
  protectedCallIds?: Set<string>,
  failedCompressCallIds?: Set<string>,
): boolean {
  return msg.contentType === "tool-result" &&
    !absorbRefusal(msg, config, latest, protectedCallIds, failedCompressCallIds);
}

// Only prompt thresholds are advisory. Direct execution uses exactly the
// same hard gates, including the matched call's name on nameless results.
function absorbRefusal(
  msg: CoreMessage,
  config: Config,
  latest?: LatestProtected,
  protectedCallIds?: Set<string>,
  failedCompressCallIds?: Set<string>,
): string | undefined {
  const cfg = resolveAbsorbConfig(config);
  if (!msg.toolCallId) return "has no tool-call id — cannot pair it for hiding";
  if (isStoredPlaceholderText(msg.text ?? "")) return "is a stored placeholder";
  if (hasGoogleSignature(msg)) return "carries a signed result";
  if (cfg.mediaOnly && !hasMediaPayload(msg)) return "carries no media payload (compress.absorb.mediaOnly)";
  const exchanges = protectedCallIds instanceof ExchangeIds ? protectedCallIds.exchanges : undefined;
  const call = exchanges?.callFor(msg);
  for (const name of [msg.toolName, call?.toolName]) {
    if (isAcpOrConfiguredTool(name, cfg)) return "is an ACP-managed tool result";
    if (name && cfg.excludeTools.some(pattern => matchToolPattern(name, pattern)))
      return "is excluded by compress.absorb.excludeTools";
  }
  if (exchanges && (exchanges.ambiguous.has(exchanges.key(msg)) ||
      exchanges.repeatedResults.has(exchanges.key(msg)))) return "has ambiguous tool-call pairing";
  if (isMessageProtectedWithPairing(
    msg, config, protectedCallIds ?? NO_PROTECTED_CALLS, failedCompressCallIds,
  ) || (latest && isMessageLatestProtected(msg, latest))) return "is a protected tool result";
}

// Resolve both endpoints in THIS view. A durable record is a claim, not
// permission to hide an arbitrary message later carrying either id.
function absorbPairs(messages: readonly CoreMessage[], exchanges: ToolExchanges) {
  const positions = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const id = messages[i]!.id;
    positions.set(id, positions.has(id) ? -1 : i);
  }
  function pairedCall(result: CoreMessage): CoreMessage | undefined {
    if (!result.id || result.role !== "tool" || result.contentType !== "tool-result" ||
        !result.toolCallId || hasGoogleSignature(result)) return;
    const call = exchanges.callFor(result);
    // Standalone kernel hosts may use role "tool" for both endpoints (#3939).
    if (!call?.id || call.toolCallId !== result.toolCallId || (call.role !== "assistant" && call.role !== "tool") ||
        exchanges.repeatedResults.has(exchanges.key(result)) || hasGoogleSignature(call)) return;
    const start = positions.get(call.id) ?? -1;
    const end = positions.get(result.id) ?? -1;
    if (start >= 0 && end > start) return call;
  }
  function matches(record: AbsorbRecord): boolean {
    const result = messages[positions.get(record.resultMessageId) ?? -1];
    return !!result && !!record.callMessageId && record.toolCallId === result.toolCallId &&
      pairedCall(result)?.id === record.callMessageId;
  }
  // When a prior call is outside this window, the nearest call with a
  // recycled toolCallId cannot prove that the old pairing was wrong.
  function unresolved(record: AbsorbRecord): boolean {
    return !!record.callMessageId && (positions.get(record.callMessageId) ?? -1) < 0;
  }
  return { pairedCall, matches, unresolved };
}

/** Drop tool-call + tool-result pairs recorded in state.absorbed. Both halves
 *  go together so the provider-visible conversation stays structurally valid;
 *  prune's orphan stripping cleans up any straddling leftovers. */
export function hideAbsorbedMessages(
  messages: CoreMessage[],
  state: CompressionState,
): CoreMessage[] {
  const records = state.absorbed ?? [];
  if (records.length === 0) return messages;
  const pairs = absorbPairs(messages, new ToolExchanges(messages));
  const hidden = new Set<string>();
  for (const record of records) {
    if (!pairs.matches(record)) continue;
    hidden.add(record.callMessageId);
    hidden.add(record.resultMessageId);
  }
  return hidden.size ? messages.filter((msg) => !hidden.has(msg.id)) : messages;
}

export interface AppendAbsorbPromptsResult {
  messages: CoreMessage[];
  promptedCount: number;
}

/** Append the forced absorb prompt to every eligible, un-absorbed, large
 *  tool result in the visible view. Per-turn view-only text (never persisted
 *  by the kernel): the prompt re-appears each turn until the model absorbs,
 *  and disappears once the pair is hidden by hideAbsorbedMessages. */
export function appendAbsorbPrompts(
  messages: CoreMessage[],
  state: CompressionState,
  config: Config,
  tokenCount: number,
  countTokens: (text: string) => number,
): AppendAbsorbPromptsResult {
  const cfg = resolveAbsorbConfig(config);
  if (!cfg.enabled) return { messages, promptedCount: 0 };

  const limit = config.modelContextLimit;
  if (
    cfg.contextThresholdPct > 0 &&
    limit > 0 &&
    tokenCount < cfg.contextThresholdPct * limit
  ) {
    return { messages, promptedCount: 0 };
  }

  let promptedCount = 0;
  const latest = collectLatestProtected(messages, config);
  const failedCompressCallIds = collectFailedCompressCallIds(messages, config);
  const protectedCallIds = collectProtectedToolCallIds(messages, config, failedCompressCallIds);
  const pairs = absorbPairs(messages, failedCompressCallIds.exchanges);
  const absorbedIds = new Set((state.absorbed ?? []).filter(r => pairs.matches(r) || pairs.unresolved(r)).map(r => r.resultMessageId));
  const out = messages.map((msg) => {
    if (
      !isAbsorbCandidate(
        msg,
        config,
        latest,
        protectedCallIds,
        failedCompressCallIds,
      )
    )
      return msg;
    if (absorbedIds.has(msg.id) || !pairs.pairedCall(msg)) return msg;
    const text = msg.text ?? "";
    if (text.includes(ABSORB_PROMPT_MARKER)) return msg;
    const tokens = countTokens(text);
    // #3402: image bytes are not in msg.text, so countTokens(text) never reaches
    // minToolTokens for a media result — exempt it or the feature is dead.
    const mediaExempt = cfg.mediaOnly && hasMediaPayload(msg);
    if (!mediaExempt && tokens < cfg.minToolTokens) return msg;
    const ref = refForRaw(state.messageRefs, msg.id);
    if (!ref || ref === BLOCKED_REF) return msg;
    promptedCount++;
    return {
      ...msg,
      text: text + "\n\n" + buildAbsorbPrompt(ref, tokens, cfg.toolName),
    };
  });
  return { messages: out, promptedCount };
}

export interface ParsedAbsorb {
  ref: string;
  summary: string;
  absorbCallId?: string;
}

/** Lenient parse of an absorb tool-call argument object. Accepts `ref`
 *  spellings ref/messageId/of and summary spellings summary/content, plus a
 *  JSON-encoded string payload (stringifying providers). */
export function parseAbsorbInput(
  input: unknown,
  callId?: string,
  onWarn?: (message: string) => void,
): ParsedAbsorb | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed && typeof parsed === "object") {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = null;
    }
  } else if (input && typeof input === "object") {
    obj = input as Record<string, unknown>;
  }
  if (!obj) {
    onWarn?.(`[acp-absorb-input] rejected: not an object (${typeof input})`);
    return null;
  }
  const ref = pickString(obj, "ref", "messageId", "of");
  const summary = pickString(obj, "summary", "content");
  if (typeof ref !== "string" || typeof summary !== "string") {
    onWarn?.(
      `[acp-absorb-input] rejected: need ref (string) + summary (string); keys: ${Object.keys(obj).join(",")}`,
    );
    return null;
  }
  return {
    ref: ref.trim(),
    summary,
    ...(callId ? { absorbCallId: callId } : {}),
  };
}

function pickString(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export interface AbsorbInput {
  ref: string;
  summary: string;
  absorbCallId?: string;
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  countTokens?: (text: string) => number;
}

export interface AbsorbOutcome {
  state: CompressionState;
  ok: boolean;
  resultText: string;
}

/** Apply a model-issued absorb call: validate the target tool-result, record
 *  the absorption in state, and report. The pair is hidden on the NEXT
 *  processTurn (hideAbsorbedMessages), never mid-turn. */
export function applyAbsorb(input: AbsorbInput): AbsorbOutcome {
  const countTokens =
    input.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  const summary = input.summary?.trim() ?? "";
  if (!summary) {
    return {
      state: input.state,
      ok: false,
      resultText:
        "absorb failed: summary is empty — provide the distilled key info of the tool result.",
    };
  }

  const rawId = rawForRef(input.state.messageRefs, input.ref.trim());
  if (!rawId) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} does not exist in this session (it may be hidden, already compressed, or stale).`,
    };
  }
  const target = input.messages.find((m) => m.id === rawId);
  const records = input.state.absorbed ?? [];
  const prior = records.find((record) => record.resultMessageId === rawId);
  const unchanged = () => ({
    state: input.state,
    ok: true,
    resultText: `already absorbed (${input.ref}) — no change.`,
  });
  if (!target) {
    // A replay can omit both endpoints after a successful hide. A partial
    // exchange is never sufficient evidence to hide its remaining half.
    if (prior?.callMessageId && prior.callMessageId !== rawId && prior.toolCallId &&
        !input.messages.some(m => m.id === prior.callMessageId)) return unchanged();
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} is not visible in this session (hidden or compressed).`,
    };
  }
  if (target.contentType !== "tool-result") {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} is a ${target.contentType}, not a tool result.`,
    };
  }
  const failed = collectFailedCompressCallIds(input.messages, input.config);
  const pairs = absorbPairs(input.messages, failed.exchanges);
  if (prior && records.some(r => r.resultMessageId === rawId && pairs.matches(r))) return unchanged();
  if (prior && records.some(r => r.resultMessageId === rawId && pairs.unresolved(r))) {
    return { state: input.state, ok: false, resultText: `absorb failed: ${input.ref} has no unique, unsigned tool-call pair.` };
  }
  const refusal = absorbRefusal(
    target, input.config, collectLatestProtected(input.messages, input.config),
    collectProtectedToolCallIds(input.messages, input.config, failed), failed,
  );
  if (refusal || !target.toolCallId) {
    return { state: input.state, ok: false, resultText: `absorb failed: ${input.ref} ${refusal}.` };
  }
  const call = pairs.pairedCall(target);
  if (!call) {
    return { state: input.state, ok: false, resultText: `absorb failed: ${input.ref} has no unique, unsigned tool-call pair.` };
  }
  const tokens = countTokens(target.text ?? "");
  const summaryTokens = countTokens(summary);

  const record: AbsorbRecord = {
    toolCallId: target.toolCallId,
    callMessageId: call.id,
    resultMessageId: target.id,
    ...(input.absorbCallId ? { absorbCallId: input.absorbCallId } : {}),
    summary,
    tokensReclaimed: tokens,
    createdAt: Date.now(),
  };
  const state: CompressionState = {
    ...input.state,
    // The result already contributed its credit. Repair the stale pairing
    // in place without publishing a second credit to the host.
    absorbed: [...(prior ? records.filter(r => r.resultMessageId !== rawId) : records), record],
    stats: prior ? input.state.stats : {
      ...input.state.stats,
      absorbedTokens: (input.state.stats.absorbedTokens ?? 0) + tokens,
    },
    // #3939 ⑤: the absorb call is a deliberate history-rewriting action (a
    // fold-class boundary, same family as applyCompression) — release the
    // view latch here so the hide lands THIS turn, not at some later fold.
    // Keeps absorb's instant-reclaim contract; quiet turns stay latched.
    viewLatches: undefined,
  };

  const bloat =
    summaryTokens >= tokens && tokens > 0
      ? ` WARNING: your summary (~${formatTokenCount(summaryTokens)} tokens) is not smaller than the original (~${formatTokenCount(tokens)} tokens) — distill harder next time.`
      : "";
  return {
    state,
    ok: true,
    resultText: `absorbed ${input.ref} (~${formatTokenCount(tokens)} tokens → summary ~${formatTokenCount(summaryTokens)}). The original tool output is now hidden; your summary is the durable record.${bloat}`,
  };
}
