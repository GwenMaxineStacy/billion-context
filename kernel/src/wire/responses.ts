import type { CoreMessage } from "../types.js";
import { splitDemotedThinking } from "./demoted-thinking.js";
import { ClusterCounter } from "./message-id.js";
import {
  CANONICAL_IMAGE_TEXT,
  canonicalOpaqueSeed,
  canonicalToolArgs,
  deriveCanonicalMessageId,
  imageMediaFingerprint,
  multipartToolId,
} from "./identity.js";
import type { ConversationIdentity } from "./util.js";
import { hashId } from "./util.js";
import type { BiliMessage } from "./bili-message.js";
import { firstInlineImage, parseInlineDataUrl } from "../media.js";

function extractResponsesEnvelope(
  item: ResponseInputMessage,
): { id?: string; status?: string; phase?: string } | undefined {
  const env: { id?: string; status?: string; phase?: string } = {};
  if (typeof item.id === "string") env.id = item.id;
  if (typeof item.status === "string") env.status = item.status;
  if (typeof item.phase === "string") env.phase = item.phase;
  return Object.keys(env).length > 0 ? env : undefined;
}

export type ResponseContentPart =
  | { type: "input_text"; text: string; [key: string]: unknown }
  | { type: "output_text"; text: string; [key: string]: unknown }
  | { type: "input_image"; image_url: string; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export type ResponseInputMessage = {
  type: "message";
  role: "system" | "developer" | "user" | "assistant";
  content: string | ResponseContentPart[];
  [key: string]: unknown;
};

export type ResponseFunctionCall = {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
  [key: string]: unknown;
};

export type ResponseFunctionCallOutput = {
  type: "function_call_output";
  /** Codex named notifications are standalone external context. */
  call_id?: string;
  output: string | ResponseContentPart[];
  [key: string]: unknown;
};

export type ResponseInputItem =
  | ResponseInputMessage
  | ResponseFunctionCall
  | ResponseFunctionCallOutput
  | { type: string; [key: string]: unknown };

export type ResponsesRequestBody = {
  model?: string;
  input: string | ResponseInputItem[];
  instructions?: string;
  tools?: unknown[];
  stream?: boolean;
  session_id?: string;
  previous_response_id?: string;
  prompt_cache_key?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

type ResponseLayoutSlot = {
  original: ResponseInputItem;
  coreId?: string;
  /** #3642: canonical granularity splits one wire item into one core per
   *  content part. `coreId` stays the FIRST core (insertion anchoring);
   *  `coreIds` lists every core this item produced so the patch/replay path
   *  can drop the item only when ALL of its cores are folded, and rebuild a
   *  partial view when only some are (never resurrecting folded parts). */
  coreIds?: string[];
};

export type ResponsesProjection = {
  msgs: BiliMessage[];
  systemParts: string[];
  preamble: ResponseInputItem[];
  customToolCallIds: Set<string>;
  layout: ResponseLayoutSlot[];
  stringInput?: { original: string; coreId: string };
  /** Role of the client's leading system/developer message when it was hoisted
   *  into `systemParts`. Hosts re-inject that block as one head message; they
   *  must reuse the client's role instead of hardcoding `developer`, or a model
   *  that declares `compat.supportsDeveloperRole: false` rejects the request
   *  (DeepSeek answers HTTP 422 unknown variant `developer`). Undefined means
   *  the body carried no head message — keep the historical `developer`. */
  headRole?: "system" | "developer";
  /** Number of leading host-directive items (`additional_tools` / `mcp_list_tools`)
   *  that appeared BEFORE the first hoisted leading `system`/`developer` message.
   *  Preserves `[developer, additional_tools]` vs `[additional_tools, developer]`
   *  ordering across `injectResponsesDeveloperMessage`. */
  headInsertAfterDirectives?: number;
  /** Reasoning items dropped because ACP_REASONING_KEEP=none. 0 by default —
   *  reasoning is normally routed through the compression pipeline so it is
   *  hidden automatically once its turn is summarized. */
  droppedReasoning: number;
};

/** Item types that are host DIRECTIVES (tool/definition listings), not
 *  conversation history: preserved verbatim and re-prepended at input[0..].
 *  `additional_tools` carries the Codex code_mode exec/wait tool definitions
 *  and MUST stay at input[0]. `mcp_list_tools` is a stable per-session listing.
 *
 *  Only definitions belong here. Output/action items from a prior response
 *  (reasoning, computer_call, function_call, mcp_call, ...) ARE conversation
 *  history and are routed as tracked BiliMessages, so the compression pipeline
 *  hides them once their turn is summarized — preserving them verbatim in the
 *  preamble instead made them accumulate unbounded every turn and broke Codex's
 *  prompt-cache prefix. */
const OPAQUE_ITEM_TYPES = new Set(["additional_tools", "mcp_list_tools"]);

function isOpaqueItem(item: ResponseInputItem): boolean {
  return OPAQUE_ITEM_TYPES.has(item.type);
}

function isBiliForgedCompactionBlob(item: Record<string, unknown>): boolean {
  if (typeof item.id === "string" && item.id.startsWith("fc_bili_")) return true;
  if (
    typeof item.encrypted_content === "string" &&
    item.encrypted_content.startsWith("bili:acp:")
  ) {
    return true;
  }
  return false;
}

/** Canonical composite identity for a preserved host directive or native
 *  compaction item; host and kernel must agree on slot replacement. */
export function responsesPreservedDirectiveKey(
  item: unknown,
): string | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const normalized = normalizeEasyInputItem(item as ResponseInputItem);
  const type = typeof normalized.type === "string" ? normalized.type : "";
  if (normalized.type === "additional_tools") return "additional_tools";
  if (normalized.type === "mcp_list_tools") {
    const label = (normalized as { server_label?: unknown }).server_label;
    return typeof label === "string"
      ? `mcp_list_tools:${label}`
      : "mcp_list_tools:";
  }
  if (
    (type === "compaction" || type === "compaction_summary") &&
    !isBiliForgedCompactionBlob(item as Record<string, unknown>)
  ) {
    return "compaction";
  }
  return undefined;
}

function isResponsesSysDevItem(item: ResponseInputItem): boolean {
  const type = typeof item.type === "string" ? item.type : "";
  const role = (item as { role?: unknown }).role;
  return (
    (type === "" || type === "message") &&
    (role === "system" || role === "developer")
  );
}

/** Split preserved non-conversational items from conversation items using the
 *  same first-occurrence/leading-head rules as responsesToCore(). */
export function partitionResponsesPreservedPrefix(input: unknown): {
  prefix: ResponseInputItem[];
  body: ResponseInputItem[];
} {
  if (!Array.isArray(input)) return { prefix: [], body: [] };
  const prefix: ResponseInputItem[] = [];
  const body: ResponseInputItem[] = [];
  const directiveSlotByKey = new Map<string, number>();
  let latestCompactionSlot = -1;
  let sysDevHead = true;
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      body.push(raw as ResponseInputItem);
      sysDevHead = false;
      continue;
    }
    const item = normalizeEasyInputItem(raw as ResponseInputItem);
    const directiveKey =
      item.type === "additional_tools" || item.type === "mcp_list_tools"
        ? responsesPreservedDirectiveKey(item)
        : undefined;
    if (directiveKey !== undefined) {
      const existingSlot = directiveSlotByKey.get(directiveKey);
      if (existingSlot !== undefined) {
        prefix[existingSlot] = raw as ResponseInputItem;
      } else {
        directiveSlotByKey.set(directiveKey, prefix.length);
        prefix.push(raw as ResponseInputItem);
      }
      continue;
    }
    if (isResponsesSysDevItem(item) && sysDevHead) {
      prefix.push(raw as ResponseInputItem);
      continue;
    }
    sysDevHead = false;
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "compaction" || type === "compaction_summary") {
      if (isBiliForgedCompactionBlob(raw as Record<string, unknown>)) {
        body.push(raw as ResponseInputItem);
        continue;
      }
      if (latestCompactionSlot >= 0) {
        prefix[latestCompactionSlot] = raw as ResponseInputItem;
      } else {
        latestCompactionSlot = prefix.length;
        prefix.push(raw as ResponseInputItem);
      }
      continue;
    }
    body.push(raw as ResponseInputItem);
  }
  return { prefix, body };
}

