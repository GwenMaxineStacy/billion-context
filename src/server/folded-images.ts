import { createHash } from "node:crypto";
import type { BiliMessage } from "acp-kernel/wire";
import { verifiedImageReader } from "../image-restore.js";
import { coveredRealHistoryIds } from "../session.js";
import type { Prepared } from "./prepare-helpers.js";

type ImageView = Pick<Prepared, "session" | "protocol" | "originalMessages" | "processedMessages" | "judgeBaseline" | "responsesProjection">;
type Reader = () => string;

// Build this closure outside the scan. No frame reachable from a reader
// may contain the original string, the lookup table, or a whole request.
function urlReader(prefix: string, bytes: Reader): Reader {
    return () => prefix + bytes();
}

function setUrl(this: object, value: unknown): void {
    Object.defineProperty(this, "image_url", { value, enumerable: true, writable: true, configurable: true });
}

function visitItem(item: unknown, visit: (part: object) => void): void {
    if (!item || typeof item !== "object") return;
    const { content, output } = item as { content?: unknown; output?: unknown };
    for (const list of [content, output]) {
        if (!Array.isArray(list)) continue;
        for (const part of list) if (part?.type === "input_image") visit(part);
    }
}

function visitCore(m: BiliMessage, visit: (part: object) => void): void {
    if (m.rawResponseImagePart) visit(m.rawResponseImagePart);
    visitItem(m.rawResponsesItem, visit);
}

/** Release folded data URLs from the live request after durable ingest.
 *  The wire parser, projection layout, split image cores and caption symbol
 *  can all own the same payload. Keep the exact JSON shape and rehydrate
 *  only on demand (overflow retry, unfold or new compression). */
export function releaseFoldedResponseImages(p: ImageView, inbound: unknown): void {
    const { session, responsesProjection: projection } = p;
    const index = session.incomingImageIndex;
    if (p.protocol !== "responses" || !projection || !index?.size) return;
    // Frozen egress sessions skip the raw-tail projection. The reader below
    // independently proves the exported bytes and pins the file for retries.
    if (!session.lastMessagesMediaSpilled && session.metadata.egressAuthority !== true) return;
    const covered = coveredRealHistoryIds(session.state.blocks);
    if (!covered.size) return;
    for (const m of p.processedMessages) covered.delete(m.id);
    // Huge strings of equal length and a long shared prefix can make Map
    // compare every pair. Use a short digest for matching distinct clones,
    // and remember the exact object for the common shared-reference case.
    const readers = new Map<string, Reader>();
    const known = new WeakMap<object, Reader>();
    const key = (url: string) => createHash("sha256").update(url).digest("hex");
    for (const m of p.originalMessages) {
        if (!covered.has(m.id)) continue;
        const ref = session.state.messageRefs.byRaw[m.id];
        const images = ref ? index.get(ref) : undefined;
        if (!images?.length) continue;
        visitCore(m, part => {
            const url = Object.getOwnPropertyDescriptor(part, "image_url")?.value;
            if (typeof url !== "string" || url.length < 65536 || !url.startsWith("data:")) return;
            const comma = url.indexOf(",");
            if (comma < 0 || comma > 128 || !url.slice(0, comma).endsWith(";base64")) return;
            const digest = key(url);
            const existing = readers.get(digest);
            if (existing) {
                known.set(part, existing);
                return;
            }
            for (const image of images) {
                const read = verifiedImageReader(image, url.slice(comma + 1), digest);
                if (read) {
                    // A sliced prefix can keep its multi-MiB parent alive.
                    const prefix = Buffer.from(url.slice(0, comma + 1)).toString();
                    const get = urlReader(prefix, read);
                    readers.set(digest, get);
                    known.set(part, get);
                    return;
                }
            }
        });
    }
    if (!readers.size) return;
    const release = (part: object) => {
        const desc = Object.getOwnPropertyDescriptor(part, "image_url");
        if (!desc?.configurable || !desc.writable) return;
        if (typeof desc.value !== "string" || desc.value.length < 65536) return;
        const get = known.get(part) ?? readers.get(key(desc.value));
        if (get) Object.defineProperty(part, "image_url", { get, set: setUrl, enumerable: desc.enumerable, configurable: true });
    };
    for (const group of [p.originalMessages, projection.msgs, p.judgeBaseline ?? []]) {
        for (const m of group) visitCore(m, release);
    }
    for (const slot of projection.layout) visitItem(slot.original, release);
    const input = (inbound as { input?: unknown } | null)?.input;
    if (Array.isArray(input)) for (const item of input) visitItem(item, release);
}
