// #1995/#2607: recovery channel for folded images. Default folding archives
// media off the wire (#2640) and decompress is text-only, so without this
// module the model could never see folded-away pixels again. The client
// re-sends full raw history every turn, so the original bytes are always
// present in the incoming request; this module indexes them by
// kernel-assigned mNNNNN ref (via each message's stable id) so
// decompress({ imageRef }) can pull a specific image back. Delivery is
// file-first (a host-readable path the model opens with its read tool) — uniform
// across all four wires, no per-protocol inline-image rendering required.
// (The former `compress.stripImages` sliding-window strip — and its
// fold-anchored anthropic cutoff — was removed: it broke the prompt cache
// every turn on three of four wires and duplicated what default folding now
// does cache-safely.)
//
// Scope note: this only recovers images bili itself can see in the inbound
// request. A plugin-mode agent that folded an image away in its OWN local store
// sends no such bytes to the proxy, so those belong to the agent's in-process
// recovery (cf. billion-context-pi#594), not here.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
    anthropicToCore,
    parseDataUrl,
    googleToCore,
    openaiToCore,
    responsesToCore,
    type AnthropicRequestBody,
    type GoogleRequestBody,
    type OpenAIRequestBody,
    type ResponsesRequestBody,
} from "acp-kernel/wire";
import { BLOCKED_REF, extractImageMedia, type CompressionState, type CoreMessage } from "acp-kernel";
import { log as loggerLog } from "./logger.js";
import { stateDir } from "./paths.js";
import { decodeImageDims } from "./image-tokens.js";
import type { WireProtocol } from "./util.js";

/** One recoverable image: base64 payload plus enough metadata to name the file
 *  and describe it. `bytes` is the DECODED length (base64 length × 3/4), not the
 *  b64 string length. */
export interface RestorableImage {
    mediaType: string;
    b64: string;
    bytes: number;
}

/** A spilled image as retained in the session index: metadata plus the on-disk
 *  path, but NO base64 — the bytes live in the file, so a long image-heavy
 *  session pins only O(refs) of metadata in memory instead of every pixel
 *  (unbounded-residency finding from the #1995 review). */
export interface IndexedImage {
    mediaType: string;
    bytes: number;
    width?: number;
    height?: number;
    path: string;
    /** Full SHA-256 hex digest of the decoded image bytes, computed once at
     *  spill/index time so refForItemBytes resolves refs in O(1) memory
     *  without re-reading multi-MB spill files from disk on every request. */
    sha256?: string;
    toolCallId?: string;
    /** An unpaired tool output must never enter the user image queue. */
    unpairedTool?: true;
}

// Timestamps and file size can be identical across an in-place rewrite.
// Preserve the first digest for legacy index entries, never a cached verdict.
const legacyDigests = new WeakMap<IndexedImage, string>();

export function indexedDigest(entry: IndexedImage): string | undefined {
    return entry.sha256 ?? legacyDigests.get(entry);
}

function hasExpectedSize(entry: IndexedImage): boolean {
    const st = statSync(entry.path, { throwIfNoEntry: false });
    return !!st?.isFile() && entry.bytes > 0 && st.size === entry.bytes;
}

export function spillAvailable(entry: IndexedImage): boolean {
    try {
        if (!hasExpectedSize(entry)) return false;
        const bytes = readFileSync(entry.path);
        if (bytes.length !== entry.bytes) return false;
        const digest = createHash("sha256").update(bytes).digest("hex");
        const expected = indexedDigest(entry);
        if (expected !== undefined) return digest === expected;
        legacyDigests.set(entry, digest);
        return true;
    } catch {
        return false;
    }
}

export function matchesIndexedImage(entry: IndexedImage | undefined, mediaType: string, b64: string): entry is IndexedImage {
    if (!entry || entry.mediaType !== mediaType || !b64 || !spillAvailable(entry)) return false;
    return createHash("sha256").update(b64, "base64").digest("hex") === indexedDigest(entry);
}

interface ImageSlot {
    ref: string;
    imgIndex: number;
    entry: IndexedImage;
}

export const ARCHIVED_IMAGE_NOTE_PREFIX = "[bili][archived-image] ";

function imageKey(mediaType: string, b64: string): string {
    return mediaType + ":" + createHash("sha256").update(b64, "base64").digest("hex");
}

