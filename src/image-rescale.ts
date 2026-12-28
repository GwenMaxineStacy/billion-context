// #3400: egress image rescale — the simplified re-do of the removed #3295
// image pipeline. One shared pass over the decoded generic message structure
// (BiliMessage[]) at every egress point AFTER the kernel fold and BEFORE
// protocol encoding: big images are re-encoded SMALLER on the outbound copy
// only; session storage keeps the originals byte-exact (the wire received
// them, the storage holds them — we never rewrite history). A stable
// annotation rides beside each shrunken image telling the model both sizes
// and how to fetch the original (acp_read_original_image, registered only on
// lanes that support injected tools; codex gets sizes only).
//
// Design constraints (issue #3400):
//  - ZERO kernel changes: no version bump, no golden ledger, no kernel source.
//  - Deterministic: same input bytes → same output bytes AND same annotation
//    text, so the outbound body is byte-stable across rounds for the same
//    history (the #3266 75%→28% cache-hit lesson). A bounded process-wide hash
//    cache reuses completed encodes and de-duplicates in-flight work.
//  - Structural loop guard: images carried by a acp_read_original_image tool
//    result are NEVER re-shrunk (that exemption is what kills the #3266
//    read→resend→re-shrink cycle). Zero state, survives restarts.
//  - Pure-JS encoder (jimp, optionalDependency loaded lazily at first use):
//    sharp stays out, zero native dependencies; jimp stays EXTERNAL to the
//    bundle because its transitive dep zod must never be statically linked
//    into dist (#3516 P0 — see tsup.config.ts). When jimp cannot be resolved
//    (file-copy installs without a node_modules tree) rescaling degrades to
//    pass-through: originals forward untouched, proxy fully functional.
//    png/jpeg/bmp are handled; gif/webp/unknown formats pass through
//    untouched (no reliable pure-JS round-trip).
//  - No system-prompt injection, no sticky-restore state machine, no shrink
//    records, no stats counters (logs are the observability surface).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BLOCKED_REF } from "acp-kernel";
import { parseDataUrl, type BiliMessage } from "acp-kernel/wire";
import { indexedDigest, matchesIndexedImage, partiallyArchivedOutput, responsesImageLookup, spillAvailable } from "./image-restore.js";
import { decodeImageDims } from "./image-tokens.js";
import { imageRescaleEnabled, imageRescaleMaxDim } from "./knobs.js";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "./compress-tool.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import type { Session } from "./session.js";
import { log, type Logger } from "./logger.js";
import { loadNativeCore } from "./native/loader.js";

/** Trigger gate: longest edge above maxDim OR decoded bytes above this. */
const RESCALE_TRIGGER_BYTES = 100 * 1024;
function beatsOriginal(candidateBytes: number, originalBytes: number): boolean {
    return candidateBytes * 5 < originalBytes * 4;
}
/** Explicit JPEG quality — pinned so the output is deterministic. */
const JPEG_QUALITY = 80;
/** Process-lifetime encode cache cap (unique images per process). */
const ENCODE_CACHE_MAX = 512;
/** Retained base64 payloads, excluding temporary buffers used by the codec. */
const ENCODE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

type RescaledMime = "image/png" | "image/jpeg" | "image/bmp";

const MIME_TO_JIMP: Record<string, RescaledMime> = {
    "image/png": "image/png",
    "image/jpeg": "image/jpeg",
    "image/jpg": "image/jpeg",
    "image/bmp": "image/bmp",
};

function normalizeMime(mediaType: string | undefined): RescaledMime | undefined {
    if (typeof mediaType !== "string") return undefined;
    return MIME_TO_JIMP[mediaType.trim().toLowerCase()];
}

/** Decoded byte length of a base64 payload (exact for valid base64). */
function b64Bytes(b64: string): number {
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
}

interface RescaledImage {
    base64: string;
    width: number;
    height: number;
    origWidth: number;
    origHeight: number;
    origBytes: number;
    newBytes: number;
    mime: string;
    /** True when this result came from an actual encode (cache miss). */
    fresh: boolean;
}

// hash → pending/finished encoding. A promise map doubles as the in-flight
// de-duplication: concurrent requests for the same image share one encode.
interface EncodeCacheEntry {
    pending: Promise<RescaledImage | null>;
    bytes: number;
    settled: boolean;
}
const encodeCache = new Map<string, EncodeCacheEntry>();
let encodeCacheBytes = 0;
let encodeCacheByteLimit = ENCODE_CACHE_MAX_BYTES;

function trimEncodeCache(): void {
    // Skip genuinely in-flight encodes (!entry.settled) so concurrent callers
    // keep sharing one encode, while still enforcing ENCODE_CACHE_MAX on
    // settled null (0-byte) failures so failed encodes cannot grow unbounded.
    if (encodeCache.size > ENCODE_CACHE_MAX) {
        let excess = encodeCache.size - ENCODE_CACHE_MAX;
        for (const [hash, entry] of encodeCache) {
            if (excess <= 0) break;
            if (!entry.settled) continue;
            encodeCache.delete(hash);
            encodeCacheBytes -= entry.bytes;
            excess--;
        }
    }
    for (const [hash, entry] of encodeCache) {
        if (encodeCacheBytes <= encodeCacheByteLimit) break;
        if (entry.bytes === 0) continue;
        encodeCache.delete(hash);
        encodeCacheBytes -= entry.bytes;
    }
}

