import { createHash } from "node:crypto";

/**
 * Chunked UTF-8 Buffer JSON parser & serializer for payloads that exceed V8's
 * maximum JS string length (`0x1fffffe8` = 536,870,888 chars ≈ 512 MiB).
 *
 * Node's `buf.toString("utf8")` and `JSON.stringify(obj)` both throw
 * `RangeError: Cannot create a string longer than 0x1fffffe8 characters`
 * (or `Invalid string length`) when a single Codex WebSocket frame or HTTP
 * request body crosses ~512 MiB (for example, long sessions carrying thousands
 * of messages or hundreds of base64 screenshots whose folded outbound payload
 * is only ~1–30 MiB).
 *
 * Strategy:
 * - Below `SAFE_WHOLE_STRING_BYTES` (256 MiB): delegate straight to native
 *   `JSON.parse(buf.toString("utf8"))` / `Buffer.from(JSON.stringify(v))`
 *   with zero overhead.
 * - At or above 256 MiB: scan JSON structure at raw UTF-8 byte level and
 *   delegate every leaf value or sub-container `<= SUBTREE_NATIVE_BYTES`
 *   (16 MiB) to native V8 `JSON.parse` / `JSON.stringify`, so no string larger
 *   than a single message is ever allocated.
 */

export const SAFE_WHOLE_STRING_BYTES = 256 * 1024 * 1024;
const SUBTREE_NATIVE_BYTES = 16 * 1024 * 1024;

function skipWs(buf: Buffer, pos: number, end: number): number {
    while (pos < end) {
        const b = buf[pos];
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos++;
        else break;
    }
    return pos;
}

/** Advance from the opening `"` at `pos` to the byte index immediately AFTER
 *  the closing `"`, using native SIMD `Buffer.indexOf(0x22)` instead of a
 *  byte-by-byte JS loop. Throws SyntaxError on unterminated string. */
function scanStringEnd(buf: Buffer, pos: number, end: number): number {
    let i = pos + 1; // skip opening '"'
    while (i < end) {
        const quote = buf.indexOf(0x22, i);
        if (quote < 0 || quote >= end) break;
        // Count consecutive backslashes immediately before `"`.
        // Even count (including 0) means the quote is unescaped.
        let bs = quote - 1;
        while (bs > pos && buf[bs] === 0x5c) bs--;
        if (((quote - 1 - bs) & 1) === 0) return quote + 1;
        i = quote + 1;
    }
    throw new SyntaxError("Unterminated string in JSON");
}

/** Advance from the start of a JSON value at `pos` to the byte index immediately
 *  after that value, aborting and returning `-1` if the value spans more than
 *  `maxBytes` (so callers can descend recursively in a single pass instead of
 *  re-scanning multi-hundred-MiB containers at every nesting level). */
function scanValueEndBounded(buf: Buffer, pos: number, end: number, maxBytes: number): number {
    if (pos >= end) throw new SyntaxError("Unexpected end of JSON input");
    const first = buf[pos];
    if (first === 0x22) return scanStringEnd(buf, pos, end);
    const limit = maxBytes >= 0 ? Math.min(end, pos + maxBytes) : end;
    if (first === 0x7b || first === 0x5b) { // '{' or '['
        let depth = 1;
        let i = pos + 1;
        while (i < limit && depth > 0) {
            const b = buf[i];
            if (b === 0x22) {
                i = scanStringEnd(buf, i, end);
                if (i > limit && depth > 0) return -1;
                continue;
            }
            if (b === 0x7b || b === 0x5b) depth++;
            else if (b === 0x7d || b === 0x5d) depth--;
            i++;
        }
        if (depth === 0) return i;
        if (i >= limit && limit < end) return -1;
        throw new SyntaxError("Unterminated JSON container");
    }
    // Primitive: number, true, false, null
    let i = pos;
    while (i < end) {
        const b = buf[i];
        if (
            b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d ||
            b === 0x2c || b === 0x5d || b === 0x7d || b === 0x3a
        ) break;
        i++;
    }
    if (i === pos) throw new SyntaxError(`Unexpected token in JSON at byte ${pos}`);
    return i;
}

/** Single-pass streaming recursive-descent parser: delegates any value or
 *  sub-container `<= SUBTREE_NATIVE_BYTES` directly to native C++ `JSON.parse`,
 *  while descending into larger containers without pre-scanning them. */
