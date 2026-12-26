// Rolling auto-dehydration for older SEEN inline images.
//
// First-principles design:
//  - Keep only the newest `maxImages` (default 16) seen images live on the wire
//    so multi-hundred-screenshot sessions never accumulate 500k+ image tokens
//    and starve text folding or trigger host native compaction.
//  - Prefix-cache stability: NEVER dehydrate 1-by-1 on every turn (which would
//    bust prompt-cache every turn). Instead maintain a monotonically
//    non-decreasing `session.metadata.imageDehydrateWatermarkRefSeq` latch that
//    advances in bounded hysteresis batches (`maxImages + max(4, floor(maxImages/2))`),
//    or immediately on emergency preflight pressure (`emergencyDehydrateSessionImages`).
//    All seen images at `refSeq <= watermark` render identically as deterministic
//    `[bili][archived-image]` notes derived purely from immutable ref/dims/bytes.
//  - Lossless recovery: session storage and `session.incomingImageIndex` keep
//    the untouched originals on disk; the note points to `acp_read_original_image`
//    (when armed) or the local ref/spill path.
//  - Structural safety invariants:
//    1. Unseen trailing images (strictly after the last assistant/model output)
//       are NEVER dehydrated.
//    2. `acp_read_original_image` results and receipt-verified outputs are NEVER
//       dehydrated (zero read->re-archive loop).
//    3. Both BiliMessage (OpenAI/Anthropic/Google) and Responses wire items
//       preserve 1-to-1 CoreMessage bijection with `invariant-judge.ts`.

import { createHash } from "node:crypto";
import { BLOCKED_REF, extractImageMedia, type CoreMessage } from "acp-kernel";
import { parseDataUrl, type BiliMessage } from "acp-kernel/wire";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "./compress-tool.js";
import { matchesOriginalImageReceipt } from "./image-rescale.js";
import type { IndexedImage } from "./image-restore.js";
import { decodeImageDims } from "./image-tokens.js";
import { imageRetentionMaxImages } from "./knobs.js";
import type { Logger } from "./logger.js";
import { markDirty, type Session } from "./session.js";

export const ARCHIVED_IMAGE_NOTE_PREFIX = "[bili][archived-image] ";

const REF_NUM_RE = /^m(\d+)$/;

type Part = Record<string, unknown>;

function asPart(v: unknown): Part | undefined {
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Part) : undefined;
}

function b64Bytes(b64: string): number {
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
}

function formatKb(bytes: number): number {
    return Math.max(1, Math.round(bytes / 1024));
}

function refFor(session: Session, id: string | undefined): string | undefined {
    if (typeof id !== "string" || id.length === 0) return undefined;
    const ref = session.state.messageRefs.byRaw[id];
    return typeof ref === "string" && ref.length > 0 && ref !== BLOCKED_REF ? ref : undefined;
}

