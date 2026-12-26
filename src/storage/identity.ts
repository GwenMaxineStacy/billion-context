/**
 * #4390: identity helpers for the unified store.
 *
 * The messages table carries TWO hashes with different jobs:
 *  - content_hash: the CAS key of the stored bytes (byte-faithful, includes
 *    sidecars; putContent refcounts by it). NEVER migrates.
 *  - identity: the cross-save JOIN key ("is this the message I already
 *    know?"). Its input STRIPS position metadata — m.id itself and the
 *    wireIndex the wire codecs stamp on every parse — because those change
 *    when the client truncates/edits ANYWHERE in the resent history while
 *    the message's logical content does not (#4390 D4-1: one head-truncation
 *    used to re-mint the whole surviving generation: new hashes, new seqs,
 *    block interval bounds built on sand).
 *
 * Same identity ⇒ same logical message ⇒ same row, same seq. A re-arrival
 * with different bytes but the same identity (sidecar drift, a stale
 * wireIndex after a head truncation, external CAS corruption) is healed by
 * the FULL ingest path, which adopts the fresher bytes at the SAME seq —
 * the parity oracle must observe the authoritative view again (#4390
 * review); the append-only delta path never rewrites stored rows. A real
 * edit changes the content-derived id and therefore the identity.
 */
import { createHash } from "node:crypto";

