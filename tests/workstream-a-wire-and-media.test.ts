import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { createInitialState, type CompressionState, type CoreMessage } from "acp-kernel";
import { stripKernelSummaries } from "../src/server.ts";
import { findVisibleStubResubmissions } from "../src/stream.ts";
import { pixelTileEstimate } from "../src/image-tokens.ts";
import {
  coreToResponsesWithToolImages,
  patchResponsesInputWithToolImages,
  responsesToCoreWithToolImages,
} from "../src/responses-tool-output.ts";

test("P0-1c: stripKernelSummaries enforces presence-based carrier stripping (full, 200-char stub, #8153 pointer, MCP) and preserves zero-carrier anchors", () => {
  const fullSummary = `${"Summary facts ".repeat(25)}UNIQUE_TAIL_TOKEN`;
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      {
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: fullSummary,
        directMessageIds: ["u1"],
        effectiveMessageIds: ["u1"],
        directBlockIds: [],
        compressedTokens: 1000,
        createdAt: 1,
        survivedCount: 0,
        generation: "young",
        active: true,
        compressCallId: "plugin_123",
        startRef: "m00001",
        endRef: "m00002",
      },
      {
        blockId: "b2",
        runId: "r2",
        tier: 1,
        summary: fullSummary,
        directMessageIds: ["u2"],
        effectiveMessageIds: ["u2"],
        directBlockIds: [],
        compressedTokens: 1000,
        createdAt: 2,
        survivedCount: 0,
        generation: "young",
        active: true,
        compressCallId: "plugin_old_2",
        startRef: "m00003",
        endRef: "m00004",
      },
      {
        blockId: "b3",
        runId: "r3",
        tier: 1,
        summary: fullSummary,
        directMessageIds: ["u3"],
        effectiveMessageIds: ["u3"],
        directBlockIds: [],
        compressedTokens: 1000,
        createdAt: 3,
        survivedCount: 0,
        generation: "young",
        active: true,
        startRef: "m00005",
        endRef: "m00006",
      },
    ],
  };

  const messages: CoreMessage[] = [
    { id: "acp_summary_b1", role: "system", contentType: "text", text: fullSummary },
    {
      id: "tc1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "host_call_1",
      // Compacted array-form call (200-char stub ending with …) + <acp> tag prefix
      text: `<acp>m00010</acp>\n${JSON.stringify({
        content: [{ startId: "m00001", endId: "m00002", summary: `${"x".repeat(199)}…` }],
      })}`,
    },
    { id: "acp_summary_b2", role: "system", contentType: "text", text: fullSummary },
    {
      id: "tc2",
      role: "assistant",
      contentType: "tool-call",
      toolName: "mcp__bili__compress",
      toolCallId: "host_rekeyed_2",
      // Retired line-form stub (#8153) matched by block id even when host rekeyed toolCallId
      text: JSON.stringify({
        content: "[stale compress — summary archived in block(s) b2; use search_context/decompress to recall]",
      }),
    },
    { id: "acp_summary_b3", role: "system", contentType: "text", text: fullSummary },
  ];

  const out = stripKernelSummaries(messages, state);
  const outIds = out.map((m) => m.id);
  assert.ok(!outIds.includes("acp_summary_b1"), "visible 200-char stub carrier strips duplicate acp_summary_b1");
  assert.ok(!outIds.includes("acp_summary_b2"), "visible #8153 recall-pointer carrier strips duplicate acp_summary_b2");
  assert.ok(outIds.includes("acp_summary_b3"), "zero-carrier block b3 keeps acp_summary_b3 fail-safe");
});

