// #781: images ride the wire in BiliMessage sidecars (rawAnthropicBlock /
// rawOpenaiContent(Parts) / rawResponsesItem + imageBase64/imageMediaType),
// invisible to CoreMessage.text — so preflight's renderRange dropped them from
// summary input: openai image-only messages had empty text and were skipped
// entirely, responses dropped image-only items at toCore time, and anthropic
// left only the codec's bare "[image]" literal (no media type, no size). This
// module emits one explicit placeholder per carried image so tier-1 summaries
// record that the folded range contained an image instead of losing it
// silently. Placeholder-only by design: sending real pixels to the
// summarization model costs billed image tokens (#488/#496 territory) and
// fails outright when the configured compress model has no vision support.

import { decodedBase64Length, estimateImageMediaMass, estimateMessageMediaMass, extractImageMedia, hasUnrecoverableMediaPayload, type CoreMessage, type ImageMediaItem } from "acp-kernel";
import { decodeImageDims } from "./image-tokens.js";
import { detachResponsesCarrier } from "./responses-tool-output.js";

/** The codec's own placeholder for an anthropic image block (wire/index.js).
 *  renderRange replaces exactly this string with the richer note below. */
export const IMAGE_PLACEHOLDER = "[image]";

interface ImageRef {
    mediaType?: string;
    b64?: string;
    // #3398: non-pixel opaque payload bili forwards verbatim but cannot spill
    // to disk (unknown shape — no known field holds the bytes). The placeholder
    // records type + size so the fold does not lose it silently; there is no
    // decompress({ imageRef }) restore for these.
    label?: string;
}

/** The images this core message carries, in wire order, derived from the
 *  single kernel media projection (`extractImageMedia`). Empty for plain-text
 *  messages (O(1) fast bailout). */
export function messageImages(m: CoreMessage): ImageRef[] {
    const items = extractImageMedia(m);
    if (items.length === 0) return [];
    const out: ImageRef[] = [];
    for (const item of items) {
        if (item.kind === "inline") {
            // Skip non-image Google inlineData parts (e.g. audio/pdf) unless
            // image-typed, preserving historical Google summary-note behavior.
            if (item.source === "google-part" && item.mediaType && !item.mediaType.startsWith("image/")) continue;
            out.push({ ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}), b64: item.base64 });
        } else if (item.kind === "ref") {
            if (item.source === "google-part" && item.mediaType && !item.mediaType.startsWith("image/")) continue;
            out.push(item.mediaType !== undefined ? { mediaType: item.mediaType } : {});
        } else if (item.opaqueLabel) {
            out.push({ label: item.opaqueLabel });
        } else {
            out.push({});
        }
    }
    return out;
}

/** One placeholder per carried image: `[image: png 1024x768]`, degrading to
 *  `[image: png]` / `[image]` as detail becomes unavailable. Dimensions come
 *  from decodeImageDims (container-header scan only — no full decode). */
export function imagePlaceholders(m: CoreMessage): string[] {
    const imgs = messageImages(m);
    if (imgs.length === 0) {
        const stripped = (m as unknown as Record<string, unknown>).strippedImageNotes;
        if (Array.isArray(stripped) && stripped.length > 0) {
            return stripped.filter((s): s is string => typeof s === "string");
        }
        return [];
    }
    return imgs.map(imageNote);
}

function imageNote(ref: ImageRef): string {
        // #3398: opaque payloads have no pixels to describe — a distinct
        // `[media: …]` marker so readers don't mistake them for restorable images.
        if (ref.label && !ref.b64) return `[media: ${ref.label}]`;
        let note = "";
        if (ref.mediaType) note += ref.mediaType.includes("/") ? ref.mediaType.split("/").pop()! : ref.mediaType;
        if (ref.b64) {
            const dims = decodeImageDims(ref.b64);
            if (dims) note += `${note ? " " : ""}${dims.w}x${dims.h}`;
        }
        return note ? `[image: ${note}]` : IMAGE_PLACEHOLDER;
}

/** A split Responses sidecar has a recoverable owner for every inline
 * image. Read only the accounting information when the entire sidecar can
 * be dropped. References contribute notes and mass in their original order. */
