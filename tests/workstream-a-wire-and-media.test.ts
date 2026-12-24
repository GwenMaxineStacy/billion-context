import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { createInitialState, type CompressionState, type CoreMessage } from "acp-kernel";
import { stripKernelSummaries } from "../src/server.ts";
import { pixelTileEstimate } from "../src/image-tokens.ts";
import { patchResponsesInputWithToolImages, responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";

test("P0-1c: stripKernelSummaries must NOT strip acp_summary when compress call is retired or 200-char compacted", () => {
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
        compressCallId: "call_stale_2",
        startRef: "m00003",
        endRef: "m00004",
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
      // Compacted array-form call (200-char stub ending with …)
      text: JSON.stringify({
        content: [{ startId: "m00001", endId: "m00002", summary: `${"x".repeat(199)}…` }],
      }),
    },
    { id: "acp_summary_b2", role: "system", contentType: "text", text: fullSummary },
    {
      id: "tc2",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call_stale_2",
      // Retired line-form stub (#8153)
      text: JSON.stringify({
        content: "[stale compress — summary archived in block(s) b2; use search_context/decompress to recall]",
      }),
    },
  ];

  const out = stripKernelSummaries(messages, state);
  const outIds = out.map((m) => m.id);
  assert.ok(outIds.includes("acp_summary_b1"), "compacted 200-char stub call must NOT cause stripKernelSummaries to drop acp_summary_b1");
  assert.ok(outIds.includes("acp_summary_b2"), "retired #8153 stub call must NOT cause stripKernelSummaries to drop acp_summary_b2");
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
