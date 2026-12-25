import { COMPRESS_TOOL_NAME } from "./compress-tools.js";
import { parseCompressArgs } from "./parse-compress-input.js";
import { baseIdOf, summaryMessageId } from "./prune.js";
import type { CompressionState, CoreMessage } from "./types.js";

/** #4316 layer 3: true when any visible message's ledgerSeq stamp falls
 * inside the block's exact interval claim. Unbounded blocks and unstamped
 * views answer false — the id path decides those. The -1/-1 "no claim"
 * sentinel (PR #4725 N1) also answers false: it is absence of evidence, not
 * a positional claim (a [0,0] row IS a real claim over seq 0). */
function blockSeqPresent(
  block: { startSeq?: number; endSeq?: number },
  messages: CoreMessage[],
): boolean {
  if (
    typeof block.startSeq !== "number" ||
    typeof block.endSeq !== "number" ||
    block.startSeq < 0 ||
    block.endSeq < block.startSeq
  ) {
    return false;
  }
  for (const message of messages) {
    const seq = message.ledgerSeq;
    if (
      typeof seq === "number" &&
      Number.isInteger(seq) &&
      seq >= block.startSeq &&
      seq <= block.endSeq
    ) {
      return true;
    }
  }
  return false;
}

export interface SyncBlocksOptions {
  isCompressTool?: (toolName: string) => boolean;
}

function collectVisibleCompressEvidence(
  messages: CoreMessage[],
  isCompressTool: (toolName: string) => boolean,
): { callIds: Set<string>; rangeKeys: Set<string> } {
  const callIds = new Set<string>();
  const rangeKeys = new Set<string>();
  for (const message of messages) {
    if (
      message.contentType !== "tool-call" ||
      typeof message.toolCallId !== "string" ||
      message.toolCallId.length === 0 ||
      typeof message.toolName !== "string" ||
      !isCompressTool(message.toolName)
    ) {
      continue;
    }
    callIds.add(message.toolCallId);
    const raw = message.text ?? "";
    if (!raw) continue;
    const start = raw.indexOf("{");
    if (start >= 0) {
      try {
        const parsed = JSON.parse(raw.slice(start)) as {
          startId?: unknown;
          endId?: unknown;
          content?: unknown;
        };
        const entries = Array.isArray(parsed?.content)
          ? parsed.content
          : [parsed];
        for (const e of entries) {
          if (!e || typeof e !== "object") continue;
          const obj = e as Record<string, unknown>;
          const s =
            typeof obj.startId === "string"
              ? obj.startId
              : typeof obj.messageId === "string"
                ? obj.messageId
                : "";
          const end =
            typeof obj.endId === "string"
              ? obj.endId
              : typeof obj.messageId === "string"
                ? obj.messageId
                : "";
          if (s && end) rangeKeys.add(`${s}::${end}`);
        }
      } catch {
        // Ignore unparseable JSON; try canonical line-form below.
      }
      try {
        for (const r of parseCompressArgs(raw.slice(start)).ranges) {
          rangeKeys.add(`${r.startRef}::${r.endRef}`);
        }
      } catch {
        // Ignore non-compress syntax.
      }
    }
  }
  return { callIds, rangeKeys };
}

export interface SyncResult {
  state: CompressionState;
  deactivated: string[];
}