// A unique index entry is insufficient if two visible outputs can claim it
// (e.g. a missing spill). Only re-hash visible images for repeated call ids.
function visibleToolSlots(items: unknown[]) {
    const first = new Map<string, unknown[]>();
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    function scan(call: string, parts: unknown[]): void {
        let ordinal = 0;
        for (const p of parts) {
            if (!isObj(p) || p.type !== "input_image" || typeof p.image_url !== "string" || !p.image_url.startsWith("data:")) continue;
            const d = parseDataUrl(p.image_url);
            if (!d?.base64) continue;
            const key = JSON.stringify([call, ++ordinal, imageKey(d.mediaType, d.base64)]);
            if (seen.has(key)) ambiguous.add(key);
            seen.add(key);
        }
    }
    for (const it of items) {
        if (!isObj(it) || (it.type !== "function_call_output" && it.type !== "custom_tool_call_output")
            || typeof it.call_id !== "string" || !it.call_id || !Array.isArray(it.output)) continue;
        const prior = first.get(it.call_id);
        if (!prior) { first.set(it.call_id, it.output); continue; }
        if (prior.length) { scan(it.call_id, prior); first.set(it.call_id, []); }
        scan(it.call_id, it.output);
    }
    return { ambiguous, calls: first };
}

// The JSON retry path can receive a partially archived output without any
// in-memory provenance. A note can invalidate an ordinal, never prove one.
export function partiallyArchivedOutput(parts: unknown[]): boolean {
    return parts.some(p => isObj(p) && p.type === "input_text" && typeof p.text === "string"
        && p.text.startsWith(ARCHIVED_IMAGE_NOTE_PREFIX));
}

/** User input_image parts split into independent refs. Tool outputs instead
 *  keep their images together under the call's ref, in inline-image order. */
export function responsesImageLookup(index: Map<string, IndexedImage[]> | undefined, items: unknown[]) {
    const { ambiguous, calls } = visibleToolSlots(items);
    const byDigest = new Map<string, ImageSlot[]>();
    // A call id can recur. Only a unique (call, position, bytes) match
    // proves which original to show. A folded view may omit any occurrence.
    const byTool = new Map<string, ImageSlot | null>();
    const used = new Map<string, number>();
    for (const [ref, entries] of index ?? []) {
        if (!/^m\d{5,}$/.test(ref)) continue;
        entries.forEach((entry, i) => {
            if (entry.unpairedTool || (entry.toolCallId && !calls.has(entry.toolCallId))) return;
            const digest = indexedDigest(entry) ?? (spillAvailable(entry) ? indexedDigest(entry) : undefined);
            if (!digest) return;
            const key = entry.mediaType + ":" + digest;
            if (entry.toolCallId) {
                const id = JSON.stringify([entry.toolCallId, i + 1, key]);
                byTool.set(id, byTool.has(id) ? null : { ref, imgIndex: i + 1, entry });
                return;
            }
            const slots = byDigest.get(key) ?? [];
            slots.push({ ref, imgIndex: i + 1, entry });
            byDigest.set(key, slots);
        });
    }
    for (const slots of byDigest.values()) slots.sort((a, b) => refNum(a.ref) - refNum(b.ref));
    return (mediaType: string, b64: string, ordinal: number, callId?: string): ImageSlot | undefined => {
        if (callId !== undefined ? !callId || !byTool.size : !byDigest.size) return undefined;
        const key = imageKey(mediaType, b64);
        if (callId !== undefined) {
            const id = JSON.stringify([callId, ordinal, key]);
            if (ambiguous.has(id)) return undefined;
            const slot = byTool.get(id);
            return slot && spillAvailable(slot.entry) ? slot : undefined;
        }
        const pos = used.get(key) ?? 0;
        const slot = byDigest.get(key)?.[pos];
        if (!slot) return undefined;
        used.set(key, pos + 1);
        return spillAvailable(slot.entry) ? slot : undefined;
    };
}

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null;
}

/** The base64 images this core message carries, in wire order, across all four
 *  protocols (anthropic / openai / responses / google) — INCLUDING split
 *  `rawResponseImagePart` cores and images nested in tool results — via the
 *  single kernel media projection (`extractImageMedia`). */