function sha256Hex(bytes: string | Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** Strip both volatile wire-item metadata and the position/timestamp stamps
 *  that `identityInputOf` ignores (`m.ts` moves out of `messages.content` into
 *  the dedicated `messages.ts` column; `wireIndex`/`ledgerSeq` are position
 *  stamps). Stripping them symmetrically on both legs prevents false
 *  `fields: ["ts"]` / `fields: ["wireIndex"]` DIGEST DRIFT when the delta
 *  boundary accepts an identity match and leaves the stored row's old bytes
 *  in place. */
export function normalizeMessageForDigest(value: unknown): unknown {
    const stripped = stripVolatileWireItemMetadata(value);
    if (stripped && typeof stripped === "object" && !Array.isArray(stripped)) {
        const copy = { ...(stripped as Record<string, unknown>) };
        let changed = false;
        for (const key of ["ts", "wireIndex", "ledgerSeq"]) {
            if (Object.hasOwn(copy, key)) {
                delete copy[key];
                changed = true;
            }
        }
        if (changed) return copy;
    }
    return stripped;
}

/** Proof of the ordered, caller-supplied transcript, including ids. Feed
 * strings as length-delimited UTF-16 code units to preserve lone surrogates
 * and avoid serializing a second copy of a multi-MiB image. A mutable
 * message or host id alone is never evidence that its fields are unchanged.
 * The stored proof and probe use the same normalization as read-back. */
export function transcriptDigests(messages: readonly unknown[], prefixLength?: number): { full: string; prefix?: string } {
    const hash = createHash("sha256");
    const putString = (value: string): void => {
        hash.update("s" + value.length + ":");
        for (let i = 0; i < value.length; i += 65536) hash.update(value.slice(i, i + 65536), "utf16le");
    };
    const visit = (value: unknown): void => {
        if (typeof value === "string") return putString(value);
        if (value === null || typeof value !== "object") {
            hash.update((JSON.stringify(value) ?? "null") + ";");
        } else if (Array.isArray(value)) {
            hash.update("[");
            for (const item of value) visit(item);
            hash.update("]");
        } else {
            hash.update("{");
            const record = value as Record<string, unknown>;
            for (const key of Object.keys(record).sort()) {
                const field = record[key];
                if (field === undefined) continue;
                putString(key);
                visit(field);
            }
            hash.update("}");
        }
    };
    let prefix: string | undefined;
    for (let i = 0; i < messages.length; i++) {
        visit(normalizeMessageForDigest(messages[i]));
        if (i + 1 === prefixLength) prefix = hash.copy().digest("hex");
    }
    return { full: hash.digest("hex"), ...(prefix ? { prefix } : {}) };
}

/**
 * Media payloads below this size ride inline even inside raw sidecars —
 * splitting them costs a CAS row + a join for a few hundred bytes (#4069).
 */
const MIN_MEDIA_URL_SPLIT_BYTES = 2048;
const BASE64_SEP = ";base64,";
const DATA_PREFIX = "data:";

function isMimeChar(code: number): boolean {
    return (
        (code >= 0x61 && code <= 0x7a) || // a-z
        (code >= 0x41 && code <= 0x5a) || // A-Z
        (code >= 0x30 && code <= 0x39) || // 0-9
        code === 0x2e || // .
        code === 0x2b || // +
        code === 0x2f || // /
        code === 0x2d    // -
    );
}

function isBase64Char(code: number): boolean {
    return (
        (code >= 0x41 && code <= 0x5a) || // A-Z
        (code >= 0x61 && code <= 0x7a) || // a-z
        (code >= 0x30 && code <= 0x39) || // 0-9
        code === 0x2b || // +
        code === 0x2f || // /
        code === 0x3d    // =
    );
}

/** Zero-regex O(N) linear scanner replacing `/data:([a-zA-Z0-9.+\/-]+);base64,([A-Za-z0-9+/=]{2048,})/g`.
 *  V8's Irregexp engine blows its recursion stack (`RangeError: Maximum call
 *  stack size exceeded` inside `String.replace`) on multi-MiB base64 data URLs,
 *  silently blocking SQLite persistence on image-heavy sessions. This scanner
 *  uses O(1) stack and produces byte-for-byte identical output. */
function splitDataUrlMedia(
    input: string,
    media: { hash: string; bytes: string }[],
    byHash: Map<string, string>,
): string {
    let sepIdx = input.indexOf(BASE64_SEP);
    if (sepIdx === -1) return input;
    const len = input.length;
    const parts: string[] = [];
    let cursor = 0;

    while (sepIdx !== -1) {
        const payloadStart = sepIdx + BASE64_SEP.length;
        // Walk backwards from `;base64,` over valid MIME chars to verify `data:` prefix.
        let mimeStart = sepIdx;
        while (mimeStart > cursor && isMimeChar(input.charCodeAt(mimeStart - 1))) {
            mimeStart--;
        }
        const hasMime = mimeStart < sepIdx;
        const dataStart = mimeStart - DATA_PREFIX.length;
        const hasDataPrefix =
            hasMime &&
            dataStart >= cursor &&
            input.startsWith(DATA_PREFIX, dataStart);

        if (hasDataPrefix) {
            let payloadEnd = payloadStart;
            while (payloadEnd < len && isBase64Char(input.charCodeAt(payloadEnd))) {
                payloadEnd++;
            }
            if (payloadEnd - payloadStart >= MIN_MEDIA_URL_SPLIT_BYTES) {
                const mime = input.slice(mimeStart, sepIdx);
                const payload = input.slice(payloadStart, payloadEnd);
                const mediaHash = sha256Hex(payload);
                if (!byHash.has(mediaHash)) {
                    byHash.set(mediaHash, payload);
                    media.push({ hash: mediaHash, bytes: payload });
                }
                if (dataStart > cursor) parts.push(input.slice(cursor, dataStart));
                parts.push(`data:${mime};base64,{$media:${mediaHash}}`);
                cursor = payloadEnd;
                sepIdx = input.indexOf(BASE64_SEP, cursor);
                continue;
            }
            sepIdx = input.indexOf(BASE64_SEP, payloadEnd);
            continue;
        }
        sepIdx = input.indexOf(BASE64_SEP, payloadStart);
    }

    if (parts.length === 0) return input;
    if (cursor < len) parts.push(input.slice(cursor));
    return parts.join("");
}

export function splitMediaContent(content: string): { content: string; hash: string; media: { hash: string; bytes: string }[] } {
    const media: { hash: string; bytes: string }[] = [];
    const byHash = new Map<string, string>();
    const addMedia = (bytes: string): string => {
        const mediaHash = sha256Hex(bytes);
        if (!byHash.has(mediaHash)) {
            byHash.set(mediaHash, bytes);
            media.push({ hash: mediaHash, bytes });
        }
        return mediaHash;
    };
    let split = content;
    const hasTopB64 = content.includes("\"imageBase64\"");
    const hasAnthropicB64 = content.includes("\"rawAnthropicBlock\"") && content.includes("\"data\"");
    const hasGoogleB64 = content.includes("\"rawGoogleParts\"") && content.includes("\"inlineData\"");
    if (hasTopB64 || hasAnthropicB64 || hasGoogleB64) {
        let parsed: Record<string, unknown> | undefined;
        try {
            const raw = JSON.parse(content) as unknown;
            if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
            parsed = undefined;
        }
        if (parsed) {
            let mutated = false;
            if (typeof parsed.imageBase64 === "string" && parsed.imageBase64.length > 0) {
                parsed.imageBase64 = { $media: addMedia(parsed.imageBase64) };
                mutated = true;
            }
            // Split bare base64 payloads inside rawAnthropicBlock (image/document/tool_result)
            // so Anthropic messages deduplicate media into CAS instead of bloating content.bytes.
            if (parsed.rawAnthropicBlock && typeof parsed.rawAnthropicBlock === "object" && !Array.isArray(parsed.rawAnthropicBlock)) {
                const ab = parsed.rawAnthropicBlock as Record<string, unknown>;
                const splitSource = (obj: unknown): void => {
                    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
                    const src = (obj as Record<string, unknown>).source;
                    if (src && typeof src === "object" && !Array.isArray(src)) {
                        const srec = src as Record<string, unknown>;
                        if (typeof srec.data === "string" && srec.data.length >= MIN_MEDIA_URL_SPLIT_BYTES) {
                            srec.data = { $media: addMedia(srec.data) };
                            mutated = true;
                        }
                    }
                };
                splitSource(ab);
                if (Array.isArray(ab.content)) {
                    for (const part of ab.content) splitSource(part);
                }
            }
            // Split bare base64 payloads inside rawGoogleParts[].inlineData.data.
            if (Array.isArray(parsed.rawGoogleParts)) {
                for (const part of parsed.rawGoogleParts) {
                    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
                    const inline = (part as Record<string, unknown>).inlineData;
                    if (inline && typeof inline === "object" && !Array.isArray(inline)) {
                        const irec = inline as Record<string, unknown>;
                        if (typeof irec.data === "string" && irec.data.length >= MIN_MEDIA_URL_SPLIT_BYTES) {
                            irec.data = { $media: addMedia(irec.data) };
                            mutated = true;
                        }
                    }
                }
            }
            if (mutated) split = JSON.stringify(parsed);
        }
    }
    // #4069: raw wire sidecars (rawOpenaiContent / rawOpenaiContentParts /
    // rawResponsesItem / rawGoogleParts, …) carry the ORIGINAL part verbatim —
    // for image parts that means the same base64 payload a second time, as a
    // data URL. Swap every sufficiently large payload for its CAS hash, mime
    // prefix and JSON structure untouched, so hydration is byte-identical.
    if (split.includes(BASE64_SEP)) {
        split = splitDataUrlMedia(split, media, byHash);
    }
    return { content: split, hash: sha256Hex(split), media };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Normalize volatile/wire-shape fields inside `rawResponsesItem` that Codex
 *  (`codex-rs`) mutates between upstream response output, in-memory turns and
 *  `.jsonl`-reloaded turns without changing logical message semantics:
 *   - `internal_chat_message_metadata_passthrough` (`content_token_count` vs
 *     `content_item_kinds: ["unknown"]` across `.jsonl` reload)
 *   - `metadata.turn_id` (present in memory as `{ turn_id }`, omitted after
 *     `.jsonl` reload; any non-`turn_id` custom metadata keys stay preserved)
 *   - reasoning `status: "completed"` (upstream response output) vs its
 *     absence on client replay, and `content: null` / `encrypted_content: null`
 *     (client replay) vs their absence on response output. Non-completed
 *     statuses and non-null content remain part of identity.
 *
 *  Shared by stored-content identity and `shadow.ts` digest normalization so
 *  the two seams agree by construction. Non-mutating, O(1) fast-exit when no
 *  volatile field is present. */
export function stripVolatileWireItemMetadata<T>(value: T): T {
    if (!isPlainObject(value)) return value;
    const rawItem = value.rawResponsesItem;
    if (!isPlainObject(rawItem)) return value;
    const hasPassthrough = Object.hasOwn(rawItem, "internal_chat_message_metadata_passthrough");
    const meta = rawItem.metadata;
    const hasMetaObj = isPlainObject(meta);
    const hasVolatileTurnId = hasMetaObj && Object.hasOwn(meta, "turn_id");
    const hasEmptyMeta = hasMetaObj && Object.keys(meta).length === 0;
    const isReasoning = rawItem.type === "reasoning";
    const isCompletedStatus = isReasoning && rawItem.status === "completed";
    const hasNullContent = isReasoning && Object.hasOwn(rawItem, "content") && rawItem.content === null;
    const hasNullEncrypted = isReasoning && Object.hasOwn(rawItem, "encrypted_content") && rawItem.encrypted_content === null;
    if (!hasPassthrough && !hasVolatileTurnId && !hasEmptyMeta && !isCompletedStatus && !hasNullContent && !hasNullEncrypted) return value;

    const nextRaw: Record<string, unknown> = { ...rawItem };
    if (hasPassthrough) delete nextRaw.internal_chat_message_metadata_passthrough;
    if (hasMetaObj) {
        if (hasVolatileTurnId) {
            const nextMeta: Record<string, unknown> = { ...meta };
            delete nextMeta.turn_id;
            if (Object.keys(nextMeta).length === 0) delete nextRaw.metadata;
            else nextRaw.metadata = nextMeta;
        } else if (hasEmptyMeta) {
            delete nextRaw.metadata;
        }
    }
    if (isCompletedStatus) delete nextRaw.status;
    if (hasNullContent) delete nextRaw.content;
    if (hasNullEncrypted) delete nextRaw.encrypted_content;
    return { ...value, rawResponsesItem: nextRaw } as T;
}

function stripVolatileWireItemMetadataInPlace(record: Record<string, unknown>): boolean {
    const rawItem = record.rawResponsesItem;
    if (!isPlainObject(rawItem)) return false;
    let changed = false;
    if (Object.hasOwn(rawItem, "internal_chat_message_metadata_passthrough")) {
        delete rawItem.internal_chat_message_metadata_passthrough;
        changed = true;
    }
    const meta = rawItem.metadata;
    if (isPlainObject(meta)) {
        if (Object.hasOwn(meta, "turn_id")) {
            delete meta.turn_id;
            changed = true;
        }
        if (Object.keys(meta).length === 0) {
            delete rawItem.metadata;
            changed = true;
        }
    }
    if (rawItem.type === "reasoning") {
        if (Object.hasOwn(rawItem, "status") && rawItem.status === "completed") {
            delete rawItem.status;
            changed = true;
        }
        if (Object.hasOwn(rawItem, "content") && rawItem.content === null) {
            delete rawItem.content;
            changed = true;
        }
        if (Object.hasOwn(rawItem, "encrypted_content") && rawItem.encrypted_content === null) {
            delete rawItem.encrypted_content;
            changed = true;
        }
    }
    return changed;
}

/** Deep key sort for wire-identity hashing — never masks UUIDs or timestamps.
 *  `rawResponsesItem` is a verbatim wire sidecar whose key insertion order
 *  flips between response output and client replay; identity must not. */
function sortKeysDeep(value: unknown): unknown {
    if (Array.isArray(value)) {
        let changed = false;
        const out = new Array<unknown>(value.length);
        for (let i = 0; i < value.length; i++) {
            const next = sortKeysDeep(value[i]);
            out[i] = next;
            if (next !== value[i]) changed = true;
        }
        return changed ? out : value;
    }
    if (!isPlainObject(value)) return value;
    const keys = Object.keys(value);
    let alreadySorted = true;
    for (let i = 1; i < keys.length; i++) {
        if (keys[i - 1]! > keys[i]!) {
            alreadySorted = false;
            break;
        }
    }
    if (alreadySorted) {
        let childChanged = false;
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i]!;
            const next = sortKeysDeep(value[k]);
            if (next !== value[k]) {
                childChanged = true;
                break;
            }
        }
        if (!childChanged) return value;
    }
    const sortedKeys = alreadySorted ? keys : [...keys].sort();
    const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of sortedKeys) sorted[key] = sortKeysDeep(value[key]);
    return sorted;
}