function cacheEncode(hash: string, pending: Promise<RescaledImage | null>): Promise<RescaledImage | null> {
    const entry: EncodeCacheEntry = { pending, bytes: 0, settled: false };
    entry.pending = pending.then(result => {
        entry.settled = true;
        // A cleared/evicted encode must not account bytes against a newer
        // entry with the same key, or resurrect itself after cache reset.
        if (encodeCache.get(hash) !== entry) return result;
        if (result === null) {
            trimEncodeCache();
            return result;
        }
        const bytes = result.base64.length; // base64 is ASCII: one byte per character
        if (bytes > encodeCacheByteLimit) {
            // Serve the caller but retain no oversized result; smaller useful
            // entries must not all be evicted to accommodate a single image.
            encodeCache.delete(hash);
            return result;
        }
        entry.bytes = bytes;
        encodeCacheBytes += bytes;
        trimEncodeCache();
        return result;
    }, err => {
        entry.settled = true;
        if (encodeCache.get(hash) === entry) encodeCache.delete(hash);
        throw err;
    });
    encodeCache.set(hash, entry);
    trimEncodeCache();
    return entry.pending;
}

type JimpModule = typeof import("jimp");

let jimpLoad: Promise<JimpModule | null> | undefined;

// #3516 P0: jimp is EXTERNAL to the bundle (see tsup.config.ts) — resolve it
// once at first use. A failed resolution is permanent for this process;
// rescaling then degrades to pass-through instead of crashing the proxy.
function loadJimp(): Promise<JimpModule | null> {
    if (jimpLoad === undefined) {
        jimpLoad = import("jimp").catch((err: unknown) => {
            log("warn", `[image-rescale] jimp unavailable (${err instanceof Error ? err.message : String(err)}) — image rescaling disabled for this process (originals pass through)`);
            return null;
        });
    }
    return jimpLoad;
}

/** True when any pixel in an RGBA bitmap has alpha < 255. Transparent PNGs
 *  must stay PNG so alpha channels are never destroyed by JPEG transcoding. */
function hasNonOpaqueAlpha(data: Uint8Array | Buffer): boolean {
    for (let i = 3; i < data.length; i += 4) {
        if (data[i]! < 255) return true;
    }
    return false;
}

interface PendingNativeRescale {
    mime: RescaledMime;
    data: Buffer;
    maxDim: number;
    resolve: (res: RescaledImage | null) => void;
    reject: (err: unknown) => void;
}

const NATIVE_BATCH_MAX_ITEMS = 16;
const NATIVE_BATCH_MAX_BYTES = 64 * 1024 * 1024;

let pendingNativeRescales: PendingNativeRescale[] = [];
let nativeBatchScheduled = false;

function scheduleNativeBatchRescale(
    native: NonNullable<ReturnType<typeof loadNativeCore>>,
    mime: RescaledMime,
    data: Buffer,
    maxDim: number,
): Promise<RescaledImage | null> {
    return new Promise((resolve, reject) => {
        pendingNativeRescales.push({ mime, data, maxDim, resolve, reject });
        if (!nativeBatchScheduled) {
            nativeBatchScheduled = true;
            queueMicrotask(() => {
                const batch = pendingNativeRescales;
                pendingNativeRescales = [];
                nativeBatchScheduled = false;
                // Partition into bounded chunks (<=16 images / <=64 MiB input)
                // so cold multi-hundred-image bursts never duplicate gigabytes
                // onto the Rust heap simultaneously, and guard sync N-API throws.
                const chunks: PendingNativeRescale[][] = [];
                let cur: PendingNativeRescale[] = [];
                let curBytes = 0;
                for (const item of batch) {
                    if (cur.length > 0 && (cur.length >= NATIVE_BATCH_MAX_ITEMS || curBytes + item.data.byteLength > NATIVE_BATCH_MAX_BYTES)) {
                        chunks.push(cur);
                        cur = [];
                        curBytes = 0;
                    }
                    cur.push(item);
                    curBytes += item.data.byteLength;
                }
                if (cur.length > 0) chunks.push(cur);
                void (async () => {
                    for (const chunk of chunks) {
                        try {
                            const outputs = await native.rescaleImagesBatchAsync(
                                chunk.map((b) => ({ mime: b.mime, data: b.data, maxDim: b.maxDim })),
                            );
                            for (let i = 0; i < chunk.length; i++) {
                                const r = outputs[i];
                                if (!r) {
                                    chunk[i]!.resolve(null);
                                } else {
                                    chunk[i]!.resolve({
                                        base64: r.data.toString("base64"),
                                        width: r.width,
                                        height: r.height,
                                        origWidth: r.origWidth,
                                        origHeight: r.origHeight,
                                        origBytes: r.origBytes,
                                        newBytes: r.newBytes,
                                        mime: r.mime,
                                        fresh: true,
                                    });
                                }
                            }
                        } catch (err) {
                            for (const item of chunk) item.reject(err);
                        }
                    }
                })();
            });
        }
    });
}

