import { defaultCountTokens } from "acp-kernel";
import { peekRegistryOutputLimit } from "./registry.js";
import { bufferedSseEvents } from "./sse-util.js";

export type PreflightProtocol = "anthropic" | "openai" | "responses" | "google";

const MAX_SUMMARY_OUTPUT_TOKENS = 32768;
const SUMMARY_SCAFFOLDING_TOKENS = 256;
const MIN_CLAMPED_SUMMARY_OUTPUT = 64;

function summaryOutputTokens(model: string, host?: string): number {
    const known = peekRegistryOutputLimit(model, host);
    return known === undefined ? MAX_SUMMARY_OUTPUT_TOKENS : Math.min(MAX_SUMMARY_OUTPUT_TOKENS, known);
}

function windowClampedOutput(base: number, window: number | undefined, system: string, content: string): number {
    if (!window || window <= 0) return base;
    const input = defaultCountTokens(system) + defaultCountTokens(content) + SUMMARY_SCAFFOLDING_TOKENS;
    const headroom = window - input;
    if (headroom <= 0) return base;
    return Math.min(base, Math.max(MIN_CLAMPED_SUMMARY_OUTPUT, headroom));
}

export function summaryPayload(
    protocol: PreflightProtocol,
    model: string,
    system: string,
    content: string,
    stream: boolean,
    includeMaxOutputTokens: boolean,
    host?: string,
    window?: number,
    billingBlock?: { type: "text"; text: string },
    codexClient?: boolean,
): Record<string, unknown> {
    const maxOutputTokens = windowClampedOutput(summaryOutputTokens(model, host), window, system, content);
    if (protocol === "anthropic") {
        const systemOut = billingBlock ? [billingBlock, { type: "text", text: system }] : system;
        return { model, max_tokens: maxOutputTokens, system: systemOut, messages: [{ role: "user", content }], stream };
    }
    if (protocol === "openai") {
        return { model, max_tokens: maxOutputTokens, messages: [{ role: "system", content: system }, { role: "user", content }], stream };
    }
    if (protocol === "google") {
        const payload: Record<string, unknown> = { contents: [{ role: "user", parts: [{ text: content }] }] };
        if (system) payload.systemInstruction = { parts: [{ text: system }] };
        if (includeMaxOutputTokens) payload.generationConfig = { maxOutputTokens };
        return payload;
    }
    const input = codexClient
        ? [{ type: "message", role: "user", content: [{ type: "input_text", text: content }] }]
        : [{ role: "user", content }];
    const payload: Record<string, unknown> = { model, instructions: system, input, stream, store: false };
    if (codexClient) payload.include = ["reasoning.encrypted_content"];
    if (includeMaxOutputTokens) payload.max_output_tokens = maxOutputTokens;
    return payload;
}

function unwrapGoogleResponseChunk(chunk: Record<string, unknown>): Record<string, unknown> {
    if (
        chunk.response &&
        typeof chunk.response === "object" &&
        !Array.isArray(chunk.response) &&
        !("candidates" in chunk) &&
        !("usageMetadata" in chunk) &&
        !("promptFeedback" in chunk)
    ) {
        return chunk.response as Record<string, unknown>;
    }
    return chunk;
}

function googleChunkText(chunk: Record<string, unknown>): string {
    const inner = unwrapGoogleResponseChunk(chunk);
    const candidates = inner.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return "";
    const first = candidates[0];
    if (!first || typeof first !== "object") return "";
    const content = (first as Record<string, unknown>).content;
    if (!content || typeof content !== "object") return "";
    const parts = (content as Record<string, unknown>).parts;
    if (!Array.isArray(parts)) return "";
    let out = "";
    for (const p of parts) {
        if (!p || typeof p !== "object") continue;
        const part = p as Record<string, unknown>;
        if (part.thought === true) continue;
        if (typeof part.text === "string") out += part.text;
    }
    return out;
}