export function messageImageBytes(m: CoreMessage): RestorableImage[] {
    const items = extractImageMedia(m);
    if (items.length === 0) return [];
    const out: RestorableImage[] = [];
    for (const item of items) {
        if (item.kind !== "inline" || !item.base64) continue;
        out.push({
            mediaType: item.mediaType ?? "image/png",
            b64: item.base64,
            bytes: item.bytes ?? Math.floor((Buffer.byteLength(item.base64, "base64") || 0)),
        });
    }
    return out;
}

/** Extract the core-message array from a protocol toCore() result, tolerating
 *  both `{ msgs }` object returns and bare arrays. Returns undefined when the
 *  shape is unrecognized (caller degrades to an empty index). */
function coreMsgsOf(result: unknown): CoreMessage[] | undefined {
    if (Array.isArray(result)) return result as CoreMessage[];
    if (isObj(result) && Array.isArray((result as { msgs?: unknown }).msgs)) {
        return (result as { msgs: CoreMessage[] }).msgs;
    }
    return undefined;
}

function jsonAsciiMarker(text: string, foldCase = false): string {
    return [...text].map((character) => {
        const variants = foldCase ? [...new Set([character.toLowerCase(), character.toUpperCase()])] : [character];
        return `(?:${variants.flatMap((value) => {
            const hex = value.charCodeAt(0).toString(16).padStart(4, "0").replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
            return [value, `\\\\u${hex}`];
        }).join("|")})`;
    }).join("");
}

const IMAGE_DATA_URL_MARKER = new RegExp(`"${jsonAsciiMarker("data:", true)}[^;,"]+(?:${jsonAsciiMarker(";base64", true)})?${jsonAsciiMarker(",")}`);
const ANTHROPIC_BASE64_MARKER = new RegExp(`"${jsonAsciiMarker("type")}"\\s*:\\s*"${jsonAsciiMarker("base64")}"`);
const GOOGLE_INLINE_DATA_MARKER = new RegExp(`"${jsonAsciiMarker("inlineData")}"\\s*:`);

// #2824: raw-text pre-check — can this body carry indexable image bytes at
// ALL? buildIncomingImageIndex pays a full wire→core conversion of the whole
// history (twice per request with the post-prepare refresh) only to discover
// there are no images; on a 32MiB no-image session that was ~170ms of the
// 0.1.193 local-time regression per turn. OVER-APPROXIMATE BY DESIGN: a false
// positive costs one wasted conversion, a false negative would silently drop
// image recovery. The markers mirror EVERY shape messageImageBytes indexes:
//   - openai/responses (+anthropic source.url): data-URL strings (the exact
//     domain parseDataUrl accepts — any media type, `;base64` optional);
//   - anthropic source.type "base64": raw base64 payload, NO data: prefix;
//   - google inlineData parts (top-level AND nested in functionResponse):
//     raw base64 .data field, NO data: prefix.
// JSON string characters may use Unicode escapes (RFC 8259 section 7); match the ASCII
// markers directly without decoding or copying the complete request.
const BUF_DATA_LOWER = Buffer.from("\"data:", "ascii");
const BUF_DATA_UPPER = Buffer.from("\"DATA:", "ascii");
const BUF_BASE64_SEP = Buffer.from(";base64,", "ascii");
const BUF_BASE64_SEP_UPPER = Buffer.from(";BASE64,", "ascii");
const BUF_ANTHROPIC_B64 = Buffer.from("\"base64\"", "ascii");
const BUF_GOOGLE_INLINE = Buffer.from("\"inlineData\"", "ascii");
const BUF_ESC_D_LOWER = Buffer.from("\\u0064", "ascii");
const BUF_ESC_D_UPPER = Buffer.from("\\u0044", "ascii");
const BUF_ESC_I_LOWER = Buffer.from("\\u0069", "ascii");

