import assert from "node:assert/strict";
import test from "node:test";
import {
  createCore,
  createInitialState,
  defaultConfig,
  estimateMessageMediaMass,
  hasUnrecoverableMediaPayload,
  prune,
  syncBlocks,
  type CompressionBlock,
  type CompressionState,
  type CoreMessage,
} from "../src/index.js";
import { computeIntegrityWithdrawals } from "../src/turn-integrity.js";
import {
  extractResponsesPreservedPrefix,
  injectResponsesDeveloperMessage,
  responsesToCore,
  type ResponseInputItem,
} from "../src/wire/responses.js";

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: string }): CompressionBlock {
  return {
    runId: "r1",
    tier: 1,
    summary: `Full detailed summary for ${overrides.blockId}: `.padEnd(320, "x"),
    directMessageIds: ["u1", "a1"],
    effectiveMessageIds: ["u1", "a1"],
    directBlockIds: [],
    compressedTokens: 1000,
    createdAt: 1_700_000_000_000,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// P0-1: Presence-based summary carrier invariant (#336/#4311/#5866/#8153)
// ---------------------------------------------------------------------------

test("P0-1a: aged line-form compress call retired by #8153 stays sole wire carrier (prefix-stable) while zero-carrier block emits acp_summary", () => {
  const core = createCore();
  const s1Summary = "CRITICAL_B1_SUMMARY_CONTENT: yacht hull geometry, keel ballast 42t, deck layout locked.";
  const s2Summary = "CRITICAL_B2_SUMMARY_CONTENT: engine room layout and diesel generator specs.";
  const s3Summary = "CRITICAL_B3_SUMMARY_CONTENT: zero-carrier preflight block whose compress call is not on wire.";
  const b1 = makeBlock({
    blockId: "b1",
    summary: s1Summary,
    directMessageIds: ["u1", "a1"],
    effectiveMessageIds: ["u1", "a1"],
    compressCallId: "call_1",
    startRef: "m00001",
    endRef: "m00002",
  });
  const b2 = makeBlock({
    blockId: "b2",
    summary: s2Summary,
    directMessageIds: ["u2", "a2"],
    effectiveMessageIds: ["u2", "a2"],
    compressCallId: "call_2",
    startRef: "m00003",
    endRef: "m00004",
  });
  const b3 = makeBlock({
    blockId: "b3",
    summary: s3Summary,
    directMessageIds: ["u_pre", "a_pre"],
    effectiveMessageIds: ["u_pre", "a_pre"],
    startRef: "m00005",
    endRef: "m00006",
  });
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [b1, b2, b3],
    messageRefs: {
      byRaw: { u1: "m00001", a1: "m00002", u2: "m00003", a2: "m00004", u_pre: "m00005", a_pre: "m00006" },
      byRef: { m00001: "u1", m00002: "a1", m00003: "u2", m00004: "a2", m00005: "u_pre", m00006: "a_pre" },
    },
    nextBlockId: 4,
  };
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Start project" },
    { id: "u1", role: "user", contentType: "text", text: "Hull details" },
    { id: "a1", role: "assistant", contentType: "text", text: "Noted hull" },
    {
      id: "tc1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call_1",
      text: JSON.stringify({ content: `m00001-m00002 hull\n${s1Summary}` }),
    },
    {
      id: "tr1",
      role: "tool",
      contentType: "tool-result",
      toolName: "compress",
      toolCallId: "call_1",
      text: "[Compressed m00001–m00002 → 1 block(s), ~1000 tokens saved.]",
    },
    { id: "u2", role: "user", contentType: "text", text: "Engine details" },
    { id: "a2", role: "assistant", contentType: "text", text: "Noted engine" },
    {
      id: "tc2",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call_2",
      text: JSON.stringify({ content: `m00003-m00004 engine\n${s2Summary}` }),
    },
    {
      id: "tr2",
      role: "tool",
      contentType: "tool-result",
      toolName: "compress",
      toolCallId: "call_2",
      text: "[Compressed m00003–m00004 → 1 block(s), ~1000 tokens saved.]",
    },
    { id: "u_pre", role: "user", contentType: "text", text: "Preflight folded turn" },
    { id: "a_pre", role: "assistant", contentType: "text", text: "Preflight folded reply" },
    { id: "u3", role: "user", contentType: "text", text: "What is next?" },
  ];

  const turn = core.processTurn({
    messages,
    state,
    config: defaultConfig(),
    tokenCount: 5000,
    renderTags: "none",
  });

  // #8153: call_1 is retired to a recall pointer without inserting acp_summary_b1 at outbound[1],
  // while full canonical summary remains intact in state.blocks for decompress/search_context.
  const tc1Out = turn.messages.find((m) => m.id === "tc1");
  assert.ok(tc1Out?.text?.includes("[stale compress"), "call_1 retires to #8153 recall pointer");
  assert.equal(
    turn.messages.find((m) => m.id === "acp_summary_b1"),
    undefined,
    "retired visible carrier call_1 must NOT retroactively insert acp_summary_b1 at prefix",
  );
  assert.equal(
    turn.state.blocks.find((b) => b.blockId === "b1")?.summary,
    s1Summary,
    "canonical summary in state.blocks stays completely untruncated for recall",
  );
  const combined = turn.messages.map((m) => m.text ?? "").join("\n");
  assert.ok(combined.includes(s2Summary), "newest call_2 keeps full summary visible");
  // #4311 zero-carrier fail-safe: b3 has no visible compress call, so acp_summary_b3 MUST ride!
  const anchorB3 = turn.messages.find((m) => m.id === "acp_summary_b3");
  assert.ok(anchorB3?.text?.includes(s3Summary), "zero-carrier block b3 emits full acp_summary_b3");
});