export function extractSummaryFromSse(protocol: PreflightProtocol, text: string): string {
    const framed = /\r?\n\r?\n$/.test(text);
    let out = "";
    let terminalText = "";
    let completed = false;
    let invalid = false;
    let badFrame = false;
    for (const { event: eventType, data } of bufferedSseEvents(text)) {
        const payload = data.trim();
        if (!payload || payload === "[DONE]") continue;
        let obj: unknown;
        try {
            obj = JSON.parse(payload);
        } catch {
            badFrame = true;
            continue;
        }
        if (!obj || typeof obj !== "object") {
            badFrame = true;
            continue;
        }
        const o = obj as Record<string, unknown>;
        const type = typeof o.type === "string" ? o.type : eventType;
        if (type === "error" || type === "response.incomplete" || type === "response.failed" || type === "response.error" || (!type && o.error && typeof o.error === "object")) {
            invalid = true;
            continue;
        }
        if (protocol === "anthropic") {
            if (type === "content_block_delta") {
                const d = o.delta as Record<string, unknown> | undefined;
                if (d && d.type === "text_delta" && typeof d.text === "string") out += d.text;
            }
        } else if (protocol === "openai") {
            const choices = o.choices;
            if (Array.isArray(choices) && choices.length > 0) {
                const delta = (choices[0] as Record<string, unknown>).delta as Record<string, unknown> | undefined;
                if (delta && typeof delta.content === "string") out += delta.content;
            }
        } else if (protocol === "google") {
            out += googleChunkText(o);
        } else {
            if (type === "response.output_text.delta" && typeof o.delta === "string") {
                out += o.delta;
            } else if (type === "response.output_text.done" && typeof o.text === "string") {
                terminalText += o.text;
            } else if (type === "response.output_item.done" && o.item && typeof o.item === "object") {
                terminalText += extractSummaryText("responses", { output: [o.item] });
            } else if (type === "response.completed" && o.response && typeof o.response === "object") {
                completed = true;
                const full = extractSummaryText("responses", o.response as Record<string, unknown>);
                if (full) terminalText = full;
            }
        }
    }
    if (invalid) return "";
    if (protocol === "responses") return completed ? terminalText || out : "";
    if (badFrame || !framed) return "";
    return out || terminalText;
}

export function extractSummaryText(protocol: PreflightProtocol, json: Record<string, unknown>): string {
    if (protocol === "anthropic") {
        const content = json.content;
        if (!Array.isArray(content)) return "";
        return content
            .map((c) => (c && typeof c === "object" && (c as Record<string, unknown>).type === "text" && typeof (c as Record<string, unknown>).text === "string" ? (c as Record<string, string>).text : ""))
            .join("");
    }
    if (protocol === "openai") {
        const choices = json.choices;
        if (!Array.isArray(choices) || choices.length === 0) return "";
        const msg = (choices[0] as Record<string, unknown>).message;
        if (!msg || typeof msg !== "object") return "";
        const c = (msg as Record<string, unknown>).content;
        if (typeof c === "string") return c;
        if (Array.isArray(c)) {
            return c.map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? (p as Record<string, string>).text : "")).join("");
        }
        return "";
    }
    if (protocol === "google") {
        const chunks = Array.isArray(json) ? (json as unknown[]) : [json];
        return chunks.map((c) => (c && typeof c === "object" ? googleChunkText(c as Record<string, unknown>) : "")).join("");
    }
    const status = typeof json.status === "string" ? json.status : undefined;
    if (status === "incomplete" || status === "failed") return "";
    if (typeof json.output_text === "string") return json.output_text;
    const output = json.output;
    if (!Array.isArray(output)) return "";
    return output
        .map((o) => {
            if (!o || typeof o !== "object") return undefined;
            const item = o as Record<string, unknown>;
            const itemType = typeof item.type === "string" ? item.type : "";
            if (itemType !== "" && itemType !== "message") return undefined;
            return item.content;
        })
        .filter((c): c is unknown[] => Array.isArray(c))
        .flatMap((c) => c)
        .map((p) => {
            if (!p || typeof p !== "object") return "";
            const part = p as Record<string, unknown>;
            const partType = typeof part.type === "string" ? part.type : "";
            if (partType !== "" && partType !== "output_text") return "";
            return typeof part.text === "string" ? part.text : "";
        })
        .join("");
}