export function bodyMightCarryImages(body: string | Buffer, protocol: WireProtocol): boolean {
    if (Buffer.isBuffer(body)) {
        // Zero-copy Buffer.includes scan: safe on >256 MiB / >512 MiB bodies
        // without calling Buffer.toString() (which throws ERR_STRING_TOO_LONG
        // past V8's 0x1fffffe8 char limit). Over-approximates by design.
        switch (protocol) {
            case "anthropic":
                return (
                    body.includes(BUF_DATA_LOWER) ||
                    body.includes(BUF_DATA_UPPER) ||
                    body.includes(BUF_BASE64_SEP) ||
                    body.includes(BUF_BASE64_SEP_UPPER) ||
                    body.includes(BUF_ANTHROPIC_B64) ||
                    body.includes(BUF_ESC_D_LOWER) ||
                    body.includes(BUF_ESC_D_UPPER)
                );
            case "google":
                return body.includes(BUF_GOOGLE_INLINE) || body.includes(BUF_ESC_I_LOWER);
            default:
                return (
                    body.includes(BUF_DATA_LOWER) ||
                    body.includes(BUF_DATA_UPPER) ||
                    body.includes(BUF_BASE64_SEP) ||
                    body.includes(BUF_BASE64_SEP_UPPER) ||
                    body.includes(BUF_ESC_D_LOWER) ||
                    body.includes(BUF_ESC_D_UPPER)
                );
        }
    }
    switch (protocol) {
        case "anthropic":
            return IMAGE_DATA_URL_MARKER.test(body) || ANTHROPIC_BASE64_MARKER.test(body);
        case "google":
            return GOOGLE_INLINE_DATA_MARKER.test(body);
        default:
            return IMAGE_DATA_URL_MARKER.test(body);
    }
}

const SKIP_ROOT_IMAGE_SCAN_KEYS = new Set([
    "tools",
    "instructions",
    "system",
    "systemInstruction",
    "dsh_session_log",
    "dsh_plugin_packages",
]);

function stringMightCarryDataUrl(s: string): boolean {
    if (s.length < 6) return false;
    if (
        (s.charCodeAt(0) | 32) === 100 &&
        (s.charCodeAt(1) | 32) === 97 &&
        (s.charCodeAt(2) | 32) === 116 &&
        (s.charCodeAt(3) | 32) === 97 &&
        s.charCodeAt(4) === 58 &&
        s.indexOf(",") > 5
    ) {
        return true;
    }
    return (
        s.includes("data:") ||
        s.includes("DATA:") ||
        s.includes(";base64,") ||
        s.includes(";BASE64,")
    );
}

/** Zero-allocation structural equivalent of `bodyMightCarryImages` for requests
 *  whose JSON body is ALREADY parsed in memory (e.g. WebSocket `wsPreParsed`
 *  frames). Avoids calling `ensureBodyBuffer()` — which otherwise re-serializes
 *  multi-hundred-MiB payloads (682+ MiB on image-heavy Codex WS sessions, ~15s
 *  main-thread stall) solely to run a raw-byte substring pre-check. Strictly
 *  over-approximates every shape `messageImageBytes` can index. */
export function parsedBodyMightCarryImages(parsed: unknown, protocol: WireProtocol): boolean {
    if (!isObj(parsed)) return false;
    const rootField =
        protocol === "responses"
            ? parsed.input
            : protocol === "google"
                ? parsed.contents
                : parsed.messages;
    const stack: unknown[] = [];
    if (rootField !== undefined) {
        stack.push(rootField);
    } else {
        for (const [k, v] of Object.entries(parsed)) {
            if (!SKIP_ROOT_IMAGE_SCAN_KEYS.has(k) && !k.startsWith("dsh_")) stack.push(v);
        }
    }
    while (stack.length > 0) {
        const cur = stack.pop();
        if (typeof cur === "string") {
            if (stringMightCarryDataUrl(cur)) return true;
            continue;
        }
        if (Array.isArray(cur)) {
            for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
            continue;
        }
        if (!isObj(cur)) continue;
        if (protocol === "anthropic" && (cur.type === "base64" || cur.type === "image")) return true;
        if (protocol === "google" && isObj(cur.inlineData) && typeof cur.inlineData.data === "string") return true;
        if (cur.type === "input_image" || cur.type === "image_url" || cur.type === "image") return true;
        for (const v of Object.values(cur)) {
            if (typeof v === "string") {
                if (stringMightCarryDataUrl(v)) return true;
            } else if (v !== null && typeof v === "object") {
                stack.push(v);
            }
        }
    }
    return false;
}

