import { createHash, randomUUID } from "node:crypto";
import type { CompressionBlock } from "acp-kernel";
import { evidenceInputBaseline, type Session } from "./session.js";
import { codexCompactMode as knobCodexCompactMode } from "./knobs.js";

// #3686: the x-bili-plugin marker name is read DIRECTLY here instead of via
// plugin.js — plugin.ts reaches this module's top-level constants through
// loop/tag-echo-filter.ts, so importing it back would close an ESM cycle and
// crash on the TDZ of CODEX_FORGED_HANDOFF_HEADER. Same discipline as
// session-id.ts / anon-provenance.ts reading the wire literal.
const BILI_PLUGIN_MARKER = "x-bili-plugin";

function declaredPluginAgent(headers: Record<string, string | string[] | undefined>): string | undefined {
    const v = headers[BILI_PLUGIN_MARKER];
    const s = Array.isArray(v) ? v[0] : v;
    const t = typeof s === "string" ? s.trim() : undefined;
    return t !== undefined && t.length > 0 ? t : undefined;
}

export const CODEX_COMPACT_ID_PREFIX = "fc_bili_";
export const CODEX_COMPACT_SENTINEL = "bili:acp:";

const CODEX_UA_PREFIXES = ["codex_cli_rs/", "codex_exec/", "codex desktop/"];

/** Explicit Codex wire protocol headers emitted by `codex-rs` across CLI,
 *  Desktop, and `codex app-server` embedded hosts (e.g. Orca `orca_desktop`,
 *  VS Code, Cursor, JetBrains). */
const CODEX_PROTOCOL_HEADERS = [
    "x-codex-turn-metadata",
    "x-codex-beta-features",
    "x-codex-window-id",
    "x-codex-sandbox",
    "x-openai-internal-codex-responses-lite",
    "x-openai-subagent",
] as const;

/** `codex-rs` `default_client.rs::get_codex_user_agent()` deterministic 4-part
 *  envelope when an embedded `codex app-server` host overrides `originator`
 *  via `initialize.clientInfo` (e.g.
 *  `orca_desktop/0.179.0 (Windows 10.0.26300; x86_64) unknown (orca_desktop; 0.0.0)`).
 *  Matches ONLY the full 4-segment `codex-rs` structure so browsers (`Mozilla/5.0 ...`),
 *  SDKs (`openai-node/3.0`, `node-fetch/3.1`), and arbitrary relays (`x-codex/1.0`,
 *  `CodeXchange/1.0`, `my-ide/2.0 vendor/codex-wrapper/1.0`) never false-positive. */
const CODEX_APP_SERVER_UA_RE =
    /^[A-Za-z0-9._-]+\/\d+\.\d+\.\d+[^\s]* \([^;()]+\s*;\s*[^;()]+\) \S+ \([A-Za-z0-9._ -]+;\s*[^;()]+\)$/;

export type CodexCompactMode = "intercept" | "takeover" | "pass";

// Read per-request (not cached at startup) so a running proxy can flip the
// kill-switch without a restart (env BILI_CODEX_COMPACT or config codexCompact).
export function codexCompactMode(): CodexCompactMode {
    return knobCodexCompactMode();
}

export function codexCompactIntercepts(mode: CodexCompactMode = codexCompactMode()): boolean {
    return mode === "intercept" || mode === "takeover";
}

function hasNonEmptyHeaderValue(headers: Record<string, string | string[] | undefined>, key: string): boolean {
    const raw = headers[key];
    const s = Array.isArray(raw) ? raw[0] : raw;
    return typeof s === "string" && s.trim().length > 0;
}