test("P0-1b: array-form compress call compacted to 200-char stub avoids duplicate acp_summary while canonical state retains tail, and emits acp_summary if call is absent", () => {
  const core = createCore();
  const tailMarker = "TAIL_FACT_BEYOND_200_CHARS_Z99";
  const longSummary = `${"A".repeat(240)} ${tailMarker}`;
  const b1 = makeBlock({
    blockId: "b1",
    summary: longSummary,
    directMessageIds: ["u1", "a1"],
    effectiveMessageIds: ["u1", "a1"],
    compressCallId: "call_arr_1",
    startRef: "m00001",
    endRef: "m00002",
  });
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [b1],
    messageRefs: {
      byRaw: { u1: "m00001", a1: "m00002" },
      byRef: { m00001: "u1", m00002: "a1" },
    },
    nextBlockId: 2,
  };
  const withCarrier: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Start" },
    { id: "u1", role: "user", contentType: "text", text: "Details" },
    { id: "a1", role: "assistant", contentType: "text", text: "Reply" },
    {
      id: "tc1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call_arr_1",
      text: JSON.stringify({
        content: [{ startId: "m00001", endId: "m00002", summary: longSummary }],
      }),
    },
    {
      id: "tr1",
      role: "tool",
      contentType: "tool-result",
      toolName: "compress",
      toolCallId: "call_arr_1",
      text: "[Compressed m00001–m00002 → 1 block(s)]",
    },
    { id: "u2", role: "user", contentType: "text", text: "Continue" },
  ];

  const turnWithCarrier = core.processTurn({
    messages: withCarrier,
    state,
    config: defaultConfig(),
    tokenCount: 5000,
    renderTags: "none",
  });
  assert.equal(
    turnWithCarrier.messages.find((m) => m.id === "acp_summary_b1"),
    undefined,
    "visible 200-char stub carrier suppresses duplicate acp_summary_b1 (#336/#5866)",
  );
  assert.ok(
    turnWithCarrier.state.blocks[0]?.summary.includes(tailMarker),
    "canonical state.blocks retains full >200-char summary tail",
  );

  // Proxy/zero-carrier history (no tc1/tr1): acp_summary_b1 MUST carry the full summary tail!
  const turnZeroCarrier = core.processTurn({
    messages: [
      { id: "u0", role: "user", contentType: "text", text: "Start" },
      { id: "u1", role: "user", contentType: "text", text: "Details" },
      { id: "a1", role: "assistant", contentType: "text", text: "Reply" },
      { id: "u2", role: "user", contentType: "text", text: "Continue" },
    ],
    state: { ...state, blocks: [{ ...b1, compressCallId: undefined }] },
    config: defaultConfig(),
    tokenCount: 5000,
    renderTags: "none",
  });
  const anchor = turnZeroCarrier.messages.find((m) => m.id === "acp_summary_b1");
  assert.ok(anchor?.text?.includes(tailMarker), "zero-carrier turn emits full acp_summary_b1 including tail past 200 chars");
});