/** Extract strictly bounded non-conversational prefix/directive items from a
 *  Responses `input[]` array that `responsesToCore()` routes to
 *  `projection.preamble` or `projection.systemParts` rather than `msgs[]`:
 *   1. Host directives (`additional_tools`, `mcp_list_tools` deduped per
 *      `server_label` keeping the latest definition at its original slot).
 *   2. Leading `system` / `developer` messages (`sysDevHead === true`).
 *   3. At most the single latest non-bili native `compaction` /
 *      `compaction_summary` item (never hoisting mid-history tool/shell items
 *      to `input[0]` and never accumulating unbounded historical blobs). */
export function extractResponsesPreservedPrefix(
  input: unknown,
): ResponseInputItem[] {
  return partitionResponsesPreservedPrefix(input).prefix;
}

const EASY_INPUT_ROLES = new Set(["user", "assistant", "system", "developer"]);

/** OpenAI's EasyInputMessage shorthand legally omits `type` (e.g. omp sends
 *  `{ role: "user", content: "..." }`); without normalization those items fall
 *  through the switch's `default` into the preamble and are never folded. */
function normalizeEasyInputItem(item: ResponseInputItem): ResponseInputItem {
  if (typeof item.type === "string") return item;
  if (EASY_INPUT_ROLES.has(String((item as { role?: unknown }).role))) {
    return {
      ...(item as { [key: string]: unknown }),
      type: "message",
    } as ResponseInputMessage;
  }
  return item;
}

function shouldDropAllReasoning(): boolean {
  return (process.env.ACP_REASONING_KEEP ?? "").trim().toLowerCase() === "none";
}

function partText(part: ResponseContentPart): string {
  if (part.type === "input_text" || part.type === "output_text") {
    return typeof part.text === "string" ? part.text : "";
  }
  return "";
}

/** #4166: text view of a system/developer message item's content — same
 *  flatten responsesToCore applies (string, or parts joined with "\n"). */
function responsesTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
}

/** #4166: true when content is a plain string or an all-text parts array —
 *  the shapes whose bytes live entirely in `text`, so a kernel text rewrite
 *  can re-lay them out without losing anything. */
function isPlainResponsesContent(content: unknown): boolean {
  if (content == null || typeof content === "string") return true;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (p) =>
        p &&
        typeof p === "object" &&
        ((p as { type?: string }).type === "input_text" ||
          (p as { type?: string }).type === "output_text") &&
        typeof (p as { text?: unknown }).text === "string",
    )
  );
}

function messageContent(content: string | ResponseContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.map(partText).join("\n");
}

/** Kernel-side text for a user item: its text as given, or the "[image]"
 *  placeholder (anthropic codec precedent) when it carries image parts but no
 *  real text part — note ≥2 image parts join into a truthy "\n" that is not
 *  text. SINGLE SOURCE OF TRUTH for the encode side (responsesToCore) and the
 *  decode-side verbatim condition (coreToResponses): the two sides must agree
 *  byte-for-byte or the raw-item round-trip silently degrades to a text-only
 *  rebuild (#187/#291). */
function userDisplayText(
  content: string | ResponseContentPart[],
  text: string,
): string {
  if (typeof content === "string") return text;
  const hasImage = content.some((part) => part.type === "input_image");
  const hasTextPart = content.some(
    (part) => part.type === "input_text" || part.type === "output_text",
  );
  return !text || (hasImage && !hasTextPart) ? "[image]" : text;
}

/** Extract the reasoning text from a responses reasoning item. The host
 *  carries it in `content` (reasoning_text parts); the primeFold mirror
 *  carries it in `summary` (summary_text parts). Both must yield the same
 *  text so the kernel derives the same core id (issue #64, responses). */
function reasoningText(item: ResponseInputItem): string {
  const fromParts = (parts: unknown, type: string): string => {
    if (!Array.isArray(parts)) return "";
    const texts: string[] = [];
    for (const part of parts) {
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        "text" in part
      ) {
        const rec = part as { type: unknown; text: unknown };
        if (rec.type === type && typeof rec.text === "string")
          texts.push(rec.text);
      }
    }
    return texts.join("\n");
  };
  const content = "content" in item ? item.content : undefined;
  const summary = "summary" in item ? item.summary : undefined;
  return (
    fromParts(content, "reasoning_text") || fromParts(summary, "summary_text")
  );
}

/** Captions are editable text. Image bytes stay on the original occurrence.
 * Unknown output shapes keep the opaque codec path. */
export function responsesToolImageParts(item: unknown): ResponseContentPart[] | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const raw = item as Record<string, unknown>;
  if (raw.type !== "function_call_output" && raw.type !== "custom_tool_call_output") return undefined;
  if (!Array.isArray(raw.output)) return undefined;
  let hasImage = false;
  for (const part of raw.output) {
    if (typeof part !== "object" || part === null) return undefined;
    if (part.type === "input_text" && typeof part.text === "string") continue;
    if (part.type === "input_image" && typeof part.image_url === "string") {
      hasImage = true;
      continue;
    }
    return undefined;
  }
  return hasImage ? raw.output : undefined;
}

function outputText(parts: ResponseContentPart[]): string {
  return parts.filter((part) => part.type === "input_text").map((part) => part.text).join("\n");
}

// Older projections carried the compact JSON itself as text. Compare one
// part at a time to avoid allocating a second copy of a large output.
function isSerializedOutput(text: string, parts: readonly unknown[]): boolean {
  if (!text.startsWith("[") || !text.endsWith("]")) return false;
  let offset = 1;
  for (let i = 0; i < parts.length; i++) {
    if (i && text[offset++] !== ",") return false;
    const part = JSON.stringify(parts[i]) ?? "null";
    if (!text.startsWith(part, offset)) return false;
    offset += part.length;
  }
  return offset === text.length - 1;
}