/** Warn-once dedupe for inbound-index conversion failures: the catch must
 * stay fail-open (empty index, request unaffected) but never SILENT — #2824
 * class. Keyed by protocol + error signature; bounded by distinct error
 * shapes, which is a handful per process. */
const conversionWarned = new Set<string>();

/** Avoid decoding and rewriting cached images. A host can reuse its message
 *  id with a new screenshot of the same size, header and footer. Key on the
 *  full encoded payload without allocating a decoded buffer. Each hit checks
 *  file size and content so truncated, missing and replaced files are repaired. */
const SPILL_CACHE_MAX = 4096;
const spillCache = new Map<string, IndexedImage>();

function spillCacheKey(sessionId: string, ref: string, idx: number, msgId: string, im: RestorableImage): string {
    const digest = createHash("sha256").update(im.b64).digest("hex");
    return `${sessionId}\0${ref}\0${idx}\0${msgId}\0${im.mediaType}\0${digest}`;
}

function getCachedSpill(key: string): IndexedImage | undefined {
    const hit = spillCache.get(key);
    if (!hit) return undefined;
    spillCache.delete(key);
    if (!spillAvailable(hit)) return undefined;
    spillCache.set(key, hit);
    return hit;
}

function putCachedSpill(key: string, entry: IndexedImage): void {
    if (spillCache.size >= SPILL_CACHE_MAX) {
        const first = spillCache.keys().next().value;
        if (first !== undefined) spillCache.delete(first);
    }
    spillCache.set(key, entry);
}

/** Index carried images directly from already-converted CoreMessages without
 *  re-running wire→core conversion (eliminates redundant multi-hundred-MiB
 *  conversions across handle.ts and prepare-*.ts). */
export function buildIncomingImageIndexFromCores(
    msgs: readonly CoreMessage[],
    state: CompressionState,
    sessionId: string,
    failed = new Set<string>(),
): Map<string, IndexedImage[]> {
    const index = new Map<string, IndexedImage[]>();
    const byRaw = state?.messageRefs?.byRaw;
    if (!byRaw || msgs.length === 0) return index;
    for (const m of msgs) {
        const ref = m.id ? byRaw[m.id] : undefined;
        if (!ref || ref === BLOCKED_REF || failed.has(ref)) continue;
        const imgs = messageImageBytes(m);
        if (imgs.length === 0) continue;
        const unpairedTool = !m.toolCallId && (m.role === "tool" || m.contentType === "tool-result") ? true : undefined;
        const arr = index.get(ref) ?? [];
        for (const im of imgs) {
            const i = arr.length;
            const cKey = spillCacheKey(sessionId, ref, i, m.id, im);
            const cached = getCachedSpill(cKey);
            if (cached) {
                // Responses may reuse the same message id and bytes for a
                // different call. The on-disk spill is reusable, its owner
                // belongs to this projection. Older indexes may still be live.
                if (cached.toolCallId === m.toolCallId && cached.unpairedTool === unpairedTool) arr.push(cached);
                else {
                    const current = { ...cached };
                    if (m.toolCallId) current.toolCallId = m.toolCallId;
                    else delete current.toolCallId;
                    if (unpairedTool) current.unpairedTool = true;
                    else delete current.unpairedTool;
                    arr.push(current);
                }
                continue;
            }
            const written = writeRestoredImageWithDigest(ref, i, im, sessionId);
            // Never shift a later image into a failed slot.
            if (!written) {
                failed.add(ref);
                index.delete(ref);
                break;
            }
            const { path, sha256, bytes } = written;
            let width: number | undefined;
            let height: number | undefined;
            try {
                const d = decodeImageDims(im.b64);
                if (d) { width = d.w; height = d.h; }
            } catch {}
            const entry: IndexedImage = { mediaType: im.mediaType, bytes, width, height, path, sha256 };
            if (m.toolCallId) entry.toolCallId = m.toolCallId;
            else if (unpairedTool) entry.unpairedTool = true;
            putCachedSpill(cKey, entry);
            arr.push(entry);
        }
        if (!failed.has(ref)) index.set(ref, arr);
    }
    return index;
}

/** Parse the INBOUND wire body into core messages and index every carried image
 *  by its mNNNNN ref. A message is indexed only when it is already known to the
 *  session (`state.messageRefs.byRaw[message.id]` resolves) — brand-new tail
 *  messages have no ref yet and sit inside the protected tail anyway, so
 *  folding never archives them. Returns an empty map when nothing is
 *  recoverable (no images, no refs, or an unparseable body). */