// The `originator` header is sent by `codex-rs` for non-default thread
// originators (`codex app-server` embedded hosts such as Orca `orca_desktop`),
// while standalone CLI/Desktop builds carry a `codex*` User-Agent and/or
// explicit `x-codex-*` protocol headers. Combine all three authoritative
// `codex-rs` wire signals here so embedded `codex app-server` sessions get the
// exact same window alignment, tool-injection guards, proactive preflight
// takeover, and compaction interception as standalone Codex CLI/Desktop.
export function isCodexClient(headers: Record<string, string | string[] | undefined>): boolean {
    for (const h of CODEX_PROTOCOL_HEADERS) {
        if (hasNonEmptyHeaderValue(headers, h)) return true;
    }
    if (
        hasNonEmptyHeaderValue(headers, "originator") &&
        (hasNonEmptyHeaderValue(headers, "session-id") ||
            hasNonEmptyHeaderValue(headers, "session_id") ||
            hasNonEmptyHeaderValue(headers, "thread-id"))
    ) {
        return true;
    }
    const ua = headers["user-agent"];
    if (!ua) return false;
    const s = Array.isArray(ua) ? ua[0] : ua;
    if (typeof s !== "string") return false;
    const trimmed = s.trim();
    if (CODEX_UA_PREFIXES.some((p) => trimmed.toLowerCase().startsWith(p))) return true;
    if (trimmed.split(/\s+/).some((t) => t.startsWith("codex"))) return true;
    return CODEX_APP_SERVER_UA_RE.test(trimmed);
}

/** #3686: HOST-POLICY codex identity — deliberately distinct from the
 *  wire-profile isCodexClient above. An explicit bili plugin marker declares
 *  the requesting host authoritatively: a native host that ships a
 *  codex-shaped UA for relay compatibility (pi over a strict codex relay) is
 *  still THAT host, and must not inherit codex-only compaction policy (the 0.9
 *  health bar, forge/reconcile lanes, CCR/image disarm, compact-trigger
 *  dispatch, codex-table window alignment, instructions-fingerprint keying).
 *  No marker → fall back to the UA/header signal above, so headerless
 *  clients keep their detection unchanged. Wire-shape decisions (the
 *  preflight summary payload's codex CLI signature, #2733) stay on the raw
 *  isCodexClient: the relay validates what the presented bytes claim, not who
 *  bili believes is home. */
export function isCodexHost(headers: Record<string, string | string[] | undefined>): boolean {
    const agent = declaredPluginAgent(headers);
    if (agent !== undefined) return agent === "codex";
    return isCodexClient(headers);
}

/** #3686: whether the codex-intercept health bar (CODEX_COMPACT_HEALTH_RATIO)
 *  applies to this request — the single gate behind every lowered-bar site
 *  (preflight overflow target, growth-fold nudge caps). */
export function codexHealthBarApplies(headers: Record<string, string | string[] | undefined>): boolean {
    return isCodexHost(headers) && codexCompactIntercepts();
}

export function hasCompactionTrigger(input: unknown): boolean {
    if (!Array.isArray(input)) return false;
    const last = input[input.length - 1] as { type?: unknown } | undefined;
    return last?.type === "compaction_trigger";
}

// #3008: codex's local inline auto-compact (compact.rs
// run_inline_auto_compact_task, observed rust-v0.162.1) travels as an
// ORDINARY turn — full history + the SUMMARIZATION_PROMPT template as the
// last user message. No trigger field, no dedicated endpoint: the only wire
// signature is the prompt text itself. Anchor on the immutable first line of
// codex's built-in template (prompts/templates/compact/prompt.md, versioned
// here like the #2372 summary prefix). A user-overridden compact_prompt no
// longer matches and falls back to verbatim passthrough (documented, not
// silently wrong).
export const CODEX_COMPACT_PROMPT_ANCHOR = "You are performing a CONTEXT CHECKPOINT COMPACTION.";

function messageItemText(content: unknown): string | undefined {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return undefined;
    const parts: string[] = [];
    for (const part of content) {
        const p = part as { type?: unknown; text?: unknown } | null;
        if (p && typeof p === "object" && typeof p.text === "string" &&
            (p.type === "input_text" || p.type === "output_text" || p.type === "text" || p.type === undefined)) {
            parts.push(p.text);
        }
    }
    return parts.length > 0 ? parts.join("") : undefined;
}