test("P0-1d: repeated toolCallId across turns (#3046) never places acp_summary between later turn's tool-call and tool-result", () => {
  const b1 = makeBlock({
    blockId: "b1",
    directMessageIds: ["c_old", "r_old"],
    effectiveMessageIds: ["c_old", "r_old"],
  });
  const state: CompressionState = { ...createInitialState(), blocks: [b1], nextBlockId: 2 };
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Turn 1" },
    { id: "c_old", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_0", text: "{}" },
    { id: "r_old", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call_0", text: "old out" },
    // Later turn reuses toolCallId "call_0", with first pair covered and second pair live right at anchor boundary
    { id: "c_new", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_0", text: "{}" },
    { id: "r_new", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call_0", text: "new out" },
    { id: "u1", role: "user", contentType: "text", text: "Turn 2" },
  ];
  // Also test when anchor lands INSIDE a repeated toolCallId pair (e.g. b2 covers a message between c_new and r_new)
  const b2 = makeBlock({
    blockId: "b2",
    directMessageIds: ["mid_folded"],
    effectiveMessageIds: ["mid_folded"],
  });
  const messagesMid: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Turn 1" },
    { id: "c_old", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_0", text: "{}" },
    { id: "r_old", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call_0", text: "old out" },
    { id: "c_new", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_0", text: "{}" },
    { id: "mid_folded", role: "assistant", contentType: "text", text: "folded commentary" },
    { id: "r_new", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call_0", text: "new out" },
  ];
  const pruned = prune(messagesMid, { ...state, blocks: [b1, b2], nextBlockId: 3 });
  const idxCall = pruned.findIndex((m) => m.id === "c_new");
  const idxRes = pruned.findIndex((m) => m.id === "r_new");
  const idxAnchor2 = pruned.findIndex((m) => m.id === "acp_summary_b2");
  assert.ok(idxCall >= 0 && idxRes >= 0 && idxAnchor2 >= 0);
  assert.ok(
    !(idxAnchor2 > idxCall && idxAnchor2 <= idxRes),
    `acp_summary_b2 split repeated toolCallId pair! order=${JSON.stringify(pruned.map((m) => m.id))}`,
  );
  // Sanity check first list too
  const pruned1 = prune(messages, state);
  const cIdx1 = pruned1.findIndex((m) => m.id === "c_new");
  const rIdx1 = pruned1.findIndex((m) => m.id === "r_new");
  assert.equal(rIdx1, cIdx1 + 1, "live tool-call and tool-result stay adjacent");
});

test("P0-1e: recommend never bridges a single range across a BLOCKED unrecoverable-media message", () => {
  const core = createCore();
  const longText = "Compressible prose segment with detailed technical specifications. ".repeat(60);
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Pin opening" },
    { id: "u1", role: "user", contentType: "text", text: longText },
    { id: "a1", role: "assistant", contentType: "text", text: longText },
    {
      id: "u_ephem",
      role: "user",
      contentType: "text",
      text: "[image]",
      rawResponsesItem: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: "https://bucket.s3.amazonaws.com/s.png?X-Amz-Signature=abc&X-Amz-Expires=60",
          },
        ],
      },
    } as CoreMessage,
    { id: "u2", role: "user", contentType: "text", text: longText },
    { id: "a2", role: "assistant", contentType: "text", text: longText },
    { id: "u3", role: "user", contentType: "text", text: "Recent tail 1" },
    { id: "a3", role: "assistant", contentType: "text", text: "Recent tail 2" },
    { id: "u4", role: "user", contentType: "text", text: "Recent tail 3" },
    { id: "a4", role: "assistant", contentType: "text", text: "Recent tail 4" },
  ];

  // Simulate u_ephem having been tagged BLOCKED in messageRefs
  const baseCfg = defaultConfig(10_000);
  const cfg = {
    ...baseCfg,
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
    compress: { ...baseCfg.compress, minCompressRange: 200 },
    nudge: { ...baseCfg.nudge, growthRatio: 0, minPressureBenefitTokens: 0 },
  };
  const t1 = core.processTurn({
    messages,
    state: {
      ...createInitialState(),
      messageRefs: {
        byRaw: { u_ephem: "BLOCKED" },
        byRef: {},
      },
    },
    config: cfg,
    tokenCount: 9500,
    renderTags: "none",
  });

  const refU1 = t1.state.messageRefs.byRaw["u1"];
  const refA1 = t1.state.messageRefs.byRaw["a1"];
  const refU2 = t1.state.messageRefs.byRaw["u2"];
  assert.ok(refU1 && refA1 && refU2);
  const ranges = t1.nudge?.compressibleRanges ?? [];
  assert.ok(ranges.length >= 2, `expected separate ranges around BLOCKED unrecoverable media, got ${JSON.stringify(ranges)}`);
  for (const r of ranges) {
    assert.ok(
      !(r.startRef <= refA1 && r.endRef >= refU2),
      `range ${r.startRef}..${r.endRef} bridged across BLOCKED unrecoverable media between ${refA1} and ${refU2}!`,
    );
  }
});

test("P0-1f: extractResponsesPreservedPrefix enforces strict head allowlist and injectResponsesDeveloperMessage skips mcp_list_tools", () => {
  const input: ResponseInputItem[] = [
    { type: "additional_tools", tools: [{ name: "exec" }] } as ResponseInputItem,
    { type: "mcp_list_tools", server_label: "blender", tools: [] } as ResponseInputItem,
    { type: "mcp_list_tools", server_label: "godot", tools: [] } as ResponseInputItem,
    { type: "message", role: "developer", content: "System instructions" },
    { type: "message", role: "user", content: "Hello" },
    { type: "compaction", encrypted_content: "OLD_COMPACT" } as ResponseInputItem,
    { type: "unknown_mid_turn_blob", payload: "DO_NOT_HOIST" } as unknown as ResponseInputItem,
    { type: "mcp_list_tools", server_label: "blender", tools: [{ name: "render" }] } as ResponseInputItem,
    { type: "compaction", encrypted_content: "LATEST_COMPACT" } as ResponseInputItem,
    { type: "message", role: "developer", content: "Mid-turn permissions update" },
  ];

  const preserved = extractResponsesPreservedPrefix(input);
  assert.deepEqual(
    preserved.map((i) => `${i.type}:${(i as { server_label?: string; encrypted_content?: string; content?: string }).server_label ?? (i as { encrypted_content?: string }).encrypted_content ?? (i as { content?: string }).content ?? ""}`),
    [
      "additional_tools:",
      "mcp_list_tools:blender",
      "mcp_list_tools:godot",
      "message:System instructions",
      "compaction:LATEST_COMPACT",
    ],
    "only allowlisted head directives (deduped per server_label), leading sys/dev, and latest non-bili compaction survive",
  );
  // Latest blender tools replaced the earlier blender slot in-place
  assert.equal(
    ((preserved[1] as unknown as { tools?: unknown[] }).tools ?? []).length,
    1,
    "later mcp_list_tools for same server_label updates slot in-place",
  );

  const proj = responsesToCore({ input });
  assert.equal(proj.headInsertAfterDirectives, 3, "3 leading tool-definition directives precede first hoisted developer msg");
  const injected = injectResponsesDeveloperMessage([...preserved], "Injected developer prompt", "developer", proj.headInsertAfterDirectives);
  assert.equal(injected[0]?.type, "additional_tools");
  assert.equal(injected[1]?.type, "mcp_list_tools");
  assert.equal(injected[2]?.type, "mcp_list_tools");
  assert.equal((injected[3] as { role?: string })?.role, "developer");
});

// ---------------------------------------------------------------------------
// P0-2: syncBlocks per-block freshness & MCP dialect isCompressTool
// ---------------------------------------------------------------------------

test("P0-2a: previously deactivated block is NOT resurrected by an unrelated visible compress call", () => {
  const bDead = makeBlock({
    blockId: "b1",
    active: false,
    directMessageIds: ["gone1"],
    effectiveMessageIds: ["gone1"],
    compressCallId: "old_call",
  });
  const bLive = makeBlock({
    blockId: "b2",
    active: true,
    directMessageIds: ["u2"],
    effectiveMessageIds: ["u2"],
    compressCallId: "live_call",
  });
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [bDead, bLive],
    nextBlockId: 3,
  };
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Keep" },
    {
      id: "tc2",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "live_call",
      text: "{}",
    },
    { id: "u3", role: "user", contentType: "text", text: "Next" },
  ];

  const synced = syncBlocks(messages, state);
  const deadAfter = synced.state.blocks.find((b) => b.blockId === "b1")!;
  const liveAfter = synced.state.blocks.find((b) => b.blockId === "b2")!;
  assert.equal(deadAfter.active, false, "previously deactivated block must NOT resurrect");
  assert.equal(liveAfter.active, true, "block with its own visible compressCallId stays active");
});