/** Strip the position/identity metadata from a serialized CoreMessage.
 *  Keys are sorted recursively (without masking UUIDs or timestamps) so
 *  verbatim `rawResponsesItem` sidecars with flipped insertion order share
 *  one identity. ledgerSeq is stripped for the same reason as wireIndex:
 *  it is a POSITION stamp the server adds late (#4316 PR2/3 stamps the
 *  in-memory canonical during the wrap-up), not logical content — keeping
 *  it would re-mint the row identity on every turn and re-append the whole
 *  view as fresh rows. Volatile client-internal `rawResponsesItem`
 *  telemetry is stripped here too so Codex `.jsonl` reloads preserve row
 *  identity and seq stability. */
function identityInputOf(raw: string): string {
    let parsed: Record<string, unknown> | null;
    try {
        parsed = JSON.parse(raw) as Record<string, unknown> | null;
    } catch {
        return raw;
    }
    if (!isPlainObject(parsed)) return raw;
    stripVolatileWireItemMetadataInPlace(parsed);
    delete parsed.id;
    delete parsed.wireIndex;
    delete parsed.ledgerSeq;
    return JSON.stringify(sortKeysDeep(parsed));
}

/** Identity from a STORED content column (already media-split; may still
 *  carry id/wireIndex from pre-#4390 bytes). Strip and media-split
 *  commute, so this equals the identity the live intern pass computes for
 *  the same message — the migration backfill and the direct-caller
 *  fallbacks in store.ts rely on that equivalence. */
export function identityOfStoredContent(content: string): string {
    return sha256Hex(identityInputOf(content));
}