export function projectSplitImages(
    stored: CoreMessage,
    read: (hash: string, limit: number) => { length: number; prefix: string; suffix: string } | undefined,
    damaged = false,
): CoreMessage | undefined {
    const rec = stored as unknown as Record<string, unknown>;
    const field = rec.rawResponseImagePart ? "rawResponseImagePart" : "rawResponsesItem";
    if (!rec[field] || (rec.rawResponseImagePart && rec.rawResponsesItem) || rec.imageBase64 || rec.rawAnthropicBlock ||
        rec.rawGoogleParts || rec.rawOpenaiContent || rec.rawOpenaiContentParts || stored.role === "system") return;
    const items = extractImageMedia(stored);
    if (!items.length) return;
    const headers: ImageMediaItem[] = [];
    let large = false;
    for (const item of items) {
        if (item.kind === "ref") {
            headers.push(item);
            continue;
        }
        if (item.kind !== "inline" || !item.base64) return;
        const hash = /^\{\$media:([a-f0-9]{64})\}$/.exec(item.base64)?.[1];
        if (!hash) {
            headers.push(item);
            continue;
        }
        if (damaged) {
            headers.push({ ...item, base64: undefined, bytes: undefined });
            continue;
        }
        let header = read(hash, 64);
        if (!header) return;
        if (header.length > LARGE_MEDIA_THRESHOLD_BYTES) large = true;
        if (/^\/9[g-j]/.test(header.prefix) && !decodeImageDims(header.prefix)) header = read(hash, 350_000);
        if (!header) return;
        headers.push({ ...item, base64: header.prefix, bytes: decodedBase64Length(header.length, header.suffix) });
    }
    if (!large && !damaged) return;
    const copy = { ...rec };
    delete copy[field];
    if (damaged || hasUnrecoverableMediaPayload(stored)) copy.strippedUnrecoverableMedia = true;
    copy.strippedMediaMass = estimateImageMediaMass(headers);
    copy.strippedImageNotes = headers.map(image => imageNote({ mediaType: image.mediaType, b64: image.base64 }));
    return copy as unknown as CoreMessage;
}

const LARGE_MEDIA_THRESHOLD_BYTES = 4096;