test("P0-2b: host truncation deactivates truncated block even when an unrelated compress call is visible, and honors isCompressTool", () => {
  const bTruncated = makeBlock({
    blockId: "b1",
    active: true,
    directMessageIds: ["trunc1", "trunc2"],
    effectiveMessageIds: ["trunc1", "trunc2"],
    compressCallId: "gone_call",
  });
  const bMcpFresh = makeBlock({
    blockId: "b2",
    active: true,
    directMessageIds: ["pruned1"],
    effectiveMessageIds: ["pruned1"],
    compressCallId: "mcp_call_2",
  });
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [bTruncated, bMcpFresh],
    nextBlockId: 3,
  };
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "Root" },
    {
      id: "tc2",
      role: "assistant",
      contentType: "tool-call",
      toolName: "mcp__bili__compress",
      toolCallId: "mcp_call_2",
      text: "{}",
    },
    { id: "u3", role: "user", contentType: "text", text: "Now" },
  ];

  const synced = syncBlocks(messages, state, {
    isCompressTool: (name) => name === "compress" || name === "mcp__bili__compress",
  });
  assert.equal(
    synced.state.blocks.find((b) => b.blockId === "b1")!.active,
    false,
    "truncated block whose own messages and compressCallId are gone must deactivate",
  );
  assert.equal(
    synced.state.blocks.find((b) => b.blockId === "b2")!.active,
    true,
    "MCP compress call matching isCompressTool keeps its own fresh block active",
  );
});