// True when the LAST message item in input[] is a user message opening with
// the built-in auto-compact template. Scanning backwards keeps mid-history
// quotes out: only the final user message can be the live compaction turn
// (the template is recorded as the last input item before the request is
// sent). A trailing non-user message (assistant/developer) disqualifies.
export function hasCompactionPrompt(input: unknown): boolean {
    if (!Array.isArray(input)) return false;
    for (let i = input.length - 1; i >= 0; i--) {
        const item = input[i] as { type?: unknown; role?: unknown; content?: unknown } | undefined;
        if (!item || typeof item !== "object" || item.type !== "message") continue;
        if (item.role !== "user") return false;
        const text = messageItemText(item.content);
        return typeof text === "string" && text.trimStart().startsWith(CODEX_COMPACT_PROMPT_ANCHOR);
    }
    return false;
}

// #2372: codex's LOCAL auto-compaction (rollout event type:"compacted") never
// transits the proxy — no compaction_trigger item, no /responses/compact
// call. The proxy only sees the aftermath: the next request replays
// [compaction summary, retained tail…]. Codex's summary template opens with
// this fixed header (codex-rs core-coder); versioned here like the dsh
// instruction prefix (#970) — the drift test pins the exact bytes.
export const CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX = "Another language model started to solve this problem and produced a summary";

// The #2372 signature is TWO content signals together: this template heading
// a resent message AND the fold coverage decimated below. Either alone is
// ambiguous (a user pasting template text, or ordinary #1195 churn); together
// they mean codex replaced the folded head locally and the ACP substrate must
// rebase onto the compacted view. 8 ≈ the resume-prefix floor; the majority
// arm keeps small tail-only gaps (client deletion, #1195) out.
export const CODEX_LOCAL_COMPACTION_MIN_MISSING = 8;

export function carriesCodexLocalCompactionSummary(msgs: readonly { text?: unknown }[]): boolean {
    return msgs.some((m) => typeof m.text === "string" && m.text.startsWith(CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX));
}

export function carriesNewCodexLocalCompactionSummary(
    msgs: readonly { id?: unknown; text?: unknown }[],
    knownIds: ReadonlySet<string>,
): boolean {
    return msgs.some(
        (m) =>
            typeof m.text === "string" &&
            m.text.startsWith(CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX) &&
            typeof m.id === "string" &&
            !knownIds.has(m.id),
    );
}

// Recognize a compaction item WE generated (id prefix or sentinel in the blob).
// Codex echoes it back in the next request; stripping it keeps the summary
// sourced from state (no double-count). Real OpenAI blobs carry neither marker,
// so they are left untouched.
export function isBiliCompactionItem(item: unknown): boolean {
    const it = item as { type?: unknown; id?: unknown; encrypted_content?: unknown } | null;
    if (!it || it.type !== "compaction") return false;
    if (typeof it.id === "string" && it.id.startsWith(CODEX_COMPACT_ID_PREFIX)) return true;
    if (typeof it.encrypted_content === "string" && it.encrypted_content.startsWith(CODEX_COMPACT_SENTINEL)) return true;
    return false;
}

/** Native opaque checkpoints are explicit epoch boundaries; never decode them.
 *  The last checkpoint identifies the current epoch across echoes and restarts. */
export function nativeCompactionKey(input: unknown): string | undefined {
    if (!Array.isArray(input)) return undefined;
    for (let i = input.length - 1; i >= 0; i--) {
        const item = input[i] as { type?: unknown; encrypted_content?: unknown } | null;
        if (!item || item.type !== "compaction" || isBiliCompactionItem(item)) continue;
        if (typeof item.encrypted_content !== "string" || item.encrypted_content.length === 0) continue;
        return createHash("sha256").update(item.encrypted_content).digest("hex");
    }
    return undefined;
}

export function stripBiliCompactionItems<T>(input: T[]): T[] {
    return input.filter((item) => !isBiliCompactionItem(item));
}

// The summary text a forged blob carries (sentinel-prefixed plaintext).
function extractBiliSummary(item: unknown): string | undefined {
    const it = item as { encrypted_content?: unknown } | null;
    if (!it || typeof it.encrypted_content !== "string") return undefined;
    if (!it.encrypted_content.startsWith(CODEX_COMPACT_SENTINEL)) return undefined;
    const text = it.encrypted_content.slice(CODEX_COMPACT_SENTINEL.length);
    return text.length > 0 ? text : undefined;
}