function rebuildToolOutput(message: CoreMessage): ResponseInputItem | undefined {
  if (message.role !== "tool" || message.contentType !== "tool-result") return undefined;
  const raw = (message as BiliMessage).rawResponsesItem as ResponseInputItem | undefined;
  if (!raw || (raw.type !== "function_call_output" && raw.type !== "custom_tool_call_output") || !Array.isArray(raw.output)) return undefined;
  const parts = responsesToolImageParts(raw);
  const text = message.text ?? "";
  const item = message.toolCallId === undefined || message.toolCallId === raw.call_id
    ? raw : { ...raw, call_id: message.toolCallId };
  if ((parts && text === outputText(parts)) || isSerializedOutput(text, raw.output)) return item;
  if (!parts) return { ...item, output: text };
  let written = false;
  const output: ResponseContentPart[] = [];
  for (const part of parts) {
    if (part.type !== "input_text") {
      output.push(part);
      continue;
    }
    if (!written) {
      if (text.length > 0) output.push({ ...part, text });
      written = true;
    }
    // Drop overflow input_text parts rather than emitting { text: "" }
    // (strict Responses backends reject empty input_text.text with 400, #3089).
  }
  if (!written && text) output.unshift({ type: "input_text", text });
  return { ...item, output };
}

export function responsesToCore(
  body: ResponsesRequestBody,
  options?: {
    prefixIds?: Iterable<string>;
    prefixToolNames?: ReadonlyMap<string, string>;
  },
): ResponsesProjection {
  const msgs: BiliMessage[] = [];
  const systemParts: string[] = [];
  const preamble: ResponseInputItem[] = [];
  const customToolCallIds = new Set<string>();
  const layout: ResponseLayoutSlot[] = [];
  let droppedReasoning = 0;
  const clusters = new ClusterCounter(options?.prefixIds);
  // The name participates in both protection and the canonical result id.
  // A continuation can finish a call from before the last assistant turn.
  const toolNames = new Map(options?.prefixToolNames);
  let idx = 0;
  if (typeof body.instructions === "string" && body.instructions.trim())
    systemParts.push(body.instructions);
  if (typeof body.input === "string") {
    const id = clusters.next(
      deriveCanonicalMessageId("user", "text", body.input),
    );
    msgs.push({ id, role: "user", contentType: "text", text: body.input });
    return {
      msgs,
      systemParts,
      preamble,
      customToolCallIds,
      layout,
      droppedReasoning,
      stringInput: { original: body.input, coreId: id },
    };
  }
  let sysDevHead = true;
  let headRole: "system" | "developer" | undefined;
  let headDirectivesBeforeSysDev = 0;
  let headInsertAfterDirectives: number | undefined;
  for (const [wireIndex, raw] of body.input.entries()) {
    const item = normalizeEasyInputItem(raw);
    let coreId: string | undefined;
    const before = msgs.length;
    if (isOpaqueItem(item)) {
      preamble.push(item);
      if (sysDevHead && headInsertAfterDirectives === undefined) {
        headDirectivesBeforeSysDev++;
      }
    }
    switch (item.type) {
      case "reasoning": {
        if (shouldDropAllReasoning()) {
          droppedReasoning++;
          continue;
        }
        // Key the reasoning piece on its TEXT (deterministic), consistent
        // with the anthropic/openai codecs. The host mints a per-request
        // item id that the primeFold mirror cannot reproduce; keying on it
        // put the mirror in a different ref/fingerprint space, so restart
        // replay rejected every in-stream compress call (issue #64,
        // responses variant).
        // #3642: an item with NO extractable text used to seed on the
        // provider's item id — unstable across resend. Seed on the
        // canonical opaque seed (item minus id/status, hashed) instead;
        // same bytes ⇒ same id in every future pass.
        const text = reasoningText(item);
        const rid = text.length > 0 ? text : canonicalOpaqueSeed(item);
        coreId = clusters.next(
          deriveCanonicalMessageId("assistant", "reasoning", rid),
        );
        msgs.push({
          id: coreId,
          role: "assistant",
          contentType: "reasoning",
          text: rid,
          rawResponsesItem: item,
        });
        break;
      }
      case "message": {
        const message = item as ResponseInputMessage;
        const text = messageContent(message.content);
        if (message.role === "system" || message.role === "developer") {
          if (sysDevHead) {
            headRole ??= message.role;
            if (headInsertAfterDirectives === undefined) {
              headInsertAfterDirectives = headDirectivesBeforeSysDev;
            }
            systemParts.push(text);
            idx++;
            continue;
          }
          // #4166 (mirror of #3992): a MID-history system/developer item is
          // client data — position-preserve it as a sidecar core instead of
          // hoisting into systemParts (position destroyed + parts flattened).
          // The host #1638 re-typing trick covered plugin/codex clients only;
          // this is codec-native for every mode. Leading prefix still hoists
          // (strict single-system upstreams keep their merged head, #377).
          const midBase = deriveCanonicalMessageId(
            message.role,
            "text",
            text,
          );
          msgs.push({
            id: clusters.next(midBase),
            role: "system",
            contentType: "text",
            text,
            originalRole: message.role,
            rawResponsesItem: item,
          });
          break;
        } else if (
          message.role === "user" ||
          (message.role === "assistant" && text)
        ) {
          const role = message.role;
          // #3642 canonical granularity: split per content part (text parts
          // ⇒ text cores seeded on their own bytes; image parts ⇒ image
          // cores carrying the canonical "[image]" marker) so the same
          // logical conversation yields the same core ARRAY as every other
          // codec. Split text cores carry NO rawResponsesItem — the rebuild
          // run-accumulator decides verbatim-vs-filtered — while image
          // cores keep the raw item as their byte-fidelity sidecar. Messages
          // with unknown part types fall back to the legacy merged shape
          // (merged raw sidecar keeps unknown parts round-tripping,
          // openai #1205 class). Only USER messages split: assistant
          // message items in input are rare single-part text.
          const splittable =
            role === "user" &&
            Array.isArray(message.content) &&
            message.content.length > 1 &&
            message.content.every(
              (part) =>
                typeof part === "object" &&
                part !== null &&
                (part.type === "input_text" ||
                  part.type === "output_text" ||
                  part.type === "input_image"),
            );
          if (splittable) {
            const envelope = extractResponsesEnvelope(message);
            for (const rawPart of message.content) {
              const part =
                typeof rawPart === "object" && rawPart !== null
                  ? rawPart
                  : undefined;
              if (!part) continue;
              if (
                (part.type === "input_text" || part.type === "output_text") &&
                typeof part.text === "string" &&
                part.text.length > 0
              ) {
                const base = deriveCanonicalMessageId(
                  "user",
                  "text",
                  part.text,
                );
                msgs.push({
                  id: clusters.next(base),
                  role: "user",
                  contentType: "text",
                  text: part.text,
                  ...(envelope ? { rawResponsesEnvelope: envelope } : {}),
                });
              } else if (
                part.type === "input_image" &&
                (typeof part.image_url === "string" || typeof part.file_id === "string")
              ) {
                const rawUrl = typeof part.image_url === "string" ? part.image_url : undefined;
                const rawFileId = typeof part.file_id === "string" ? part.file_id : undefined;
                const image = rawUrl ? parseInlineDataUrl(rawUrl) : null;
                const base = deriveCanonicalMessageId(
                  "user",
                  "text",
                  CANONICAL_IMAGE_TEXT,
                  {
                    // #3751: payload-addressed ids — base64 payload when present, else URL or file_id.
                    mediaFingerprint: imageMediaFingerprint(
                      image ? image.base64 : (rawUrl ?? rawFileId!),
                    ),
                  },
                );
                // 1x media invariant: split image core stores ONLY its own
                // `rawResponseImagePart` + tiny `rawResponsesEnvelope` — NEVER
                // the full parent `rawResponsesItem` (which caused O(K^2) media
                // bloat) and NEVER a duplicate `imageBase64` copy.
                msgs.push({
                  id: clusters.next(base),
                  role: "user",
                  contentType: "text",
                  text: CANONICAL_IMAGE_TEXT,
                  imagePart: true,
                  ...(envelope ? { rawResponsesEnvelope: envelope } : {}),
                  rawResponseImagePart: {
                    ...(part as object),
                    type: "input_image",
                    ...(rawUrl !== undefined ? { image_url: rawUrl } : {}),
                    ...(rawFileId !== undefined ? { file_id: rawFileId } : {}),
                  } as { type: "input_image"; image_url?: string; file_id?: string; [key: string]: unknown },
                });
              }
            }
            break;
          }
          let effText = text;
          if (role === "assistant") {
            // Same normalization as openaiToCore: hosts that demote
            // prior-turn reasoning inline it as a dialect tag at the
            // head of the message text. Split it out before identity
            // derivation so the inline form and the separate
            // reasoning-item form of one turn share a single
            // core-id/fingerprint space.
            const split = splitDemotedThinking(text);
            if (split) {
              msgs.push({
                id: clusters.next(
                  deriveCanonicalMessageId(
                    "assistant",
                    "reasoning",
                    split.reasoning,
                  ),
                ),
                role: "assistant",
                contentType: "reasoning",
                text: split.reasoning,
                rawResponsesItem: item,
              });
              effText = split.text;
            }
          }
          // Image-only user items have no text of their own (≥2 image
          // parts join to a truthy "\n" — not real text). Track them
          // with the "[image]" placeholder so they enter the
          // compression space instead of vanishing from the rebuilt
          // input (#187/#291). displayText derives from effText
          // (post-split); for user items split never applies, so it
          // equals messageContent(content).
          const hasImage =
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === "input_image");
          if (effText || (role === "user" && hasImage)) {
            const displayText =
              role === "user"
                ? userDisplayText(message.content, effText)
                : effText;
            // #3751: payload-addressed ids — every input_image in the merged
            // shape contributes its fingerprint in order (single image ⇒ one
            // fingerprint, byte-identical to the split path's image core so
            // both forms of one logical message share one id; text-only legacy
            // cores keep their ids verbatim).
            const mediaFingerprint = Array.isArray(message.content)
              ? message.content
                  .flatMap((part) => {
                    if (
                      part?.type === "input_image" &&
                      typeof part.image_url === "string"
                    ) {
                      const raw = part.image_url;
                      const decoded = parseInlineDataUrl(raw);
                      return [imageMediaFingerprint(decoded ? decoded.base64 : raw)];
                    }
                    return [];
                  })
                  .join(",") || undefined
              : undefined;
            coreId = clusters.next(
              deriveCanonicalMessageId(role, "text", displayText, {
                mediaFingerprint,
              }),
            );
            msgs.push({
              id: coreId,
              role,
              contentType: "text",
              text: displayText,
              rawResponsesItem: item,
            });
          }
        }
        break;
      }
      case "function_call": {
        const call = item as ResponseFunctionCall;
        // #3642: canonical args in the seed (key-sorted, compact — same
        // normalization as the other codecs); the wire call_id stays on the
        // toolCallId FIELD (pairing) but is out of the seed.
        coreId = clusters.next(
          deriveCanonicalMessageId(
            "assistant",
            "tool-call",
            canonicalToolArgs(call.arguments ?? ""),
            { toolName: call.name },
          ),
        );
        msgs.push({
          id: coreId,
          role: "assistant",
          contentType: "tool-call",
          toolName: call.name,
          toolCallId: call.call_id,
          text: call.arguments ?? "",
          rawResponsesItem: item,
        });
        toolNames.set(call.call_id, call.name);
        break;
      }
      case "custom_tool_call_output":
      case "function_call_output": {
        const custom = item.type === "custom_tool_call_output";
        const output = item as { call_id?: string; output?: unknown };
        const callId = output.call_id;
        if (custom && callId !== undefined) customToolCallIds.add(callId);
        const name = callId === undefined ? undefined : toolNames.get(callId);
        const parts = responsesToolImageParts(item);
        const text = parts ? outputText(parts)
          : typeof output.output === "string" ? output.output
          : JSON.stringify(custom ? output.output ?? "" : output.output);
        coreId = clusters.next(
          parts ? multipartToolId(parts, name)
            : deriveCanonicalMessageId("tool", "tool-result", text, { toolName: name }),
        );
        msgs.push({
          id: coreId,
          role: "tool",
          contentType: "tool-result",
          toolCallId: callId,
          text,
          ...(name ? { toolName: name } : {}),
          rawResponsesItem: item,
        });
        break;
      }
      case "computer_call": {
        const comp = item as { call_id?: string };
        const rid = canonicalOpaqueSeed(item);
        const callId = comp.call_id ?? `call_${idx}`;
        coreId = clusters.next(
          deriveCanonicalMessageId("assistant", "tool-call", rid, {
            toolName: "computer_call",
          }),
        );
        msgs.push({
          id: coreId,
          role: "assistant",
          contentType: "tool-call",
          toolName: "computer_call",
          toolCallId: callId,
          text: rid,
          rawResponsesItem: item,
        });
        toolNames.set(callId, "computer_call");
        break;
      }
      case "computer_call_output": {
        const compOut = item as { call_id?: string };
        const rid = canonicalOpaqueSeed(item);
        const callId = compOut.call_id;
        coreId = clusters.next(
          deriveCanonicalMessageId("tool", "tool-result", rid, {
            toolName: "computer_call",
          }),
        );
        msgs.push({
          id: coreId,
          role: "tool",
          contentType: "tool-result",
          toolName: "computer_call",
          ...(callId !== undefined ? { toolCallId: callId } : {}),
          text: rid,
          rawResponsesItem: item,
        });
        break;
      }
      case "file_search_call":
      case "web_search_call":
      case "image_generation_call":
      case "code_interpreter_call":
      case "mcp_call": {
        // #3642: the provider's item id is unstable across resends — seed
        // on the canonical opaque seed (item minus id/status) instead.
        const rid = canonicalOpaqueSeed(item);
        coreId = clusters.next(
          deriveCanonicalMessageId("assistant", "responses-call", rid),
        );
        msgs.push({
          id: coreId,
          role: "assistant",
          contentType: "reasoning",
          text: rid,
          rawResponsesItem: item,
        });
        break;
      }
      case "custom_tool_call": {
        const ctc = item as {
          call_id?: string;
          name?: string;
          input?: string;
          arguments?: string;
        };
        const callId = ctc.call_id ?? `call_${idx}`;
        customToolCallIds.add(callId);
        const argText = ctc.input ?? ctc.arguments ?? "";
        coreId = clusters.next(
          deriveCanonicalMessageId("assistant", "tool-call", argText, {
            toolName: ctc.name ?? "custom",
          }),
        );
        msgs.push({
          id: coreId,
          role: "assistant",
          contentType: "tool-call",
          toolName: ctc.name ?? "custom",
          toolCallId: callId,
          text: argText,
          rawResponsesItem: item,
        });
        toolNames.set(callId, ctc.name ?? "custom");
        break;
      }
      default:
        if (!isOpaqueItem(item)) preamble.push(item);
        break;
    }
    for (let k = before; k < msgs.length; k++) {
      msgs[k]!.wireIndex = wireIndex;
    }
    // #4166: the sys/dev hoisting head lasts only until the first
    // CONVERSATION item lands — mirroring the host #1638 head rule:
    // sys/dev message items and the head-neutral tooling declarations
    // (additional_tools / mcp_list_tools) do not break the head; anything
    // else does. Mid-history system/developer items after that become
    // positioned sidecar cores.
    const role = (item as { role?: unknown }).role;
    const isSysDevMsgItem =
      (item.type === undefined || item.type === "message") &&
      (role === "system" || role === "developer");
    if (
      !isSysDevMsgItem &&
      item.type !== "additional_tools" &&
      item.type !== "mcp_list_tools"
    )
      sysDevHead = false;
    const produced = msgs.slice(before).map((m) => m.id);
    layout.push({
      original: item,
      ...(produced.length > 0 ? { coreId: produced[0] } : {}),
      ...(produced.length > 1 ? { coreIds: produced } : {}),
    });
    idx++;
  }
  return {
    msgs,
    systemParts,
    preamble,
    customToolCallIds,
    layout,
    droppedReasoning,
    ...(headRole ? { headRole } : {}),
    ...(headInsertAfterDirectives !== undefined
      ? { headInsertAfterDirectives }
      : {}),
  };
}