export function buildIncomingImageIndex(
    parsed: unknown,
    protocol: WireProtocol,
    state: CompressionState,
    sessionId: string,
    failed = new Set<string>(),
): Map<string, IndexedImage[]> {
    const byRaw = state?.messageRefs?.byRaw;
    if (!byRaw) return new Map();
    let result: unknown;
    try {
        switch (protocol) {
            case "anthropic": result = anthropicToCore(parsed as AnthropicRequestBody); break;
            case "openai": result = openaiToCore(parsed as OpenAIRequestBody); break;
            case "google": result = googleToCore(parsed as GoogleRequestBody); break;
            case "responses": result = responsesToCore(parsed as ResponsesRequestBody); break;
        }
    } catch (e) {
        // Fail-open by design (an unparseable body must not kill the request),
        // but visible: a converter throw here silently disables image recovery
        // for every session carrying that shape — exactly how the #3642
        // single-object-content TypeError hid (#2824). One warn per signature
        // per process so a broken shape logs once, not twice per turn.
        const sig = `${protocol}:${String((e as Error)?.message ?? e).slice(0, 120)}`;
        if (!conversionWarned.has(sig)) {
            conversionWarned.add(sig);
            loggerLog("warn", `[image-restore] inbound index conversion failed — images in affected sessions are NOT recoverable until this wire shape is handled (${sig}; #2824 class — please report the body shape)`);
        }
        return new Map();
    }
    const msgs = coreMsgsOf(result);
    if (!msgs) return new Map();
    return buildIncomingImageIndexFromCores(msgs, state, sessionId, failed);
}

function mergeImageIndex(
    fresh: Map<string, IndexedImage[]>,
    existing: Map<string, IndexedImage[]> | undefined,
    failed: Set<string>,
): Map<string, IndexedImage[]> {
    if (fresh.size === 0 && !failed.size) return existing ?? new Map();
    const merged = existing ? new Map(existing) : new Map<string, IndexedImage[]>();
    for (const ref of failed) merged.delete(ref);
    // A refreshed ref owns its complete order, including repaired slots.
    for (const [ref, imgs] of fresh) merged.set(ref, imgs);
    return merged;
}

/** #2607/#8512: post-prepare refresh using already-converted CoreMessages.
 *  Zero redundant wire→core conversion on multi-hundred-MiB turns. */
export function refreshIncomingImageIndexFromCores(
    msgs: readonly CoreMessage[],
    state: CompressionState,
    sessionId: string,
    existing: Map<string, IndexedImage[]> | undefined,
): Map<string, IndexedImage[]> {
    const failed = new Set<string>();
    const fresh = buildIncomingImageIndexFromCores(msgs, state, sessionId, failed);
    return mergeImageIndex(fresh, existing, failed);
}

/** #2607: post-prepare refresh of the incoming-image index. prepare assigns
 *  numeric refs to this turn's NEW messages — and archivable media now folds by
 *  default — so their pixels must be archived BEFORE preflight or the model can
 *  fold them away unrecoverably. Re-indexes the same raw body against the
 *  post-prepare state and MERGES into the existing index (fresh order
 *  per ref): the entry-time pass already spilled files, and merging guards against
 *  any future ref pruning inside prepare. */
export function refreshIncomingImageIndex(
    parsed: unknown,
    protocol: WireProtocol,
    state: CompressionState,
    sessionId: string,
    existing: Map<string, IndexedImage[]> | undefined,
): Map<string, IndexedImage[]> {
    const failed = new Set<string>();
    const fresh = buildIncomingImageIndex(parsed, protocol, state, sessionId, failed);
    return mergeImageIndex(fresh, existing, failed);
}

// A live request can still need a folded image for an overflow retry. Keep
// its recovery file out of the TTL / quota sweeps for exactly as long as a
// reader is reachable. Neither map entries nor finalizers retain image bytes.
type ImageReader = () => string;
const imageReaders = new Map<string, WeakRef<ImageReader>>();
const canonicalUrls = new WeakMap<IndexedImage, string>();
const forgetReader = new FinalizationRegistry<string>(path => {
    if (!imageReaders.get(path)?.deref()) imageReaders.delete(path);
});