async function doRescale(mime: RescaledMime, b64: string, origBytes: number, maxDim: number): Promise<RescaledImage | null> {
    try {
        const rawBytes = Buffer.from(b64, "base64");
        // Prefer Rust SIMD rescaler (fast_image_resize + Rayon worker pool).
        // Microtask batching coalesces every image in a turn into ONE N-API
        // call so multi-screenshot turns run across all CPU cores in parallel.
        const native = loadNativeCore();
        if (native !== null) {
            return await scheduleNativeBatchRescale(native, mime, rawBytes, maxDim);
        }
        const mod = await loadJimp();
        if (mod === null) return null;
        const img = await mod.Jimp.read(rawBytes);
        const ow = img.width;
        const oh = img.height;
        // Re-check the gate against the AUTHORITATIVE dims (the header parse
        // may have failed for exotic containers).
        const scale = Math.min(1, maxDim / Math.max(ow, oh));
        if (scale >= 1 && origBytes <= RESCALE_TRIGGER_BYTES) return null;
        const tw = Math.max(1, Math.round(ow * scale));
        const th = Math.max(1, Math.round(oh * scale));
        if (tw !== ow || th !== oh) await img.resize({ w: tw, h: th });

        // Try same-format encode first so flat/uncompressed PNGs stay lossless
        // and pixel-exact (#7146). When an opaque PNG is photographic/3D-rendered
        // (so lossless PNG saves ≤20% or stays heavy >200 KiB while JPEG
        // halves it further), transcode to JPEG q=80; originals remain lossless
        // on disk for acp_read_original_image. Transparent PNGs never lose alpha.
        const sameBuf = mime === "image/jpeg"
            ? await img.getBuffer("image/jpeg", { quality: JPEG_QUALITY })
            : await img.getBuffer(mime);
        const sameWins = beatsOriginal(sameBuf.length, origBytes);
        let out: Buffer | null = sameWins ? sameBuf : null;
        let outMime: RescaledMime = mime;
        if (mime === "image/png" && !hasNonOpaqueAlpha(img.bitmap.data)) {
            const needJpegFallback = !sameWins || sameBuf.length > 200 * 1024;
            if (needJpegFallback) {
                const jpegBuf = await img.getBuffer("image/jpeg", { quality: JPEG_QUALITY });
                const beatsSame = !sameWins || jpegBuf.length * 2 < sameBuf.length;
                if (beatsOriginal(jpegBuf.length, origBytes) && beatsSame) {
                    out = jpegBuf;
                    outMime = "image/jpeg";
                }
            }
        }
        if (out === null) return null;
        return {
            base64: out.toString("base64"),
            width: tw,
            height: th,
            origWidth: ow,
            origHeight: oh,
            origBytes,
            newBytes: out.length,
            mime: outMime,
            fresh: true,
        };
    } catch {
        return null;
    }
}

/** Decide + encode ONE image occurrence. Returns null when the original must
 *  be forwarded untouched (unsupported format, below the gate, low benefit,
 *  or decode failure). Cached per content hash while the entry fits within
 *  the process-wide count and retained-payload limits. */
async function rescaleImage(mediaType: string, b64: string, maxDim: number): Promise<RescaledImage | null> {
    const mime = normalizeMime(mediaType);
    if (!mime || typeof b64 !== "string" || b64.length === 0) return null;
    const origBytes = b64Bytes(b64);
    const dims = decodeImageDims(b64);
    const gated = (dims !== undefined && Math.max(dims.w, dims.h) > maxDim) || origBytes > RESCALE_TRIGGER_BYTES;
    if (!gated) return null;
    const hash = createHash("sha256")
        .update(mime, "utf8")
        .update(":", "utf8")
        .update(String(maxDim), "utf8")
        .update(":", "utf8")
        .update(b64, "utf8")
        .digest("hex");
    const cachedEntry = encodeCache.get(hash);
    const cacheHit = cachedEntry !== undefined;
    let pending: Promise<RescaledImage | null>;
    if (cachedEntry !== undefined) {
        // True LRU: promote accessed entry to most-recently-used position.
        encodeCache.delete(hash);
        encodeCache.set(hash, cachedEntry);
        pending = cachedEntry.pending;
    } else {
        pending = cacheEncode(hash, doRescale(mime, b64, origBytes, maxDim));
    }
    const result = await pending;
    // A cache hit serves the stored encode result again — mark it non-fresh so
    // the compression log fires exactly once per unique image (#3400 §8).
    if (result !== null && cacheHit) return { ...result, fresh: false };
    return result;
}

/** Test seam: reset cache state; an optional small budget avoids huge fixtures.
 *  Calling without arguments restores the production budget. */
export function clearRescaleEncodeCache(maxBytesForTest = ENCODE_CACHE_MAX_BYTES): void {
    encodeCache.clear();
    encodeCacheBytes = 0;
    encodeCacheByteLimit = maxBytesForTest;
}

function formatKb(bytes: number): number {
    return Math.round(bytes / 1024);
}

/** Deterministic annotation text beside a shrunken image. Derived ONLY from
 *  the image dims/bytes and the message ref — no timestamps, no counters —
 *  so the same history always produces the same outbound bytes. */
export function buildRescaleNote(opts: {
    ref?: string;
    index?: number;
    toolArmed: boolean;
    width: number;
    height: number;
    kb: number;
    origWidth: number;
    origHeight: number;
    origKb: number;
    ratio: number;
}): string {
    const head = `[bili][resized] 本图已降采样/downsampled: now ${opts.width}×${opts.height} (${opts.kb}KB), original ${opts.origWidth}×${opts.origHeight} (${opts.origKb}KB)`;
    if (opts.ref !== undefined && opts.toolArmed) {
        const call = opts.index !== undefined && opts.index > 1
            ? `acp_read_original_image("${opts.ref}", index=${opts.index})`
            : `acp_read_original_image("${opts.ref}")`;
        return `${head}. (≈${opts.ratio.toFixed(1)}×) Call ${call} to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。`;
    }
    return `${head}。`;
}