function patchTextParts(
  parts: ResponseContentPart[],
  text: string,
): ResponseContentPart[] {
  const textIndexes = parts.flatMap((part, index) =>
    part.type === "input_text" || part.type === "output_text" ? [index] : [],
  );
  if (textIndexes.length === 0) return [{ type: "input_text", text }, ...parts];
  const first = textIndexes[0];
  const remaining = new Set(textIndexes.slice(1));
  // Consolidate all text into the FIRST text part and DROP the others — never
  // leave them as text:"" placeholders: strict Responses backends reject an
  // empty input_text.text with 400 "text is required" (#3089).
  const out: ResponseContentPart[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (!part || remaining.has(index)) continue;
    out.push(index === first ? { ...part, text } : part);
  }
  return out;
}

function patchOriginalItem(
  original: ResponseInputItem,
  source: CoreMessage,
  next: CoreMessage,
): ResponseInputItem {
  if (
    source.text === next.text &&
    source.toolName === next.toolName &&
    source.toolCallId === next.toolCallId &&
    source.role === next.role &&
    source.contentType === next.contentType
  )
    return original;
  if (original.type === "message") {
    const message = original as ResponseInputMessage;
    const content =
      typeof message.content === "string"
        ? (next.text ?? "")
        : patchTextParts(message.content, next.text ?? "");
    return { ...message, content };
  }
  if (original.type === "function_call") {
    return {
      ...original,
      name: next.toolName ?? String(original.name ?? "unknown"),
      call_id: next.toolCallId ?? String(original.call_id ?? ""),
      arguments: next.text ?? "",
    };
  }
  if (original.type === "function_call_output") {
    return {
      ...original,
      ...(next.toolCallId !== undefined ? { call_id: next.toolCallId } : {}),
      output: next.text ?? "",
    };
  }
  return original;
}

function pushAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

export function patchResponsesInput(
  projection: ResponsesProjection,
  messages: CoreMessage[],
  toolResults?: ReadonlyMap<CoreMessage, ResponseInputItem>,
): string | ResponseInputItem[] {
  if (projection.stringInput) {
    const original = projection.msgs.find(
      (message) => message.id === projection.stringInput?.coreId,
    );
    const next = messages.find(
      (message) => message.id === projection.stringInput?.coreId,
    );
    if (
      original &&
      next &&
      messages.length === 1 &&
      next.role === "user" &&
      next.contentType === "text"
    ) {
      return next.text === original.text
        ? projection.stringInput.original
        : (next.text ?? "");
    }
    return coreToResponses(messages, projection.customToolCallIds, toolResults);
  }
  const sourceById = new Map(
    projection.msgs.map((message) => [message.id, message]),
  );
  const nextById = new Map(messages.map((message) => [message.id, message]));
  const slotById = new Map<string, number>();
  projection.layout.forEach((slot, index) => {
    if (slot.coreId) slotById.set(slot.coreId, index);
  });
  const nextSlotTarget: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    nextSlotTarget.push(projection.layout.length);
  }
  let followingSlot = projection.layout.length;
  for (let index = messages.length - 1; index >= 0; index--) {
    nextSlotTarget[index] = followingSlot;
    const slot = slotById.get(messages[index]!.id);
    if (slot !== undefined) followingSlot = slot;
  }
  const insertions = new Map<number, ResponseInputItem[]>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (sourceById.has(message.id)) continue;
    const generated = coreToResponses([message], projection.customToolCallIds, toolResults);
    if (generated.length === 0) continue;
    const target = nextSlotTarget[index]!;
    let bucket = insertions.get(target);
    if (!bucket) {
      bucket = [];
      insertions.set(target, bucket);
    }
    pushAll(bucket, generated);
  }
  const out: ResponseInputItem[] = [];
  projection.layout.forEach((slot, index) => {
    const atSlot = insertions.get(index);
    if (atSlot) pushAll(out, atSlot);
    if (slot.coreIds && slot.coreIds.length > 1) {
      // #3642 split item: drop only when ALL cores folded; partial survival
      // rebuilds a filtered view (never resurrecting folded parts).
      const entries = slot.coreIds.map((id) => ({
        core: sourceById.get(id),
        next: nextById.get(id),
      }));
      if (entries.every((entry) => entry.next === undefined)) return;
      const original = slot.original as ResponseInputMessage;
      const allSurvive = entries.every((entry) => entry.next !== undefined);
      const changed = entries.some(
        (entry) =>
          entry.core &&
          entry.next &&
          (entry.core.text ?? "") !== (entry.next.text ?? ""),
      );
      if (allSurvive && !changed) {
        out.push(slot.original);
        return;
      }
      const imageParts = Array.isArray(original.content)
        ? original.content.filter((part) => part.type === "input_image")
        : [];
      let img = 0;
      const parts: ResponseContentPart[] = [];
      for (const entry of entries) {
        if (!entry.next) continue;
        const bili = entry.next as BiliMessage;
        // The SOURCE core decides image-ness: render/ref-tag injection may
        // rewrite the marker text, and a wire image part has no text slot.
        if (entry.core?.imagePart || bili.text === CANONICAL_IMAGE_TEXT) {
          // #7824: the parse-time binding wins — a shared cursor across one
          // raw message's parts drifts (marker-text collision) and the old
          // `if (part)` then SILENTLY DROPPED the image. Legacy cores (no
          // binding) keep the cursor; nothing may vanish without a throw.
          const part = entry.core?.rawResponseImagePart ?? imageParts[img++];
          if (!part)
            throw new Error(
              "coreToResponses: image core without a source part — refusing to drop content (#7824)",
            );
          parts.push(part);
        } else if (bili.text) {
          parts.push({ type: "input_text", text: bili.text });
        }
      }
      if (parts.length > 0)
        out.push({ ...original, content: parts } as ResponseInputItem);
      return;
    }
    if (!slot.coreId) {
      out.push(slot.original);
      return;
    }
    const source = sourceById.get(slot.coreId);
    const next = nextById.get(slot.coreId);
    if (source && next) {
      const override = next.contentType === "tool-result" ? toolResults?.get(next) ?? rebuildToolOutput(next) : undefined;
      out.push(override ?? patchOriginalItem(slot.original, source, next));
    }
  });
  const atEnd = insertions.get(projection.layout.length);
  if (atEnd) pushAll(out, atEnd);
  return out;
}