function refSeqOf(ref: string | undefined): number | undefined {
    if (!ref) return undefined;
    const m = REF_NUM_RE.exec(ref);
    if (!m) return undefined;
    const n = Number.parseInt(m[1]!, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function currentWatermark(session: Session): number {
    const raw = session.metadata.imageDehydrateWatermarkRefSeq;
    return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function setWatermark(session: Session, next: number): boolean {
    const prev = currentWatermark(session);
    if (!Number.isInteger(next) || next <= prev) return false;
    session.metadata.imageDehydrateWatermarkRefSeq = next;
    markDirty(session);
    return true;
}

function indexedEntryFor(session: Session, ref: string | undefined, imgIndex: number): IndexedImage | undefined {
    if (!ref) return undefined;
    const entries = session.incomingImageIndex?.get(ref);
    if (!entries || entries.length === 0) return undefined;
    return entries[Math.max(0, imgIndex - 1)] ?? entries[0];
}

/** Deterministic archived-image placeholder note. Contains zero timestamps or
 *  volatile counters so archived prefix bytes stay 100% cache-stable. */
function buildArchivedImageNote(opts: {
    ref?: string;
    index?: number;
    toolArmed: boolean;
    origWidth?: number;
    origHeight?: number;
    origKb: number;
    mediaType?: string;
    path?: string;
}): string {
    const fmt = opts.mediaType?.includes("/") ? opts.mediaType.split("/").pop() : opts.mediaType;
    const dims = opts.origWidth && opts.origHeight ? `${opts.origWidth}×${opts.origHeight}` : "";
    const meta = [fmt, dims, `${opts.origKb}KB`].filter((s) => Boolean(s)).join(" ");
    const head = `${ARCHIVED_IMAGE_NOTE_PREFIX}历史图片已归档/archived (${meta})`;
    if (opts.ref !== undefined && opts.toolArmed) {
        const call = opts.index !== undefined && opts.index > 1
            ? `acp_read_original_image("${opts.ref}", index=${opts.index})`
            : `acp_read_original_image("${opts.ref}")`;
        return `${head}. Call ${call} to restore lossless original if needed.`;
    }
    if (opts.ref !== undefined && opts.path) {
        return `${head} [ref=${opts.ref}, local=${opts.path}].`;
    }
    if (opts.ref !== undefined) {
        return `${head} [ref=${opts.ref}].`;
    }
    return `${head}.`;
}

interface DehydrateCtx {
    session: Session;
    sessionId: string;
    log: Logger;
    toolArmed: boolean;
    /** Override knob for tests / emergency calls. Undefined reads `imageRetentionMaxImages()`. */
    maxImages?: number;
    /** Optional inbound original cores to aid exact call_id/ref attribution on Responses wire. */
    originalMessages?: readonly CoreMessage[];
}

/** Compute next monotonic watermark given ordered `liveSeenRefSeqs` (seen
 *  images strictly above the current watermark, in chronological wire order).
 *  Returns 0 when no advance is warranted. */
function computeNextWatermark(
    liveSeenRefSeqs: readonly number[],
    maxImages: number,
    emergency: boolean,
): number {
    if (maxImages <= 0 && !emergency) return 0;
    const keep = Math.max(0, Math.floor(maxImages));
    const hysteresis = emergency ? 0 : Math.max(4, Math.floor(keep / 2));
    if (liveSeenRefSeqs.length <= keep + hysteresis) return 0;
    const cutCount = liveSeenRefSeqs.length - keep;
    if (cutCount <= 0) return 0;
    const candidate = liveSeenRefSeqs[cutCount - 1]!;
    const lastRefSeq = liveSeenRefSeqs[liveSeenRefSeqs.length - 1]!;
    if (candidate < lastRefSeq) return candidate;
    // All remaining live images share the same refSeq (e.g. a single multi-image
    // tool output): step back to the previous distinct refSeq unless in
    // emergency mode where dropping the whole old burst is explicitly required.
    for (let i = cutCount - 2; i >= 0; i--) {
        if (liveSeenRefSeqs[i]! < lastRefSeq) return liveSeenRefSeqs[i]!;
    }
    return emergency ? candidate : 0;
}

function isModelTurnCoreMessage(m: CoreMessage): boolean {
    return m.role === "assistant";
}

function isModelTurnResponsesItem(item: unknown): boolean {
    const i = asPart(item);
    if (!i) return false;
    if (i.type === "function_call" || i.type === "custom_tool_call" || i.type === "reasoning") return true;
    return (i.type === "message" || i.type === undefined) && i.role === "assistant";
}

function countInlineImagesInCore(m: CoreMessage): number {
    if (m.toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) return 0;
    const items = extractImageMedia(m);
    let n = 0;
    for (const item of items) {
        if (item.kind !== "inline" || !item.base64) continue;
        if (item.source === "google-part" && item.mediaType && !item.mediaType.startsWith("image/")) continue;
        n += 1;
    }
    return n;
}

function noteForInline(
    ctx: DehydrateCtx,
    ref: string | undefined,
    imgIndex: number,
    mediaType: string | undefined,
    b64: string,
): string {
    const entry = indexedEntryFor(ctx.session, ref, imgIndex);
    const dims = entry?.width && entry?.height
        ? { w: entry.width, h: entry.height }
        : decodeImageDims(b64);
    const bytes = entry?.bytes ?? b64Bytes(b64);
    return buildArchivedImageNote({
        ref,
        ...(imgIndex > 1 ? { index: imgIndex } : {}),
        toolArmed: ctx.toolArmed,
        origWidth: dims?.w,
        origHeight: dims?.h,
        origKb: formatKb(bytes),
        mediaType: entry?.mediaType ?? mediaType,
        path: entry?.path,
    });
}

function dehydrateAnthropicCore(m: BiliMessage, ref: string | undefined, ctx: DehydrateCtx): { msg: BiliMessage; count: number } | undefined {
    const block = asPart(m.rawAnthropicBlock);
    if (!block) return undefined;
    if (block.type === "image") {
        const src = asPart(block.source);
        if (!src || src.type !== "base64" || typeof src.data !== "string") return undefined;
        const note = noteForInline(ctx, ref, 1, typeof src.media_type === "string" ? src.media_type : "image/png", src.data);
        const copy: BiliMessage = { id: m.id, role: m.role, contentType: "text", text: note };
        if (m.ts !== undefined) copy.ts = m.ts;
        return { msg: copy, count: 1 };
    }
    if (block.type === "tool_result" && Array.isArray(block.content)) {
        const content = block.content as unknown[];
        const changed: unknown[] = [];
        let imgIndex = 0;
        let count = 0;
        for (const part of content) {
            const p = asPart(part);
            if (p?.type === "image") {
                const src = asPart(p.source);
                if (src?.type === "base64" && typeof src.data === "string") {
                    imgIndex += 1;
                    if (!matchesOriginalImageReceipt(src.data, content)) {
                        const note = noteForInline(ctx, ref, imgIndex, typeof src.media_type === "string" ? src.media_type : "image/png", src.data);
                        changed.push({ type: "text", text: note });
                        count += 1;
                        continue;
                    }
                }
            }
            changed.push(part);
        }
        if (count === 0) return undefined;
        const joinedText = changed
            .map((part) => asPart(part))
            .filter((part): part is Part => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("\n");
        return { msg: { ...m, rawAnthropicBlock: { ...block, content: changed }, text: joinedText }, count };
    }
    return undefined;
}

function dehydrateOpenaiCore(m: BiliMessage, ref: string | undefined, ctx: DehydrateCtx): { msg: BiliMessage; count: number } | undefined {
    if (Array.isArray(m.rawOpenaiContentParts)) {
        const parts = m.rawOpenaiContentParts as unknown[];
        const changed: unknown[] = [];
        let imgIndex = 0;
        let count = 0;
        for (const part of parts) {
            const p = asPart(part);
            if (p?.type === "image_url") {
                const url = asPart(p.image_url)?.url;
                if (typeof url === "string" && url.startsWith("data:")) {
                    imgIndex += 1;
                    const d = parseDataUrl(url);
                    if (d && !matchesOriginalImageReceipt(d.base64, parts)) {
                        const note = noteForInline(ctx, ref, imgIndex, d.mediaType, d.base64);
                        changed.push({ type: "text", text: note });
                        count += 1;
                        continue;
                    }
                }
            }
            changed.push(part);
        }
        if (count === 0) return undefined;
        const joinedText = changed
            .map((part) => asPart(part))
            .filter((part): part is Part => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("\n");
        const copy: BiliMessage = { ...m, rawOpenaiContentParts: changed, text: joinedText };
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return { msg: copy, count };
    }
    if (m.rawOpenaiContent !== undefined) {
        const p = asPart(m.rawOpenaiContent);
        if (!p || p.type !== "image_url") return undefined;
        const url = asPart(p.image_url)?.url;
        if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
        const d = parseDataUrl(url);
        if (!d) return undefined;
        const note = noteForInline(ctx, ref, 1, d.mediaType, d.base64);
        const copy: BiliMessage = { ...m, contentType: "text", text: note };
        delete copy.rawOpenaiContent;
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return { msg: copy, count: 1 };
    }
    return undefined;
}

function dehydrateGoogleCore(m: BiliMessage, ref: string | undefined, ctx: DehydrateCtx): { msg: BiliMessage; count: number } | undefined {
    if (!Array.isArray(m.rawGoogleParts)) return undefined;
    const parts = m.rawGoogleParts as unknown[];
    const kept: unknown[] = [];
    const notes: string[] = [];
    let imgIndex = 0;
    let count = 0;
    for (const part of parts) {
        const p = asPart(part);
        const inline = p ? asPart(p.inlineData) : undefined;
        if (inline && typeof inline.data === "string") {
            const mime = typeof inline.mimeType === "string" ? inline.mimeType : "image/png";
            if (!mime.startsWith("image/")) {
                kept.push(part);
                continue;
            }
            imgIndex += 1;
            if (!matchesOriginalImageReceipt(inline.data, parts)) {
                notes.push(noteForInline(ctx, ref, imgIndex, mime, inline.data));
                count += 1;
                continue;
            }
        }
        kept.push(part);
    }
    if (count === 0) return undefined;
    const baseText = (m.text ?? "").trim();
    const text = baseText.length > 0 && baseText !== "[image]"
        ? `${baseText}\n${notes.join("\n")}`
        : notes.join("\n");
    const copy: BiliMessage = { ...m, text };
    if (kept.length > 0) copy.rawGoogleParts = kept;
    else delete copy.rawGoogleParts;
    delete copy.imageBase64;
    delete copy.imageMediaType;
    return { msg: copy, count };
}

function dehydrateResponsesCore(m: BiliMessage, ref: string | undefined, ctx: DehydrateCtx): { msg: BiliMessage; count: number } | undefined {
    const part = asPart(m.rawResponseImagePart);
    if (part && part.type === "input_image" && typeof part.image_url === "string" && part.image_url.startsWith("data:")) {
        const d = parseDataUrl(part.image_url);
        if (!d) return undefined;
        const note = noteForInline(ctx, ref, 1, d.mediaType, d.base64);
        const copy: BiliMessage = { ...m, contentType: "text", text: note };
        delete copy.rawResponseImagePart;
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return { msg: copy, count: 1 };
    }
    const item = asPart(m.rawResponsesItem);
    if (!item) return undefined;
    const toolOutput = item.type === "function_call_output" || item.type === "custom_tool_call_output";
    const partsKey = toolOutput ? "output" : item.type === "message" ? "content" : undefined;
    if (partsKey === undefined || !Array.isArray(item[partsKey])) return undefined;
    const content = item[partsKey] as unknown[];
    const changed: unknown[] = [];
    let imgIndex = 0;
    let count = 0;
    for (const rawPart of content) {
        const p = asPart(rawPart);
        if (p?.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:")) {
            imgIndex += 1;
            const d = parseDataUrl(p.image_url);
            if (d && !(toolOutput && matchesOriginalImageReceipt(d.base64, content))) {
                changed.push({ type: "input_text", text: noteForInline(ctx, ref, imgIndex, d.mediaType, d.base64) });
                count += 1;
                continue;
            }
        }
        changed.push(rawPart);
    }
    if (count === 0) return undefined;
    const joinedText = changed
        .map((p) => asPart(p))
        .filter((p): p is Part => p?.type === "input_text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
    const nextParts: unknown = toolOutput && changed.every((p) => {
        const rec = asPart(p);
        return rec?.type === "input_text" && typeof rec.text === "string";
    })
        ? joinedText
        : changed;
    const copy: BiliMessage = { ...m, rawResponsesItem: { ...item, [partsKey]: nextParts }, text: joinedText };
    delete copy.imageBase64;
    delete copy.imageMediaType;
    return { msg: copy, count };
}

function dehydrateBareCore(m: BiliMessage, ref: string | undefined, ctx: DehydrateCtx): { msg: BiliMessage; count: number } | undefined {
    if (typeof m.imageBase64 !== "string" || m.imageBase64.length === 0) return undefined;
    const note = noteForInline(ctx, ref, 1, m.imageMediaType ?? "image/png", m.imageBase64);
    const baseText = (m.text ?? "").trim();
    const text = baseText.length > 0 && baseText !== "[image]" ? `${baseText}\n${note}` : note;
    const copy: BiliMessage = { ...m, text };
    delete copy.imageBase64;
    delete copy.imageMediaType;
    return { msg: copy, count: 1 };
}

/** Egress dehydration pass over generic BiliMessage[] (OpenAI / Anthropic /
 *  Google wires). Returns the original array when nothing qualifies, or a new
 *  array with older seen images (`refSeq <= watermark`) replaced by lossless
 *  `[bili][archived-image]` notes. Never mutates inputs. */
export function dehydrateOlderImagesCore(messages: BiliMessage[], ctx: DehydrateCtx): BiliMessage[] {
    const maxImages = ctx.maxImages ?? imageRetentionMaxImages();
    if (maxImages <= 0 || messages.length === 0) return messages;
    let lastModelIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (isModelTurnCoreMessage(messages[i]!)) {
            lastModelIdx = i;
            break;
        }
    }
    if (lastModelIdx <= 0) return messages;

    let watermark = currentWatermark(ctx.session);
    const liveSeenRefSeqs: number[] = [];
    let hasBelowWatermark = false;

    for (let i = 0; i < lastModelIdx; i++) {
        const m = messages[i]!;
        const count = countInlineImagesInCore(m);
        if (count === 0) continue;
        const ref = refFor(ctx.session, m.id);
        const seq = refSeqOf(ref);
        if (seq === undefined) continue;
        if (seq <= watermark) {
            hasBelowWatermark = true;
        } else {
            for (let k = 0; k < count; k++) liveSeenRefSeqs.push(seq);
        }
    }

    const advancedTo = computeNextWatermark(liveSeenRefSeqs, maxImages, false);
    if (advancedTo > watermark) {
        if (setWatermark(ctx.session, advancedTo)) {
            watermark = advancedTo;
            hasBelowWatermark = true;
            ctx.log("info", `[${ctx.sessionId}] [image-dehydrate] watermark advanced to m${String(watermark).padStart(5, "0")} (liveSeen=${liveSeenRefSeqs.length}, retentionMax=${maxImages})`);
        }
    }
    if (!hasBelowWatermark || watermark <= 0) return messages;

    let totalArchived = 0;
    const out = messages.map((m, idx): BiliMessage => {
        if (idx >= lastModelIdx) return m;
        if (m.toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) return m;
        const ref = refFor(ctx.session, m.id);
        const seq = refSeqOf(ref);
        if (seq === undefined || seq > watermark) return m;
        let res: { msg: BiliMessage; count: number } | undefined;
        if (m.rawAnthropicBlock !== undefined) res = dehydrateAnthropicCore(m, ref, ctx);
        else if (Array.isArray(m.rawGoogleParts)) res = dehydrateGoogleCore(m, ref, ctx);
        else if (m.rawResponseImagePart !== undefined || m.rawResponsesItem !== undefined) res = dehydrateResponsesCore(m, ref, ctx);
        else if (m.rawOpenaiContentParts !== undefined || m.rawOpenaiContent !== undefined) res = dehydrateOpenaiCore(m, ref, ctx);
        else if (m.imageBase64 !== undefined) res = dehydrateBareCore(m, ref, ctx);
        if (!res) return m;
        totalArchived += res.count;
        return res.msg;
    });

    if (totalArchived === 0) return messages;
    ctx.log("debug", `[${ctx.sessionId}] [image-dehydrate] core pass archived ${totalArchived} older seen image(s) (watermark=m${String(watermark).padStart(5, "0")})`);
    return out;
}

interface ChronologicalImageEntry {
    ref: string;
    refSeq: number;
    imgIndex: number;
    mediaType: string;
    bytes: number;
    sha256?: string;
    width?: number;
    height?: number;
    path?: string;
}

/** Build chronological lookup structures for Responses item-level dehydration:
 *  - `callIdToRef`: exact tool `call_id` -> `mNNNNN` from `originalMessages`
 *  - `byKey`: `(bytes|mediaType)` -> chronologically sorted entries (ascending
 *    `refSeq`) so duplicate image bytes match earliest-first in wire order. */
function buildResponsesImageLookup(
    session: Session,
    originalMessages?: readonly CoreMessage[],
): {
    callIdToRef: Map<string, { ref: string; refSeq: number }>;
    byKey: Map<string, ChronologicalImageEntry[]>;
} {
    const callIdToRef = new Map<string, { ref: string; refSeq: number }>();
    if (originalMessages) {
        for (const m of originalMessages) {
            if (m.contentType !== "tool-result" || !m.toolCallId) continue;
            const ref = refFor(session, m.id);
            const seq = refSeqOf(ref);
            if (ref && seq !== undefined) callIdToRef.set(m.toolCallId, { ref, refSeq: seq });
        }
    }
    const all: ChronologicalImageEntry[] = [];
    const index = session.incomingImageIndex;
    if (index) {
        for (const [ref, entries] of index.entries()) {
            const seq = refSeqOf(ref);
            if (seq === undefined) continue;
            for (let k = 0; k < entries.length; k++) {
                const e = entries[k]!;
                all.push({
                    ref,
                    refSeq: seq,
                    imgIndex: k + 1,
                    mediaType: e.mediaType,
                    bytes: e.bytes,
                    sha256: e.sha256,
                    width: e.width,
                    height: e.height,
                    path: e.path,
                });
            }
        }
    }
    all.sort((a, b) => a.refSeq - b.refSeq || a.imgIndex - b.imgIndex);
    const byKey = new Map<string, ChronologicalImageEntry[]>();
    for (const entry of all) {
        const key = `${entry.bytes}|${entry.mediaType}`;
        let list = byKey.get(key);
        if (!list) {
            list = [];
            byKey.set(key, list);
        }
        list.push(entry);
    }
    return { callIdToRef, byKey };
}

function resolveChronologicalEntry(
    byKey: Map<string, ChronologicalImageEntry[]>,
    consumed: WeakSet<ChronologicalImageEntry>,
    mediaType: string,
    b64: string,
): ChronologicalImageEntry | undefined {
    const bytes = b64Bytes(b64);
    const candidates = byKey.get(`${bytes}|${mediaType}`);
    if (!candidates || candidates.length === 0) return undefined;
    let wantSha256: string | undefined;
    const getSha = (): string => {
        if (wantSha256 === undefined) {
            wantSha256 = createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
        }
        return wantSha256;
    };
    let lastMatch: ChronologicalImageEntry | undefined;
    for (const c of candidates) {
        if (typeof c.sha256 === "string" && c.sha256.length > 0 && c.sha256 !== getSha()) continue;
        lastMatch = c;
        if (!consumed.has(c)) {
            consumed.add(c);
            return c;
        }
    }
    return lastMatch;
}

function isExemptOriginalImageCarrierItem(item: Part, nameByCallId: Map<string, string>): boolean {
    if (
        (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
        typeof item.call_id === "string" &&
        nameByCallId.get(item.call_id) === READ_ORIGINAL_IMAGE_TOOL_NAME
    ) {
        return true;
    }
    if (
        item.type === "message" &&
        Array.isArray(item.content) &&
        item.content.some((part) => {
            const p = asPart(part);
            return p?.type === "input_text" && typeof p.text === "string" && p.text.startsWith("[bili] 原图");
        })
    ) {
        return true;
    }
    return false;
}

/** Egress dehydration pass over Responses API wire items (used in
 *  `prepare-responses.ts` and `compress-loop-responses.ts` BEFORE
 *  `applyImageRescaleItems`). Preserves 1-to-1 CoreMessage bijection with
 *  `invariant-judge.ts` by emitting split archived-image message items when
 *  dehydrating `input_image` parts inside mixed user messages, and replacing
 *  `input_image` parts in-place inside tool outputs. Never mutates inputs. */
export function dehydrateOlderImagesResponsesItems(items: unknown[], ctx: DehydrateCtx): unknown[] {
    const maxImages = ctx.maxImages ?? imageRetentionMaxImages();
    if (maxImages <= 0 || items.length === 0) return items;

    let lastModelIdx = -1;
    const nameByCallId = new Map<string, string>();
    for (let i = 0; i < items.length; i++) {
        const it = asPart(items[i]);
        if (!it) continue;
        if ((it.type === "function_call" || it.type === "custom_tool_call") && typeof it.call_id === "string" && typeof it.name === "string") {
            nameByCallId.set(it.call_id, it.name);
        }
        if (isModelTurnResponsesItem(it)) lastModelIdx = i;
    }
    if (lastModelIdx <= 0) return items;

    const { callIdToRef, byKey } = buildResponsesImageLookup(ctx.session, ctx.originalMessages);
    const consumed = new WeakSet<ChronologicalImageEntry>();

    type ResolvedPart = {
        ref: string;
        refSeq: number;
        imgIndex: number;
        mediaType: string;
        b64: string;
        width?: number;
        height?: number;
        bytes: number;
        path?: string;
    };
    const resolvedByItem = new Map<number, Map<number, ResolvedPart>>();
    let watermark = currentWatermark(ctx.session);
    const liveSeenRefSeqs: number[] = [];
    let hasBelowWatermark = false;

    for (let i = 0; i < lastModelIdx; i++) {
        const it = asPart(items[i]);
        if (!it || isExemptOriginalImageCarrierItem(it, nameByCallId)) continue;
        const isToolOutput = it.type === "function_call_output" || it.type === "custom_tool_call_output";
        const partsKey = it.type === "message" ? "content" : isToolOutput ? "output" : undefined;
        if (!partsKey || !Array.isArray(it[partsKey])) continue;
        const parts = it[partsKey] as unknown[];
        const callMatch = isToolOutput && typeof it.call_id === "string" ? callIdToRef.get(it.call_id) : undefined;
        let imgIndex = 0;
        let itemMap: Map<number, ResolvedPart> | undefined;
        for (let pIdx = 0; pIdx < parts.length; pIdx++) {
            const p = asPart(parts[pIdx]);
            if (p?.type !== "input_image" || typeof p.image_url !== "string" || !p.image_url.startsWith("data:")) continue;
            imgIndex += 1;
            const d = parseDataUrl(p.image_url);
            if (!d) continue;
            if (isToolOutput && matchesOriginalImageReceipt(d.base64, parts)) continue;
            let ref: string | undefined;
            let refSeq: number | undefined;
            let entry: IndexedImage | undefined;
            if (callMatch) {
                ref = callMatch.ref;
                refSeq = callMatch.refSeq;
                entry = indexedEntryFor(ctx.session, ref, imgIndex);
            } else {
                const matched = resolveChronologicalEntry(byKey, consumed, d.mediaType, d.base64);
                if (matched) {
                    ref = matched.ref;
                    refSeq = matched.refSeq;
                    entry = matched.path
                        ? { mediaType: matched.mediaType, bytes: matched.bytes, width: matched.width, height: matched.height, path: matched.path, sha256: matched.sha256 }
                        : undefined;
                }
            }
            if (!ref || refSeq === undefined) continue;
            if (!itemMap) {
                itemMap = new Map();
                resolvedByItem.set(i, itemMap);
            }
            itemMap.set(pIdx, {
                ref,
                refSeq,
                imgIndex,
                mediaType: entry?.mediaType ?? d.mediaType,
                b64: d.base64,
                width: entry?.width,
                height: entry?.height,
                bytes: entry?.bytes ?? b64Bytes(d.base64),
                path: entry?.path,
            });
            if (refSeq <= watermark) hasBelowWatermark = true;
            else liveSeenRefSeqs.push(refSeq);
        }
    }

    const advancedTo = computeNextWatermark(liveSeenRefSeqs, maxImages, false);
    if (advancedTo > watermark) {
        if (setWatermark(ctx.session, advancedTo)) {
            watermark = advancedTo;
            hasBelowWatermark = true;
            ctx.log("info", `[${ctx.sessionId}] [image-dehydrate] watermark advanced to m${String(watermark).padStart(5, "0")} (liveSeen=${liveSeenRefSeqs.length}, retentionMax=${maxImages})`);
        }
    }
    if (!hasBelowWatermark || watermark <= 0) return items;

    const out: unknown[] = [];
    let totalArchived = 0;

    for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        const itemMap = i < lastModelIdx ? resolvedByItem.get(i) : undefined;
        if (!itemMap) {
            out.push(raw);
            continue;
        }
        const it = asPart(raw)!;
        const isToolOutput = it.type === "function_call_output" || it.type === "custom_tool_call_output";
        const partsKey = isToolOutput ? "output" : "content";
        const parts = it[partsKey] as unknown[];

        let anyDehydrated = false;
        for (const info of itemMap.values()) {
            if (info.refSeq <= watermark) {
                anyDehydrated = true;
                break;
            }
        }
        if (!anyDehydrated) {
            out.push(raw);
            continue;
        }

        const makeNote = (info: ResolvedPart): string => {
            const dims = info.width && info.height ? { w: info.width, h: info.height } : decodeImageDims(info.b64);
            return buildArchivedImageNote({
                ref: info.ref,
                ...(info.imgIndex > 1 ? { index: info.imgIndex } : {}),
                toolArmed: ctx.toolArmed,
                origWidth: dims?.w,
                origHeight: dims?.h,
                origKb: formatKb(info.bytes),
                mediaType: info.mediaType,
                path: info.path,
            });
        };

        if (isToolOutput) {
            // Tool outputs project to ONE CoreMessage (`tool-result`). Replace
            // dehydrated input_image parts with input_text notes; when NO
            // non-text parts remain, emit a plain string `output` so
            // `responsesToCore` reads the joined text verbatim instead of
            // JSON-stringifying a text-only part array.
            const changed: unknown[] = [];
            for (let pIdx = 0; pIdx < parts.length; pIdx++) {
                const info = itemMap.get(pIdx);
                if (info && info.refSeq <= watermark) {
                    changed.push({ type: "input_text", text: makeNote(info) });
                    totalArchived += 1;
                } else {
                    changed.push(parts[pIdx]);
                }
            }
            const allText = changed.every((p) => {
                const rec = asPart(p);
                return rec?.type === "input_text" && typeof rec.text === "string";
            });
            const nextOutput: unknown = allText
                ? changed.map((p) => asPart(p)!.text as string).join("\n")
                : changed;
            out.push({ ...it, output: nextOutput });
            continue;
        }

        // Responses `message` items: `responsesToCore` splits every `input_image`
        // part into its own CoreMessage. Preserve exact 1-to-1 bijection by
        // emitting each dehydrated image as its own message item when the message
        // carries multiple parts, or updating in-place for a single-part message.
        if (parts.length === 1) {
            const info = itemMap.get(0)!;
            totalArchived += 1;
            out.push({ ...it, content: [{ type: "input_text", text: makeNote(info) }] });
            continue;
        }

        const role = typeof it.role === "string" ? it.role : "user";
        let pendingParts: unknown[] = [];
        let emittedFirst = false;
        const flushPending = (): void => {
            if (pendingParts.length === 0) return;
            if (!emittedFirst) {
                emittedFirst = true;
                out.push({ ...it, content: pendingParts });
            } else {
                out.push({ type: "message", role, content: pendingParts });
            }
            pendingParts = [];
        };

        for (let pIdx = 0; pIdx < parts.length; pIdx++) {
            const info = itemMap.get(pIdx);
            if (info && info.refSeq <= watermark) {
                flushPending();
                const notePart = { type: "input_text", text: makeNote(info) };
                if (!emittedFirst) {
                    emittedFirst = true;
                    out.push({ ...it, content: [notePart] });
                } else {
                    out.push({ type: "message", role, content: [notePart] });
                }
                totalArchived += 1;
            } else {
                pendingParts.push(parts[pIdx]);
            }
        }
        flushPending();
    }

    if (totalArchived === 0) return items;
    ctx.log("debug", `[${ctx.sessionId}] [image-dehydrate] responses pass archived ${totalArchived} older seen image(s) (watermark=m${String(watermark).padStart(5, "0")})`);
    return out;
}

/** Emergency zero-LLM-cost dehydration invoked by `preflight-orchestrator`
 *  before LLM preflight when `imageTokens` dominates the context window.
 *  Advances `session.metadata.imageDehydrateWatermarkRefSeq` to keep at most
 *  `keepImages` newest seen images (never touching unseen trailing images or
 *  `acp_read_original_image` receipts). */
export function emergencyDehydrateSessionImages(
    session: Session,
    originalMessages: readonly CoreMessage[],
    keepImages: number,
    log: Logger,
): { advanced: boolean; watermark: number; archivedCount: number } {
    const prevWatermark = currentWatermark(session);
    if (originalMessages.length === 0) return { advanced: false, watermark: prevWatermark, archivedCount: 0 };
    let lastModelIdx = -1;
    for (let i = originalMessages.length - 1; i >= 0; i--) {
        if (isModelTurnCoreMessage(originalMessages[i]!)) {
            lastModelIdx = i;
            break;
        }
    }
    if (lastModelIdx <= 0) return { advanced: false, watermark: prevWatermark, archivedCount: 0 };

    const liveSeenRefSeqs: number[] = [];
    for (let i = 0; i < lastModelIdx; i++) {
        const m = originalMessages[i]!;
        const count = countInlineImagesInCore(m);
        if (count === 0) continue;
        const ref = refFor(session, m.id);
        const seq = refSeqOf(ref);
        if (seq === undefined || seq <= prevWatermark) continue;
        for (let k = 0; k < count; k++) liveSeenRefSeqs.push(seq);
    }
    const nextWatermark = computeNextWatermark(liveSeenRefSeqs, Math.max(0, keepImages), true);
    if (nextWatermark <= prevWatermark) {
        return { advanced: false, watermark: prevWatermark, archivedCount: 0 };
    }
    const archivedCount = liveSeenRefSeqs.filter((seq) => seq <= nextWatermark).length;
    setWatermark(session, nextWatermark);
    log("warn", `[${session.id}] [image-dehydrate] emergency preflight dehydration advanced watermark to m${String(nextWatermark).padStart(5, "0")} — archiving ${archivedCount} seen image(s) off wire before LLM preflight (keeping <=${Math.max(0, keepImages)} newest seen)`);
    return { advanced: true, watermark: nextWatermark, archivedCount };
}