function arrayHasLargeMediaPart(parts: unknown): boolean {
    if (!Array.isArray(parts)) return false;
    for (const p of parts) {
        if (!p || typeof p !== "object") continue;
        const rec = p as Record<string, unknown>;
        if (typeof rec.image_url === "string" && rec.image_url.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        if (rec.image_url && typeof rec.image_url === "object" && typeof (rec.image_url as Record<string, unknown>).url === "string" && ((rec.image_url as Record<string, unknown>).url as string).length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        if (typeof rec.file_data === "string" && rec.file_data.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        if (rec.file && typeof rec.file === "object" && typeof (rec.file as Record<string, unknown>).file_data === "string" && ((rec.file as Record<string, unknown>).file_data as string).length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        const src = rec.source as Record<string, unknown> | undefined;
        if (src && typeof src.data === "string" && src.data.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        const inline = rec.inlineData as Record<string, unknown> | undefined;
        if (inline && typeof inline.data === "string" && inline.data.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
    }
    return false;
}

function anthropicBlockHasLargeMedia(block: unknown): boolean {
    if (!block || typeof block !== "object") return false;
    const rec = block as Record<string, unknown>;
    // Never strip redacted_thinking / thinking / text blocks.
    if (rec.type === "redacted_thinking" || rec.type === "thinking") return false;
    const src = rec.source as Record<string, unknown> | undefined;
    if (src && typeof src.data === "string" && src.data.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
    if (rec.type === "tool_result" && Array.isArray(rec.content)) {
        return arrayHasLargeMediaPart(rec.content);
    }
    return false;
}

function responsesItemHasLargeMedia(item: unknown): boolean {
    if (!item || typeof item !== "object") return false;
    const rec = item as Record<string, unknown>;
    return arrayHasLargeMediaPart(rec.content) || arrayHasLargeMediaPart(rec.output);
}

function openaiContentHasLargeMedia(val: unknown): boolean {
    if (typeof val === "string") {
        return val.length > LARGE_MEDIA_THRESHOLD_BYTES && (val.includes("data:image/") || val.includes(";base64,"));
    }
    if (val && typeof val === "object") {
        const rec = val as Record<string, unknown>;
        if (typeof rec.image_url === "string" && rec.image_url.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        if (rec.image_url && typeof rec.image_url === "object" && typeof (rec.image_url as Record<string, unknown>).url === "string" && ((rec.image_url as Record<string, unknown>).url as string).length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
        if (rec.file && typeof rec.file === "object" && typeof (rec.file as Record<string, unknown>).file_data === "string" && ((rec.file as Record<string, unknown>).file_data as string).length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
    }
    return false;
}

function messageHasLargeMediaSidecars(m: CoreMessage): boolean {
    const rec = m as unknown as Record<string, unknown>;
    if (typeof rec.imageBase64 === "string" && rec.imageBase64.length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
    if (rec.rawResponseImagePart !== undefined && typeof (rec.rawResponseImagePart as Record<string, unknown>)?.image_url === "string" && ((rec.rawResponseImagePart as Record<string, unknown>).image_url as string).length > LARGE_MEDIA_THRESHOLD_BYTES) return true;
    if (rec.rawResponsesItem !== undefined && responsesItemHasLargeMedia(rec.rawResponsesItem)) return true;
    if (rec.rawAnthropicBlock !== undefined && anthropicBlockHasLargeMedia(rec.rawAnthropicBlock)) return true;
    if (rec.rawOpenaiContentParts !== undefined && arrayHasLargeMediaPart(rec.rawOpenaiContentParts)) return true;
    if (rec.rawOpenaiContent !== undefined && openaiContentHasLargeMedia(rec.rawOpenaiContent)) return true;
    if (rec.rawGoogleParts !== undefined && arrayHasLargeMediaPart(rec.rawGoogleParts)) return true;
    return false;
}

/** O(N) fast predicate: true when any message in `messages` holds a >4 KiB
 *  inline media sidecar that `stripLargeMediaSidecars` would evict. */
export function hasLargeMediaSidecars(messages: readonly CoreMessage[]): boolean {
    for (const m of messages) {
        if (messageHasLargeMediaSidecars(m)) return true;
    }
    return false;
}

/** Strip ONLY actual large inline media sidecars (>4 KiB base64/data-URL) from
 *  in-RAM message snapshots while preserving non-media sidecars (e.g.
 *  `redacted_thinking`, `reasoning`, `function_call`) AND retaining lightweight
 *  `strippedMediaMass`, `strippedUnrecoverableMedia`, and `strippedImageNotes`
 *  so kernel media-mass accounting, unrecoverable-media guards, and summary
 *  placeholders stay accurate after resident media eviction. */
export function stripLargeMediaSidecars(messages: CoreMessage[]): CoreMessage[] {
    let changed = false;
    const out = messages.map((source) => {
        const m = detachResponsesCarrier(source);
        if (m !== source) changed = true;
        const rec = m as unknown as Record<string, unknown>;
        const stripB64 = typeof rec.imageBase64 === "string" && rec.imageBase64.length > LARGE_MEDIA_THRESHOLD_BYTES;
        const stripRespImgPart = rec.rawResponseImagePart !== undefined && typeof (rec.rawResponseImagePart as Record<string, unknown>)?.image_url === "string" && ((rec.rawResponseImagePart as Record<string, unknown>).image_url as string).length > LARGE_MEDIA_THRESHOLD_BYTES;
        const stripRespItem = rec.rawResponsesItem !== undefined && responsesItemHasLargeMedia(rec.rawResponsesItem);
        const stripAnth = rec.rawAnthropicBlock !== undefined && anthropicBlockHasLargeMedia(rec.rawAnthropicBlock);
        const stripOaiParts = rec.rawOpenaiContentParts !== undefined && arrayHasLargeMediaPart(rec.rawOpenaiContentParts);
        const stripOaiSingle = rec.rawOpenaiContent !== undefined && openaiContentHasLargeMedia(rec.rawOpenaiContent);
        const stripGoogle = rec.rawGoogleParts !== undefined && arrayHasLargeMediaPart(rec.rawGoogleParts);
        if (!stripB64 && !stripRespImgPart && !stripRespItem && !stripAnth && !stripOaiParts && !stripOaiSingle && !stripGoogle) {
            return m;
        }
        changed = true;
        const mass = estimateMessageMediaMass(m);
        const unrecoverable = hasUnrecoverableMediaPayload(m);
        const notes = imagePlaceholders(m);
        const copy: Record<string, unknown> = { ...rec };
        if (stripB64) delete copy.imageBase64;
        if (stripRespImgPart) delete copy.rawResponseImagePart;
        if (stripRespItem) delete copy.rawResponsesItem;
        if (stripAnth) delete copy.rawAnthropicBlock;
        if (stripOaiParts) delete copy.rawOpenaiContentParts;
        if (stripOaiSingle) delete copy.rawOpenaiContent;
        if (stripGoogle) delete copy.rawGoogleParts;
        if (mass.count > 0) copy.strippedMediaMass = mass;
        if (unrecoverable) copy.strippedUnrecoverableMedia = true;
        if (notes.length > 0) copy.strippedImageNotes = notes;
        return copy as unknown as CoreMessage;
    });
    return changed ? out : messages;
}

/** #1995: summary-side placeholders with the message's mNNNNN ref appended
 *  (`[image: png 1024x768 · m00042]`). The fold's summary is what SURVIVES —
 *  once the range is compressed the live wire no longer carries these images,
 *  so recording the ref in the summary text is what tells a later turn that
 *  `decompress({ imageRef: "m00042" })` can pull the pixels back (the
 *  #2022 restore channel indexes by exactly this ref). `ref` undefined →
 *  plain placeholders (callers without a ref mapping degrade gracefully). */
export function imagePlaceholdersForSummary(m: CoreMessage, ref: string | undefined): string[] {
    const notes = imagePlaceholders(m);
    if (ref === undefined) return notes;
    return notes.map((n) => `${n.slice(0, -1)} · ${ref}]`);
}