function noteFor(ctx: RescaleCtx, ref: string | undefined, r: RescaledImage, index?: number): string {
    return buildRescaleNote({
        ref,
        ...(index !== undefined && index > 1 ? { index } : {}),
        toolArmed: ctx.toolArmed,
        width: r.width,
        height: r.height,
        kb: formatKb(r.newBytes),
        origWidth: r.origWidth,
        origHeight: r.origHeight,
        origKb: formatKb(r.origBytes),
        ratio: r.newBytes > 0 ? r.origBytes / r.newBytes : 0,
    });
}

interface RescaleCtx {
    session: Session;
    sessionId: string;
    log: Logger;
    /** Longest-edge target; resolved from the knob by the caller. */
    maxDim: number;
    /** True when acp_read_original_image is registered for this session's lane —
     *  the annotation then carries the invocation entry; otherwise (codex,
     *  plugin mode) it reports sizes only. */
    toolArmed: boolean;
}

function refFor(session: Session, id: string | undefined): string | undefined {
    if (typeof id !== "string" || id.length === 0) return undefined;
    const ref = session.state.messageRefs.byRaw[id];
    return typeof ref === "string" && ref.length > 0 && ref !== BLOCKED_REF ? ref : undefined;
}

function logCompression(ctx: RescaleCtx, ref: string | undefined, r: RescaledImage): void {
    // Spec (#3400 §8): the compression log fires ONCE per unique image — a
    // hash-cache hit serves the same bytes without re-logging.
    if (!r.fresh) return;
    ctx.log("info", `[${ctx.sessionId}] [image-rescale] ${r.mime}${ref !== undefined ? ` ${ref}` : ""} ${r.origWidth}x${r.origHeight}/${formatKb(r.origBytes)}KB -> ${r.width}x${r.height}/${formatKb(r.newBytes)}KB`);
}

type Part = Record<string, unknown>;

function asPart(v: unknown): Part | undefined {
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Part) : undefined;
}

// ---------------------------------------------------------------------------
// Per-shape writers. Each returns a COPY (or copies) of the message with the
// shrunk bytes + annotation attached; the input array and its objects are
// never mutated (session state and persistence keep the originals).
// ---------------------------------------------------------------------------

/** Non-security, caller-fabricable convention: only exact decoded image bytes in
 *  this tool output match. The receipt line may ride any text part of the same
 *  output — typed on the Anthropic/Responses wires ({type:"text"} /
 *  {type:"input_text"}), untyped on the Google wire ({text}) — so the scan is
 *  shape-agnostic over string .text fields. Never search other messages or
 *  cache an exemption. */
export function matchesOriginalImageReceipt(b64: string, parts: unknown[]): boolean {
    const hashes = new Set<string>();
    for (const part of parts) {
        const p = asPart(part);
        if (typeof p?.text !== "string") continue;
        for (const line of p.text.split(/\r?\n/)) {
            const match = /^Billion original image receipt v1 sha256=([a-f0-9]{64})$/.exec(line);
            if (match) hashes.add(match[1]);
        }
    }
    if (hashes.size === 0) return false;
    return hashes.has(createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex"));
}

async function rescaleCoreImage(ctx: RescaleCtx, ref: string | undefined, index: number, mediaType: string, b64: string): Promise<RescaledImage | null> {
    const result = await rescaleImage(mediaType, b64, ctx.maxDim);
    if (result && ctx.toolArmed && ref && (!REF_PATTERN.test(ref) || !matchesIndexedImage(ctx.session.incomingImageIndex?.get(ref)?.[index - 1], mediaType, b64))) {
        return null;
    }
    return result;
}

async function rescaleAnthropic(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    const block = asPart(m.rawAnthropicBlock);
    if (!block) return undefined;
    if (block.type === "image") {
        const src = asPart(block.source);
        if (!src || src.type !== "base64" || typeof src.data !== "string") return undefined;
        const ref = refFor(ctx.session, m.id);
        const r = await rescaleCoreImage(ctx, ref, 1, typeof src.media_type === "string" ? src.media_type : "image/png", src.data);
        if (!r) return undefined;
        logCompression(ctx, ref, r);
        const copy: BiliMessage = { ...m, rawAnthropicBlock: { ...block, source: { ...src, media_type: r.mime, data: r.base64 } } };
        // The codec drops m.text ("[image]") when rawAnthropicBlock is set, so
        // the annotation rides a SEPARATE adjacent core message: same role →
        // coreToAnthropic merges both into one wire message [image, text].
        const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: m.role, contentType: "text", text: noteFor(ctx, ref, r) };
        return [copy, noteMsg];
    }
    if (block.type === "tool_result" && Array.isArray(block.content)) {
        const content = block.content as unknown[];
        const changed: unknown[] = [];
        let any = false;
        let imgIndex = 0;
        const ref = refFor(ctx.session, m.id);
        for (const part of content) {
            const p = asPart(part);
            if (p?.type === "image") {
                const src = asPart(p.source);
                if (src?.type === "base64" && typeof src.data === "string") {
                    imgIndex += 1;
                    if (!matchesOriginalImageReceipt(src.data, content)) {
                        const r = await rescaleCoreImage(ctx, ref, imgIndex, typeof src.media_type === "string" ? src.media_type : "image/png", src.data);
                        if (r) {
                            any = true;
                            logCompression(ctx, ref, r);
                            changed.push({ ...p, source: { ...src, media_type: r.mime, data: r.base64 } });
                            changed.push({ type: "text", text: noteFor(ctx, ref, r, imgIndex) });
                            continue;
                        }
                    }
                }
            }
            changed.push(part);
        }
        if (!any) return undefined;
        return [{ ...m, rawAnthropicBlock: { ...block, content: changed } }];
    }
    return undefined;
}

