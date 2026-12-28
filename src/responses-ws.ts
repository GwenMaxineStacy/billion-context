import { createHash } from "node:crypto";
import http from "node:http";
import { isDeepStrictEqual } from "node:util";
import {
    extractResponsesPreservedPrefix,
    partitionResponsesPreservedPrefix,
    responsesPreservedDirectiveKey,
} from "acp-kernel/wire";
import { WebSocket as UpstreamWebSocket, type Dispatcher } from "undici";
import WebSocket from "ws";
import { fetchWithTimeout, hasInternalSideCallHeader, stripInternalSideCallHeader, type FetchOptions } from "./fetch-util.js";
import { inspectContextOverflow } from "./util.js";
import { hasCompactionTrigger } from "./codex-compact.js";
import { limitsReceiveBytes } from "./knobs.js";
import { featureEnabled } from "./rollout.js";
import { getStore } from "./persist.js";
import { SnapshotAnchorFallbackError, WS_ANCHORED_REQ_PROP, WS_REPLAY_REQ_PROP, wsCommitAnchor, type WsAnchoredPayload } from "./server/snapshot-render.js";
import { inSyncPhase } from "./event-loop-watchdog.js";
import { estimateJsonBytes, estimateJsonBytesBounded, parseJsonBuffer, SAFE_WHOLE_STRING_BYTES, serializeBodySafe, serializeJsonToBuffer } from "./large-json.js";
import { abortRequest, interruptRequest } from "./request-abort.js";
export { estimateJsonBytes };
import { withFetchTransport } from "./fetch-transport.js";
import { BILI_HOP_HEADER } from "./server/context-window.js";
import { connectionNamedHeaders, stripRemoteCompactionBetaFeature, UPSTREAM_HOP_HEADERS } from "./server/headers.js";
import { BILI_TUNNEL_HEADER } from "./tunnel-guard.js";
import { normalizeSseLineEndings, finalizeSseLineEndings, sseEventData } from "./sse-util.js";
import type { WsBridgeCodec, WsBridgeContext, WsBridgeSession } from "./ws-bridge.js";
import { SKIP_SSE_KEEPALIVE_PROP } from "./transport/response-sink.js";

type JsonObject = Record<string, unknown>;
type DiagnosticLog = (level: "debug" | "info" | "warn", message: string) => void;

function closeCode(event: Event): number | "none" {
    return "code" in event && typeof event.code === "number" ? event.code : "none";
}

// #3342: the ONLY failure that may trigger the HTTP/SSE egress fallback is a
// genuine WS-upgrade refusal in the handshake phase (before any generation
// request is sent). An abort (client cancelled) or any other error propagates
// instead — a generation that already started must never be replayed over HTTP.
function isHandshakeRefusal(error: unknown): boolean {
    return error instanceof Error && error.message === "Responses WebSocket handshake failed";
}