// An echoed fc_bili_ compaction item is REPLACED (in place) by a plain user
// message carrying the extracted summary — a history-borne handoff the kernel
// can fold again and codex's retention keeps. Rare bounded duplication (a
// block whose anchors survived the truncation also renders) is accepted over
// data loss. Marker items without an extractable blob (id-prefix-only, e.g.
// minted by an older build) are still dropped; real OpenAI blobs pass through
// untouched.
// #1634: exact handoff header the model sees on the responses wire; the
// output-side stripper keys off this constant (single source of truth).
export const CODEX_FORGED_HANDOFF_HEADER = "[bili] context summary after compaction:";

export function replaceBiliCompactionItems<T>(input: T[]): { items: T[]; replaced: number; dropped: number } {
    const items: T[] = [];
    let replaced = 0;
    let dropped = 0;
    for (const item of input) {
        if (!isBiliCompactionItem(item)) {
            items.push(item);
            continue;
        }
        const summary = extractBiliSummary(item);
        if (summary === undefined) {
            dropped++;
            continue;
        }
        items.push({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `${CODEX_FORGED_HANDOFF_HEADER}\n${summary}` }],
        } as T);
        replaced++;
    }
    return { items, replaced, dropped };
}

// Safety valve preconditions (#332): evaluable BEFORE the kernel transform so
// the pipeline can dispatch a compaction request (forge vs verbatim
// passthrough) before prepare/preflight touch payload or state. The client's
// own auto-compact point is NOT observable from the proxy and varies
// (78.7% of window observed in #3008); 90% stays bili's conservative backstop
// line, not a model of codex's internal threshold.
export const CODEX_COMPACT_HEALTH_RATIO = 0.9;

export function codexCompactGatePre(session: Session, effectiveLimit: number): boolean {
    if (effectiveLimit <= 0) return false;
    // Evidence-grade baseline only (#3008/#1492/#1839). Status can substitute
    // a local estimate after a send without usage. That estimate can cross the
    // threshold in either direction while the last measured usage is unchanged.
    if (evidenceInputBaseline(session.stats) >= effectiveLimit * CODEX_COMPACT_HEALTH_RATIO) return false;
    return session.state.blocks.some((b) => b.active);
}

// Full safety valve: forge only when the kernel transform also succeeded.
export function codexCompactGate(session: Session, effectiveLimit: number, transformOk: boolean): boolean {
    return transformOk && codexCompactGatePre(session, effectiveLimit);
}

/**
 * Native compaction takeover for a session that has already crossed its
 * compaction threshold but still has no active block to hand off (for
 * example after a restart that dropped block state, or when all prior
 * blocks were reaped). Codex decided to compact on its own — refusing to
 * forge because `codexCompactGatePre` also requires an active block would
 * silently forward the native compaction request upstream and lose the
 * reversible handoff. Existing sessions with an active block keep the #332
 * passthrough contract at/above the health threshold.
 *
 * The threshold honors both the conservative 90% backstop and Codex's own
 * `auto_compact_token_limit` when the model table/config exposes one.
 */
export function codexNativeCompactTakeover(
    session: Session,
    effectiveLimit: number,
    autoCompactLimit?: number,
): boolean {
    if (effectiveLimit <= 0) return false;
    if (session.state.blocks.some((b) => b.active)) return false;
    const baseline = evidenceInputBaseline(session.stats);
    if (baseline <= 0) return false;
    const health = effectiveLimit * CODEX_COMPACT_HEALTH_RATIO;
    const threshold = autoCompactLimit !== undefined && autoCompactLimit > 0
        ? Math.min(health, autoCompactLimit)
        : health;
    return baseline >= threshold;
}

