import http from "node:http";
import { dropCompatFieldsJson } from "../compat-drop.js";
import { countTokensPassthrough as knobCountTokensPassthrough, limitsReceiveBytes as knobLimitsReceiveBytes } from "../knobs.js";
import { parseJsonBuffer, serializeJsonToBuffer } from "../large-json.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD } from "../msgid-pin.js";
import { classifyIp, localMachineIps, normalizeIpLiteral } from "../tunnel-guard.js";
import type { WireProtocol } from "../util.js";

// #1284: upstream targets already warned about a "not a model conversation →
// relaying verbatim" verdict — bounded FIFO.
export const NON_CONVERSATION_RELAY_WARN_CAP = 4096;
export const nonConversationRelayWarned = new Set<string>();

// #1295 review F4: (declaration, URL-pinned protocol) pairs already warned
// about a modelEndpointPatterns/explicitProtocol conflict.
export const declPinConflictWarned = new Set<string>();

export function getDeclPinConflictStats(): { total: number } {
    return { total: declPinConflictWarned.size };
}

export function selfAddressedLocalPath(reqUrl: string, localPort: number | undefined): string | undefined {
    if (!reqUrl.startsWith("http://") && !reqUrl.startsWith("https://")) return undefined;
    if (localPort === undefined) return undefined;
    try {
        const u = new URL(reqUrl);
        const port = u.port !== "" ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
        if (port !== localPort) return undefined;
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const mine = host === "0.0.0.0" || host === "::" || host === "localhost" || classifyIp(host) === "loopback" || localMachineIps().has(normalizeIpLiteral(host));
        if (!mine) return undefined;
        return u.pathname + u.search;
    } catch {
        // malformed absolute URL — not a self fetch
    }
    return undefined;
}

type GooglePathKind = "stream-generate" | "generate" | "count-tokens";

export function googlePathKind(urlPath: string): GooglePathKind | null {
    if (urlPath.includes(":streamGenerateContent")) return "stream-generate";
    if (urlPath.includes(":generateContent")) return "generate";
    if (urlPath.includes(":countTokens")) return "count-tokens";
    return null;
}

export function googleModelFromPath(urlPath: string): string | undefined {
    const m = /\/models\/([^:?]+):(?:streamGenerateContent|generateContent|countTokens)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

export function vertexAnthropicModelFromPath(urlPath: string): string | undefined {
    const m = /\/publishers\/anthropic\/models\/([^/:?]+):(?:streamRawPredict|rawPredict)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

export function scrubAnthropicPck(protocol: WireProtocol | null, bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (protocol !== "anthropic" || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = parseJsonBuffer(bodyBuffer);
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(p, "prompt_cache_key")) return bodyBuffer;
    delete p.prompt_cache_key;
    log("debug", `stripped prompt_cache_key from verbatim anthropic forward (#1403)`);
    return serializeJsonToBuffer(p);
}

export function scrubMsgIdFields(bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = parseJsonBuffer(bodyBuffer);
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    const hasIds = Object.prototype.hasOwnProperty.call(p, MSG_IDS_BODY_FIELD);
    const hasSeqs = Object.prototype.hasOwnProperty.call(p, MSG_SEQS_BODY_FIELD);
    if (!hasIds && !hasSeqs) return bodyBuffer;
    if (hasIds) delete p[MSG_IDS_BODY_FIELD];
    if (hasSeqs) delete p[MSG_SEQS_BODY_FIELD];
    log("debug", "stripped biliMsgIds/biliLedgerSeqs from verbatim forward (#6539)");
    return serializeJsonToBuffer(p);
}

export function scrubCompatDrop(bodyBuffer: Buffer, dropPaths: readonly string[], log: (level: string, msg: string) => void): Buffer {
    if (dropPaths.length === 0 || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = parseJsonBuffer(bodyBuffer);
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const dropped = dropCompatFieldsJson(parsed as Record<string, unknown>, dropPaths);
    if (dropped === 0) return bodyBuffer;
    log("info", `stripped ${dropped} field(s) per compat.dropFields (${dropPaths.join(", ")}) from verbatim forward (#1757)`);
    return serializeJsonToBuffer(parsed);
}

export function isCountTokensRequest(method: string, urlPath: string, hasBody: boolean): boolean {
    return (
        method === "POST" &&
        hasBody &&
        !knobCountTokensPassthrough() &&
        (urlPath.endsWith("/messages/count_tokens") || googlePathKind(urlPath) === "count-tokens")
    );
}

export function headerValue(req: http.IncomingMessage, name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
}

export class BodyTooLargeError extends Error {
    constructor(public readonly limit: number) {
        super(`request body exceeds ${limit} bytes`);
        this.name = "BodyTooLargeError";
    }
}

export function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        // Reserve address space once for large bodies. Grow from bytes actually
        // received, never the advertised length. Batching avoids remapping the
        // backing store for every socket chunk on Windows.
        let backing: ArrayBuffer | undefined;
        let useChunks = typeof ArrayBuffer.prototype.resize !== "function";
        let size = 0;
        let settled = false;
        const cleanup = () => {
            settled = true;
            chunks.length = 0;
            backing = undefined;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("close", onClose);
        };
        const onError = (error: unknown) => {
            if (settled) return;
            cleanup();
            reject(error);
        };
        const onData = (c: Buffer) => {
            if (settled) return;
            size += c.length;
            const limit = knobLimitsReceiveBytes();
            if (size > limit) {
                onError(new BodyTooLargeError(limit));
                req.destroy();
                return;
            }
            if (!useChunks && size >= 1024 * 1024) {
                try {
                    if (!backing) {
                        const next = new ArrayBuffer(size, { maxByteLength: limit });
                        const dest = new Uint8Array(next);
                        let offset = 0;
                        for (const chunk of chunks) { dest.set(chunk, offset); offset += chunk.length; }
                        backing = next;
                        chunks.length = 0;
                    } else if (size > backing.byteLength) {
                        const step = Math.min(backing.byteLength, 8 * 1024 * 1024);
                        backing.resize(Math.min(limit, Math.max(size, backing.byteLength + step)));
                    }
                    new Uint8Array(backing, size - c.length, c.length).set(c);
                    return;
                } catch {
                    // Hosts with a smaller address space, or a receive limit
                    // raised mid-request, can still finish via the chunk path.
                    if (backing) chunks.push(Buffer.from(backing, 0, size - c.length));
                    backing = undefined;
                    useChunks = true;
                }
            }
            chunks.push(c);
        };
        const onEnd = () => {
            if (settled) return;
            try {
                if (backing && backing.byteLength !== size) backing.resize(size);
                const body = backing ? Buffer.from(backing) : Buffer.concat(chunks, size);
                cleanup();
                resolve(body);
            } catch (error) {
                onError(error);
            }
        };
        const onClose = () => onError(new Error("request closed before body completed"));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("close", onClose);
    });
}