// egressHttp arms fetchWithTimeout's idle watchdog — a ref'd timer defaulting to a
// 10-minute pin when no explicit timeout is passed — but returns the response for the
// caller to stream later, so it cannot clear it itself. Wrap the body to release it
// exactly once on settle (close/error/cancel); every other fetchWithTimeout caller does
// this, and leaking it pins the event loop for the whole watchdog window per fallback
// turn (#552-class hang). The underlying body is already armIdleBody-wrapped, so this
// composes cleanly and re-arms on each chunk until settle.
function releaseUpstreamWatchdog(response: Response, release: () => void): Response {
    const inner = response.body;
    if (!inner) { release(); return response; }
    const reader = inner.getReader();
    let released = false;
    const finish = (): void => { if (!released) { released = true; release(); } };
    const wrapped = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const chunk = await reader.read();
                if (chunk.done) { controller.close(); finish(); return; }
                controller.enqueue(chunk.value);
            } catch (err) { controller.error(err); finish(); }
        },
        async cancel(reason) { try { await reader.cancel(reason); } catch { /* upstream already gone */ } finish(); },
    });
    return new Response(wrapped, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** #3701: typed upstream WS failure carrying the close code and how far the
 *  exchange got, so callers can route by MECHANISM instead of parsing a generic
 *  message. close_code=1009 with receivedEvents=0 is the size-rejection signature
 *  (the gateway answered our frame); anything else keeps the legacy treatment. */
class ResponsesWsUpstreamError extends Error {
    constructor(
        message: string,
        readonly closeCode: number | "none",
        readonly phase: "handshake" | "await-first-event" | "stream",
        readonly receivedEvents: number,
        readonly code?: string,
    ) {
        super(message);
        this.name = "ResponsesWsUpstreamError";
    }
}

/** Walk the cause chain for a typed WS oversize rejection: close 1009 with ZERO events
 *  received is a size verdict on our frame — NOT endpoint death and NOT a stream drop.
 *  Any other close code / any received events / close_code none are deliberately not
 *  matched (they must keep their existing circuit/alert treatment). Lives with the
 *  error type (moved from egress-shed.ts when the auto image-shed was removed, #7693).
 */
export function extractWsOversizeError(error: unknown): ResponsesWsUpstreamError | undefined {
    let cur: unknown = error;
    for (let hop = 0; cur !== null && typeof cur === "object" && hop < 4; hop++) {
        if (cur instanceof ResponsesWsUpstreamError && cur.closeCode === 1009 && cur.receivedEvents === 0) {
            return cur;
        }
        cur = (cur as { cause?: unknown }).cause;
    }
    return undefined;
}

function object(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

// x.ai's Responses WebSocket rejects a stale previous_response_id with an
// HTTP-style envelope and no top-level type:
//   {"error":{"message":"gRPC error: Response with id=<id> not found","type":"api_error"}}
// OpenAI uses {type:"error", error:{code:"previous_response_not_found"}}.
// Closing the socket on the x.ai frame hides the miss and arms emergency shrink.
const XAI_RESPONSE_MISSING = /Response with id=\S+ not found/;

function continuationRejected(error: JsonObject, status: unknown): boolean {
    if (error.code === "previous_response_not_found") return true;
    const message = error.message;
    // Only replay on evidence that the continuation itself was rejected.
    // A schema, model or control-frame error is unchanged by a full replay.
    if (status === 400 && (error.code == null || error.code === "invalid_request_error" || error.code === "invalid_request")) {
        if (error.param != null) return error.param === "previous_response_id";
        if (typeof message === "string" && /\bprevious_response_id\b/i.test(message)) return true;
    }
    return error.type === "api_error" && typeof message === "string" && XAI_RESPONSE_MISSING.test(message);
}

function isLateControlFrameError(error: JsonObject): boolean {
    return error.code === "invalid_request" && typeof error.message === "string" && /expected a response\.create frame/i.test(error.message);
}

function untypedErrorEnvelope(frame: unknown): { frame: JsonObject; error: JsonObject } | undefined {
    if (!object(frame) || typeof frame.type === "string" || !object(frame.error)) return undefined;
    return { frame, error: frame.error };
}

function describeEventType(frame: unknown): string {
    if (frame === null) return "null";
    if (!object(frame)) return Array.isArray(frame) ? "array" : String(typeof frame);
    return typeof frame.type === "string" ? frame.type : "<missing type>";
}

// #2359: Azure OpenAI caps custom request headers on the WS upgrade (documented
// 10). Bili's forwarded x-bili-* metadata (already consumed at ingress) plus
// OpenCode's own x-* headers push a typical handshake past it, so the gateway
// closes with 1011 before any event. Strip bili-internal headers at final egress
// to *.openai.azure.com ONLY — auth + OpenCode headers stay intact, and every
// other host keeps its existing forwarding/chaining behavior byte-for-byte.
function isAzureOpenAiHost(url: string): boolean {
    try {
        return new URL(url).hostname.toLowerCase().endsWith(".openai.azure.com");
    } catch {
        return false;
    }
}

/** Final wire header set for an upstream Responses WebSocket upgrade: drop
 *  hop-by-hop + sec-websocket- markers, strip codex's own remote-compaction
 *  beta feature (#3073: parity with the HTTP forward path — probe and turn
 *  must present the same surface), then (azure only) the consumed x-bili-*
 *  metadata. Exported so the exact egress decision — including the #2359 azure
 *  custom-header-cap strip — is asserted directly rather than via a permissive
 *  round-trip mock. */
export function finalizeResponsesWsUpstreamHeaders(url: string, rawHeaders: FetchOptions["headers"]): Record<string, string> {
    const headers = Object.fromEntries(new Headers(rawHeaders).entries());
    for (const key of Object.keys(headers)) if (UPSTREAM_HOP_HEADERS.has(key) || key.startsWith("sec-websocket-")) delete headers[key];
    stripRemoteCompactionBetaFeature(headers);
    if (isAzureOpenAiHost(url)) for (const key of Object.keys(headers)) if (key.startsWith("x-bili-")) delete headers[key];
    return headers;
}

// Transport options the WebSocket lane cannot honor. The lane forces stream:true
// and owns streaming itself, so HTTP-side transport controls are refused — but
// only the ones genuinely incompatible with a single WS exchange. stream_options
// is deliberately NOT refused: it carries streaming delivery hints (codex sends
// stream_options.reasoning_summary_delivery) that ride a WS connection fine and
// the upstream transport normalizes it before reaching the real API. Refusing it
// is what broke codex 0.160.0 over WS (#2126).
function unsupportedTransportOptions(frame: JsonObject, allowStreamFlag: boolean | undefined): string[] {
    const offenders: string[] = [];
    if (frame.stream_id !== undefined) offenders.push("stream_id");
    const badStreamFlag = allowStreamFlag ? frame.stream !== undefined && frame.stream !== true : frame.stream !== undefined;
    if (badStreamFlag) offenders.push(allowStreamFlag ? `stream=${JSON.stringify(frame.stream)} (must be true)` : "stream flag (the lane streams unconditionally)");
    if (frame.background !== undefined) offenders.push("background");
    return offenders;
}

/** Stream a canonical JSON representation directly into a SHA-256 hash so giant
 *  items/frames never allocate monolithic intermediate strings or trip V8's
 *  512 MiB string-length cap. */
function updateCanonicalHash(hash: ReturnType<typeof createHash>, value: unknown): void {
    if (Array.isArray(value)) {
        hash.update("[");
        for (let i = 0; i < value.length; i++) {
            if (i > 0) hash.update(",");
            updateCanonicalHash(hash, value[i]);
        }
        hash.update("]");
        return;
    }
    if (object(value)) {
        hash.update("{");
        const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
        for (let i = 0; i < keys.length; i++) {
            if (i > 0) hash.update(",");
            hash.update(JSON.stringify(keys[i]));
            hash.update(":");
            updateCanonicalHash(hash, value[keys[i]]);
        }
        hash.update("}");
        return;
    }
    hash.update(JSON.stringify(value) ?? "null");
}

function canonicalHash(value: unknown): string {
    const hash = createHash("sha256");
    updateCanonicalHash(hash, value);
    return hash.digest("hex");
}

function comparable(item: unknown): unknown {
    if (!object(item)) return item;
    const result = { ...item };
    delete result.status;
    if (!result.type && typeof result.role === "string") result.type = "message";
    return result;
}

interface Checkpoint {
    transcript?: WsAnchoredPayload["transcript"];
    id: string;
    request: JsonObject;
    output: unknown[];
    /** #4804: prior checkpoint this one continued — steady-state deltas stay
     *  O(1) memory; expand() walks the chain only on the legacy fallback. */
    base?: Checkpoint;
    /** Cumulative estimated bytes across this checkpoint and its `base` chain
     *  so chained deltas cannot bypass `checkpointLimitBytes` over long soaks. */
    chainBytes?: number;
    /** Number of linked nodes in this checkpoint chain (bounded by MAX_WS_CHECKPOINT_CHAIN_DEPTH). */
    chainDepth?: number;
    /** #4804: wsTailSignature of the last core message of `request`'s conversion —
     *  pins the transcript's last row to this exact turn body. */
    tailSig?: string;
    /** #4804: this turn's NEW input items only. A level with a tail carried an
     *  augmented (partial) body; a level WITHOUT one (legacy full-replay turn)
     *  carries the complete reconstruction in request.input and re-baselines
     *  the chain for every level after it. */
    tail?: unknown[];
    /** Oversize anchor-only checkpoint: `request` holds only lightweight
     *  non-input metadata (~20 KiB) while `tailSig` pins the unified SQLite
     *  transcript. Eligible for #4804 anchored WS delta continuation; never
     *  valid for legacy in-memory `expand()`. */
    anchorOnly?: true;
    /** Non-conversational prefix/directive items from `input[]` that never
     *  enter SQLite `messages` (`additional_tools`, `mcp_list_tools`, leading
     *  `system`/`developer` prompt items, native encrypted `compaction` blobs).
     *  Re-prepended onto every #4804 `deltaEligible` / `anchorOnly` turn so
     *  Codex never loses its `input[0]` tool catalog or `input[1]` developer
     *  system prompt when continuing past the 128 MiB checkpoint cap. */
    preservedPrefix?: unknown[];
    proof?: ContinuationProof;
}

function headDirectiveKey(item: unknown): string | undefined {
    return responsesPreservedDirectiveKey(item);
}

function isHeadDirective(item: unknown): boolean {
    return headDirectiveKey(item) !== undefined;
}

function isSysDevMessage(item: unknown): boolean {
    if (!object(item) || (item.type !== undefined && item.type !== "message")) return false;
    return item.role === "system" || item.role === "developer";
}

function cloneCheckpointItems(items: readonly unknown[]): unknown[] {
    return items.map((item) => structuredClone(item));
}

/** Split the non-conversational head (`additional_tools`, `mcp_list_tools`,
 *  leading `system`/`developer`, and compaction blobs) from the conversation. */
function splitLeadingHead(items: readonly unknown[]): { prefix: unknown[]; body: unknown[] } {
    return partitionResponsesPreservedPrefix(items);
}

/** Merge a checkpoint's preserved head/directive items onto a #4804 delta turn
 *  (`[...keptPrefix, ...priorOutput, ...frameInput]`). Head directives are keyed
 *  by composite identity and replaced in-place; leading system/developer items
 *  are refreshed only on warmup or explicit head refresh, never for mid-turn
 *  developer notifications. */
function mergePreservedPrefixIntoDelta(
    prefix: readonly unknown[] | undefined,
    priorOutput: readonly unknown[],
    frameInput: readonly unknown[],
): unknown[] {
    const prefixItems = prefix ?? [];
    const frameDirectiveOrder: string[] = [];
    const frameDirectives = new Map<string, unknown>();
    const frameLeadingOrder: unknown[] = [];
    const leadingSysDevIndices = new Set<number>();
    let scanningLeading = true;
    for (let index = 0; index < frameInput.length; index += 1) {
        const item = frameInput[index];
        const key = headDirectiveKey(item);
        if (key !== undefined) {
            if (!frameDirectives.has(key)) frameDirectiveOrder.push(key);
            frameDirectives.set(key, item);
            if (key === "compaction") {
                if (scanningLeading) scanningLeading = false;
            } else if (scanningLeading) {
                frameLeadingOrder.push(item);
            }
            continue;
        }
        if (scanningLeading && isSysDevMessage(item)) {
            leadingSysDevIndices.add(index);
            frameLeadingOrder.push(item);
            continue;
        }
        scanningLeading = false;
    }
    const prefixHasSystem = prefixItems.some((item) => isSysDevMessage(item) && object(item) && item.role === "system");
    const frameLeadsWithSystem = frameInput.length > 0 && isSysDevMessage(frameInput[0]) && object(frameInput[0]) && frameInput[0].role === "system";
    const replaceLeadingSysDev =
        leadingSysDevIndices.size > 0 &&
        (priorOutput.length === 0 ||
            frameDirectives.size > 0 ||
            (frameLeadsWithSystem && prefixHasSystem));

    const merged = cloneCheckpointItems(prefixItems);
    const replacedKeys = new Set<string>();
    for (let index = 0; index < merged.length; index += 1) {
        const key = headDirectiveKey(merged[index]);
        if (key !== undefined && frameDirectives.has(key)) {
            merged[index] = frameDirectives.get(key);
            replacedKeys.add(key);
        }
    }
    const newDirectives = frameDirectiveOrder
        .filter((key) => !replacedKeys.has(key))
        .map((key) => frameDirectives.get(key));
    if (newDirectives.length > 0) {
        let lastDirectiveIndex = -1;
        for (let index = 0; index < merged.length; index += 1) {
            if (isHeadDirective(merged[index])) lastDirectiveIndex = index;
        }
        if (lastDirectiveIndex < 0) {
            for (let index = 0; index < merged.length; index += 1) {
                if (isSysDevMessage(merged[index])) lastDirectiveIndex = index;
                else break;
            }
        }
        merged.splice(lastDirectiveIndex + 1, 0, ...newDirectives);
    }
    if (replaceLeadingSysDev) {
        for (let index = merged.length - 1; index >= 0; index -= 1) {
            if (isSysDevMessage(merged[index])) merged.splice(index, 1);
        }
        let lastFrameIndex = -1;
        for (const frameItem of frameLeadingOrder) {
            if (isSysDevMessage(frameItem)) {
                const insertAt = lastFrameIndex + 1;
                merged.splice(insertAt, 0, frameItem);
                lastFrameIndex = insertAt;
                continue;
            }
            const key = headDirectiveKey(frameItem);
            if (key !== undefined && key !== "compaction") {
                const index = merged.findIndex((item) => headDirectiveKey(item) === key);
                if (index >= 0) lastFrameIndex = index;
            }
        }
    }

    const frameRest: unknown[] = [];
    for (let index = 0; index < frameInput.length; index += 1) {
        const item = frameInput[index];
        const key = headDirectiveKey(item);
        if (key !== undefined) continue;
        if (replaceLeadingSysDev && leadingSysDevIndices.has(index)) continue;
        frameRest.push(item);
    }
    return [...merged, ...cloneCheckpointItems(priorOutput), ...frameRest];
}

/** #4804: output item types that are also LEGAL response.input items — the
 *  only shapes the delta lane may echo into the next body. Anything else
 *  (search calls, image_gen, …) takes that turn down the legacy path. */
const ECHOABLE_OUTPUT_ITEM_TYPES = new Set([
    "message",
    "function_call",
    "custom_tool_call",
    "reasoning",
    "computer_call",
    "mcp_call",
    "web_search_call",
    "file_search_call",
    "code_interpreter_call",
    "image_generation_call",
    "compaction",
    "compaction_summary",
]);

class ResponsesWsOutput {
    private items = new Map<number, { item: JsonObject; bytes: number }>();
    private bytes = 0;
    constructor(private readonly limitBytes = limitsReceiveBytes()) {}

    observe(frame: JsonObject): JsonObject | undefined {
        if (frame.type === "response.created") {
            this.items.clear();
            this.bytes = 0;
        }
        if (frame.type === "response.output_item.done" && object(frame.item) && Number.isSafeInteger(frame.output_index) && (frame.output_index as number) >= 0) {
            const index = frame.output_index as number;
            const bytes = Buffer.byteLength(JSON.stringify(frame.item));
            this.bytes += bytes - (this.items.get(index)?.bytes ?? 0);
            if (this.bytes > this.limitBytes) throw new Error("Responses WebSocket checkpoint buffer limit exceeded");
            this.items.set(index, { item: frame.item, bytes });
        }
        if (frame.type !== "response.completed" || !object(frame.response)) return undefined;
        // Terminal output can be sparse; retain items already delivered by the stream.
        const response = frame.response;
        const output = new Map<number, unknown>([...this.items].map(([index, value]) => [index, value.item]));
        const indexes = new Map([...this.items].flatMap(([index, value]) => typeof value.item.id === "string" ? [[value.item.id, index] as const] : []));
        if (Array.isArray(response.output)) {
            let nextIndex = this.items.size > 0 ? Math.max(...this.items.keys()) + 1 : 0;
            response.output.forEach((item: unknown, index: number) => {
                const slot = object(item) && typeof item.id === "string" ? indexes.get(item.id) : undefined;
                if (slot !== undefined) {
                    output.set(slot, item);
                } else if (object(item) && typeof item.id !== "string" && isDeepStrictEqual(this.items.get(index)?.item, item)) {
                    // Some endpoints send only call_id. The exact done item at
                    // this slot has already been counted. Distinct items in a
                    // sparse terminal frame still take the append path below.
                    return;
                } else if (!output.has(index)) {
                    output.set(index, item);
                    if (index >= nextIndex) nextIndex = index + 1;
                } else {
                    output.set(nextIndex++, item);
                }
            });
        }
        return { ...response, output: [...output].sort(([a], [b]) => a - b).map(([, item]) => item) };
    }
}

// Default cap for pinning a completed turn in ResponsesWsHistory (128 MiB).
// High enough to preserve #4804's >100 MiB continuation contract while preventing
// multi-hundred-MiB media sessions (e.g., 135-556 MiB) from staying pinned in
// V8 heap across idle WebSocket connections. Overridable via BILI_WS_CHECKPOINT_BYTES.
const DEFAULT_WS_CHECKPOINT_MAX_BYTES = 128 * 1024 * 1024;
const MAX_WS_PRESERVED_PREFIX_BYTES = 4 * 1024 * 1024;
const MAX_WS_CHECKPOINT_CHAIN_DEPTH = 32;
const WS_WARMUP_TIMEOUT_MS = 30_000;

function resolveWsCheckpointLimitBytes(limitBytes: number): number {
    const raw = process.env.BILI_WS_CHECKPOINT_BYTES;
    if (raw !== undefined) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed > 0) return Math.min(limitBytes, parsed);
    }
    return Math.min(limitBytes, DEFAULT_WS_CHECKPOINT_MAX_BYTES);
}

/** Symbol attaching an already-parsed WebSocket `response.create` body directly
 *  onto the synthetic IncomingMessage so `handleRequest` does not have to
 *  `JSON.stringify` -> `Buffer.from` -> `readBody` -> `.toString("utf8")` ->
 *  `JSON.parse` multi-hundred-MiB payloads a second time (eliminates 3-4x peak
 *  V8 heap blowup and V8 512 MiB string-length crash on oversize Codex WS). */
export const WS_PRE_PARSED_BODY_PROP = Symbol.for("bili.wsPreParsedBody");

interface WsPreParsedBody {
    readonly parsed: JsonObject;
    readonly bytes: number;
    readonly serialize: () => Buffer;
}

function emptyRequestStream(this: http.IncomingMessage): void {
    this.push(null);
}

/** Both the symbol and _read point to the same request. Transfer ownership
 *  together so holding the synthetic request never pins a consumed frame. */
export function takeWsPreParsedBody(req: http.IncomingMessage): WsPreParsedBody | undefined {
    const target = req as http.IncomingMessage & { [WS_PRE_PARSED_BODY_PROP]?: WsPreParsedBody };
    const value = target[WS_PRE_PARSED_BODY_PROP];
    if (value !== undefined) {
        delete target[WS_PRE_PARSED_BODY_PROP];
        req._read = emptyRequestStream;
    }
    return value;
}

function attachWsPreParsedBody(req: http.IncomingMessage, parsed: JsonObject, bytes: number): void {
    Object.defineProperty(req, WS_PRE_PARSED_BODY_PROP, {
        value: { parsed, bytes, serialize: () => serializeJsonToBuffer(parsed) } satisfies WsPreParsedBody,
        configurable: true,
    });
    // Ordinary stream consumers still receive the original serialized wire.
    req._read = function () {
        const value = takeWsPreParsedBody(req);
        if (value) req.push(value.serialize());
        req.push(null);
    };
}