// ---------------------------------------------------------------------------
// P0-5 & P1-7: Responses non-reasoning items & INV2 invisibleIds / multi-part
// ---------------------------------------------------------------------------

test("P0-5: responsesToCore pairs computer_call/output and prune never deletes web_search_call/mcp_call/computer_call", () => {
  const projection = responsesToCore({
    model: "gpt-5",
    input: [
      { type: "message", role: "user", content: "Old turn" },
      { type: "message", role: "assistant", content: "Old answer" },
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "yacht" } } as never,
      { type: "computer_call", id: "cc_1", call_id: "call_comp_1", action: { type: "screenshot" } } as never,
      { type: "computer_call_output", id: "cco_1", call_id: "call_comp_1", output: { type: "computer_screenshot", image_url: "https://example.com/a.png" } } as never,
      { type: "mcp_call", id: "mcp_1", name: "docs", arguments: "{}" } as never,
      { type: "message", role: "user", content: "Follow up" },
    ],
  });

  const compCall = projection.msgs.find((m) => (m as { rawResponsesItem?: { type?: string } }).rawResponsesItem?.type === "computer_call");
  const compOut = projection.msgs.find((m) => (m as { rawResponsesItem?: { type?: string } }).rawResponsesItem?.type === "computer_call_output");
  assert.equal(compCall?.contentType, "tool-call", "computer_call must map to tool-call");
  assert.equal(compCall?.toolCallId, "call_comp_1");
  assert.equal(compOut?.contentType, "tool-result", "computer_call_output must map to tool-result");
  assert.equal(compOut?.toolCallId, "call_comp_1");

  const b1 = makeBlock({
    blockId: "b1",
    directMessageIds: [projection.msgs[0]!.id, projection.msgs[1]!.id],
    effectiveMessageIds: [projection.msgs[0]!.id, projection.msgs[1]!.id],
  });
  const state: CompressionState = { ...createInitialState(), blocks: [b1], nextBlockId: 2 };
  const pruned = prune(projection.msgs, state);
  const survivingTypes = pruned.map((m) => (m as { rawResponsesItem?: { type?: string } }).rawResponsesItem?.type);
  assert.ok(survivingTypes.includes("web_search_call"), "web_search_call must not be stripped as orphan reasoning");
  assert.ok(survivingTypes.includes("computer_call"), "computer_call must not be stripped");
  assert.ok(survivingTypes.includes("computer_call_output"), "computer_call_output must not be stripped");
  assert.ok(survivingTypes.includes("mcp_call"), "mcp_call must not be stripped as orphan reasoning");
});