async function rescaleOpenaiParts(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    const ref = refFor(ctx.session, m.id);
    if (Array.isArray(m.rawOpenaiContentParts)) {
        const parts = m.rawOpenaiContentParts as unknown[];
        const changed: unknown[] = [];
        let any = false;
        let imgIndex = 0;
        for (const part of parts) {
            const p = asPart(part);
            if (p?.type === "image_url") {
                const url = asPart(p.image_url)?.url;
                if (typeof url === "string" && url.startsWith("data:")) {
                    imgIndex += 1;
                    const d = parseDataUrl(url);
                    if (d) {
                        const r = await rescaleCoreImage(ctx, ref, imgIndex, d.mediaType, d.base64);
                        if (r) {
                            any = true;
                            logCompression(ctx, ref, r);
                            changed.push({ ...p, image_url: { ...(asPart(p.image_url) ?? {}), url: `data:${r.mime};base64,${r.base64}` } });
                            changed.push({ type: "text", text: noteFor(ctx, ref, r, imgIndex) });
                            continue;
                        }
                    }
                }
            }
            changed.push(part);
        }
        if (!any) return undefined;
        return [{ ...m, rawOpenaiContentParts: changed }];
    }
    if (m.rawOpenaiContent !== undefined) {
        const p = asPart(m.rawOpenaiContent);
        if (!p || p.type !== "image_url") return undefined;
        const url = asPart(p.image_url)?.url;
        if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
        const d = parseDataUrl(url);
        if (!d) return undefined;
        const r = await rescaleCoreImage(ctx, ref, 1, d.mediaType, d.base64);
        if (!r) return undefined;
        logCompression(ctx, ref, r);
        // Convert the singular sidecar to the plural one carrying the note —
        // the codec prefers rawOpenaiContentParts when present, so the copy
        // drops the singular fields instead of double-rendering.
        const copy: BiliMessage = {
            ...m,
            rawOpenaiContentParts: [
                { ...p, image_url: { ...(asPart(p.image_url) ?? {}), url: `data:${r.mime};base64,${r.base64}` } },
                { type: "text", text: noteFor(ctx, ref, r) },
            ],
        };
        delete copy.rawOpenaiContent;
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return [copy];
    }
    return undefined;
}

async function rescaleGoogle(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    if (!Array.isArray(m.rawGoogleParts) || m.googleThoughtSignature !== undefined) return undefined;
    const parts = m.rawGoogleParts as unknown[];
    const changed: unknown[] = [];
    let any = false;
    let imgIndex = 0;
    const notes: string[] = [];
    const ref = refFor(ctx.session, m.id);
    for (const part of parts) {
        const p = asPart(part);
        const inline = p ? asPart(p.inlineData) : undefined;
        if (inline && typeof inline.data === "string") {
            imgIndex += 1;
            if (p?.thoughtSignature === undefined && !matchesOriginalImageReceipt(inline.data, parts)) {
                const r = await rescaleCoreImage(ctx, ref, imgIndex, typeof inline.mimeType === "string" ? inline.mimeType : "image/png", inline.data);
                if (r) {
                    any = true;
                    logCompression(ctx, ref, r);
                    changed.push({ ...p, inlineData: { ...inline, mimeType: r.mime, data: r.base64 } });
                    notes.push(noteFor(ctx, ref, r, imgIndex));
                    continue;
                }
            }
        }
        changed.push(part);
    }
    if (!any) return undefined;
    // coreToGoogle suppresses text on image cores. A separate same-role
    // note also avoids re-rendering signed text on mixed legacy cores.
    if (m.imagePart || parts.some(part => asPart(part)?.thoughtSignature !== undefined)) {
        return [
            { ...m, rawGoogleParts: changed },
            { id: `acp_imgnote_${m.id}`, role: m.role, contentType: "text", text: notes.join("\n") },
        ];
    }
    const text = (m.text ?? "") + ((m.text ?? "").length > 0 ? "\n\n" : "") + notes.join("\n");
    return [{ ...m, rawGoogleParts: changed, text }];
}