interface ContinuationProof {
    id: string;
    count: number;
    fieldsHash: string;
    prefixHash: string;
}

// Hash a single canonical array, including delimiters between items. Keeping
// just the ordered prefix avoids retaining media, tool payloads or an array
// of digests proportional to the number of items on an idle upstream socket.
function orderedPrefixHash(input: unknown[], count: number, output?: unknown[]): string {
    const hash = createHash("sha256").update("[");
    for (let i = 0; i < count; i++) {
        if (i) hash.update(",");
        updateCanonicalHash(hash, comparable(i < input.length ? input[i] : output![i - input.length]));
    }
    return hash.update("]").digest("hex");
}

function continuationProof(id: string, request: JsonObject, output: unknown[]): ContinuationProof | undefined {
    const { input, ...fields } = request;
    if (!Array.isArray(input)) return undefined;
    const count = input.length + output.length;
    return { id, count, fieldsHash: canonicalHash(fields), prefixHash: orderedPrefixHash(input, count, output) };
}

function continueFrom(request: JsonObject, prior?: ContinuationProof): JsonObject {
    if (!prior || !Array.isArray(request.input) || request.input.length <= prior.count) return request;
    const { input, ...fields } = request;
    if (canonicalHash(fields) !== prior.fieldsHash || orderedPrefixHash(input, prior.count) !== prior.prefixHash) return request;
    return { ...fields, input: input.slice(prior.count), previous_response_id: prior.id };
}

// Only the downstream session reconstructs input via expand(). The upstream
// has the complete current body for a rejected delta, including during retry.
class UpstreamContinuation {
    private prior?: ContinuationProof;
    private readonly limit = resolveWsCheckpointLimitBytes(limitsReceiveBytes());

    constructor(private readonly log: DiagnosticLog) {}

    continuation(request: JsonObject): JsonObject {
        return continueFrom(request, this.prior);
    }

    clear(): void {
        this.prior = undefined;
    }

    commit(request: JsonObject, response: unknown): void {
        this.clear();
        if (!object(response) || response.status !== "completed" || typeof response.id !== "string" || !Array.isArray(response.output)) return;
        // Keep the existing admission cap. Don't hash oversize transcripts.
        const bytes = estimateJsonBytesBounded(request, this.limit + 1) + estimateJsonBytesBounded(response.output, this.limit + 1);
        if (bytes > this.limit) {
            this.log("warn", `ws checkpoint dropped reason=missing_tail_sig limitBytes=${this.limit}`);
            return;
        }
        try {
            this.prior = continuationProof(response.id, request, response.output);
        } catch {
            // The provider already completed this turn. A failed proof means
            // the next send must carry its full input.
            this.log("warn", "ws checkpoint dropped reason=unavailable_prefix_proof");
        }
    }
}

export class ResponsesWsHistory {
    private checkpoint?: Checkpoint;
    private readonly checkpointLimitBytes: number;
    constructor(
        private readonly limitBytes = limitsReceiveBytes(),
        private readonly log: DiagnosticLog = () => {},
    ) {
        this.checkpointLimitBytes = resolveWsCheckpointLimitBytes(limitBytes);
    }

    maxCheckpointBytes(): number {
        return this.checkpointLimitBytes;
    }

    expand(frame: JsonObject): JsonObject {
        const { type: _type, previous_response_id: previous, ...request } = frame;
        if (typeof request.input === "string") request.input = [{ type: "message", role: "user", content: request.input }];
        if (!Array.isArray(request.input)) throw new Error("response.create requires an input array");
        if (previous !== undefined && previous !== null) {
            if (previous !== this.checkpoint?.id) throw new Error("previous_response_not_found");
            if (this.checkpoint?.anchorOnly) throw new Error("previous_response_not_found");
            // Replay the checkpoint chain oldest→newest. The base level always
            // carries a complete reconstruction in request.input; every later
            // level contributes only its own tail + output (its augmented body
            // would double-count the echoed previous output otherwise).
            const levels: Checkpoint[] = [];
            let cursor: Checkpoint | undefined = this.checkpoint;
            while (cursor) {
                levels.push(cursor);
                cursor = cursor.base;
            }
            const base = levels[levels.length - 1];
            if (!base || !Array.isArray(base.request.input)) throw new Error("previous_response_not_found");
            // Per-level contribution in conversation order: the base's complete
            // input, then each later level's own tail followed by its output.
            const input: unknown[] = [];
            for (let i = levels.length - 1; i >= 0; i--) {
                const level = levels[i];
                const added = i === levels.length - 1 ? level.request.input : level.tail;
                // A terminal trigger controls only its own turn (#280).
                // Replay that turn's messages and output, never its consumed
                // action. Leave the new frame and the stored arrays untouched.
                if (Array.isArray(added)) {
                    const end = hasCompactionTrigger(added) ? added.length - 1 : added.length;
                    for (let j = 0; j < end; j++) input.push(added[j]);
                }
                for (const item of level.output) input.push(item);
            }
            const { prefix, body } = splitLeadingHead(input);
            const expandedInput = mergePreservedPrefixIntoDelta(prefix, body, request.input);
            // #2966: generate is a per-request action control, not conversation
            // state — a prewarm's generate:false must not leak into a continuation
            // that omits the field (the upstream would then refuse to generate).
            const { generate: _priorGenerate, ...topRequest } = levels[0].request;
            return { ...topRequest, ...request, input: expandedInput };
        }
        return request;
    }

    continuation(request: JsonObject): JsonObject {
        const prior = this.checkpoint;
        if (!prior) return request;
        prior.proof ??= continuationProof(prior.id, prior.request, prior.output);
        return continueFrom(request, prior.proof);
    }

    current(): Checkpoint | undefined {
        return this.checkpoint;
    }

    commit(request: JsonObject, response: unknown, opts?: { tailSig?: string; transcript?: WsAnchoredPayload["transcript"]; continuedId?: string; tail?: unknown[]; anchorOnly?: boolean; preservedPrefix?: unknown[] }): void {
        if (!object(response) || response.status !== "completed" || typeof response.id !== "string" || !Array.isArray(response.output)) return;
        const contId = opts?.continuedId ?? (typeof request.previous_response_id === "string" ? request.previous_response_id : undefined);
        const prior = this.checkpoint;
        const chained = contId !== undefined && prior !== undefined && contId === prior.id;
        const incomingPrefix =
            opts?.preservedPrefix !== undefined
                ? opts.preservedPrefix
                : Array.isArray(request.input)
                    ? extractResponsesPreservedPrefix(request.input)
                    : undefined;
        const extractedPrefix =
            incomingPrefix && incomingPrefix.length > 0
                ? incomingPrefix
                : chained
                    ? prior?.preservedPrefix
                    : undefined;
        const preservedPrefix = extractedPrefix && extractedPrefix.length > 0 ? cloneCheckpointItems(extractedPrefix) : undefined;
        const preservedPrefixBytes = preservedPrefix ? estimateJsonBytesBounded(preservedPrefix, MAX_WS_PRESERVED_PREFIX_BYTES + 1) : 0;
        const turnBytes =
            estimateJsonBytesBounded(request, this.checkpointLimitBytes + 1) +
            estimateJsonBytesBounded(response.output, this.checkpointLimitBytes + 1);
        const priorChainBytes = chained ? (prior?.chainBytes ?? 0) : 0;
        const priorChainDepth = chained ? (prior?.chainDepth ?? 1) : 0;
        const nextChainBytes = priorChainBytes + turnBytes;
        const nextChainDepth = priorChainDepth + 1;
        const wantsAnchorOnly =
            opts?.anchorOnly === true ||
            (chained && prior?.anchorOnly === true) ||
            turnBytes > this.checkpointLimitBytes ||
            nextChainBytes > this.checkpointLimitBytes ||
            (opts?.tailSig !== undefined && nextChainDepth > MAX_WS_CHECKPOINT_CHAIN_DEPTH);

        if (wantsAnchorOnly) {
            if (preservedPrefix && preservedPrefixBytes > MAX_WS_PRESERVED_PREFIX_BYTES) {
                this.drop("prefix_exceeds_budget", {
                    responseId: response.id,
                    anchorBytes: preservedPrefixBytes,
                    limitBytes: MAX_WS_PRESERVED_PREFIX_BYTES,
                });
                return;
            }
            // Preserve #4804 over-budget drop semantics when no transcript anchor
            // (tailSig) is supplied; when tailSig IS available, pin a lightweight
            // (~50 KiB) metadata+preservedPrefix+output+tailSig anchor so >128 MiB
            // Codex sessions continue via anchored WS delta with `additional_tools`
            // and leading `developer` prompts intact instead of losing tools or
            // forcing 400 previous_response_not_found full-history re-uploads.
            const metaOnly: JsonObject = { ...request };
            delete metaOnly.input;
            const anchorBytes =
                estimateJsonBytes(metaOnly) +
                preservedPrefixBytes +
                estimateJsonBytes(response.output);
            if (!opts?.tailSig) {
                this.drop("missing_tail_sig", {
                    responseId: response.id,
                    anchorBytes,
                    limitBytes: this.checkpointLimitBytes,
                });
                return;
            }
            if (anchorBytes > this.checkpointLimitBytes) {
                this.drop("anchor_exceeds_budget", {
                    responseId: response.id,
                    anchorBytes,
                    limitBytes: this.checkpointLimitBytes,
                });
                return;
            }
            this.checkpoint = {
                id: response.id,
                request: metaOnly,
                output: response.output,
                tailSig: opts.tailSig,
                transcript: opts.transcript,
                anchorOnly: true,
                ...(preservedPrefix ? { preservedPrefix } : {}),
            };
            return;
        }
        // #4804: chain onto the prior checkpoint when this request continued IT.
        // continuedId comes from the CALLER because the committed body has its
        // previous_response_id stripped (the provider sees a full input).
        // Strip dead fields on intermediate `prior` nodes (`expand()` reads
        // `preservedPrefix` only from head and `request.input` only from tail).
        if (chained && prior) {
            delete prior.preservedPrefix;
            if (prior.base !== undefined) prior.request = {};
        }
        this.checkpoint = {
            id: response.id,
            request,
            output: response.output,
            chainBytes: nextChainBytes,
            chainDepth: nextChainDepth,
            ...(chained && prior ? { base: prior } : {}),
            ...(opts?.tailSig ? { tailSig: opts.tailSig, transcript: opts.transcript } : {}),
            ...(opts?.tail ? { tail: [...opts.tail] } : {}),
            ...(preservedPrefix ? { preservedPrefix } : {}),
        };
    }

    clear(): void {
        this.checkpoint = undefined;
    }

    drop(reason: string, opts?: { responseId?: string; anchorBytes?: number; limitBytes?: number }): void {
        const responseId = opts?.responseId ?? this.checkpoint?.id ?? "unknown";
        const anchorBytes = opts?.anchorBytes ?? 0;
        const limitBytes = opts?.limitBytes ?? this.checkpointLimitBytes;
        this.clear();
        this.log("warn", `ws checkpoint dropped responseId=${responseId} reason=${reason} anchorBytes=${anchorBytes} limitBytes=${limitBytes}`);
    }
}