function parseValueAt(buf: Buffer, pos: number, end: number): { value: unknown; next: number } {
    const start = skipWs(buf, pos, end);
    if (start >= end) throw new SyntaxError("Unexpected end of JSON input");
    const first = buf[start];
    if (first !== 0x7b && first !== 0x5b) {
        const valEnd = scanValueEndBounded(buf, start, end, -1);
        return { value: JSON.parse(buf.subarray(start, valEnd).toString("utf8")), next: valEnd };
    }
    const fastEnd = scanValueEndBounded(buf, start, end, SUBTREE_NATIVE_BYTES);
    if (fastEnd >= 0) {
        return { value: JSON.parse(buf.subarray(start, fastEnd).toString("utf8")), next: fastEnd };
    }
    if (first === 0x7b) { // '{'
        const obj: Record<string, unknown> = {};
        let cur = skipWs(buf, start + 1, end);
        if (cur < end && buf[cur] === 0x7d) return { value: obj, next: cur + 1 };
        while (cur < end) {
            if (buf[cur] !== 0x22) throw new SyntaxError(`Expected property name in JSON at byte ${cur}`);
            const keyEnd = scanStringEnd(buf, cur, end);
            const key = JSON.parse(buf.subarray(cur, keyEnd).toString("utf8")) as string;
            cur = skipWs(buf, keyEnd, end);
            if (cur >= end || buf[cur] !== 0x3a) throw new SyntaxError(`Expected ':' after property name at byte ${cur}`);
            const parsed = parseValueAt(buf, cur + 1, end);
            if (key === "__proto__") {
                Object.defineProperty(obj, key, {
                    value: parsed.value,
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
            } else {
                obj[key] = parsed.value;
            }
            cur = skipWs(buf, parsed.next, end);
            if (cur < end && buf[cur] === 0x2c) {
                cur = skipWs(buf, cur + 1, end);
                continue;
            }
            if (cur < end && buf[cur] === 0x7d) return { value: obj, next: cur + 1 };
            throw new SyntaxError(`Expected ',' or '}' in JSON object at byte ${cur}`);
        }
        throw new SyntaxError("Unterminated JSON object");
    }
    // '['
    const arr: unknown[] = [];
    let cur = skipWs(buf, start + 1, end);
    if (cur < end && buf[cur] === 0x5d) return { value: arr, next: cur + 1 };
    while (cur < end) {
        const parsed = parseValueAt(buf, cur, end);
        arr.push(parsed.value);
        cur = skipWs(buf, parsed.next, end);
        if (cur < end && buf[cur] === 0x2c) {
            cur = skipWs(buf, cur + 1, end);
            continue;
        }
        if (cur < end && buf[cur] === 0x5d) return { value: arr, next: cur + 1 };
        throw new SyntaxError(`Expected ',' or ']' in JSON array at byte ${cur}`);
    }
    throw new SyntaxError("Unterminated JSON array");
}

/** Parse a UTF-8 JSON Buffer of arbitrary size (including > 512 MiB / > 0x1fffffe8 bytes)
 *  without ever creating a monolithic JS string exceeding V8's string length limit. */
export function parseJsonBuffer(buf: Buffer, thresholdBytes = SAFE_WHOLE_STRING_BYTES): unknown {
    if (buf.length <= thresholdBytes) {
        return JSON.parse(buf.toString("utf8"));
    }
    const { value, next } = parseValueAt(buf, 0, buf.length);
    const trailing = skipWs(buf, next, buf.length);
    if (trailing !== buf.length) {
        throw new SyntaxError(`Unexpected trailing content in JSON at byte ${trailing}`);
    }
    return value;
}

/** Fast UTF-8 byte length of a JS string AFTER JSON stringification (including
 *  opening/closing quotes and escape expansion for `"`, `\`, `\b`, `\f`, `\n`,
 *  `\r`, `\t`, and `\u00xx` control characters). Prevents underestimating
 *  heavily-escaped ~240 MiB strings that blow past V8's 512 MiB string limit. */
function jsonEscapedStringBytes(s: string): number {
    let bytes = Buffer.byteLength(s, "utf8") + 2;
    // The common base64 case has no JSON escapes or surrogate halves.
    if (!/[\x00-\x1f"\\\ud800-\udfff]/.test(s)) return bytes;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) {
            bytes += 1; // 1 byte -> 2 bytes (\X)
        } else if (c < 0x20) {
            bytes += 5; // 1 byte -> 6 bytes (\u00XX)
        } else if (c >= 0xd800 && c <= 0xdfff) {
            const next = s.charCodeAt(i + 1);
            if (c < 0xdc00 && next >= 0xdc00 && next <= 0xdfff) i++;
            else bytes += 3; // unpaired surrogate: UTF-8 replacement (3) -> JSON escape (6)
        }
    }
    return bytes;
}

/** Bounded zero-allocation UTF-8 JSON byte estimator. Walks the JS object graph
 *  without materializing a monolithic JSON string and short-circuits as soon as
 *  `total > limit` so recursive container serialization stays strictly O(N). */
export function estimateJsonBytesBounded(value: unknown, limit: number): number {
    let total = 0;
    const stack: unknown[] = [value];
    while (stack.length > 0) {
        let cur = stack.pop();
        if (cur !== null && typeof cur === "object") {
            const maybeToJson = (cur as { toJSON?: unknown }).toJSON;
            if (typeof maybeToJson === "function") {
                cur = maybeToJson.call(cur);
            }
        }
        if (cur === null || cur === undefined) {
            total += 4;
        } else if (typeof cur === "string") {
            // Fast lower-bound bailout before scanning characters on huge strings
            if (total + cur.length + 2 > limit) return limit + 1;
            total += jsonEscapedStringBytes(cur);
        } else if (typeof cur === "number") {
            total += Number.isFinite(cur) ? String(cur).length : 4;
        } else if (typeof cur === "boolean") {
            total += cur ? 4 : 5;
        } else if (Array.isArray(cur)) {
            total += 2 + Math.max(0, cur.length - 1);
            if (total > limit) return limit + 1;
            for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
        } else if (typeof cur === "object") {
            const entries = Object.entries(cur as Record<string, unknown>);
            total += 2;
            let separator = 0;
            for (let i = entries.length - 1; i >= 0; i--) {
                const [k, v] = entries[i];
                if (v === undefined) continue;
                total += jsonEscapedStringBytes(k) + 1 + separator;
                separator = 1;
                if (total > limit) return limit + 1;
                stack.push(v);
            }
        }
        if (total > limit) return limit + 1;
    }
    return total;
}

/** Zero-allocation UTF-8 JSON byte estimator (escape-aware). Walks the JS
 *  object graph without materializing a monolithic JSON string. */
export function estimateJsonBytes(value: unknown): number {
    return estimateJsonBytesBounded(value, Number.MAX_SAFE_INTEGER);
}

const COMMA_BUF = Buffer.from(",");
const COLON_BUF = Buffer.from(":");
const LBRACE_BUF = Buffer.from("{");
const RBRACE_BUF = Buffer.from("}");
const LBRACKET_BUF = Buffer.from("[");
const RBRACKET_BUF = Buffer.from("]");
const NULL_BUF = Buffer.from("null");
const QUOTE_BUF = Buffer.from('"');
const STRING_CHUNK_CHARS = 4 * 1024 * 1024;

/** Emit a JS string as valid UTF-8 JSON chunks without ever asking V8's
 *  JSON.stringify to allocate a >512 MiB string when a huge string contains
 *  heavy escape characters (quotes/backslashes/control chars). */
function emitJsonStringChunks(s: string, chunks: Buffer[]): void {
    if (s.length * 6 <= SUBTREE_NATIVE_BYTES || jsonEscapedStringBytes(s) <= SAFE_WHOLE_STRING_BYTES) {
        chunks.push(Buffer.from(JSON.stringify(s), "utf8"));
        return;
    }
    chunks.push(QUOTE_BUF);
    let i = 0;
    while (i < s.length) {
        let end = Math.min(s.length, i + STRING_CHUNK_CHARS);
        // Never split a UTF-16 surrogate pair across chunk boundaries
        if (end < s.length) {
            const code = s.charCodeAt(end - 1);
            if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
        const sliceJson = JSON.stringify(s.slice(i, end));
        chunks.push(Buffer.from(sliceJson.slice(1, -1), "utf8"));
        i = end;
    }
    chunks.push(QUOTE_BUF);
}

function emitJsonChunks(value: unknown, chunks: Buffer[], key = ""): void {
    if (value !== null && typeof value === "object") {
        const maybeToJson = (value as { toJSON?: unknown }).toJSON;
        if (typeof maybeToJson === "function") {
            value = maybeToJson.call(value, key);
        }
    }
    if (typeof value === "string") {
        emitJsonStringChunks(value, chunks);
        return;
    }
    if (value === null || value === undefined || typeof value !== "object") {
        const s = JSON.stringify(value);
        chunks.push(s === undefined ? NULL_BUF : Buffer.from(s, "utf8"));
        return;
    }
    // Short-circuiting bounded estimate: stops as soon as subtree exceeds
    // SUBTREE_NATIVE_BYTES, keeping deep nested serialization strictly O(N).
    if (estimateJsonBytesBounded(value, SUBTREE_NATIVE_BYTES) <= SUBTREE_NATIVE_BYTES) {
        chunks.push(Buffer.from(JSON.stringify(value) ?? "null", "utf8"));
        return;
    }
    if (Array.isArray(value)) {
        chunks.push(LBRACKET_BUF);
        for (let i = 0; i < value.length; i++) {
            if (i > 0) chunks.push(COMMA_BUF);
            const item = value[i];
            if (item === undefined || typeof item === "function" || typeof item === "symbol") {
                chunks.push(NULL_BUF);
            } else {
                emitJsonChunks(item, chunks, String(i));
            }
        }
        chunks.push(RBRACKET_BUF);
        return;
    }
    chunks.push(LBRACE_BUF);
    let first = true;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        if (!first) chunks.push(COMMA_BUF);
        first = false;
        emitJsonStringChunks(k, chunks);
        chunks.push(COLON_BUF);
        emitJsonChunks(v, chunks, k);
    }
    chunks.push(RBRACE_BUF);
}

/** Serialize an arbitrarily large JS value (including > 512 MiB) to a UTF-8 Buffer
 *  without ever creating a monolithic JS string exceeding V8's string limit. */
export function serializeJsonToBuffer(value: unknown, thresholdBytes = 128 * 1024 * 1024): Buffer {
    if (estimateJsonBytesBounded(value, thresholdBytes) <= thresholdBytes) {
        return Buffer.from(JSON.stringify(value) ?? "null", "utf8");
    }
    const chunks: Buffer[] = [];
    emitJsonChunks(value, chunks);
    return Buffer.concat(chunks);
}

/** Serialize an outbound request body to a string when safely under V8's string
 *  limit, or to a UTF-8 Buffer when > SAFE_WHOLE_STRING_BYTES. */
export function serializeBodySafe(value: unknown): string | Buffer {
    return estimateJsonBytesBounded(value, SAFE_WHOLE_STRING_BYTES) > SAFE_WHOLE_STRING_BYTES
        ? serializeJsonToBuffer(value)
        : (JSON.stringify(value) ?? "null");
}

/** Best-effort whole-string JSON for bounded echo/diagnostic text. Returns
 *  undefined instead of throwing when the value would cross V8's string cap. */
export function jsonTextIfUnderLimit(value: unknown, limit = SAFE_WHOLE_STRING_BYTES): string | undefined {
    if (estimateJsonBytesBounded(value, limit) > limit) return undefined;
    try {
        return JSON.stringify(value);
    } catch (error) {
        if (error instanceof RangeError) return undefined;
        throw error;
    }
}

/** Parse either a JS string or UTF-8 Buffer JSON body safely past V8's string limit. */
export function parseJsonBodySafe(body: string | Buffer): unknown {
    return typeof body === "string" ? JSON.parse(body) : parseJsonBuffer(body);
}

/** A transform may replace JSON with an opaque envelope. Never substitute
 *  an earlier parsed object for bytes that could not be decoded. */
export function wireJsonObject(body: string | Buffer): Record<string, unknown> | null {
    try {
        const value = parseJsonBodySafe(body);
        return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/** Decode a string or Buffer body for diagnostics without ever converting a >512 MiB Buffer into a JS string. */
export function decodeBodySafe(body: string | Buffer, maxBytes = SAFE_WHOLE_STRING_BYTES): string {
    if (typeof body === "string") return body;
    if (body.length <= maxBytes) return body.toString("utf8");
    return `${body.subarray(0, maxBytes).toString("utf8")}\n[truncated: ${body.length - maxBytes} more byte(s)]\n`;
}

/** Byte/string equality without ever converting a >512 MiB Buffer into a JS string. */
export function bodiesEqual(a: string | Buffer, b: string | Buffer): boolean {
    if (typeof a === "string" && typeof b === "string") return a === b;
    const ba = typeof a === "string" ? Buffer.from(a, "utf8") : a;
    const bb = typeof b === "string" ? Buffer.from(b, "utf8") : b;
    return ba.length === bb.length && ba.equals(bb);
}

/** Stable string key for dedup maps that never throws RangeError past V8's
 *  0x1fffffe8 string limit: uses JSON.stringify under SAFE_WHOLE_STRING_BYTES,
 *  and a streaming SHA-256 digest of chunked JSON bytes otherwise. */
export function safeJsonKey(value: unknown): string {
    if (estimateJsonBytesBounded(value, SAFE_WHOLE_STRING_BYTES) <= SAFE_WHOLE_STRING_BYTES) {
        return JSON.stringify(value) ?? "null";
    }
    const chunks: Buffer[] = [];
    emitJsonChunks(value, chunks);
    const hash = createHash("sha256");
    let bytes = 0;
    for (const c of chunks) {
        hash.update(c);
        bytes += c.length;
    }
    return `bili-large-json-sha256:${bytes}:${hash.digest("hex")}`;
}