async function rescaleResponsesItem(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    const item = asPart(m.rawResponsesItem);
    if (!item) return undefined;
    const toolOutput = item.type === "function_call_output" || item.type === "custom_tool_call_output";
    const partsKey = toolOutput ? "output" : item.type === "message" ? "content" : undefined;
    if (partsKey === undefined || !Array.isArray(item[partsKey])) return undefined;
    const content = item[partsKey] as unknown[];
    const changed: unknown[] = [];
    let anyRescaled = false;
    let imgIndex = 0;
    const nonToolNotes: string[] = [];
    const ref = refFor(ctx.session, m.id);
    for (const part of content) {
        const p = asPart(part);
        if (p?.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:")) {
            imgIndex += 1;
            const d = parseDataUrl(p.image_url);
            if (d && !(toolOutput && matchesOriginalImageReceipt(d.base64, content))) {
                const r = await rescaleCoreImage(ctx, ref, imgIndex, d.mediaType, d.base64);
                if (r) {
                    anyRescaled = true;
                    logCompression(ctx, ref, r);
                    changed.push({ ...p, image_url: `data:${r.mime};base64,${r.base64}` });
                    if (toolOutput) {
                        // Tool outputs render through rebuildToolImages, which
                        // emits raw.output verbatim when m.text matches the
                        // joined input_text parts — keep the note inline right
                        // beside its shrunken image without collapsing parts.
                        changed.push({ type: "input_text", text: noteFor(ctx, ref, r, imgIndex) });
                    } else {
                        nonToolNotes.push(noteFor(ctx, ref, r, imgIndex));
                    }
                    // For non-tool message items, NO note part inside the item:
                    // coreToResponses' verbatim condition compares the item's
                    // display text against m.text — an inserted text part breaks
                    // the round-trip and silently drops the image. The
                    // annotation rides a separate adjacent message instead.
                    continue;
                }
            }
        }
        changed.push(part);
    }
    if (!anyRescaled) return undefined;
    const copy: BiliMessage = { ...m, rawResponsesItem: { ...item, [partsKey]: changed } };
    if (toolOutput) {
        const joinedText = changed
            .map((part) => asPart(part))
            .filter((part): part is Part => part?.type === "input_text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("\n");
        return [{ ...copy, text: joinedText }];
    }
    const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: "user", contentType: "text", text: nonToolNotes.join("\n") };
    return [copy, noteMsg];
}

async function rescaleResponseImagePart(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    const part = asPart(m.rawResponseImagePart);
    if (!part || part.type !== "input_image" || typeof part.image_url !== "string" || !part.image_url.startsWith("data:")) return undefined;
    const d = parseDataUrl(part.image_url);
    if (!d) return undefined;
    const ref = refFor(ctx.session, m.id);
    const r = await rescaleCoreImage(ctx, ref, 1, d.mediaType, d.base64);
    if (!r) return undefined;
    logCompression(ctx, ref, r);
    const copy: BiliMessage = {
        ...m,
        rawResponseImagePart: { ...part, type: "input_image", image_url: `data:${r.mime};base64,${r.base64}` },
    };
    const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: "user", contentType: "text", text: noteFor(ctx, ref, r) };
    return [copy, noteMsg];
}

async function rescaleBareSidecar(m: BiliMessage, ctx: RescaleCtx): Promise<BiliMessage[] | undefined> {
    if (typeof m.imageBase64 !== "string" || m.imageBase64.length === 0) return undefined;
    const ref = refFor(ctx.session, m.id);
    const r = await rescaleCoreImage(ctx, ref, 1, m.imageMediaType ?? "image/png", m.imageBase64);
    if (!r) return undefined;
    logCompression(ctx, ref, r);
    const note = noteFor(ctx, ref, r);
    const text = (m.text ?? "") + ((m.text ?? "").length > 0 ? "\n\n" : "") + note;
    return [{ ...m, imageMediaType: r.mime, imageBase64: r.base64, text }];
}

/** The shared egress pass: walks the generic message structure once and
 *  returns a NEW array (untouched messages keep their object identity).
 *  No-op (same array) when the feature is disabled or nothing qualifies. */
export async function applyImageRescalePass(messages: BiliMessage[], ctx: RescaleCtx): Promise<BiliMessage[]> {
    if (!imageRescaleEnabled()) return messages;
    // A recovery replay may carry hundreds of thousands of text messages.
    // Never allocate a promise and a one-element array per message. Keep
    // at most one decode live here and copy only at the first actual edit.
    let out: BiliMessage[] | undefined;
    for (let index = 0; index < messages.length; index++) {
        const m = messages[index]!;
        let handled: BiliMessage[] | undefined;
        // Originals returned by the tool must survive the next encode (#3266).
        if (m.toolName !== READ_ORIGINAL_IMAGE_TOOL_NAME) {
            if (m.rawAnthropicBlock !== undefined) handled = await rescaleAnthropic(m, ctx);
            else if (Array.isArray(m.rawGoogleParts)) handled = await rescaleGoogle(m, ctx);
            else if (m.rawResponseImagePart !== undefined) handled = await rescaleResponseImagePart(m, ctx);
            else if (m.rawResponsesItem !== undefined) handled = await rescaleResponsesItem(m, ctx);
            else if (m.rawOpenaiContentParts !== undefined || m.rawOpenaiContent !== undefined) handled = await rescaleOpenaiParts(m, ctx);
            else if (m.imageBase64 !== undefined) handled = await rescaleBareSidecar(m, ctx);
        }
        if (handled) {
            out ??= messages.slice(0, index);
            for (const next of handled) out.push(next);
        } else out?.push(m);
    }
    return out ?? messages;
}

// ---------------------------------------------------------------------------
// Responses-API item-level walker (steady path only). patchResponsesInput
// rebuilds wire items from the RAW parsed input (input_image parts always come
// from slot.original), so the BiliMessage-level pass cannot reach the steady
// responses egress — this walker applies the same engine to the final
// ResponseInputItem[] instead. Annotations ride an input_text part directly
// after each shrunk input_image part in the same item's content/output array.
// ---------------------------------------------------------------------------