// The pipeline emits JSON bodies as strings (prepare* re-serialization) or
// Buffers (#388 side passthrough forwards the inbound buffer verbatim) —
// normalize both here; a string-only contract 502s every side request.
function parseBodyJson(body: RequestInit["body"]): unknown {
    if (typeof body === "string") return JSON.parse(body);
    if (Buffer.isBuffer(body)) return parseJsonBuffer(body);
    if (body instanceof ArrayBuffer) return parseJsonBuffer(Buffer.from(body));
    if (ArrayBuffer.isView(body)) return parseJsonBuffer(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
    return undefined;
}

function cacheDiagnosticHash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

export class ResponsesWsUpstream {
    private socket?: InstanceType<typeof UpstreamWebSocket>;
    private connectionGeneration = 0;
    private sendSequence = 0;
    private key?: string;
    private readonly history: UpstreamContinuation;
    private active?: { fail: (error: Error, reason?: string) => void };
    private activeResponseId?: string;
    private controlFrameSent = false;

    constructor(private readonly log: DiagnosticLog = () => {}, private readonly requestBytes = limitsReceiveBytes(), private readonly hopStamp?: string, private readonly forwardTransportFields = false) {
        this.history = new UpstreamContinuation(log);
    }

    private resetHistory(reason: string): void {
        this.history.clear();
        this.log("debug", `upstream checkpoint reset reason=${reason}`);
    }

    /** Forward a lightweight WS control frame (e.g. `response.interrupt` or
     *  `response.cancel`) to the active upstream WebSocket. A stale client
     *  `response_id` (Round 1's id on a Round 2 exchange) is rewritten to the
     *  upstream's current response id. Returns true when delivered, false if
     *  no active upstream WS exchange is open. */
    sendControlFrame(rawText: string): boolean {
        if (!this.active || !this.socket || this.socket.readyState !== UpstreamWebSocket.OPEN) {
            return false;
        }
        let payload = rawText;
        if (this.activeResponseId !== undefined) {
            try {
                const parsed: unknown = JSON.parse(rawText);
                if (object(parsed) && typeof parsed.response_id === "string" && parsed.response_id !== this.activeResponseId) {
                    payload = JSON.stringify({ ...parsed, response_id: this.activeResponseId });
                }
            } catch {
                // Not JSON: forward raw.
            }
        }
        try {
            this.socket.send(payload);
            this.controlFrameSent = true;
            return true;
        } catch (err) {
            this.log("warn", `failed to send upstream control frame: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    close(reason = "transport-close"): void {
        const socket = this.socket;
        this.socket = undefined;
        this.key = undefined;
        this.activeResponseId = undefined;
        this.controlFrameSent = false;
        if (this.active) this.active.fail(new Error("Responses WebSocket closed"), reason);
        else if (socket) this.resetHistory(reason);
        else this.history.clear();
        if (socket && socket.readyState < UpstreamWebSocket.CLOSING) socket.close();
    }

    private async connect(url: string, options: FetchOptions): Promise<InstanceType<typeof UpstreamWebSocket>> {
        // #3073: single egress boundary both request paths share. The prewarm
        // probe bypasses the ACP pipeline that stamps bili-internal markers on
        // turn envelopes, so probe and turn handshakes diverged (x-bili-hop /
        // x-bili-tunnel present only on turns) — different connection keys tore
        // every client connection onto two upstream sockets and wiped the
        // checkpoint at the switch. Stamp here, mirroring the pipeline's own
        // decision: own id only when no upstream bili already marked the
        // traffic (a present marker means chain-skip — keep it verbatim, like
        // relay() does), tunnel marker unconditional because this lane IS a
        // /bili/ absolute-URL forward by construction. Idempotent for turns,
        // which arrive pre-stamped with exactly these values.
        const stamped = Object.fromEntries(new Headers(options.headers).entries());
        if (this.hopStamp !== undefined && !Object.keys(stamped).includes(BILI_HOP_HEADER)) stamped[BILI_HOP_HEADER] = this.hopStamp;
        stamped[BILI_TUNNEL_HEADER] = "1";
        const headers = finalizeResponsesWsUpstreamHeaders(url, stamped);
        const wsUrl = url.replace(/^http/, "ws");
        // Connection identity is what the upstream binds to the session. x-bili-*
        // is consumed at ingress by chained bilis (chain/self-loop detection)
        // and stripped or ignored by real upstreams — it cannot change how an
        // upstream treats the connection, so it stays out of the key (#3073):
        // internal bookkeeping must never fragment the socket.
        const key = `${wsUrl}:${canonicalHash(Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith("x-bili-"))))}`;
        if (this.key === key && this.socket?.readyState === UpstreamWebSocket.OPEN) return this.socket;
        this.close(this.key !== key ? "connection-key-changed" : "reconnect");
        this.log("debug", "upstream connecting phase=handshake");
        const socket = new UpstreamWebSocket(wsUrl, { headers, dispatcher: options.dispatcher as Dispatcher | undefined });
        this.socket = socket;
        this.connectionGeneration++;
        this.key = key;
        await new Promise<void>((resolve, reject) => {
            const clean = (): void => {
                socket.removeEventListener("open", opened);
                socket.removeEventListener("error", failed);
                socket.removeEventListener("close", failed);
                options.signal?.removeEventListener("abort", aborted);
            };
            const opened = (): void => { clean(); this.log("debug", "upstream connected phase=handshake"); resolve(); };
            const failed = (event: Event): void => {
                clean();
                this.log("warn", `upstream failed phase=handshake event=${event.type} close_code=${closeCode(event)}`);
                reject(new Error("Responses WebSocket handshake failed"));
            };
            const aborted = (): void => { clean(); this.log("debug", "upstream aborted phase=handshake"); this.close("handshake-abort"); reject(new DOMException("Aborted", "AbortError")); };
            socket.addEventListener("open", opened, { once: true });
            socket.addEventListener("error", failed, { once: true });
            socket.addEventListener("close", failed, { once: true });
            if (options.signal?.aborted) aborted();
            else options.signal?.addEventListener("abort", aborted, { once: true });
        });
        return socket;
    }

    // #3342: plain-HTTP /responses+SSE egress for a supplier that refused the WS
    // upgrade. Sends the FULL expanded effective input (minus previous_response_id
    // and the WS-only `type` field — a fresh connection shares no checkpoint, so a
    // delta would dangle), transport fields under the same codec gate as the WS
    // egress. Returns the supplier's response UNCHANGED so the relay forwards it
    // exactly like the non-WS codex lane (2xx→drainSse→WS frames, non-2xx verbatim);
    // cancellation rides the same abort signal the WS leg honors.
    private async egressHttp(url: string, options: FetchOptions, body: JsonObject, egressTransportFields: JsonObject): Promise<Response> {
        const stamped = Object.fromEntries(new Headers(options.headers).entries());
        if (this.hopStamp !== undefined && !Object.keys(stamped).includes(BILI_HOP_HEADER)) stamped[BILI_HOP_HEADER] = this.hopStamp;
        stamped[BILI_TUNNEL_HEADER] = "1";
        const headers = finalizeResponsesWsUpstreamHeaders(url, stamped);
        headers["content-type"] = "application/json";
        // The WS lane streams because the connection is inherently streaming;
        // plain HTTP has no such default, so force stream:true or the supplier
        // answers a single JSON body that the SSE-only sink would mislabel as an
        // error frame. (body carries no `stream` — it was stripped above.)
        const httpBody: JsonObject = { ...body, ...egressTransportFields, stream: true };
        const { response, clearTimer } = await fetchWithTimeout(
            url,
            { method: "POST", headers, body: serializeBodySafe(httpBody), dispatcher: options.dispatcher },
            undefined,
            options.signal ?? undefined,
            true,
        );
        return releaseUpstreamWatchdog(response, clearTimer);
    }

    async fetch(url: string, options: FetchOptions, rotateRetry = true): Promise<Response> {
        // Internal side-calls (e.g. preflight self-summarization during #1195
        // overflow refold) must NEVER contend for the main conversation's single
        // WS slot (`this.active`) or overwrite its delta checkpoint (`this.history`).
        // Route them directly over HTTP with the internal marker stripped.
        if (hasInternalSideCallHeader(options.headers)) {
            const { response, clearTimer } = await fetchWithTimeout(
                url,
                { ...options, headers: stripInternalSideCallHeader(options.headers) },
                undefined,
                options.signal ?? undefined,
                true,
            );
            return releaseUpstreamWatchdog(response, clearTimer);
        }
        if (options.method !== "POST" || !new URL(url).pathname.endsWith("/responses") || options.body === undefined || options.body === null) {
            throw new Error("Unsupported request in Responses WebSocket transport");
        }
        const parsed: unknown = parseBodyJson(options.body);
        if (parsed === undefined) throw new Error("Unsupported request in Responses WebSocket transport");
        if (!object(parsed) || !Array.isArray(parsed.input)) throw new Error("Invalid Responses WebSocket request");
        const { stream, stream_options: streamOptions, background: _background, previous_response_id: _previous, type: _type, ...body } = parsed;
        // #3063 wire fidelity (WC-017): the codex lane admits stream/stream_options from
        // the client and must forward them verbatim — real codex create frames always carry
        // stream:true (required field), and dropping it made chatgpt.com answer with a
        // zero-output completed turn. Gated on forwardTransportFields (the codec's
        // allowStreamFlag) rather than field presence: the session layer injects
        // stream:true into EVERY frame before fetch(), so presence cannot distinguish a
        // client-sent field from an internal one. The opencode lane (WC-013) refuses both
        // fields at admission, so its egress stays byte-identical to before.
        const egressTransportFields: JsonObject = {};
        if (this.forwardTransportFields) {
            if (stream !== undefined) egressTransportFields.stream = stream;
            if (streamOptions !== undefined) egressTransportFields.stream_options = streamOptions;
        }
        // undici WebSocket only sends text frames from JS strings, which V8 caps at
        // 0x1fffffe8 (~512 MiB). If an outbound payload still exceeds SAFE_WHOLE_STRING_BYTES,
        // stream it as a UTF-8 Buffer over HTTP/SSE instead of throwing ERR_STRING_TOO_LONG.
        if (estimateJsonBytesBounded(body, SAFE_WHOLE_STRING_BYTES + 1) > SAFE_WHOLE_STRING_BYTES) {
            this.close("ws-oversize-http-fallback");
            this.log("warn", "upstream egress mode=http reason=payload-exceeds-v8-string-safe-cap");
            return this.egressHttp(url, options, body, egressTransportFields);
        }
        let socket: InstanceType<typeof UpstreamWebSocket>;
        try {
            socket = await this.connect(url, options);
        } catch (error) {
            // #3342: supplier refused the WS upgrade before any generation request
            // was sent → egress over plain HTTP /responses+SSE instead. Any other
            // failure (abort, non-handshake error) propagates unchanged.
            if (!isHandshakeRefusal(error)) throw error;
            this.close("ws-refused-http-fallback");
            this.log("debug", "upstream egress mode=http reason=ws-handshake-refused");
            return this.egressHttp(url, options, body, egressTransportFields);
        }
        if (this.active) throw new Error("Responses WebSocket exchange already active");
        const request = inSyncPhase("ws-continuation", () => this.history.continuation(body));
        const connection = this.connectionGeneration;
        const { input: _diagnosticInput, ...settings } = body;
        const settingsHash = canonicalHash({ ...settings, ...egressTransportFields });
        this.log("debug", `upstream request mode=${request.previous_response_id === undefined ? "full" : "delta"}`);
        return new Promise<Response>((resolve, reject) => {
            let output = new ResponsesWsOutput();
            let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
            let settled = false;
            let ended = false;
            let exchange: { fail: (error: Error, reason?: string) => void } | undefined;
            let retryFull = request.previous_response_id !== undefined;
            let receivedEvents = 0;
            let send = 0;
            // Buffer ONLY zero-output lifecycle preamble frames (`response.created`,
            // `response.in_progress`) until either the first real output/terminal
            // event arrives or a pre-output `response.failed` context-overflow arrives.
            // Without this, resolving HTTP 200 SSE on `response.created` blinds
            // relay.ts's #1195 in-request overflow refold to every WS context overflow.
            const preamble: Array<{ type: string; raw: string }> = [];
            const encoder = new TextEncoder();
            // Bound upstream WS stream queue highWaterMark & retained cap to 64 MiB
            // instead of limitsReceiveBytes() (5 GiB default -> 10 GiB retained cap).
            const streamBackpressureCap = Math.min(this.requestBytes, 64 * 1024 * 1024);
            const settleStream = (): void => {
                if (settled) return;
                settled = true;
                const readable = new ReadableStream<Uint8Array>({
                    start: c => { controller = c; },
                    cancel: () => {
                        if (ended || !exchange || this.active !== exchange) return;
                        fail(new DOMException("Aborted", "AbortError"), "response-cancel");
                        this.close("response-cancel");
                    },
                }, { highWaterMark: streamBackpressureCap, size: chunk => chunk.byteLength });
                resolve(new Response(readable, { headers: { "content-type": "text/event-stream" } }));
                for (const p of preamble) {
                    const pBlock = `event: ${p.type}\ndata: ${p.raw}\n\n`;
                    const pDesired = controller?.desiredSize ?? 0;
                    retained = pDesired > 0 ? streamBackpressureCap - pDesired : retained + Buffer.byteLength(pBlock);
                    controller?.enqueue(encoder.encode(pBlock));
                }
                preamble.length = 0;
            };
            // #3701: log the EXACT outbound frame bytes — the upstream gateway judges by
            // bytes, not tokens; the number is the diagnosis anchor for oversized-frame
            // rejections (close 1009).
            const sendCreate = (payload: JsonObject): void => {
                const frameText = JSON.stringify({ ...payload, ...egressTransportFields, type: "response.create" });
                const frameBytes = Buffer.byteLength(frameText);
                this.log("info", `upstream send mode=${payload.previous_response_id === undefined ? "full" : "delta"} bytes=${frameBytes}`);
                send = ++this.sendSequence;
                // Allowlisted fingerprints only: never log payloads, headers, or the connection key.
                // Skip full-frame SHA-256 on >4 MiB media payloads to avoid ~150ms pre-send stalls.
                const frameSha = frameBytes <= 4 * 1024 * 1024 ? cacheDiagnosticHash(frameText) : `oversize:${frameBytes}`;
                this.log("debug", `upstream cache-diagnostic ${JSON.stringify({
                    phase: "send", connection, send,
                    mode: payload.previous_response_id === undefined ? "full" : "delta",
                    frame_sha256: frameSha, settings_sha256: settingsHash,
                    previous_response_id_sha256: typeof payload.previous_response_id === "string" ? cacheDiagnosticHash(payload.previous_response_id) : null,
                })}`);
                socket.send(frameText);
            };
            // Backpressure (#2076): the WS socket cannot be paused, so frames arriving
            // while the consumer lags wait in the stream's own queue — delivery is
            // consumer-paced by construction. retained tracks that backlog (exact while
            // the queue is under the highWaterMark, conservative beyond) so the guard
            // below still bounds memory for a consumer that never catches up.
            let retained = 0;
            const clean = (): void => {
                ended = true;
                socket.removeEventListener("message", message);
                socket.removeEventListener("error", failed);
                socket.removeEventListener("close", failed);
                options.signal?.removeEventListener("abort", aborted);
                this.active = undefined;
                this.activeResponseId = undefined;
                this.controlFrameSent = false;
            };
            // A forwarded client control frame can race an upstream that has
            // already emitted its terminal frame. The upstream's late 400
            // ("expected a response.create frame, got response.interrupt")
            // would sit unread on the persistent socket and poison the next
            // turn, so retire the socket at the end of any control-frame turn.
            const cleanAndRetireTainted = (): void => {
                const tainted = this.controlFrameSent;
                clean();
                if (tainted) this.close("control-frame-tainted");
            };
            const fail = (error: Error, reason = "transport-close"): void => {
                if (ended) return;
                this.resetHistory(reason);
                clean();
                if (settled) controller?.error(error);
                else reject(error);
            };
            const failed = (event: Event): void => {
                const code = closeCode(event);
                const phase = receivedEvents > 0 ? "stream" : "await-first-event";
                this.log("warn", `upstream failed phase=${phase} event=${event.type} close_code=${code} received_events=${receivedEvents}`);
                // Only genuinely pre-event, non-oversize disconnects are safe to
                // replay (and feed ALERT_KINDS / circuit breaker via ECONNRESET).
                // Never replay after upstream accepted/started generation
                // (receivedEvents > 0, e.g. response.created buffered in preamble)
                // or on 1009 Message Too Big (must fail fast to extractWsOversizeError).
                const transportCode = receivedEvents === 0 && code !== 1009 ? "ECONNRESET" : undefined;
                fail(new ResponsesWsUpstreamError(
                    `Responses WebSocket upstream disconnected before completion (close_code=${code}, received_events=${receivedEvents})`,
                    code,
                    phase,
                    receivedEvents,
                    transportCode,
                ), "upstream-disconnect");
            };
            const aborted = (): void => {
                this.log("debug", `upstream aborted phase=${receivedEvents > 0 ? "stream" : "await-first-event"}`);
                fail(new DOMException("Aborted", "AbortError"), "request-abort");
                this.close("request-abort");
            };
            const resendFull = (): void => {
                retryFull = false;
                receivedEvents = 0;
                preamble.length = 0;
                // A rejected delta may already have produced done items. The
                // provider need not send response.created for the new attempt.
                output = new ResponsesWsOutput();
                this.activeResponseId = undefined;
                this.resetHistory("continuation-rejected");
                this.log("debug", "upstream retry reason=continuation-rejected action=resend-full");
                sendCreate(body);
            };
            const message = (event: { data: unknown }): void => {
                if (ended) return;
                try {
                    if (typeof event.data !== "string" || Buffer.byteLength(event.data) > this.requestBytes) throw new Error("Invalid or oversized Responses WebSocket frame");
                    const frame: unknown = JSON.parse(event.data);
                    const bare = untypedErrorEnvelope(frame);
                    if (bare && !settled) {
                        if (retryFull && continuationRejected(bare.error, bare.frame.status)) {
                            resendFull();
                            return;
                        }
                        clean();
                        this.close("upstream-error");
                        this.resetHistory("upstream-error");
                        const status = typeof bare.frame.status === "number" && bare.frame.status >= 400 && bare.frame.status <= 599 ? bare.frame.status : 400;
                        this.log("warn", `upstream rejected phase=await-first-event status=${status}`);
                        resolve(new Response(JSON.stringify(bare.frame), { status, headers: { "content-type": "application/json" } }));
                        return;
                    }
                    if (!object(frame) || typeof frame.type !== "string") throw new Error("Invalid Responses WebSocket event");
                    // A stacked relay's liveness signal is local to this hop.
                    // It cannot commit HTTP 200 or disable pre-output recovery.
                    if (frame.type === "ping") return;
                    receivedEvents++;
                    if (["response.completed", "response.failed", "response.incomplete", "error"].includes(frame.type)) {
                        const response = object(frame.response) ? frame.response : {};
                        const usage = object(response.usage) ? response.usage : {};
                        const details = object(usage.input_tokens_details) ? usage.input_tokens_details : {};
                        const tokens = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
                        this.log("debug", `upstream cache-diagnostic ${JSON.stringify({
                            phase: "terminal", connection, send, event: frame.type,
                            response_id_sha256: typeof response.id === "string" ? cacheDiagnosticHash(response.id) : null,
                            usage_present: Object.hasOwn(response, "usage"),
                            input_tokens_details_present: Object.hasOwn(usage, "input_tokens_details"),
                            input_tokens_present: Object.hasOwn(usage, "input_tokens"), input_tokens: tokens(usage.input_tokens),
                            output_tokens_present: Object.hasOwn(usage, "output_tokens"), output_tokens: tokens(usage.output_tokens),
                            cached_tokens_present: Object.hasOwn(details, "cached_tokens"), cached_tokens: tokens(details.cached_tokens),
                        })}`);
                    }
                    if (frame.type === "response.created" && object(frame.response) && typeof frame.response.id === "string") {
                        this.activeResponseId = frame.response.id;
                    }
                    if (settled && frame.type === "error" && this.controlFrameSent && isLateControlFrameError(object(frame.error) ? frame.error : {})) {
                        this.log("debug", "upstream ignored late control frame");
                        return;
                    }
                    const completed = output.observe(frame);
                    if (frame.type === "error" && !settled) {
                        const error = object(frame.error) ? frame.error : {};
                        if (this.controlFrameSent && isLateControlFrameError(error)) {
                            // Upstream answered our forwarded control frame after it
                            // had already emitted its terminal frame; ignore the late
                            // error and let the queued terminal settle the turn.
                            this.log("debug", "upstream ignored late control frame error");
                            return;
                        }
                        if (rotateRetry && error.code === "websocket_connection_limit_reached") {
                            this.log("debug", "upstream retry reason=connection-limit action=reconnect-full");
                            clean();
                            this.close("connection-limit");
                            resolve(this.fetch(url, options, false));
                            return;
                        }
                        if (retryFull && continuationRejected(error, frame.status)) {
                            resendFull();
                            return;
                        }
                        clean();
                        this.close("upstream-error");
                        this.resetHistory("upstream-error");
                        const status = typeof frame.status === "number" && frame.status >= 400 && frame.status <= 599 ? frame.status : 400;
                        this.log("warn", `upstream rejected phase=await-first-event status=${status}`);
                        resolve(new Response(JSON.stringify(frame), { status, headers: { "content-type": "application/json" } }));
                        return;
                    }
                    if (stream !== true) {
                        if (frame.type === "response.completed" || frame.type === "response.failed" || frame.type === "response.incomplete") {
                            cleanAndRetireTainted();
                            if (!completed) this.resetHistory(frame.type);
                            if (this.socket !== undefined && completed) inSyncPhase("ws-continuation", () => this.history.commit(body, completed));
                            if (frame.type === "response.failed" && inspectContextOverflow(400, event.data).isOverflow) {
                                this.log("warn", "upstream overflow phase=non-stream status=400 (surfacing for #1195 refold)");
                                resolve(new Response(event.data, { status: 400, headers: { "content-type": "application/json", "x-bili-ws-failed-frame": "1" } }));
                                return;
                            }
                            resolve(new Response(JSON.stringify(completed ?? frame.response), { headers: { "content-type": "application/json" } }));
                        } else if (frame.type === "error") fail(new Error("Responses WebSocket upstream error"), "upstream-error");
                        return;
                    }
                    if (!settled && (frame.type === "response.created" || frame.type === "response.in_progress")) {
                        preamble.push({ type: frame.type, raw: event.data });
                        return;
                    }
                    if (!settled && frame.type === "response.failed" && inspectContextOverflow(400, event.data).isOverflow) {
                        cleanAndRetireTainted();
                        this.resetHistory("response.failed");
                        preamble.length = 0;
                        this.log("warn", "upstream overflow phase=await-first-output status=400 (surfacing for #1195 refold)");
                        resolve(new Response(event.data, { status: 400, headers: { "content-type": "application/json", "x-bili-ws-failed-frame": "1" } }));
                        return;
                    }
                    settleStream();
                    const block = `event: ${frame.type}\ndata: ${event.data}\n\n`;
                    controller?.enqueue(encoder.encode(block));
                    // WHATWG Streams tracks exact queued bytes via desiredSize = highWaterMark - queueTotalSize
                    // (going negative past highWaterMark), so queued bytes is always exact even while desiredSize <= 0.
                    retained = streamBackpressureCap - (controller?.desiredSize ?? streamBackpressureCap);
                    if (retained > 2 * streamBackpressureCap) throw new Error("Responses WebSocket upstream buffer limit exceeded");
                    if (frame.type === "response.completed" || frame.type === "response.failed" || frame.type === "response.incomplete" || frame.type === "error") {
                        cleanAndRetireTainted();
                        if (!completed) this.resetHistory(String(frame.type));
                        if (this.socket !== undefined && completed) inSyncPhase("ws-continuation", () => this.history.commit(body, completed));
                        controller?.close();
                    }
                } catch (error) {
                    fail(error instanceof Error ? error : new Error("Invalid Responses WebSocket event"), "invalid-event");
                    this.close("invalid-event");
                }
            };
            exchange = { fail };
            this.active = exchange;
            socket.addEventListener("message", message);
            socket.addEventListener("error", failed);
            socket.addEventListener("close", failed);
            options.signal?.addEventListener("abort", aborted, { once: true });
            if (options.signal?.aborted) aborted();
            else {
                try { sendCreate(request); }
                catch (error) { fail(error instanceof Error ? error : new Error("Responses WebSocket send failed"), "send-failed"); }
            }
        });
    }
}

function errorFrame(code: string, message: string, status = 400): string {
    return JSON.stringify({ type: "error", status, error: { type: "invalid_request_error", code, message } });
}

const WS_SSE_BUFFER_CAP = 64 * 1024 * 1024;

const WS_CLIENT_PING_INTERVAL_MS = 15_000;

function resolveWsClientPingIntervalMs(): number {
    const raw = process.env.BILI_WS_PING_INTERVAL_MS;
    if (raw !== undefined) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
    }
    return WS_CLIENT_PING_INTERVAL_MS;
}

class ResponsesWsResponse extends http.ServerResponse {
    private ended = false;
    private sent = false;
    private buffer = "";
    private readOffset = 0;
    private readonly decoder = new TextDecoder();
    private readonly limitBytes = Math.min(limitsReceiveBytes(), WS_SSE_BUFFER_CAP);
    private readonly output = new ResponsesWsOutput();
    private lastClientActivityAt = Date.now();
    private keepAliveTimer?: ReturnType<typeof setInterval>;
    response?: JsonObject;
    restoredOutputItems = 0;
    terminal = false;
    interrupted = false;

    constructor(req: http.IncomingMessage, private readonly peer: WebSocket, codex: boolean, pingIntervalMs = resolveWsClientPingIntervalMs()) {
        super(req);
        (this as unknown as Record<symbol, unknown>)[SKIP_SSE_KEEPALIVE_PROP] = true;
        Object.defineProperty(this, "headersSent", { get: () => this.sent });
        Object.defineProperty(this, "writableEnded", { get: () => this.ended });
        Object.defineProperty(this, "socket", { get: () => req.socket });
        // Codex 0.180 answers RFC 6455 pings while its event reader can
        // still time out during preflight. A JSON ping resets that reader
        // without inventing response ids, usage, progress or output items.
        // Keep the ordinary Responses lane transport-only.
        if (pingIntervalMs > 0) {
            this.keepAliveTimer = setInterval(() => {
                if (this.ended || this.terminal || this.interrupted || this.destroyed || this.peer.readyState !== WebSocket.OPEN) {
                    this.stopKeepAlive();
                    return;
                }
                if (Date.now() - this.lastClientActivityAt < pingIntervalMs) return;
                try {
                    this.peer.ping();
                    if (codex) this.peer.send('{"type":"ping"}', { binary: false });
                    this.lastClientActivityAt = Date.now();
                } catch {
                    this.stopKeepAlive();
                }
            }, pingIntervalMs);
            this.keepAliveTimer.unref?.();
        }
    }

    private stopKeepAlive(): void {
        if (this.keepAliveTimer !== undefined) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }

    // Socket-death semantics, as in InlineRes.destroy(): OutgoingMessage.destroy()
    // emits 'close' only through its own socket slot (not the `socket` getter
    // above), and the relay aborts the upstream only on 'close' while !writableEnded.
    override destroy(error?: Error): this {
        this.stopKeepAlive();
        if (this.destroyed) return this;
        super.destroy(error);
        if (!this.ended) this.emit("close");
        return this;
    }

    /** Record a client control frame forwarded to an active upstream exchange
     *  so the compress loop stops after the current round instead of firing a
     *  follow-up round the user already interrupted. */
    markInterrupted(): void {
        this.interrupted = true;
        interruptRequest(this);
    }

    /** Client control frame could not be forwarded upstream: emit a terminal
     *  frame so Codex never hangs, abort the in-flight exchange, and close. */
    interrupt(): void {
        if (this.ended || this.destroyed) return;
        this.interrupted = true;
        if (!this.terminal && this.peer.readyState === WebSocket.OPEN) {
            const responseId = this.response && typeof this.response.id === "string" ? this.response.id : undefined;
            const frame = {
                type: "response.failed",
                response: {
                    ...(responseId !== undefined ? { id: responseId } : {}),
                    status: "failed",
                    error: { code: "interrupted", message: "Response interrupted by client" },
                    output: [],
                },
            };
            try {
                this.peer.send(JSON.stringify(frame));
                this.terminal = true;
            } catch {
                // peer already gone
            }
        }
        interruptRequest(this);
        abortRequest(this);
        this.destroy();
    }

    override write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean;
    override write(chunk: string | Uint8Array, encoding: BufferEncoding, callback?: (error?: Error | null) => void): boolean;
    override write(chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void): boolean {
        this.sent = true;
        const cb = typeof encoding === "function" ? encoding : callback;
        const piece = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
        if (piece.length > 0) {
            if (this.readOffset > 0) {
                this.buffer = this.buffer.slice(this.readOffset);
                this.readOffset = 0;
            }
            const trailingCr = this.buffer.endsWith("\r");
            const normalized = normalizeSseLineEndings(trailingCr ? "\r" + piece : piece);
            this.buffer = (trailingCr ? this.buffer.slice(0, -1) : this.buffer) + normalized;
            if (this.buffer.length > this.limitBytes) throw new Error("Responses WebSocket output buffer limit exceeded");
            this.drainSse();
        }
        cb?.();
        if (this.peer.bufferedAmount > this.limitBytes) {
            this.peer.close(1013, "Output buffer limit exceeded");
            this.destroy();
        }
        return true;
    }

    private drainSse(): void {
        let index: number;
        while ((index = this.buffer.indexOf("\n\n", this.readOffset)) >= 0) {
            const block = this.buffer.slice(this.readOffset, index);
            this.readOffset = index + 2;
            const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            if (!data || data === "[DONE]") continue;
            let frame: unknown;
            try {
                frame = JSON.parse(data);
            } catch {
                // Malformed non-JSON SSE data frame must not throw uncaught out
                // of write(); drop safely so the stream remains resilient.
                continue;
            }
            if (object(frame)) {
                const completed = this.output.observe(frame);
                if (completed) {
                    this.response = completed;
                    const terminal = object(frame.response) && Array.isArray(frame.response.output) ? frame.response.output.length : 0;
                    this.restoredOutputItems = (completed.output as unknown[]).length - terminal;
                }
                if (["response.completed", "response.failed", "response.incomplete", "error"].includes(String(frame.type))) this.terminal = true;
            }
            let outbound = data;
            if (object(frame) && frame.type === "error" && !object(frame.error)) {
                const status = typeof frame.status === "number" && frame.status >= 400 && frame.status <= 599
                    ? frame.status
                    : (this.statusCode >= 400 ? this.statusCode : 500);
                const code = typeof frame.code === "string" && frame.code.length > 0 ? frame.code : "upstream_error";
                const message = typeof frame.message === "string" && frame.message.length > 0
                    ? frame.message
                    : typeof frame.error === "string" && frame.error.length > 0
                        ? frame.error
                        : "Responses upstream error";
                outbound = JSON.stringify({ ...frame, type: "error", status, error: { type: "server_error", code, message } });
            }
            if (this.peer.readyState === WebSocket.OPEN) {
                this.peer.send(outbound, { binary: false });
                this.lastClientActivityAt = Date.now();
            }
        }
        if (this.readOffset > 0 && (this.readOffset >= this.buffer.length || this.readOffset >= 64 * 1024)) {
            this.buffer = this.buffer.slice(this.readOffset);
            this.readOffset = 0;
        }
    }

    override end(callback?: () => void): this;
    override end(chunk: unknown, callback?: () => void): this;
    override end(chunk: unknown, encoding: BufferEncoding, callback?: () => void): this;
    override end(chunk?: unknown, encoding?: BufferEncoding | (() => void), callback?: () => void): this {
        if (this.ended) return this;
        try {
            if (typeof chunk === "string" || chunk instanceof Uint8Array) this.write(chunk);
            const flushed = this.decoder.decode();
            if (this.readOffset > 0) {
                this.buffer = this.buffer.slice(this.readOffset);
                this.readOffset = 0;
            }
            if (flushed.length > 0) this.buffer += flushed;
            // #2323: resolve a CRLF/lone-CR whose final byte arrived last (held back by
            // the streaming normalizer) so a complete terminal frame isn't lost.
            this.buffer = finalizeSseLineEndings(this.buffer);
            this.drainSse();
            if (this.readOffset > 0) {
                this.buffer = this.buffer.slice(this.readOffset);
                this.readOffset = 0;
            }
            if (!this.terminal && !this.destroyed && this.peer.readyState === WebSocket.OPEN) {
                let details: unknown;
                try { details = JSON.parse(this.buffer); } catch { details = undefined; }
                const status = this.statusCode >= 400 ? this.statusCode : 502;
                if (!object(details)) {
                    this.peer.send(errorFrame("incomplete_response", "Responses exchange ended without a terminal event", status));
                } else if (details.type === "response.failed" && object(details.response)) {
                    // Preserve an unrescued upstream WS `response.failed` frame verbatim
                    // (e.g. when #1195 overflow refold ran and upstream still rejected).
                    this.peer.send(JSON.stringify(details));
                } else {
                    // #4601: the WS-lane error contract is { type, status, error: { code?, message?, headers? } }
                    // (codex parse_wrapped_websocket_error_event) — a string `error` fails that deserialization and
                    // codex waits out its idle timeout instead of failing fast. Normalize at this one conversion
                    // point; the HTTP lanes keep their own string-error contract untouched.
                    const rawError = details.error;
                    const detailText = typeof details.detail === "string" ? details.detail : "";
                    const error: Record<string, unknown> = object(rawError) ? rawError
                        : typeof rawError === "string"
                            ? { code: "proxy_failure", message: detailText !== "" && detailText !== rawError ? `${rawError}: ${detailText}` : rawError }
                            : { code: "incomplete_response", message: "Responses exchange ended without a terminal event" };
                    this.peer.send(JSON.stringify({ ...details, error, type: "error", status }));
                }
            }
        } finally {
            this.stopKeepAlive();
            this.ended = true;
            this.buffer = "";
            this.readOffset = 0;
            this.emit("finish");
            if (!this.destroyed) this.emit("close");
            this.removeAllListeners();
        }
        const cb = typeof chunk === "function" ? chunk : typeof encoding === "function" ? encoding : callback;
        if (typeof cb === "function") cb();
        return this;
    }
}


// Responses protocol codec over the generic WebSocket bridge (ws-bridge.ts).
// Protocol-specific pieces live here: frame validation, the client-side
// history contract (previous_response_id expansion), the upstream WebSocket
// transport with its continuation checkpoints, and the SSE response sink that
// re-frames pipeline output for the client.

export class ResponsesWsSession implements WsBridgeSession {
    private readonly transport: ResponsesWsUpstream;
    private readonly history: ResponsesWsHistory;
    private readonly budget = limitsReceiveBytes();
    private active?: ResponsesWsResponse;
    private warmupAbort?: AbortController;
    private busy = false;
    private draining?: { reason: string; onDrained: () => void };

    constructor(private readonly context: WsBridgeContext) {
        this.transport = new ResponsesWsUpstream(context.log, undefined, context.instanceId, context.codec.allowStreamFlag === true);
        this.history = new ResponsesWsHistory(undefined, context.log);
        context.log("info", "Responses socket connected (ACP request pipeline)");
    }

    onMessage(data: Buffer, binary: boolean): void {
        const peer = this.context.peer;
        if (binary) { peer.close(1003, "Responses requires text frames"); return; }
        // Fast-path lightweight WS control frames (`response.interrupt` /
        // `response.cancel`) BEFORE `this.busy`: Codex sends `response.interrupt`
        // mid-turn to steer/interrupt an active generation OR right as a turn
        // finishes (racing `response.completed`). Rejecting with 409 while busy
        // or 400 ("expected a response.create frame, got response.interrupt")
        // while idle breaks Codex turns on real sessions.
        let preParsedFrame: unknown;
        let hasPreParsedFrame = false;
        let largeFrameType: string | undefined;
        if (data.length <= 64 * 1024) {
            try {
                preParsedFrame = inSyncPhase("ws-json", () => parseJsonBuffer(data));
                hasPreParsedFrame = true;
            } catch {
                // Fall through to standard busy / JSON error handling below.
            }
        } else {
            const prefix = data.subarray(0, 160).toString("utf8");
            const match = /^\s*\{\s*"type"\s*:\s*"(response\.(?:interrupt|cancel|append))"/.exec(prefix);
            if (match) largeFrameType = match[1];
        }
        const fastFrameType = hasPreParsedFrame && object(preParsedFrame) && typeof preParsedFrame.type === "string"
            ? preParsedFrame.type
            : largeFrameType;
        if (fastFrameType === "response.append") {
            if (!this.busy) {
                this.context.log("debug", "ignoring late response.append frame while idle (turn already finished)");
                return;
            }
            if (data.length > SAFE_WHOLE_STRING_BYTES) {
                this.context.log("warn", `dropping oversized response.append frame (${data.length} bytes > ${SAFE_WHOLE_STRING_BYTES})`);
                if (peer.readyState === WebSocket.OPEN) peer.send(errorFrame("payload_too_large", "response.append exceeds safe string frame limit", 413));
                return;
            }
            if (this.transport.sendControlFrame(data.toString("utf8"))) {
                this.context.log("info", "forwarded client response.append frame upstream");
            } else {
                this.context.log("warn", "dropping client response.append frame — no active upstream WebSocket exchange");
            }
            return;
        }
        if (fastFrameType === "response.interrupt" || fastFrameType === "response.cancel") {
            const frameType = fastFrameType;
            if (!this.busy) {
                this.context.log("debug", `ignoring late ${frameType} frame while idle (turn already finished)`);
                return;
            }
            const forwarded = data.length <= SAFE_WHOLE_STRING_BYTES && this.transport.sendControlFrame(data.toString("utf8"));
            if (forwarded) {
                this.context.log("info", `forwarded client control frame upstream type=${frameType}`);
                this.active?.markInterrupted();
            } else {
                this.context.log("info", `cancelling active non-WS exchange for client control frame type=${frameType}`);
                this.warmupAbort?.abort();
                if (this.active) {
                    this.active.interrupt();
                } else if (peer.readyState === WebSocket.OPEN) {
                    peer.send(JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code: "interrupted", message: "Response interrupted by client" }, output: [] } }));
                }
            }
            return;
        }
        if (this.draining) {
            this.context.log("info", "client rejected reason=server-shutting-down");
            if (peer.readyState === WebSocket.OPEN) {
                peer.send(errorFrame("server_shutting_down", "Proxy is shutting down; reconnect to continue", 503));
            }
            return;
        }
        if (this.busy) { this.context.log("warn", "client rejected reason=response-in-progress"); peer.send(errorFrame("response_in_progress", "Only one active response is supported", 409)); return; }
        // Each admission failure names its own branch on the wire AND in the log:
        // the old shared "invalid_request" / "Invalid or oversized" bucket (#2126)
        // hid whether the client sent an unsupported event, an unsupported
        // transport option (and which one), or hit the size cap.
        const refuse = (code: string, message: string, status: number): void => {
            this.context.log("warn", `client rejected reason=${code} detail=${message}`);
            peer.send(errorFrame(code, message, status));
        };
        let body: JsonObject;
        if (data.length > this.budget) {
            refuse("request_too_large", `response.create exceeds the ${Math.round(this.budget / (1024 * 1024))} MiB request limit`, 413);
            return;
        }
        let approxBytes: number;
        let anchor: WsAnchoredPayload | undefined;
        // #4804: set ONLY on the delta short-circuit — legacy full-replay turns
        // commit flat (their body is already a complete reconstruction; chaining
        // below it would double-count history).
        let deltaContinuation: { id: string; tail: unknown[] } | undefined;
        try {
            const rawFrame: unknown = hasPreParsedFrame ? preParsedFrame : inSyncPhase("ws-json", () => parseJsonBuffer(data));
            if (!object(rawFrame) || rawFrame.type !== "response.create") {
                refuse("invalid_request", `expected a response.create frame, got ${describeEventType(rawFrame)}`, 400);
                return;
            }
            const frame = rawFrame as JsonObject;
            const unsupported = unsupportedTransportOptions(frame, this.context.codec.allowStreamFlag);
            if (unsupported.length > 0) {
                refuse("invalid_request", `response.create carries unsupported transport option(s): ${unsupported.join(", ")}`, 400);
                return;
            }
            // #4804 delta continuation: when the client continues OUR own last
            // committed turn, skip the O(full-history) reconstruction — the body
            // carries only the server-committed previous output plus the new
            // input tail, and prepare renders the prefix from the unified
            // transcript (anchored snapshot render), verifying the seam against
            // the checkpoint's tailSig. Every miss degrades to the legacy path
            // below or the 400 the client answers with a full replay.
            const cp = this.history.current();
            // Another connection may have replaced this session's prefix
            // while retaining the same last message. Prefer the socket's own
            // history if it is complete. Preparation checks again on read.
            const currentTranscript = (): boolean => {
                if (!cp?.transcript) return false;
                const { sessionId, key } = cp.transcript;
                try { return getStore().readTranscript(sessionId, key, () => true) === true; }
                catch { return false; }
            };
            const continuedId = typeof frame.previous_response_id === "string" ? frame.previous_response_id : undefined;
            const deltaEligible =
                (featureEnabled("wsDeltaContinuation") || cp?.anchorOnly === true) &&
                // Warmups go directly to the transport without a transcript render.
                frame.generate !== false &&
                !this.context.source.headers["x-bili-plugin"] &&
                cp !== undefined &&
                continuedId !== undefined &&
                continuedId === cp.id &&
                Array.isArray(frame.input) &&
                cp.tailSig !== undefined &&
                getStore()?.unifiedReads() === true &&
                currentTranscript() &&
                cp.output.every((item) => object(item) && ECHOABLE_OUTPUT_ITEM_TYPES.has(String(item.type)));
            if (deltaEligible) {
                const { type: _type, previous_response_id: _prev, ...requestFields } = frame;
                const { generate: _priorGenerate, ...priorRequest } = cp.request;
                const deltaInput = mergePreservedPrefixIntoDelta(cp.preservedPrefix, cp.output, frame.input as unknown[]);
                body = { ...priorRequest, ...requestFields, input: deltaInput, stream: true };
                anchor = { tailSig: cp.tailSig!, transcript: cp.transcript };
                deltaContinuation = { id: continuedId!, tail: frame.input as unknown[] };
            } else {
                if (continuedId !== undefined && (continuedId !== cp?.id || cp.anchorOnly)) {
                    // Distinguish admission failures from SQLite anchor misses
                    // without logging ids, prompts or arbitrary item payloads.
                    const reason = !cp ? "no-checkpoint" : continuedId !== cp.id ? "id-mismatch"
                        : !Array.isArray(frame.input) ? "non-array-input"
                        : !cp.output.every(item => object(item) && ECHOABLE_OUTPUT_ITEM_TYPES.has(String(item.type))) ? "unsupported-output"
                        : "anchor-unavailable";
                    this.context.log("warn", `client continuation unavailable reason=${reason} anchorOnly=${cp?.anchorOnly === true}`);
                }
                body = { ...this.history.expand(frame), stream: true };
            }
            // The normalized body may grow (history expansion) or shrink
            // (type removal). Count its actual JSON bytes without allocating it.
            approxBytes = estimateJsonBytesBounded(body, this.budget);
            if (approxBytes > this.budget) {
                refuse("request_too_large", `response.create exceeds the ${Math.round(this.budget / (1024 * 1024))} MiB request limit`, 413);
                return;
            }
        } catch (error) {
            if (error instanceof Error && error.message === "previous_response_not_found") {
                refuse("previous_response_not_found", "Send full input without previous_response_id", 400);
                return;
            }
            refuse("invalid_request", error instanceof SyntaxError ? "response.create frame is not valid JSON" : error instanceof Error ? error.message : "malformed response.create frame", 400);
            return;
        }
        this.busy = true;
        const source = this.context.source;
        const handshakeHeaders: Record<string, string> = {};
        const connectionHeaders = connectionNamedHeaders(source.headers.connection);
        for (const [key, value] of Object.entries(source.headers)) {
            if (!UPSTREAM_HOP_HEADERS.has(key) && !connectionHeaders.has(key) && !key.startsWith("sec-websocket-") && key !== "content-encoding") handshakeHeaders[key] = Array.isArray(value) ? value.join(", ") : String(value);
        }
        // Prewarm probes (`generate: false` — either empty `input: []` on older
        // Codex builds or prefix-warming `input: [developer, additional_tools]`
        // on newer `codex-rs` builds) are transport/cache warmups, never
        // conversational generation turns. Routing a non-empty `generate: false`
        // probe through the ACP pipeline projects to `0` CoreMessages and causes
        // `syncBlocks` to deactivate every active compression block while
        // overwriting `session.lastMessages` with `[]`. Forward verbatim on the
        // upstream transport and commit the warmup checkpoint on completion.
        if (Array.isArray(body.input) && body.generate === false) {
            const warmupAbort = new AbortController();
            this.warmupAbort = warmupAbort;
            const warmupTimeout = AbortSignal.timeout(WS_WARMUP_TIMEOUT_MS);
            const warmupSignal = AbortSignal.any([warmupAbort.signal, warmupTimeout]);
            const warmupCap = Math.min(this.budget, WS_SSE_BUFFER_CAP);
            void (async () => {
                const sendFrame = (payload: string): void => { if (!warmupAbort.signal.aborted && peer.readyState === WebSocket.OPEN) peer.send(payload); };
                let sawTerminal = false;
                try {
                    const response = await this.transport.fetch(this.context.upstreamUrl, {
                        method: "POST",
                        headers: { ...handshakeHeaders, "content-type": "application/json" },
                        body: serializeBodySafe(body),
                        signal: warmupSignal,
                    });
                    const ct = (response.headers.get("content-type") ?? "").toLowerCase();
                    if (response.body === null || !response.ok || !ct.includes("text/event-stream")) {
                        let text = "";
                        if (response.body !== null) {
                            const r = response.body.getReader();
                            const dec = new TextDecoder();
                            try {
                                for (;;) {
                                    const { done, value } = await r.read();
                                    text += done ? dec.decode() : dec.decode(value, { stream: true });
                                    if (text.length > warmupCap) throw new Error("Warmup output buffer limit exceeded");
                                    if (done) break;
                                }
                            } finally {
                                try { r.releaseLock(); } catch {}
                            }
                        } else {
                            text = await response.text();
                        }
                        if (!response.ok) {
                            this.history.clear();
                            const status = response.status >= 400 ? response.status : 502;
                            let details: unknown;
                            try { details = JSON.parse(text); } catch { details = undefined; }
                            if (!object(details)) {
                                sendFrame(errorFrame("probe_failed", text.trim().slice(0, 500) || "Warmup failed", status));
                            } else if (details.type === "error" && object(details.error)) {
                                sendFrame(JSON.stringify({ ...details, status: typeof details.status === "number" ? details.status : status }));
                            } else {
                                const rawErr = details.error;
                                const detailText = typeof details.detail === "string" ? details.detail : "";
                                const errObj: Record<string, unknown> = object(rawErr)
                                    ? rawErr
                                    : typeof rawErr === "string"
                                        ? { code: "probe_failed", message: detailText !== "" && detailText !== rawErr ? `${rawErr}: ${detailText}` : rawErr }
                                        : { code: "probe_failed", message: typeof details.message === "string" ? details.message : "Warmup failed" };
                                sendFrame(JSON.stringify({ ...details, type: "error", status, error: errObj }));
                            }
                            return;
                        }
                        try {
                            const parsedResp = JSON.parse(text) as unknown;
                            if (object(parsedResp)) {
                                const respObj = parsedResp.type === "response.completed" && object(parsedResp.response)
                                    ? parsedResp.response
                                    : parsedResp.status === "completed"
                                        ? parsedResp
                                        : undefined;
                                if (respObj) this.history.commit(body, respObj);
                            }
                        } catch { /* non-JSON warmup body */ }
                        sendFrame(text);
                        return;
                    }
                    const reader = response.body.getReader();
                    const decoder = new TextDecoder();
                    let buffer = "";
                    let readOffset = 0;
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (readOffset > 0) {
                            buffer = buffer.slice(readOffset);
                            readOffset = 0;
                        }
                        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
                        if (buffer.length > warmupCap) throw new Error("Warmup output buffer limit exceeded");
                        buffer = done ? finalizeSseLineEndings(buffer) : normalizeSseLineEndings(buffer);
                        for (;;) {
                            const index = buffer.indexOf("\n\n", readOffset);
                            if (index < 0) break;
                            const block = buffer.slice(readOffset, index);
                            readOffset = index + 2;
                            const payload = sseEventData(block);
                            if (payload === null) continue;
                            sendFrame(payload);
                            let frame: unknown;
                            try { frame = JSON.parse(payload); } catch { continue; }
                            if (!object(frame)) continue;
                            if (["response.completed", "response.failed", "response.incomplete", "error"].includes(String(frame.type))) {
                                sawTerminal = true;
                                // #3342: even a no-generation warmup must establish a usable
                                // client checkpoint, so a later previous_response_id
                                // continuation resolves instead of throwing not_found.
                                if (frame.type === "response.completed" && object(frame.response)) this.history.commit(body, frame.response);
                            }
                        }
                        if (done) break;
                    }
                    if (!sawTerminal) {
                        this.history.clear();
                        sendFrame(response.ok
                            ? errorFrame("incomplete_response", "Warmup ended without a terminal event", 502)
                            : errorFrame("probe_failed", "Warmup failed", response.status >= 400 ? response.status : 502));
                    }
                } catch (err) {
                    this.history.clear();
                    if (!warmupAbort.signal.aborted) {
                        this.context.log("warn", `probe relay failed: ${err instanceof Error ? err.message : String(err)}`);
                        sendFrame(errorFrame("invalid_request", "Probe relay failed", 502));
                    }
                } finally {
                    if (this.warmupAbort === warmupAbort) this.warmupAbort = undefined;
                    this.active = undefined;
                    this.busy = false;
                    this.finishDrainIfPending();
                }
            })();
            return;
        }
        this.dispatchTurn(body, approxBytes, handshakeHeaders, anchor, deltaContinuation);
    }

    private dispatchTurn(
        body: JsonObject,
        approxBytes: number,
        handshakeHeaders: Record<string, string>,
        anchor?: WsAnchoredPayload,
        deltaContinuation?: { id: string; tail: unknown[] },
    ): void {
        const { source, peer } = this.context;
        const req = new http.IncomingMessage(source.socket);
        req.complete = true;
        req.method = "POST";
        req.url = source.url;
        Object.assign(req.headers, handshakeHeaders);
        req.headers["content-type"] = "application/json";
        if (anchor !== undefined) {
            Object.defineProperty(req, WS_ANCHORED_REQ_PROP, { value: anchor, enumerable: false });
        } else {
            // Both expanded input and a full replay after a 400 (possibly
            // on a new socket) are authoritative. A peer can share the tail.
            Object.defineProperty(req, WS_REPLAY_REQ_PROP, { value: true, enumerable: false });
        }
        const retainForCommit = approxBytes <= this.history.maxCheckpointBytes();
        // Full-frame buffers and the lazy stream must not escape into the
        // checkpoint continuation. Keep only inputs that can actually commit.
        const dispatchPreservedPrefix = cloneCheckpointItems(extractResponsesPreservedPrefix(body.input));
        let commitBody: JsonObject | undefined = retainForCommit ? body : undefined;
        let commitMetaOnly: JsonObject | undefined;
        if (!retainForCommit) {
            const stripped = { ...body };
            delete stripped.input;
            commitMetaOnly = stripped;
            deltaContinuation = undefined;
        }
        attachWsPreParsedBody(req, body, approxBytes);
        const res = new ResponsesWsResponse(req, peer, this.context.codec.name === codexResponsesCodec.name);
        res.on("error", () => {});
        this.active = res;
        // Install the WS-backed fetch as the request transport so the relay's
        // fetchWithTimeout lands here (lane routing, #3701).
        void withFetchTransport((url, options) => this.transport.fetch(url, options), async () => {
            try {
                await this.context.dispatch(req, res);
                if (res.response) {
                    // Only preparation knows whether this lane can rebuild a
                    // transcript. A signature computed from raw input would
                    // also certify side requests that never wrote any rows.
                    const stamp = getStore()?.unifiedReads?.() === true ? wsCommitAnchor(req) : undefined;
                    if (commitBody !== undefined) {
                        this.history.commit(commitBody, res.response, {
                            ...stamp,
                            continuedId: deltaContinuation?.id,
                            tail: deltaContinuation?.tail,
                            preservedPrefix: dispatchPreservedPrefix,
                        });
                    } else if (commitMetaOnly !== undefined && stamp !== undefined) {
                        // Oversize (>checkpointLimitBytes) turn: pin a ~50 KiB
                        // anchor-only checkpoint backed by the unified SQLite
                        // transcript (plus preserved `additional_tools` / leading
                        // `developer` items) instead of clearing history and
                        // forcing 400 previous_response_not_found full replays.
                        this.history.commit(commitMetaOnly, res.response, {
                            ...stamp,
                            anchorOnly: true,
                            preservedPrefix: dispatchPreservedPrefix,
                        });
                    } else {
                        // Oversize turn without a verified transcript tailSig:
                        // drop stale checkpoint safely rather than pinning huge RAM.
                        const anchorBytes =
                            estimateJsonBytes(commitMetaOnly) +
                            (dispatchPreservedPrefix ? estimateJsonBytes(dispatchPreservedPrefix) : 0) +
                            estimateJsonBytes(res.response.output);
                        this.history.drop("missing_tail_sig", {
                            responseId: typeof res.response.id === "string" ? res.response.id : undefined,
                            anchorBytes,
                            limitBytes: this.history.maxCheckpointBytes(),
                        });
                    }
                    if (res.restoredOutputItems > 0) this.context.log("debug", `checkpoint restored ${res.restoredOutputItems} streamed output item(s) absent from terminal output`);
                }
            } catch (error) {
                if (error instanceof SnapshotAnchorFallbackError) {
                    // #4804: the anchored render could not verify the transcript
                    // seam — answer with the client's standard recovery (full
                    // replay) and drop the checkpoint chain so the replay
                    // re-anchors fresh. Never guess a view.
                    this.history.drop("snapshot_anchor_fallback", {
                        responseId: typeof res.response?.id === "string" ? res.response.id : undefined,
                        limitBytes: this.history.maxCheckpointBytes(),
                    });
                    this.context.log("warn", `delta continuation rejected reason=${error.reason} — requesting full replay`);
                    this.active?.destroy();
                    if (peer.readyState === WebSocket.OPEN) peer.send(errorFrame("previous_response_not_found", "Send full input without previous_response_id", 400));
                    return;
                }
                this.context.log("warn", `exchange failed phase=dispatch terminal=${res.terminal}: ${error instanceof Error ? error.message : String(error)}`);
                if (!res.writableEnded) res.end();
            } finally {
                commitBody = undefined;
                commitMetaOnly = undefined;
                deltaContinuation = undefined;
                takeWsPreParsedBody(req);
                this.active = undefined;
                this.busy = false;
                this.finishDrainIfPending();
            }
        });
    }

    isBusy(): boolean {
        return this.busy;
    }

    private finishDrainIfPending(): void {
        const draining = this.draining;
        if (!draining || this.busy) return;
        this.draining = undefined;
        this.shutdown(draining.reason);
        draining.onDrained();
    }

    drain(reason: string, onDrained: () => void): boolean {
        if (!this.busy) {
            this.draining = undefined;
            this.shutdown(reason);
            return false;
        }
        if (!this.draining) {
            this.draining = { reason, onDrained };
            this.context.log("info", `graceful shutdown: draining active turn before closing socket (${reason})`);
        }
        return true;
    }

    onClose(code: number): void {
        this.draining = undefined;
        this.context.log("debug", `client closed phase=${this.busy ? "active" : "idle"} close_code=${code}`);
        this.warmupAbort?.abort();
        this.active?.destroy();
        this.transport.close("client-close");
        this.history.clear();
        this.context.log("debug", "client checkpoint reset reason=client-close");
    }

    shutdown(reason: string): void {
        this.draining = undefined;
        this.warmupAbort?.abort();
        this.transport.close(reason);
        this.history.clear();
        this.active?.destroy();
    }
}

export const responsesCodec: WsBridgeCodec = {
    name: "responses-ws",
    pluginMarker: "opencode",
    matchUpgrade: url => /^\/bili\/responses\/(https?:\/\/.*\/responses(?:\?.*)?)$/.exec(url ?? "")?.[1],
    createSession: context => new ResponsesWsSession(context),
};

// Codex CLI (0.147+, provider `supports_websockets = true`, feature flag
// `responses_websockets`) swaps its HTTP SSE lane for a WebSocket that speaks
// the same Responses event vocabulary, one JSON text frame per event, with
// sequential `response.create` requests over one connection (first a probe
// with `input: []` + `generate: false`, then one request per turn). Captured
// from a real 0.147.0 client, which sent a full-history replay every turn and
// never previous_response_id; other builds send previous_response_id with a
// tiny input tail instead (#4804 real capture) — both shapes are live
// production traffic. Handshake carries `openai-beta: responses_websockets=…`,
// `session-id`/`thread-id`, and `x-codex-turn-metadata`; the body carries
// `store: false`, `stream: true`, `include: [reasoning.encrypted_content]`,
// `prompt_cache_key`, and `client_metadata`, all of which ride the envelope
// unchanged. Admission is prefix-lane (no plugin marker): the path is the
// ordinary prefix-mode shape `/bili/<upstream>/responses` — disjoint from the
// opencode plugin lane above — keyed on codex's own `session-id` header, so
// the pipeline resolves the same conversation the HTTP lane would. A foreign
// client hitting this shape gets a protocol error frame, never silent
// corruption, and the tunnel guard still gates the upstream.
export const codexResponsesCodec: WsBridgeCodec = {
    name: "codex-responses-ws",
    conversationHeaders: ["session-id", "session_id"],
    matchUpgrade: url => /^\/bili\/(https?:\/\/.*\/responses(?:\?.*)?)$/.exec(url ?? "")?.[1],
    // Captured codex_cli 0.147.0 frames always carry stream:true; the
    // response.create body is otherwise the Responses API shape verbatim.
    allowStreamFlag: true,
    createSession: context => new ResponsesWsSession(context),
};