export function syncBlocks(
  messages: CoreMessage[],
  state: CompressionState,
  options?: SyncBlocksOptions,
): SyncResult {
  const isCompressTool =
    options?.isCompressTool ?? ((name: string) => name === COMPRESS_TOOL_NAME);
  const presentIds = new Set(messages.map((message) => message.id));
  const presentBases = new Set<string>();
  // Subid coverage only applies to messages that actually carry a string id.
  // Id-less host-shaped entries were silently digested by every release
  // before 0.0.90 (presentIds merely held undefined and no has() ever
  // matched); baseIdOf would throw on them and hard-crash processTurn (#421).
  for (const message of messages) {
    if (typeof message.id === "string") presentBases.add(baseIdOf(message.id));
  }
  const deactivated: string[] = [];
  const compressEvidence = collectVisibleCompressEvidence(
    messages,
    isCompressTool,
  );
  // Shallow-clone ONLY the fields syncBlocks mutates (blocks and, when stale,
  // tokenSnapshot) — messageRefs (potentially 30K+ entries), nudge, stats,
  // absorbed, rules, viewLatches, and tsStamps are untouched by syncBlocks.
  const nextBlocks = state.blocks.map((block) => ({
    ...block,
    directMessageIds: [...block.directMessageIds],
    effectiveMessageIds: [...block.effectiveMessageIds],
    directBlockIds: [...block.directBlockIds],
  }));

  // Refs are additive (assignRefs never removes them from messageRefs), so
  // prune the snapshot by currently-present message refs — otherwise it grows
  // unboundedly as messages are compressed/deleted across a long session.
  const byRaw = state.messageRefs.byRaw;
  const liveRefs = new Set<string>();
  for (const m of messages) {
    const r = byRaw[m.id];
    if (typeof r === "string") liveRefs.add(r);
  }
  const prevSnapshot = state.tokenSnapshot ?? {};
  let nextSnapshot: Record<string, number>;
  const snapKeys = Object.keys(prevSnapshot);
  let hasStaleSnapshotKey = false;
  for (const ref of snapKeys) {
    if (!liveRefs.has(ref)) {
      hasStaleSnapshotKey = true;
      break;
    }
  }
  if (hasStaleSnapshotKey) {
    const pruned: Record<string, number> = {};
    for (const ref of snapKeys) {
      if (liveRefs.has(ref)) pruned[ref] = prevSnapshot[ref]!;
    }
    nextSnapshot = pruned;
  } else {
    nextSnapshot = { ...prevSnapshot };
  }
  const result: CompressionState = {
    ...state,
    blocks: nextBlocks,
    tokenSnapshot: nextSnapshot,
  };

  const consumedBlockIds = new Set<string>();
  for (const block of result.blocks) {
    for (const consumedId of block.directBlockIds) {
      consumedBlockIds.add(consumedId);
    }
  }

  for (const block of result.blocks) {
    if (consumedBlockIds.has(block.blockId)) {
      block.active = false;
      continue;
    }
    // Host-set `expanded` = the user explicitly decompressed this block, so its
    // deactivated state is intentional. Re-activating it here would re-fold the
    // already-restored messages next turn (double cost + lost originals). Keep
    // it inactive; a fresh compress of the same range creates a NEW block.
    if (block.expanded) {
      block.active = false;
      continue;
    }
    // #5765 retire: the summary is intentionally absent from the view AND the
    // folded messages are pruned — no presence signal survives by design, so
    // the stillPresent check below would deactivate the block every turn once
    // the stale rendered copy leaves the client's history. Deactivation would
    // let orphan GC reap the stored content and break decompress. Keep it
    // active: the retired flag is the only switch, acp_restore clears it.
    if (block.retired) {
      block.active = true;
      continue;
    }
    const wasActive = block.active;
    // A block whose raw messages were replaced by its rendered summary
    // (pruned view) is still present — the summary IS the block's visible
    // representation. Without this, hosts passing pruned views would lose
    // block activity every turn.
    // #4316 layer 3: a block with an exact ledger interval is also still
    // present when ANY visible message carries a ledgerSeq stamp inside the
    // interval — the host restored/re-stamped the originals (fresh ids, same
    // positions), and the positional claim survives the id churn that the
    // id-membership check above just missed.
    const stillPresent =
      block.effectiveMessageIds.some((id) => presentBases.has(baseIdOf(id))) ||
      presentIds.has(summaryMessageId(block.blockId)) ||
      blockSeqPresent(block, messages);

    if (stillPresent) {
      block.active = true;
      continue;
    }

    // Per-block freshness: an active block whose own compress exchange is
    // visible in this view stays active while the host holds that exchange
    // (the server may strip its acp_summary anchor while the call rides).
    // Legacy metadata-less blocks (neither compressCallId nor startRef/endRef)
    // fall back to any visible compress call; blocks with recorded identity
    // must match their own exchange so unrelated compress calls never shield
    // a truncated block. Never resurrect a previously deactivated block.
    const hasBlockIdentity =
      typeof block.compressCallId === "string" ||
      (block.startRef !== undefined && block.endRef !== undefined);
    const ownCallVisible = hasBlockIdentity
      ? (typeof block.compressCallId === "string" &&
          compressEvidence.callIds.has(block.compressCallId)) ||
        (block.startRef !== undefined &&
          block.endRef !== undefined &&
          compressEvidence.rangeKeys.has(`${block.startRef}::${block.endRef}`))
      : compressEvidence.callIds.size > 0;

    if (wasActive && ownCallVisible) {
      block.active = true;
      continue;
    }

    block.active = false;
    if (wasActive) {
      deactivated.push(block.blockId);
    }
  }

  return { state: result, deactivated };
}