export function coreToResponses(
  messages: CoreMessage[],
  customToolCallIds: Set<string> = new Set(),
  toolResults?: ReadonlyMap<CoreMessage, ResponseInputItem>,
): ResponseInputItem[] {
  const out: ResponseInputItem[] = [];
  // #3642: canonical granularity splits one user item into one core per
  // part, so consecutive user cores are a RUN that rebuilds as ONE wire
  // item. Full coverage (every part's core present, run length == part
  // count) rebuilds the original item VERBATIM — byte-exact for the
  // untouched case. A partial run (some parts' cores folded away) rebuilds
  // a FILTERED view: only the surviving parts, never resurrecting folded
  // content from the raw sidecar.
  const flushUserRun = (run: CoreMessage[]) => {
    if (run.length === 0) return;
    if (run.length === 1) {
      const message = run[0]!;
      const bili = message as BiliMessage;
      const isImageCore =
        bili.imagePart === true || bili.text === CANONICAL_IMAGE_TEXT;
      // Check per-core `rawResponseImagePart` FIRST so a single surviving split
      // image core NEVER resurrects folded sibling images from a legacy parent
      // `rawResponsesItem` (O(K^2) + sibling-resurrection fix).
      if (isImageCore && bili.rawResponseImagePart) {
        out.push({
          ...(bili.rawResponsesEnvelope ?? {}),
          type: "message",
          role: "user",
          content: [bili.rawResponseImagePart],
        });
        return;
      }
      const raw = bili.rawResponsesItem as ResponseInputItem | undefined;
      const rawMessage =
        raw?.type === "message" ? (raw as ResponseInputMessage) : undefined;
      if (
        rawMessage &&
        userDisplayText(
          rawMessage.content,
          messageContent(rawMessage.content),
        ) === (message.text ?? "")
      )
        out.push(rawMessage);
      else if (isImageCore && rawMessage && Array.isArray(rawMessage.content))
        out.push({
          type: "message",
          role: "user",
          content: rawMessage.content.filter(
            (part) => part.type === "input_image",
          ),
        });
      else {
        const inlineImg = isImageCore ? firstInlineImage(message) : undefined;
        if (inlineImg) {
          // Cross-lane image: rebuild the input_image part natively from any
          // lane's inline media sidecar (never the "[image]" text).
          out.push({
            type: "message",
            role: "user",
            content: [
              {
                type: "input_image",
                image_url: `data:${inlineImg.mediaType};base64,${inlineImg.base64}`,
              },
            ],
          });
        } else {
          out.push({
            type: "message",
            role: "user",
            content: message.text ?? "",
          });
        }
      }
      return;
    }
    const rawCarrier = run.find(
      (m) => (m as BiliMessage).rawResponsesItem !== undefined,
    ) as BiliMessage | undefined;
    const rawItem = rawCarrier?.rawResponsesItem as
      | ResponseInputItem
      | undefined;
    const rawMessage =
      rawItem?.type === "message"
        ? (rawItem as ResponseInputMessage)
        : undefined;
    // #7824: a run spanning MULTIPLE distinct raw items cannot be merged into
    // one message losslessly — the old merge read image parts only from the
    // FIRST carrier and silently dropped every image (or whole item) from
    // later items. Emit each distinct raw item verbatim in run order: the
    // Responses wire is a list, so nothing is lost and nothing is invented.
    // 1x-media generalization: split image cores carry `rawResponseImagePart`
    // (with `rawResponsesItem` omitted to avoid O(K^2) media bloat), whereas
    // split text cores carry neither (so text-before-multipart runs like #4150
    // continue to merge into one canonical multi-part user item).
    if (
      run.every(
        (m) =>
          (m as BiliMessage).rawResponsesItem !== undefined ||
          (m as BiliMessage).rawResponseImagePart !== undefined,
      )
    ) {
      const seen = new Set<object>();
      const distinctItems: ResponseInputMessage[] = [];
      let pendingImgParts: ResponseContentPart[] = [];
      let pendingImgWireIdx: number | undefined;
      let pendingImgEnv:
        | { id?: string; status?: string; phase?: string }
        | undefined;
      const flushPendingImgs = () => {
        if (pendingImgParts.length === 0) return;
        distinctItems.push({
          ...(pendingImgEnv ?? {}),
          type: "message",
          role: "user",
          content: pendingImgParts,
        });
        pendingImgParts = [];
        pendingImgWireIdx = undefined;
        pendingImgEnv = undefined;
      };
      for (const m of run) {
        const bm = m as BiliMessage;
        if (bm.rawResponseImagePart !== undefined && bm.rawResponsesItem === undefined) {
          if (
            pendingImgParts.length > 0 &&
            (pendingImgWireIdx === undefined ||
              bm.wireIndex === undefined ||
              bm.wireIndex !== pendingImgWireIdx)
          ) {
            flushPendingImgs();
          }
          if (pendingImgParts.length === 0) {
            pendingImgWireIdx = bm.wireIndex;
            pendingImgEnv = bm.rawResponsesEnvelope;
          }
          pendingImgParts.push(bm.rawResponseImagePart);
          continue;
        }
        flushPendingImgs();
        const it = bm.rawResponsesItem as ResponseInputItem;
        if (it.type === "message" && !seen.has(it)) {
          seen.add(it);
          distinctItems.push(it as ResponseInputMessage);
        }
      }
      flushPendingImgs();
      if (distinctItems.length > 1) {
        pushAll(out, distinctItems);
        return;
      }
    }
    const fullCover =
      rawMessage !== undefined &&
      Array.isArray(rawMessage.content) &&
      rawMessage.content.length === run.length &&
      run.every((m, idx) => {
        const bm = m as BiliMessage;
        if (bm.rawResponsesItem !== undefined && bm.rawResponsesItem !== rawMessage) {
          return false;
        }
        const rawPart = rawMessage.content[idx];
        if (typeof rawPart !== "object" || rawPart === null) return false;
        if (rawPart.type === "input_image") {
          return bm.imagePart === true || bm.rawResponseImagePart !== undefined || bm.rawResponsesItem === rawMessage;
        }
        if (rawPart.type === "input_text" || rawPart.type === "output_text") {
          return bm.rawResponsesItem === rawMessage && bm.text === rawPart.text;
        }
        return bm.rawResponsesItem === rawMessage;
      });
    if (fullCover && rawMessage) {
      out.push(rawMessage);
      return;
    }
    const imageParts =
      rawMessage && Array.isArray(rawMessage.content)
        ? rawMessage.content.filter((part) => part.type === "input_image")
        : [];
    const envelope = run.find(
      (m) => (m as BiliMessage).rawResponsesEnvelope !== undefined,
    ) as BiliMessage | undefined;
    let img = 0;
    const parts: ResponseContentPart[] = [];
    for (const message of run) {
      const bili = message as BiliMessage;
      // Image-ness is structural (parse-time flag), never text equality:
      // render/ref-tag injection rewrites the marker, and image parts have
      // no text slot to carry a tag.
      if (bili.imagePart && bili.rawResponseImagePart) {
        parts.push(bili.rawResponseImagePart);
      } else if (bili.imagePart && bili.rawResponsesItem) {
        // Legacy persisted split cores carrying parent rawResponsesItem.
        const part = imageParts[img++];
        if (!part)
          throw new Error(
            "coreToResponses: image core without a source part — refusing to drop content (#7824)",
          );
        parts.push(part);
      } else if (bili.imagePart) {
        const inlineImg = firstInlineImage(message);
        if (inlineImg) {
          // Cross-lane image: rebuild the input_image part from any lane's
          // inline media sidecar (never the "[image]" text).
          parts.push({
            type: "input_image",
            image_url: `data:${inlineImg.mediaType};base64,${inlineImg.base64}`,
          });
        } else {
          throw new Error(
            "coreToResponses: image core without a source part — refusing to drop content (#7824)",
          );
        }
      } else if (bili.text) {
        parts.push({ type: "input_text", text: bili.text });
      }
    }
    out.push({
      ...(envelope?.rawResponsesEnvelope ?? {}),
      type: "message",
      role: "user",
      content: parts.length > 0 ? parts : "",
    });
  };
  let userRun: CoreMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      userRun.push(message);
      continue;
    }
    flushUserRun(userRun);
    userRun = [];
    const biliMessage = message as BiliMessage;
    const raw = biliMessage.rawResponsesItem as ResponseInputItem | undefined;
    if (message.role === "system") {
      // #4166: a client mid-history system/developer item re-emits its raw
      // item byte-exact (position + structured parts). Kernel text rewrites
      // (emergency truncation) re-lay plain-text content; structured items
      // are unfoldable-by-protection, so verbatim still. Cores WITHOUT a
      // sidecar are kernel-rendered summary carriers — keep the legacy
      // developer rebuild (their wire shape is golden-pinned).
      const rawMsg = raw as
        | { type?: string; role?: string; content?: unknown }
        | undefined;
      const isSysDevRaw =
        rawMsg != null &&
        (rawMsg.type === undefined || rawMsg.type === "message") &&
        (rawMsg.role === "system" || rawMsg.role === "developer");
      if (isSysDevRaw) {
        const text = message.text ?? "";
        if (
          text !== responsesTextOf(rawMsg.content) &&
          isPlainResponsesContent(rawMsg.content)
        ) {
          out.push({
            type: "message",
            role: rawMsg.role,
            content:
              typeof rawMsg.content === "string"
                ? text
                : [{ type: "input_text", text }],
          } as ResponseInputItem);
        } else {
          out.push(raw as ResponseInputItem);
        }
      } else {
        out.push({
          type: "message",
          role: "developer",
          content: message.text ?? "",
        });
      }
      } else if (message.role === "assistant") {
      if (message.contentType === "text") {
        out.push({
          type: "message",
          role: "assistant",
          content: message.text ?? "",
        });
      } else if (message.contentType === "tool-call") {
        if (raw?.type === "computer_call") {
          out.push(raw);
          continue;
        }
        const callId = message.toolCallId ?? `call_${message.id}`;
        if (raw?.type === "custom_tool_call") {
          out.push({
            ...raw,
            type: "custom_tool_call",
            call_id: callId,
            name: message.toolName ?? "unknown",
            input: message.text ?? "",
          } as ResponseInputItem);
        } else if (customToolCallIds.has(callId)) {
          out.push({
            type: "custom_tool_call",
            call_id: callId,
            name: message.toolName ?? "unknown",
            input: message.text ?? "",
            status: "completed",
          } as ResponseInputItem);
        } else {
          out.push({
            type: "function_call",
            call_id: callId,
            name: message.toolName ?? "unknown",
            arguments: message.text ?? "",
          });
        }
      } else if (message.contentType === "reasoning") {
        if (raw) out.push(raw);
        else if ((message.text ?? "").trim().length > 0) {
          // Cross-lane reasoning: no raw item to reuse and no signature the
          // Responses API would accept — degrade to a visible assistant text
          // message instead of dropping the content silently.
          out.push({
            type: "message",
            role: "assistant",
            content: message.text ?? "",
          });
        }
      }
    } else if (message.role === "tool") {
      // Render at this exact occurrence, before a copy severs raw object
      // identity. A call_id can be absent or re-used elsewhere in the log.
      const override = toolResults?.get(message) ?? rebuildToolOutput(message);
      if (override) {
        out.push(override);
        continue;
      }
      if (raw?.type === "computer_call_output") {
        out.push(raw);
        continue;
      }
      const callId = message.toolCallId;
      if (
        callId !== undefined &&
        (customToolCallIds.has(callId) || raw?.type === "custom_tool_call_output")
      ) {
        out.push({
          ...(raw?.type === "custom_tool_call_output" ? raw : {}),
          type: "custom_tool_call_output",
          call_id: callId,
          output: message.text ?? "",
        } as ResponseInputItem);
      } else {
        out.push({
          ...(raw?.type === "function_call_output" ? raw : {}),
          type: "function_call_output",
          ...(callId !== undefined ? { call_id: callId } : {}),
          output: message.text ?? "",
        });
      }
    }
  }
  flushUserRun(userRun);
  return out;
}