function makeReader(path: string, sha256: string): ImageReader {
    return () => {
        const bytes = readFileSync(path);
        if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("folded image digest mismatch");
        return bytes.toString("base64");
    };
}

/** Offer a file-backed value only for a byte-exact, canonical round trip.
 *  A missing, stale or unverified export leaves the original data in memory. */
export function verifiedImageReader(entry: IndexedImage, b64: string, urlDigest: string): ImageReader | undefined {
    const { path, sha256 } = entry;
    if (!sha256 || Math.ceil(entry.bytes / 3) * 4 !== b64.length) return;
    const read = imageReaders.get(path)?.deref() ?? makeReader(path, sha256);
    if (canonicalUrls.get(entry) !== urlDigest || !spillAvailable(entry)) {
        try {
            if (read() !== b64) return;
        } catch { return; }
        canonicalUrls.set(entry, urlDigest);
    }
    if (imageReaders.get(path)?.deref() !== read) {
        imageReaders.set(path, new WeakRef(read));
        forgetReader.register(read, path);
    }
    return read;
}

/** Best-effort expiry for spilled restore files (#1995): `decompress imageRef`
 *  needs the bytes long after the wire dropped them, but sessions end and disk
 *  is not infinite — default TTL one week. Prunes only THIS session's export
 *  dir. Errors are swallowed (eviction must never take down a request). */
const DEFAULT_SPILL_MAX_FILES = 512;
const DEFAULT_SPILL_MAX_BYTES = 256 * 1024 * 1024;

export function pruneRetrieveImgExports(
    sessionId: string,
    ttlMs = 7 * 24 * 3600 * 1000,
    maxFiles = DEFAULT_SPILL_MAX_FILES,
    maxBytes = DEFAULT_SPILL_MAX_BYTES,
    active?: ReadonlyMap<string, readonly IndexedImage[]>,
): number {
    const dir = restoreExportDir(sessionId);
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return 0;
    }
    const now = Date.now();
    let removed = 0;
    const survivors: Array<{ path: string; mtimeMs: number; size: number }> = [];
    // The request has already indexed these originals. Its reader pins
    // are established only after prepare. Expire unreferenced exports only.
    const claimed = new Set<string>();
    if (active) for (const images of active.values()) for (const image of images) claimed.add(image.path);
    let totalBytes = 0;
    for (const name of entries) {
        const p = join(dir, name);
        if (claimed.has(p) || imageReaders.get(p)?.deref()) continue;
        try {
            const st = statSync(p);
            if (!st.isFile()) continue;
            if (now - st.mtimeMs > ttlMs) {
                unlinkSync(p);
                removed++;
            } else {
                survivors.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
                totalBytes += st.size;
            }
        } catch {}
    }
    if ((maxFiles > 0 && survivors.length > maxFiles) || (maxBytes > 0 && totalBytes > maxBytes)) {
        survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
        let remaining = survivors.length;
        for (const item of survivors) {
            if ((maxFiles <= 0 || remaining <= maxFiles) && (maxBytes <= 0 || totalBytes <= maxBytes)) break;
            try {
                unlinkSync(item.path);
                removed++;
                remaining--;
                totalBytes -= item.size;
            } catch {}
        }
    }
    if (removed > 0) {
        try {
            // Drop the dir too when we emptied it, so finished sessions leave
            // no residue.
            if (readdirSync(dir).length === 0) rmdirSync(dir);
        } catch {}
    }
    return removed;
}

function refNum(ref: string): number {
    const m = /^m(\d+)$/i.exec(ref.trim());
    return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
}

/** Human-readable one-line-per-image listing of what is currently restorable
 *  ("m00042 [png 1024x768 · 240KB]"), sorted by ref then position. Capped so a
 *  very image-heavy history cannot blow up the tool result. */