test("P1-7: INV2 respects invisibleIds and multi-part tool-results sharing one toolCallId", () => {
  const messages: CoreMessage[] = [
    { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "tc1", text: "{}" },
    { id: "r1a", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "tc1", text: "part1" },
    { id: "r1b", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "tc1", text: "part2" },
  ];

  // When c1 is already covered (invisibleIds), folding stranded visible r1a+r1b must NOT withdraw them
  const stranded = computeIntegrityWithdrawals(
    messages,
    new Set(["r1a", "r1b"]),
    undefined,
    new Set(["c1"]),
  );
  assert.equal(stranded.withdrawn.size, 0, "INV2 must allow folding stranded visible tool-result when its call is already invisible");

  // When all 3 are visible, folding only c1 + r1a (leaving r1b visible!) MUST withdraw the split multi-part pair
  const multiSplit = computeIntegrityWithdrawals(messages, new Set(["c1", "r1a"]));
  assert.ok(
    multiSplit.withdrawn.has("r1b") && multiSplit.withdrawn.has("c1"),
    "INV2 must protect 2nd tool-result sharing the same toolCallId",
  );
});

// ---------------------------------------------------------------------------
// P0-6: hasUnrecoverableMediaPayload checks every item, no early sibling bypass
// ---------------------------------------------------------------------------

test("P0-6: multi-part message with ephemeral signed URL + durable URL is protected as unrecoverable", () => {
  const msg = {
    id: "u_mix",
    role: "user" as const,
    contentType: "text" as const,
    text: "[image]",
    rawResponsesItem: {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_image",
          image_url: "https://bucket.s3.amazonaws.com/img.png?X-Amz-Signature=deadbeef&X-Amz-Expires=300",
        },
        {
          type: "input_image",
          image_url: "https://cdn.example.com/durable.png",
        },
      ],
    },
  };
  assert.equal(
    hasUnrecoverableMediaPayload(msg),
    true,
    "ephemeral signed URL must protect the message even when a durable URL sibling is present",
  );
});

// ---------------------------------------------------------------------------
// P0-7: OpenAI high-detail Vision tile formula in kernel/src/media.ts
// ---------------------------------------------------------------------------