test("P0-1g: findVisibleStubResubmissions rejects echoed #8153 [stale compress ...] pointers and MCP dialect stubs", () => {
  const retiredPointer = "[stale compress — summary archived in block(s) b1, b2; use search_context/decompress to recall]";
  const stub200 = `${"S".repeat(199)}…`;
  const visible: CoreMessage[] = [
    {
      id: "tc_ret",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "c_ret",
      text: JSON.stringify({ content: retiredPointer }),
    },
    {
      id: "tc_mcp",
      role: "assistant",
      contentType: "tool-call",
      toolName: "mcp__bili__compress",
      toolCallId: "c_mcp",
      text: JSON.stringify({ content: [{ startId: "m00003", endId: "m00004", summary: stub200 }] }),
    },
  ];

  const ctx = {
    messages: visible,
    session: { state: createInitialState() },
  } as unknown as Parameters<typeof findVisibleStubResubmissions>[0];

  const hits = findVisibleStubResubmissions(ctx, [
    { startRef: "b1", endRef: "b2", summary: retiredPointer },
    { startRef: "m00003", endRef: "m00006", summary: stub200 },
    { startRef: "m00007", endRef: "m00008", summary: "Genuinely authored distillation summary covering m00007 to m00008 in full detail." },
  ]);
  assert.deepEqual(
    hits,
    [
      { startRef: "b1", endRef: "b2" },
      { startRef: "m00003", endRef: "m00006" },
    ],
    "both #8153 retired pointer echo and MCP 200-char stub echo must be caught",
  );
});

test("P0-1h: coreToResponsesWithToolImages merges multi-part user text + image cores when rebuilding from SQLite (unbound)", () => {
  const body = {
    model: "gpt-5",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Inspect these two renders:" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          { type: "input_image", image_url: "data:image/png;base64,BBBB" },
        ],
      },
      { type: "function_call", call_id: "c1", name: "view_img", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "render ok" },
          { type: "input_image", image_url: "data:image/png;base64,CCCC" },
        ],
      },
    ],
  };
  const proj = responsesToCoreWithToolImages(body as never);
  assert.equal(proj.msgs.length, 5, "3 user cores + 1 call + 1 tool-image result");
  // Unbound rebuild (simulates wsAnchored SQLite hydration path)
  const rebuilt = coreToResponsesWithToolImages(proj.msgs);
  const userItems = rebuilt.filter((i) => i.type === "message" && (i as { role?: string }).role === "user");
  assert.equal(userItems.length, 1, "multi-part user cores must coalesce back into a single user message item");
  const content = (userItems[0] as { content?: unknown[] }).content;
  assert.ok(Array.isArray(content) && content.length === 3, "all 3 parts preserved in order");
});

test("P0-7: proxy pixelTileEstimate matches OpenAI high-detail tile spec", () => {
  assert.equal(pixelTileEstimate(100, 100), 255);
  assert.equal(pixelTileEstimate(1024, 1024), 765);
  assert.equal(pixelTileEstimate(1920, 1080), 1105);
  assert.equal(pixelTileEstimate(2048, 2048), 765);
  assert.equal(pixelTileEstimate(2048, 4096), 1105);
});

test("P1-7: rebuildToolImages drops overflow input_text parts instead of emitting empty text: ''", () => {
  const body = {
    model: "gpt-5",
    input: [
      { type: "function_call", call_id: "c1", name: "view_img", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "first line" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          { type: "input_text", text: "second line" },
        ],
      },
    ],
  };
  const proj = responsesToCoreWithToolImages(body as never);
  const modified = proj.msgs.map((m) =>
    m.contentType === "tool-result" ? { ...m, text: "<acp>m00002</acp>\nfirst line\nsecond line" } : m,
  );
  const rebuilt = patchResponsesInputWithToolImages(proj, modified);
  assert.ok(Array.isArray(rebuilt));
  const fco = rebuilt.find((item) => item.type === "function_call_output") as { output?: Array<{ type: string; text?: string }> };
  assert.ok(Array.isArray(fco?.output));
  for (const part of fco.output!) {
    if (part.type === "input_text") {
      assert.ok((part.text ?? "").length > 0, `empty input_text violates strict Responses schema: ${JSON.stringify(fco.output)}`);
    }
  }
});