export function describeRestorable(index: Map<string, IndexedImage[]>, cap = 50): string[] {
    const lines: string[] = [];
    const refs = [...index.keys()].sort((a, b) => refNum(a) - refNum(b));
    outer: for (const ref of refs) {
        const imgs = index.get(ref)!;
        for (let i = 0; i < imgs.length; i++) {
            const im = imgs[i];
            if (!im || !spillAvailable(im)) continue;
            let note = im.mediaType.includes("/") ? im.mediaType.split("/").pop()! : im.mediaType;
            if (im.width != null && im.height != null) note += ` ${im.width}x${im.height}`;
            note += ` · ${Math.max(1, Math.round(im.bytes / 1024))}KB`;
            lines.push(`${ref}${i > 0 ? `[-${i}]` : ""} [${note}]`);
            if (lines.length >= cap) break outer;
        }
    }
    return lines;
}

/** Directory restored images are written to: <stateDir>/retrieve/img/<sessionId>/.
 *  mNNNNN refs are PER-SESSION sequence numbers, so the session id MUST be part
 *  of the path — a flat retrieve/img/ would let two sessions' same-numbered refs
 *  collide, and with skip-if-exists the first session's pixels would be served
 *  for the second session's ref forever (cross-session finding from review). */
/** Directory name (not path) for a session's spill tree — exported so the
 *  session GC can address the same dir under a test-provided root. */
export function restoreExportDirName(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 100);
    // Review ①: distinct raw ids that sanitize to the same safe form ("a/b" vs
    // "a-b", or a >100-char truncation) must not share a directory — salt with
    // a short hash of the RAW id whenever the sanitizer changed anything. The
    // salt is deterministic, so the path survives restarts, and post-salt the
    // map id -> dir is injective (two ids can only collide when both sanitize
    // AND hash identically). Unsalted ids keep their historical path.
    return safe === sessionId
        ? (safe || "session")
        : `${safe || "session"}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 8)}`;
}

export function restoreExportDir(sessionId: string): string {
    return join(stateDir(), "retrieve", "img", restoreExportDirName(sessionId));
}

function extFor(mediaType: string): string {
    const sub = (mediaType.split("/")[1] ?? "").toLowerCase();
    const map: Record<string, string> = { png: "png", jpeg: "jpg", jpg: "jpg", gif: "gif", webp: "webp", svg: "svg" };
    return map[sub] ?? "img";
}

/** Write one restorable image to disk (decoded bytes, 0600 — conversation
 *  content is not world-readable on multi-user hosts) and return its absolute
 *  path. Addressed by session + ref (+index) — refs alone are per-session, so
 *  the session id is what keeps concurrent sessions from overwriting each
 *  other. The filename additionally carries a short hash of the bytes: mNNNNN
 *  numbering restarts at m00001 on a rebase (resetSessionCompression) while old
 *  spill files survive on disk, so a ref-only name plus skip-if-exists would
 *  silently return the PREVIOUS generation's pixels for a new image under a
 *  reused ref (#1995 review F1). Verify existing bytes before reusing a file. */
function writeRestoredImageWithDigest(ref: string, idx: number, img: RestorableImage, sessionId: string): { path: string; sha256: string; bytes: number } | null {
    const safeRef = ref.replace(/[^a-zA-Z0-9_-]/g, "-");
    const dir = restoreExportDir(sessionId);
    const body = Buffer.from(img.b64, "base64");
    const sha256 = createHash("sha256").update(body).digest("hex");
    const digest = sha256.slice(0, 8);
    const path = join(dir, `${safeRef}${idx > 0 ? `-${idx}` : ""}-${digest}.${extFor(img.mediaType)}`);
    if (!body.length) return null;
    const entry = { path, sha256, bytes: body.length, mediaType: img.mediaType };
    try {
        const existing = statSync(path, { throwIfNoEntry: false });
        if (!existing?.isFile() || existing.size !== body.length || !readFileSync(path).equals(body)) {
            mkdirSync(dir, { recursive: true });
            const tmp = join(dir, randomUUID() + ".tmp");
            try {
                writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
                renameSync(tmp, path);
            } catch (e) {
                try { unlinkSync(tmp); } catch {}
                throw e;
            }
        }
        return hasExpectedSize(entry) ? entry : null;
    } catch (e) {
        loggerLog("warn", `[image-restore] write failed (${path}): ${String(e)}`);
        return null;
    }
}

export function writeRestoredImage(ref: string, idx: number, img: RestorableImage, sessionId: string): string | null {
    return writeRestoredImageWithDigest(ref, idx, img, sessionId)?.path ?? null;
}
