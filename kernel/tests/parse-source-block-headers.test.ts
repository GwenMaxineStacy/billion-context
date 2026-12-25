import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCompressArgs } from "../src/parse-compress-input.js";

test("parseCompressArgs accepts bili-rendered Source: bN+bM block headers in line entries", () => {
  const input = {
    content: [
      "Source: b4+b3+b2+b1 historical goals\nConsolidated early yacht modeling constraints and stair headroom.",
      "Source: b5+b6+b7+b8 stress waves\nConsolidated stress batches B1-B4 with sentinels preserved.",
    ],
  };
  const parsed = parseCompressArgs(input);
  assert.equal(parsed.diagnostics.ok, true, JSON.stringify(parsed.diagnostics));
  assert.equal(parsed.ranges.length, 2);
  assert.equal(parsed.ranges[0]!.startRef, "b1");
  assert.equal(parsed.ranges[0]!.endRef, "b4");
  assert.equal(parsed.ranges[1]!.startRef, "b5");
  assert.equal(parsed.ranges[1]!.endRef, "b8");
});

test("parseCompressArgs splits bare multi-block string using Source: bN+bM and Refs: bN-bM headers", () => {
  const raw = [
    "Source: b4+b3+b2+b1 early setup",
    "Summary of b1 through b4.",
    "",
    "Refs: b9–b39 stress batches",
    "Summary of b9 through b39.",
  ].join("\n");
  const parsed = parseCompressArgs({ content: raw });
  assert.equal(parsed.diagnostics.ok, true, JSON.stringify(parsed.diagnostics));
  assert.equal(parsed.ranges.length, 2);
  assert.equal(parsed.ranges[0]!.startRef, "b1");
  assert.equal(parsed.ranges[0]!.endRef, "b4");
  assert.equal(parsed.ranges[1]!.startRef, "b9");
  assert.equal(parsed.ranges[1]!.endRef, "b39");
});

test("parseCompressArgs accepts comma-separated block lists but still rejects unknown message-ref separators", () => {
  const ok = parseCompressArgs({
    content: ["b10, b11, b12\nMerged three small image summary blocks."],
  });
  assert.equal(ok.diagnostics.ok, true);
  assert.equal(ok.ranges[0]!.startRef, "b10");
  assert.equal(ok.ranges[0]!.endRef, "b12");

  const badMsgSep = parseCompressArgs({
    content: ["m00001+m00005\nShould reject unrecognized separator on message refs."],
  });
  assert.equal(badMsgSep.diagnostics.ok, false);
  assert.match(badMsgSep.diagnostics.invalidReasons?.[0] ?? "", /separator not recognized/i);
});