// Minimal legal forged reply for the trigger form. Streaming: exactly one
// compaction output item + response.completed (codex's parser,
// codex-api/src/sse/responses.rs, ignores every other event kind and requires
// response.completed to parse with id + usage). Non-streaming: the JSON
// response shape {id, output, usage}.
export function buildTriggerForgeBody(
    summaryText: string,
    usage: { inputTokens: number; outputTokens: number; totalTokens: number },
    stream: boolean,
): { body: string; contentType: string } {
    const compactionItem = {
        type: "compaction",
        id: `${CODEX_COMPACT_ID_PREFIX}${randomUUID()}`,
        encrypted_content: `${CODEX_COMPACT_SENTINEL}${summaryText}`,
    };
    const usageJson = {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens,
    };
    const id = `resp_bili_${randomUUID()}`;
    if (!stream) {
        return {
            body: JSON.stringify({ id, output: [compactionItem], usage: usageJson }),
            contentType: "application/json",
        };
    }
    const frame1 = `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: compactionItem })}\n\n`;
    const frame2 = `data: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [compactionItem], usage: usageJson } })}\n\n`;
    return { body: frame1 + frame2, contentType: "text/event-stream" };
}

// Forged reply for the PROMPT form (#3008): the auto-compact request is a
// normal POST /v1/responses whose completion codex records item-by-item
// (session/turn.rs drain_to_completed — every output_item.done becomes a
// history item, then response.completed carries usage). The summary codex
// adopts = the last ASSISTANT message in that history, so we answer with
// exactly one assistant message item carrying bili's captured fold
// summaries. Codex then assembles its compacted payload as its own
// SUMMARY_PREFIX + this text — we must NOT pre-prefix it.
export function buildPromptForgeBody(
    summaryText: string,
    usage: { inputTokens: number; outputTokens: number; totalTokens: number },
    stream: boolean,
): { body: string; contentType: string } {
    const id = `resp_bili_${randomUUID()}`;
    const messageId = `msg_bili_${randomUUID()}`;
    const messageItem = {
        type: "message",
        id: messageId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: summaryText, annotations: [] }],
    };
    const usageJson = {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens,
    };
    if (!stream) {
        return {
            body: JSON.stringify({ id, object: "response", output: [messageItem], usage: usageJson }),
            contentType: "application/json",
        };
    }
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
    let body = "";
    body += frame({ type: "response.created", response: { id, status: "in_progress" } });
    body += frame({ type: "response.output_item.added", output_index: 0, item: { ...messageItem, status: "in_progress" } });
    body += frame({ type: "response.content_part.added", item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    body += frame({ type: "response.output_text.delta", item_id: messageId, output_index: 0, content_index: 0, delta: summaryText });
    body += frame({ type: "response.output_text.done", item_id: messageId, output_index: 0, content_index: 0, text: summaryText });
    body += frame({ type: "response.content_part.done", item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: summaryText, annotations: [] } });
    body += frame({ type: "response.output_item.done", output_index: 0, item: messageItem });
    body += frame({ type: "response.completed", response: { id, status: "completed", output: [messageItem], usage: usageJson } });
    body += "data: [DONE]\n\n";
    return { body, contentType: "text/event-stream" };
}

// The kernel renders block summaries as system messages with this header
// (acp-kernel SUMMARY_HEADER). Reuse the exact format so the model reads a
// captured handoff summary the same way it reads a live kernel-rendered one.
export const FORGED_SUMMARY_HEADER = "[Compressed conversation section]";

export function renderForgedSummary(block: Pick<CompressionBlock, "summary" | "topic">): string {
    const body = block.summary.trim();
    const topicLine = block.topic ? `${FORGED_SUMMARY_HEADER} — ${block.topic}` : FORGED_SUMMARY_HEADER;
    return body.length === 0 ? topicLine : `${topicLine}\n${body}`;
}

// Bounded retention caps for developer-message fallback summaries so repeated
// compaction forges across a long session never accumulate unbounded stale
// summaries (live incident: 49 blocks ≈ 53K tokens churning settings_sha256).
const MAX_FORGED_SUMMARIES = 16;
const MAX_FORGED_SUMMARY_CHARS = 32_000;

/** Collect all block IDs transitively superseded by any currently active block
 *  (T1 -> T2 -> T3 chains) so stale ancestor summaries never survive re-injection. */