export function injectResponsesDeveloperMessage(
  input: string | ResponseInputItem[],
  content: string,
  role: "system" | "developer" = "developer",
  insertAfterDirectives?: number,
): ResponseInputItem[] {
  const items: ResponseInputItem[] =
    typeof input === "string"
      ? [{ type: "message", role: "user", content: input }]
      : [...input];
  let index = 0;
  if (insertAfterDirectives !== undefined) {
    let skipped = 0;
    while (
      index < items.length &&
      skipped < insertAfterDirectives &&
      isOpaqueItem(items[index]!)
    ) {
      index++;
      skipped++;
    }
  } else {
    while (index < items.length && isOpaqueItem(items[index]!)) index++;
  }
  items.splice(index, 0, { type: "message", role, content });
  return items;
}

const SAFE_IDENTITY_STRINGIFY_CHARS = 16 * 1024 * 1024;

function boundedSliceSample(s: string): string {
  if (s.length <= 256) return s;
  return `${s.length}:${s.slice(0, 128)}:${s.slice(s.length - 128)}`;
}

function fingerprintResponsesInputSafe(
  input: string | ResponseInputItem[] | undefined,
): string {
  if (input === undefined) return "[]";
  if (typeof input === "string") {
    return input.length <= SAFE_IDENTITY_STRINGIFY_CHARS
      ? JSON.stringify(input)
      : `oversize-str:${boundedSliceSample(input)}`;
  }
  if (!Array.isArray(input)) return "[]";
  let approxChars = 2;
  for (const item of input) {
    if (!item || typeof item !== "object") {
      approxChars += 16;
      continue;
    }
    const rec = item as Record<string, unknown>;
    approxChars += 64;
    for (const field of [
      rec.content,
      rec.output,
      rec.arguments,
      rec.input,
      rec.encrypted_content,
    ]) {
      if (typeof field === "string") {
        approxChars += field.length;
      } else if (Array.isArray(field)) {
        for (const p of field) {
          if (p && typeof p === "object") {
            const pr = p as Record<string, unknown>;
            if (typeof pr.text === "string") approxChars += pr.text.length;
            if (typeof pr.image_url === "string") approxChars += pr.image_url.length;
            if (typeof pr.file_data === "string") approxChars += pr.file_data.length;
          }
        }
      }
      if (approxChars > SAFE_IDENTITY_STRINGIFY_CHARS) break;
    }
    if (approxChars > SAFE_IDENTITY_STRINGIFY_CHARS) break;
  }
  if (approxChars <= SAFE_IDENTITY_STRINGIFY_CHARS) {
    return JSON.stringify(input);
  }
  const parts: string[] = [`oversize-arr:${input.length}`];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!item || typeof item !== "object") {
      parts.push(`${i}:non-obj`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const t = typeof rec.type === "string" ? rec.type : "";
    const id = typeof rec.id === "string" ? rec.id : "";
    const cid = typeof rec.call_id === "string" ? rec.call_id : "";
    const role = typeof rec.role === "string" ? rec.role : "";
    let sample = "";
    if (typeof rec.content === "string") sample = boundedSliceSample(rec.content);
    else if (Array.isArray(rec.content)) sample = `parts:${rec.content.length}`;
    else if (typeof rec.output === "string") sample = boundedSliceSample(rec.output);
    else if (typeof rec.arguments === "string") sample = boundedSliceSample(rec.arguments);
    else if (typeof rec.input === "string") sample = boundedSliceSample(rec.input);
    parts.push(`${i}:${t}:${role}:${id}:${cid}:${sample}`);
  }
  return parts.join("|");
}

