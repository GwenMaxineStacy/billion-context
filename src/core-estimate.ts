import { countMessageTokens, type CoreMessage } from "acp-kernel";
import { fastCountTokensCjk } from "./native/session-arena.js";

// CJK-aware: the fast chars/4 estimator undercounts CJK ~4x (CJK is ~1
// token/char), which made the fit check believe an oversized CJK payload
// already fit and skip compression. defaultCountTokens counts CJK per-char.
// #2407: host-projected thinking mass (CoreMessage.thinkingTokens, #1320) is
// billed by upstream but invisible in m.text — count it via the kernel's
// countMessageTokens so every consumer of this estimator carries billed-caliber
// mass.
// #5116/#5130: reuse counts across repeated history and within one turn instead
// of repeating the CJK-aware token scan. Only `h_` digest ids are cached —
// test fixtures and reserved ids (`acp_summary_*`) bypass it.
interface MessageTokenEstimate {
    text: string | undefined;
    tokens: number;
}
const messageTokenMemo = new Map<string, WeakRef<MessageTokenEstimate>>();
const MESSAGE_TOKEN_MEMO_CAP = 200_000;
const KERNEL_MINTED_ID = /^h_[0-9a-f]{16}(?:_\d+)?$/;

export function estimateCoreMessages(messages: CoreMessage[]): number {
    let tokens = 0;
    for (const m of messages) {
        const id = m.id;
        if (KERNEL_MINTED_ID.test(id)) {
            const textLength = m.text === undefined ? -1 : m.text.length;
            const key = `${id}|${textLength}|${m.thinkingTokens ?? ""}`;
            const cached = messageTokenMemo.get(key)?.deref();
            if (cached !== undefined && cached.text === m.text) {
                tokens += cached.tokens;
                continue;
            }
            const counted = countMessageTokens(m, fastCountTokensCjk);
            if (messageTokenMemo.size >= MESSAGE_TOKEN_MEMO_CAP) messageTokenMemo.clear();
            const entry = { text: m.text, tokens: counted };
            messageTokenMemo.set(key, new WeakRef(entry));
            tokens += counted;
        } else {
            tokens += countMessageTokens(m, fastCountTokensCjk);
        }
    }
    return tokens;
}

export function clearEstimateCoreMessagesMemoForTests(): void {
    messageTokenMemo.clear();
}

const NON_TEXT_BODY_KEYS = new Set([
    "data",
    "url",
    "b64_json",
    "file_data",
    "image_url",
    "signature",
    "thoughtSignature",
    "thought_signature",
]);

const NON_MODEL_TOP_LEVEL_KEYS = new Set(["dsh_session_log", "dsh_plugin_packages"]);

function isNonModelTopLevelKey(key: string): boolean {
    return NON_MODEL_TOP_LEVEL_KEYS.has(key) || key.startsWith("dsh_");
}

function formatBodySize(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
    return `${bytes}B`;
}

export function formatForwardFieldSizes(parsed: unknown): string | undefined {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length === 0) return undefined;
    return entries.map(([key, value]) => {
        const text = JSON.stringify(value) ?? "";
        const bytes = Buffer.byteLength(text, "utf8");
        return `${key}=${formatBodySize(bytes)}${isNonModelTopLevelKey(key) ? " (non-prompt)" : ""}`;
    }).join(", ");
}

export function estimateRawBodyTokens(parsed: unknown): number {
    let tokens = 0;
    const pending: [unknown, string | undefined][] = [];
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (isNonModelTopLevelKey(k)) continue;
            pending.push([v, k]);
        }
    } else {
        pending.push([parsed, undefined]);
    }
    while (pending.length > 0) {
        const [value, key] = pending.pop()!;
        if (typeof value === "string") {
            if (!key || !NON_TEXT_BODY_KEYS.has(key)) tokens += fastCountTokensCjk(value);
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) pending.push([item, key]);
            continue;
        }
        if (value && typeof value === "object") {
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) pending.push([v, k]);
        }
    }
    return tokens;
}

export interface RawBodyBreakdown {
    total: number;
    messages: number;
    tools: number;
    system: number;
    other: number;
}

export function estimateRawBodyBreakdown(parsed: unknown): RawBodyBreakdown {
    const buckets: [number, number, number, number] = [0, 0, 0, 0];
    const pending: [unknown, string | undefined, number][] = [];
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (isNonModelTopLevelKey(k)) continue;
            const bucket = k === "messages" ? 0 : k === "tools" ? 1 : k === "system" ? 2 : 3;
            pending.push([v, k, bucket]);
        }
    } else {
        pending.push([parsed, undefined, 3]);
    }
    while (pending.length > 0) {
        const [value, key, bucket] = pending.pop()!;
        if (typeof value === "string") {
            if (!key || !NON_TEXT_BODY_KEYS.has(key)) buckets[bucket] += fastCountTokensCjk(value);
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) pending.push([item, key, bucket]);
            continue;
        }
        if (value && typeof value === "object") {
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) pending.push([v, k, bucket]);
        }
    }
    return {
        total: buckets[0] + buckets[1] + buckets[2] + buckets[3],
        messages: buckets[0],
        tools: buckets[1],
        system: buckets[2],
        other: buckets[3],
    };
}

export function estimateCoreMessagesUpper(messages: CoreMessage[]): number {
    let chars = 0;
    for (const m of messages) chars += (m.text ?? "").length;
    return chars;
}

export function estimateCoreMessagesUpperBytes(messages: CoreMessage[]): number {
    let bytes = 0;
    for (const m of messages) bytes += Buffer.byteLength(m.text ?? "", "utf8");
    return bytes;
}