function makeFakePngBase64(w: number, h: number): string {
  const buf = Buffer.alloc(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf.toString("base64");
}

test("P0-7: kernel vision tile model scales down >2048 then shortSide >768 (never upscales <768)", () => {
  const msgFor = (w: number, h: number) => ({
    id: `img_${w}x${h}`,
    role: "user" as const,
    contentType: "text" as const,
    text: "[image]",
    rawResponsesItem: {
      type: "message",
      role: "user",
      content: [{ type: "input_image", image_url: `data:image/png;base64,${makeFakePngBase64(w, h)}` }],
    },
  });

  assert.equal(estimateMessageMediaMass(msgFor(100, 100)).tokens, 255, "100x100 -> 1 tile = 255");
  assert.equal(estimateMessageMediaMass(msgFor(1024, 1024)).tokens, 765, "1024x1024 -> 768x768 -> 4 tiles = 765");
  assert.equal(estimateMessageMediaMass(msgFor(1920, 1080)).tokens, 1105, "1920x1080 -> 1365x768 -> 6 tiles = 1105");
  assert.equal(estimateMessageMediaMass(msgFor(2048, 2048)).tokens, 765, "2048x2048 -> 768x768 -> 4 tiles = 765");
  assert.equal(estimateMessageMediaMass(msgFor(2048, 4096)).tokens, 1105, "2048x4096 -> 768x1536 -> 6 tiles = 1105");
});

// ---------------------------------------------------------------------------
// P1-1 & P1-6: cloneState preserves latches; thinkingTokens never mutates tags;
// timestamp hwm gates carried ts consistently across turns
// ---------------------------------------------------------------------------

test("P1-1: rejected applyCompression preserves all four cache-stability latches", () => {
  const core = createCore();
  const state: CompressionState = {
    ...createInitialState(),
    emergencyTruncateLatch: [{ ref: "m00001", text: "clipped" }],
    renderDeferredRefs: ["m00002"],
    viewLatches: { m00003: { text: "latched", kind: "ccr" } },
    viewLatchConfigDigest: "digest-abc",
  };
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "Hello" },
  ];
  const res = core.applyCompression({
    messages,
    state,
    config: defaultConfig(),
    ranges: [{ startRef: "m99999", endRef: "m99999", summary: "bad" }],
  });
  assert.equal(res.result.blocksCreated, 0);
  assert.deepEqual(res.state.emergencyTruncateLatch, state.emergencyTruncateLatch);
  assert.deepEqual(res.state.renderDeferredRefs, state.renderDeferredRefs);
  assert.deepEqual(res.state.viewLatches, state.viewLatches);
  assert.equal(res.state.viewLatchConfigDigest, state.viewLatchConfigDigest);
});

test("P1-6a: rendered <acp tokens> tag is byte-stable when volatile projected thinkingTokens changes", () => {
  const core = createCore();
  const baseMsg: CoreMessage = {
    id: "a_think",
    role: "assistant",
    contentType: "text",
    text: "Final answer text.",
    thinkingTokens: 500,
  };
  const u1: CoreMessage = { id: "u1", role: "user", contentType: "text", text: "Hi" };
  const t1 = core.processTurn({
    messages: [u1, baseMsg],
    state: createInitialState(),
    config: defaultConfig(),
    tokenCount: 2000,
    renderTags: "all",
  });
  const t2 = core.processTurn({
    messages: [u1, { ...baseMsg, thinkingTokens: 4500 }],
    state: t1.state,
    config: defaultConfig(),
    tokenCount: 6000,
    renderTags: "all",
  });
  assert.equal(
    t2.messages[1]!.text,
    t1.messages[1]!.text,
    "projected thinkingTokens change must not mutate historical <acp tokens> tag",
  );
});

test("P1-6b: hydrated ts on ref <= timestampsHighWaterRefSeq must not flap between turn T and turn T+1", () => {
  const core = createCore({ timestamps: true });
  const initialState: CompressionState = {
    ...createInitialState(),
    messageRefs: {
      byRaw: { u1: "m00001", a1: "m00002" },
      byRef: { m00001: "u1", m00002: "a1" },
    },
    timestampsHighWaterRefSeq: 5,
  };
  const t1 = core.processTurn({
    messages: [
      { id: "u1", role: "user", contentType: "text", text: "Old message", ts: 1_700_000_000_000 },
      { id: "u2", role: "user", contentType: "text", text: "New message" },
    ],
    state: initialState,
    config: defaultConfig(),
    tokenCount: 1000,
    renderTags: "all",
  });
  const t2 = core.processTurn({
    messages: [
      { id: "u1", role: "user", contentType: "text", text: "Old message" },
      { id: "u2", role: "user", contentType: "text", text: "New message" },
    ],
    state: t1.state,
    config: defaultConfig(),
    tokenCount: 1000,
    renderTags: "all",
  });
  assert.equal(
    t1.messages[0]!.text,
    t2.messages[0]!.text,
    "old ref <= hwm must render identically on turn T (hydrated ts) and turn T+1 (wire replay without ts)",
  );
});