export function conversationIdentityResponses(
  body: ResponsesRequestBody,
  headerValue?: string,
): ConversationIdentity {
  if (headerValue?.trim())
    return {
      value: headerValue.trim(),
      source: "header",
      clientProvided: true,
    };
  if (typeof body.session_id === "string" && body.session_id.trim()) {
    return {
      value: body.session_id.trim(),
      source: "body-session",
      clientProvided: true,
    };
  }
  const metadataSession = body.metadata?.session_id;
  if (typeof metadataSession === "string" && metadataSession.trim()) {
    return {
      value: metadataSession.trim(),
      source: "metadata-session",
      clientProvided: true,
    };
  }
  if (
    typeof body.previous_response_id === "string" &&
    body.previous_response_id.trim()
  ) {
    return {
      value: body.previous_response_id.trim(),
      source: "previous-response",
      clientProvided: false,
    };
  }
  return {
    value: hashId(fingerprintResponsesInputSafe(body.input)),
    source: "content-fingerprint",
    clientProvided: false,
  };
}

export function conversationSignalResponses(
  body: ResponsesRequestBody,
  headerValue?: string,
): string {
  return conversationIdentityResponses(body, headerValue).value;
}

// Codex subagents (guardian approval reviewer, etc.) reuse the main
// conversation's body.session_id, so identity alone collapses their requests
// onto the main session's compression state — a compressed subagent request
// loses the verbatim user authorization it must read back (#150). Subagent
// requests carry their own `instructions` (the agent's role prompt), so the
// FIRST instructions seen for an identity anchor the main namespace (it never
// changes for the conversation, even if the main prompt drifts), and any other
// instructions value maps to a separate `|sub:` namespace with its own empty
// compression state. Subagent requests are self-contained replays, so the
// fresh namespace is lossless.
export interface SubagentNamespaces {
  /** Resolve the compression-state namespace for a request: the identity
   *  itself for the anchored (main) instructions, `identity|sub:<fp>` for
   *  any other instructions value. First-seen instructions anchor. */
  namespaceFor(identityValue: string, instructions: unknown): string;
}

/** Host-owned subagent-namespace store.
 *
 * The anchor map is per-conversation mutable state, so it belongs to the
 * host — NOT to a library module global. Create one instance and keep it for
 * the process lifetime (or persist it alongside your session store if you
 * need namespaces to survive restarts: a fresh instance re-anchors on the
 * first request it sees, which after a restart may be a subagent request,
 * orphaning the main conversation's stored compression state). */
export function createSubagentNamespaces(maxEntries = 4096): SubagentNamespaces {
  const anchors = new Map<string, string>();
  return {
    namespaceFor(identityValue: string, instructions: unknown): string {
      if (typeof instructions !== "string" || instructions.trim().length === 0)
        return identityValue;
      const fp = hashId(instructions);
      const anchor = anchors.get(identityValue);
      if (anchor === undefined) {
        if (anchors.size >= maxEntries) {
          const oldest = anchors.keys().next().value;
          if (oldest !== undefined) anchors.delete(oldest);
        }
        anchors.set(identityValue, fp);
        return identityValue;
      }
      return anchor === fp ? identityValue : `${identityValue}|sub:${fp}`;
    },
  };
}

// Convenience singleton for single-process proxies that don't manage
// per-session state themselves. Hosts needing isolation between
// conversations, deterministic namespaces across restarts, or a bound on
// anchor memory should create their own instance via
// createSubagentNamespaces() and own its lifecycle.
const defaultNamespaces = createSubagentNamespaces();

export function subagentNamespace(
  identityValue: string,
  instructions: unknown,
): string {
  return defaultNamespaces.namespaceFor(identityValue, instructions);
}