/** Resolve the mNNNNN ref of an image by matching its bytes against the
 *  session's incoming-image index (rebuilt from the raw inbound body every
 *  request). Ambiguous matches (same image under several refs) degrade to a
 *  size-only note rather than guess. Exported for the image-rescale
 *  receipt paths and their tests. */
export async function refForItemBytes(session: Session, mediaType: string, b64: string): Promise<string | undefined> {
    const index = session.incomingImageIndex;
    if (!index) return undefined;
    const want = b64Bytes(b64);
    const candidates: Array<{ ref: string; mediaType: string; bytes: number; path: string; sha256?: string }> = [];
    for (const [ref, entries] of index.entries()) {
        for (const e of entries) {
            if (e.bytes === want && e.mediaType === mediaType) {
                candidates.push({ ref, mediaType: e.mediaType, bytes: e.bytes, path: e.path, sha256: e.sha256 });
            }
        }
    }
    if (candidates.length === 0) return undefined;
    // Fast in-memory SHA-256 verification whenever candidates carry their
    // spill-time digest (eliminates per-request multi-MB disk readFile +
    // base64 conversion on every encodeCache hit). Legacy entries without
    // sha256 fall back to reading the spill file from disk.
    let wantSha256: string | undefined;
    const getWantSha256 = (): string => {
        if (wantSha256 === undefined) {
            wantSha256 = createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
        }
        return wantSha256;
    };
    let matched: string | undefined;
    for (const c of candidates) {
        if (typeof c.sha256 === "string" && c.sha256.length > 0) {
            if (c.sha256 === getWantSha256()) {
                if (matched !== undefined && matched !== c.ref) return undefined;
                matched = c.ref;
            }
            continue;
        }
        try {
            const buf = await readFile(c.path);
            if (buf.toString("base64") === b64) {
                if (matched !== undefined && matched !== c.ref) return undefined;
                matched = c.ref;
            }
        } catch {
            // evicted spill — not the match
        }
    }
    return matched;
}

// Consume even text-only outputs. Reused transport ids identify occurrences
// in wire order. Overlapping calls cannot safely disambiguate an original.
export function originalImageCarriers(items: unknown[]): Set<number> {
    const pending = new Map<string, { count: number; original: boolean }>();
    const carriers = new Set<number>();
    for (let pos = 0; pos < items.length; pos++) {
        const item = asPart(items[pos]);
        if (!item) continue;
        if (item.type === "message" && Array.isArray(item.content) && item.content.some(part => {
            const p = asPart(part);
            return p?.type === "input_text" && typeof p.text === "string" && p.text.startsWith("[bili] 原图");
        })) carriers.add(pos);
        if (typeof item.call_id !== "string") continue;
        const key = (item.type === "custom_tool_call" || item.type === "custom_tool_call_output" ? "c" : "f") + item.call_id;
        if (item.type === "function_call" || item.type === "custom_tool_call") {
            const group = pending.get(key) ?? { count: 0, original: false };
            group.count++;
            group.original ||= item.name === READ_ORIGINAL_IMAGE_TOOL_NAME;
            pending.set(key, group);
        } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
            const group = pending.get(key);
            if (!group) continue;
            if (group.original) carriers.add(pos);
            if (--group.count === 0) pending.delete(key);
        }
    }
    return carriers;
}

/** Egress pass for the responses steady path (see module header). No-op
 *  (same array) when disabled or nothing qualifies. */
export async function applyImageRescaleItems(items: unknown[], ctx: RescaleCtx): Promise<unknown[]> {
    if (!imageRescaleEnabled()) return items;
    // A fresh, unreferenced conversation supports size-only notes. Once refs
    // exist, an absent index can mean a failed spill, so preserve the input.
    const lookup = ctx.toolArmed && (ctx.session.incomingImageIndex || Object.keys(ctx.session.state.messageRefs.byRaw).length)
        ? responsesImageLookup(ctx.session.incomingImageIndex, items)
        : undefined;
    const originals = originalImageCarriers(items);
    // Keep occurrence counters and image lookups in wire order. Each copy
    // below is made lazily, so even mixed histories skip text-only allocations.
    let out: unknown[] | undefined;
    for (let pos = 0; pos < items.length; pos++) {
        const item = items[pos];
        const i = asPart(item);
        if (originals.has(pos)) continue;
        // Image-bearing shapes on the Responses wire: user/message items
        // (content array) and tool outputs (output array — see
        // responsesToolImageParts, which models both).
        const partsKey = i?.type === "message" ? "content" : i?.type === "function_call_output" || i?.type === "custom_tool_call_output" ? "output" : undefined;
        if (partsKey !== undefined && i !== undefined && Array.isArray(i[partsKey])) {
            const parts = i[partsKey] as unknown[];
            if (partsKey === "output" && partiallyArchivedOutput(parts)) continue;
            const callId = partsKey === "output" ? (typeof i.call_id === "string" ? i.call_id : "") : undefined;
            let changed: unknown[] | undefined;
            let ordinal = 0;
            for (let index = 0; index < parts.length; index++) {
                const part = parts[index];
                const p = asPart(part);
                const next = asPart(parts[index + 1]);
                const alreadyAnnotated = next?.type === "input_text"
                    && typeof next.text === "string"
                    && next.text.startsWith("[bili][resized]");
                if (p?.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:")) {
                    const d = parseDataUrl(p.image_url);
                    if (d?.base64) ordinal++;
                    if (d?.base64 && !alreadyAnnotated && !(partsKey === "output" && matchesOriginalImageReceipt(d.base64, parts))) {
                        const slot = lookup?.(d.mediaType, d.base64, ordinal, callId);
                        if (lookup && !slot) { changed?.push(part); continue; }
                        const r = await rescaleImage(d.mediaType, d.base64, ctx.maxDim);
                        if (r) {
                            // The index may have been refreshed or pruned during encoding.
                            if (slot && (ctx.session.incomingImageIndex?.get(slot.ref)?.[slot.imgIndex - 1] !== slot.entry
                                || !spillAvailable(slot.entry))) { changed?.push(part); continue; }
                            const ref = slot?.ref;
                            logCompression(ctx, ref, r);
                            changed ??= parts.slice(0, index);
                            changed.push(
                                { ...p, image_url: `data:${r.mime};base64,${r.base64}` },
                                { type: "input_text", text: noteFor(ctx, ref, r, slot?.imgIndex) },
                            );
                            continue;
                        }
                    }
                }
                changed?.push(part);
            }
            if (changed) {
                out ??= items.slice();
                out[pos] = { ...i, [partsKey]: changed };
            }
        }
    }
    return out ?? items;
}