function collectTransitivelySupersededIds(blocks: readonly CompressionBlock[]): Set<string> {
    const byId = new Map<string, CompressionBlock>();
    for (const block of blocks) byId.set(block.blockId, block);
    const consumed = new Set<string>();
    const queue: string[] = [];
    for (const block of blocks) {
        if (!block.active) continue;
        for (const cid of block.directBlockIds ?? []) {
            if (!consumed.has(cid)) {
                consumed.add(cid);
                queue.push(cid);
            }
        }
    }
    while (queue.length > 0) {
        const id = queue.pop()!;
        const child = byId.get(id);
        if (!child) continue;
        for (const grandId of child.directBlockIds ?? []) {
            if (!consumed.has(grandId)) {
                consumed.add(grandId);
                queue.push(grandId);
            }
        }
    }
    return consumed;
}

/** Normalize, deduplicate, prune transitively superseded entries, and enforce
 *  `(MAX_FORGED_SUMMARIES, MAX_FORGED_SUMMARY_CHARS)` on BOTH read/hydration
 *  and write paths so legacy persisted sessions with 49+ captured summaries
 *  immediately self-heal instead of re-injecting 53K+ tokens every turn. */
export function normalizeForgedSummaries(
    existing: readonly string[] | undefined,
    blocks: readonly CompressionBlock[],
    opts?: { includeActive?: boolean },
): string[] {
    const consumedIds = collectTransitivelySupersededIds(blocks);
    const supersededTexts = new Set<string>();
    if (consumedIds.size > 0) {
        for (const block of blocks) {
            if (consumedIds.has(block.blockId)) {
                supersededTexts.add(renderForgedSummary(block));
            }
        }
    }
    const activeOrdered: string[] = [];
    const activeSet = new Set<string>();
    for (const block of blocks) {
        if (!block.active) continue;
        const rendered = renderForgedSummary(block);
        if (!activeSet.has(rendered)) {
            activeSet.add(rendered);
            activeOrdered.push(rendered);
        }
    }
    const historical: string[] = [];
    const seen = new Set<string>();
    if (existing) {
        for (const text of existing) {
            if (typeof text !== "string" || text.length === 0) continue;
            if (supersededTexts.has(text) || seen.has(text)) continue;
            // Place currently-active blocks after older historical-only entries
            // so FIFO cap eviction always drops stale retired entries before
            // evicting live active blocks.
            if (activeSet.has(text)) continue;
            seen.add(text);
            historical.push(text);
        }
    }
    const merged: string[] = [...historical];
    if (opts?.includeActive) {
        for (const rendered of activeOrdered) {
            if (!seen.has(rendered)) {
                seen.add(rendered);
                merged.push(rendered);
            }
        }
    } else if (existing) {
        for (const text of existing) {
            if (activeSet.has(text) && !supersededTexts.has(text) && !seen.has(text)) {
                seen.add(text);
                merged.push(text);
            }
        }
    }
    while (merged.length > MAX_FORGED_SUMMARIES) {
        merged.shift();
    }
    let totalChars = merged.reduce((sum, s) => sum + s.length, 0);
    while (merged.length > 1 && totalChars > MAX_FORGED_SUMMARY_CHARS) {
        const dropped = merged.shift()!;
        totalChars -= dropped.length;
    }
    return merged;
}

/** Bounded active-block summary payload for trigger/prompt-form Codex forges. */
export function boundForgeSummaries(blocks: readonly CompressionBlock[]): string[] {
    const active = blocks.filter((b) => b.active).map((b) => b.summary);
    while (active.length > MAX_FORGED_SUMMARIES) active.shift();
    let totalChars = active.reduce((sum, s) => sum + s.length, 0);
    while (active.length > 1 && totalChars > MAX_FORGED_SUMMARY_CHARS) {
        const dropped = active.shift()!;
        totalChars -= dropped.length;
    }
    return active;
}

// The forged compaction item is opaque to the model and codex truncates its
// history to [compaction_item, tail…], so the kernel deactivates the blocks
// covering the truncated prefix on the next replay and their summaries would
// vanish from the model's view. Capture them (kernel render format) at forge
// time; the server re-injects them into the developer message every turn
// (endpoint-form semantics). Append-only + exact-text dedup + transitive
// consumed-block supersession + bounded cap.
export function mergeForgedSummaries(existing: string[] | undefined, blocks: readonly CompressionBlock[]): string[] {
    return normalizeForgedSummaries(existing, blocks, { includeActive: true });
}