// ---------------------------------------------------------------------------
// acp_read_original_image execution.
// ---------------------------------------------------------------------------

const REF_PATTERN = /^m\d{5,}$/;

/** Execute acp_read_original_image: fetch the ORIGINAL bytes for a message ref
 *  from the local session storage (incoming-image index + spill dir) and
 *  return them as an image attachment — the tool result itself stays TEXT.
 *  Direct callers use the structural toolName exemption. PTC hosts must forward
 *  the receipt text beside the actual image in the SAME tool output. The digest
 *  is a caller-fabricable convention, not authenticated restore provenance. */
export async function executeReadOriginalImage(
    args: Record<string, unknown>,
    session: Session,
    log: Logger,
): Promise<ProxyToolResult & { image?: { base64: string; mediaType: string } }> {
    const ref = typeof args.ref === "string" ? args.ref.trim() : "";
    if (!REF_PATTERN.test(ref)) {
        return toolFail(`acp_read_original_image: invalid ref "${ref}" — pass the mNNNNN message ref quoted in the [bili] note beside the shrunken image.`);
    }
    const entries = session.incomingImageIndex?.get(ref);
    if (!entries || entries.length === 0) {
        return toolFail(`acp_read_original_image: no original image stored for ${ref} (it may no longer ride the conversation history). Work from the downscaled version you already have.`);
    }
    const rawIdx = args.index === undefined ? 1 : args.index;
    if (typeof rawIdx !== "number" || !Number.isSafeInteger(rawIdx) || rawIdx < 1 || rawIdx > entries.length) {
        return toolFail(`acp_read_original_image: index ${rawIdx} out of range for ${ref} (message carries ${entries.length} image(s), valid range 1..${entries.length}).`);
    }
    const entry = entries[rawIdx - 1];
    if (!entry) return toolFail(`acp_read_original_image: no original image stored for ${ref} at index ${rawIdx}.`);
    let buf: Buffer;
    try {
        buf = await readFile(entry.path);
    } catch {
        return toolFail(`acp_read_original_image: the original for ${ref} was evicted from local storage; it becomes readable again while the image rides the resent history.`);
    }
    const digest = createHash("sha256").update(buf).digest("hex");
    const expected = indexedDigest(entry);
    if (!buf.length || buf.length !== entry.bytes || (expected && expected !== digest)) {
        return toolFail(`acp_read_original_image: stored bytes for ${ref} do not match the indexed original.`);
    }
    const counterMeta = session.metadata.imageRescaleReads;
    const counter = counterMeta && typeof counterMeta === "object"
        ? (counterMeta as { count: number; bytes: number })
        : { count: 0, bytes: 0 };
    counter.count += 1;
    counter.bytes += buf.length;
    session.metadata.imageRescaleReads = counter;
    log("info", `[${session.id}] [image-rescale] acp_read_original_image ${ref}: ${entry.width ?? "?"}x${entry.height ?? "?"}/${formatKb(buf.length)}KB session-cumulative ${counter.count} read(s)/${formatKb(counter.bytes)}KB`);
    // The receipt always names the local spill path: on the loop/injection
    // lanes the bytes also ride an ephemeral carrier message (see the loop's
    // proxyResults handling), but on the plugin lane the string tool protocol
    // carries TEXT only — the host agent opens this file with its own tools.
    const dims = `${entry.width ?? "?"}x${entry.height ?? "?"}`;
    return {
        ...toolOk(`Original image for ${ref} restored (${dims}, ${formatKb(buf.length)}KB${entry.mediaType ? `, ${entry.mediaType}` : ""}). Local copy: ${entry.path}. It is larger than the downscaled copy you saw — use it for fine detail (small text, colors, alignment).\nBillion original image receipt v1 sha256=${digest}`),
        image: { base64: buf.toString("base64"), mediaType: entry.mediaType },
    };
}
