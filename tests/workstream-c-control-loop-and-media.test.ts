import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";

import { createInitialState, defaultConfig, type CoreMessage, type NudgeDecision } from "acp-kernel";
import { getSession } from "../src/session.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";
import { learnedImageReserve, noteForwardedImageFacts, settleUsageReport } from "../src/cache-ledger.ts";
import { countNewBiliToolUses, evaluateSelfHealRound, pluginLaneDegraded } from "../src/session-self-heal.ts";
import { evaluateNudgePolicy } from "../src/server/nudge-policy.ts";
import { isCodexAuxiliaryRequest } from "../src/server/side-request.ts";
import { summaryPayload } from "../src/preflight.ts";
import { executeReadOriginalImage, refForItemBytes } from "../src/image-rescale.ts";
import { judgeInboundOutbound } from "../src/invariant-judge.ts";

// ---------------------------------------------------------------------------
// WS-C1: settleImageLearning applies k-hat calibration to textSide so CJK
// routes never poison learnedImageCosts up to 15x prior (~606K fake image tok)
// ---------------------------------------------------------------------------

test("WS-C1: settleImageLearning calibrates textSide by k-hat before computing residual per-image cost", () => {
  const s = getSession(`wsc-img-calib-${Date.now()}`);
  const origin = "https://cjk-relay.example.com";
  const host = "cjk-relay.example.com";
  // Session learned k-hat = 3.0 on CJK text for this route
  s.stats.calibratedEstimate = 3.0;
  s.stats.calibratedEstimateOrigin = origin;
  s.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;

  // Send 30K raw chars/4 text (= 90K real CJK billed text) + 1 screenshot (1K real tokens) = 91K total billed
  noteForwardedImageFacts(s, { nImages: 1, textSide: 30_000, host, fp: "pixels:0" });
  settleUsageReport(s, { total: 91_000, reportedCached: 0, output: 100, upstream: origin });

  const learned = learnedImageReserve(s, host, 1, "pixels:0", 0, 1105);
  assert.ok(
    learned !== undefined && learned <= 2500,
    `expected calibrated residual ~1000 tok/img (not uncalibrated 61,000 clamped to 15x prior=16,575), got ${learned}`,
  );
});

// ---------------------------------------------------------------------------
// WS-C2: Self-Heal D1 & D2 are NOT permanently blinded by a historical bili
// tool call remaining in processedMessages
// ---------------------------------------------------------------------------

test("WS-C2: historical compress tool-call in processedMessages must NOT prevent D2 degrade-to-proxy or D1 suppress-nudge from arming", () => {
  const s = getSession(`wsc-selfheal-${Date.now()}`);
  s.metadata["pluginAgent"] = "pi";
  const log = () => {};

  const historicalMessages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hi" },
    { id: "m2", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "call_old_1", text: "{}" },
    { id: "m3", role: "user", contentType: "tool-result", toolCallId: "call_old_1", text: "ok" },
  ];

  // Suppose 1 old compress call sits in processedMessages across 6 rounds while
  // the plugin lane is dead (no header, no declared tools) and no NEW fold happens.
  for (let round = 0; round < 6; round++) {
    evaluateSelfHealRound(
      s,
      {
        pluginHeaderPresent: false,
        biliToolsDeclared: false,
        nudgeActive: true,
        nudgeDelivered: true,
        nudgeGated: false,
        biliToolUses: countNewBiliToolUses(s, historicalMessages),
        degradeAvailable: true,
      },
      log,
    );
  }

  const heal = s.metadata["selfHeal"] as { action?: string } | undefined;
  assert.equal(
    pluginLaneDegraded(s),
    true,
    `D2 degrade-to-proxy was permanently blinded by static historical compress call (got ${JSON.stringify(heal)})`,
  );

  // Even when the old compress call was folded away and a genuinely NEW one
  // arrives (total count stays 1), countNewBiliToolUses MUST detect the new call.
  const foldedPlusNew: CoreMessage[] = [
    { id: "m10", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "call_new_2", text: "{}" },
  ];
  assert.equal(countNewBiliToolUses(s, foldedPlusNew), 1, "new toolCallId must be detected even when total count is unchanged");
  assert.equal(countNewBiliToolUses(s, foldedPlusNew), 0, "same toolCallId on next turn must return 0");
});

test("WS-C2b: countNewBiliToolUses skips tool-results and refreshes its 4096-key LRU", () => {
  const s = getSession(`wsc-selfheal-lru-${Date.now()}`);
  const toolCall = (callId: string): CoreMessage => ({
    id: `m_${callId}`,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: callId,
    text: "{}",
  });
  const toolResult = (callId: string): CoreMessage => ({
    id: `r_${callId}`,
    role: "user",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId: callId,
    text: "ok",
  });

  assert.equal(countNewBiliToolUses(s, [toolResult("call_result_only")]), 0, "tool-results must not count as new compress uses");

  const calls = Array.from({ length: 4096 }, (_, index) => toolCall(`call_${index}`));
  assert.equal(countNewBiliToolUses(s, calls), 4096, "initial 4096 keys are all new");
  assert.equal(countNewBiliToolUses(s, [toolCall("call_0")]), 0, "existing key is not new");
  assert.equal(countNewBiliToolUses(s, [toolCall("call_4096")]), 1, "the 4097th key is new");
  assert.equal(
    countNewBiliToolUses(s, [toolCall("call_0")]),
    0,
    "touching call_0 must protect it from LRU eviction when call_4096 arrives",
  );
  assert.equal(
    countNewBiliToolUses(s, [toolCall("call_1")]),
    1,
    "the oldest untouched key is the one evicted by LRU",
  );
});

// ---------------------------------------------------------------------------
// WS-C3: evaluateNudgePolicy must NOT stamp emergencyNudgeGate when delivery
// is blocked (e.g. nudgeHeldAfterReject or compressSurfaceOn=false)
// ---------------------------------------------------------------------------

test("WS-C3: emergencyNudgeGate is NOT stamped when emergency nudge delivery is blocked by nudgeHeldAfterReject", () => {
  const s = getSession(`wsc-emerg-gate-${Date.now()}`);
  const cfg = defaultConfig(100_000);
  const emergencyNudge: NudgeDecision = {
    shouldInject: false,
    tier: 1,
    reason: "below growth floor",
    compressibleRanges: [
      { startRef: "m00001", endRef: "m00010", startIndex: 0, endIndex: 9, count: 10, tokens: 20_000, chars: 80_000, toolPct: 50, textPct: 50, userMsgs: 2 },
    ],
    breakdown: { totalTokens: 78_000, contextLimit: 100_000, usagePct: 0.78, emergencyOverride: 0 },
  } as unknown as NudgeDecision;

  // Turn 1: blocked by nudgeHeldAfterReject=true
  const blocked = evaluateNudgePolicy({
    session: s,
    nudge: emergencyNudge,
    loopConfig: cfg,
    tokenCount: 78_000,
    injectNudge: true,
    compressSurfaceOn: true,
    compactionTrigger: false,
    nudgeHeldAfterReject: true,
    decide: undefined,
  });
  assert.equal(blocked.willInjectNudge, false, "must be blocked while nudgeHeldAfterReject=true");
  assert.equal(
    s.metadata["emergencyNudgeGate"],
    undefined,
    "emergencyNudgeGate must NOT be stamped when nudge was blocked and never delivered",
  );

  // Turn 2: blocker clears -> emergency nudge MUST fire immediately!
  const unblocked = evaluateNudgePolicy({
    session: s,
    nudge: emergencyNudge,
    loopConfig: cfg,
    tokenCount: 78_000,
    injectNudge: true,
    compressSurfaceOn: true,
    compactionTrigger: false,
    nudgeHeldAfterReject: false,
    decide: undefined,
  });
  assert.equal(unblocked.willInjectNudge, true, "emergency nudge must fire immediately once blocker clears");
});

// ---------------------------------------------------------------------------
// WS-C4: isCodexAuxiliaryRequest does NOT misclassify interactive tool-using
// /review subagent threads as stateless sidecars
// ---------------------------------------------------------------------------

test("WS-C4: interactive Codex /review thread carrying action tools is NOT classified as auxiliary sidecar", () => {
  const interactiveReview = isCodexAuxiliaryRequest(
    { "x-openai-subagent": "review" },
    {
      model: "gpt-5",
      tools: [{ type: "function", name: "shell" }, { type: "function", name: "read_file" }],
      input: [{ type: "message", role: "user", content: "Review this PR thoroughly." }],
    },
  );
  assert.equal(interactiveReview, false, "interactive tool-using /review subagent must keep compression");

  // True approval / guardian / codex-auto-review / tool-less review remain auxiliary!
  assert.equal(
    isCodexAuxiliaryRequest({ "x-openai-subagent": "review" }, { model: "codex-auto-review", tools: [{ type: "function", name: "shell" }] }),
    true,
    "codex-auto-review model always stays auxiliary",
  );
  assert.equal(
    isCodexAuxiliaryRequest({ "x-openai-subagent": "guardian" }, { model: "gpt-5", tools: [{ type: "function", name: "shell" }] }),
    true,
    "guardian approval classifier always stays auxiliary",
  );
  assert.equal(
    isCodexAuxiliaryRequest({ "x-openai-subagent": "review" }, { model: "gpt-5", input: [{ type: "message", role: "user", content: "Approve?" }] }),
    true,
    "tool-less review sidecar stays auxiliary",
  );
});

// ---------------------------------------------------------------------------
// WS-C5: Google summaryPayload honors window-clamped maxOutputTokens
// ---------------------------------------------------------------------------

test("WS-C5: Google summaryPayload clamps generationConfig.maxOutputTokens to window headroom", () => {
  const payload = summaryPayload(
    "google",
    "gemini-2.5-flash",
    "Summarize concisely.",
    "x".repeat(20_000), // ~5,000 input tokens
    false,
    true,
    undefined,
    8_000, // small 8K window -> headroom ~2,700 tokens, NOT hardcoded 32,768!
  );
  const genCfg = payload.generationConfig as { maxOutputTokens?: number } | undefined;
  assert.ok(genCfg && typeof genCfg.maxOutputTokens === "number");
  assert.ok(
    genCfg.maxOutputTokens! < 8_000,
    `Google summaryPayload ignored window clamp and emitted maxOutputTokens=${genCfg.maxOutputTokens}`,
  );
});

// ---------------------------------------------------------------------------
// WS-C6: Multi-image acp_read_original_image index + sha256 zero-disk-read
// refForItemBytes + invariant-judge [bili][resized] exemption
// ---------------------------------------------------------------------------

test("WS-C6a: executeReadOriginalImage supports 1-based index for multi-image messages and refForItemBytes avoids disk reads when sha256 cached", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-wsc-img-"));
  try {
    const p1 = path.join(dir, "img1.png");
    const p2 = path.join(dir, "img2.png");
    const buf1 = Buffer.from("FAKE_PNG_IMAGE_ONE_PAYLOAD");
    const buf2 = Buffer.from("FAKE_PNG_IMAGE_TWO_PAYLOAD");
    fs.writeFileSync(p1, buf1);
    fs.writeFileSync(p2, buf2);

    const s = getSession(`wsc-multi-img-${Date.now()}`);
    s.incomingImageIndex = new Map([
      [
        "m00042",
        [
          { mediaType: "image/png", bytes: buf1.length, width: 800, height: 600, path: p1 },
          { mediaType: "image/png", bytes: buf2.length, width: 1200, height: 900, path: p2 },
        ],
      ],
    ]);

    const res2 = await executeReadOriginalImage({ ref: "m00042", index: 2 }, s, () => {});
    assert.ok(res2.image, "must return image");
    assert.equal(
      Buffer.from(res2.image!.base64, "base64").toString("utf8"),
      "FAKE_PNG_IMAGE_TWO_PAYLOAD",
      "index=2 must return the 2nd image, not entries[0]",
    );

    // Zero-disk-read sha256 lookup: even if spill path is unlinked on disk, sha256 matches without reading disk
    const { createHash } = await import("node:crypto");
    const buf3 = Buffer.from("FAKE_PNG_IMAGE_THREE_CACHED_SHA256");
    const sha3 = createHash("sha256").update(buf3).digest("hex");
    s.incomingImageIndex.set("m00099", [
      { mediaType: "image/png", bytes: buf3.length, width: 800, height: 600, path: path.join(dir, "missing.png"), sha256: sha3 },
    ]);
    const ref = await refForItemBytes(s, "image/png", buf3.toString("base64"));
    assert.equal(ref, "m00099", "refForItemBytes should resolve via cached sha256 without disk readFile");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WS-C6b: invariant-judge exempts proxy-authored [bili][resized] rescale notes from I1 mid-insertion violations", () => {
  const entry: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "See screenshot" },
    { id: "a1", role: "assistant", contentType: "text", text: "Looks good" },
    { id: "u2", role: "user", contentType: "text", text: "Next question" },
  ];
  const exit: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "See screenshot" },
    {
      id: "u1_note",
      role: "user",
      contentType: "text",
      text: "[bili][resized] 本图已降采样/downsampled: now 1600×900 (149KB), original 1600×900 (900KB)。",
    },
    { id: "a1", role: "assistant", contentType: "text", text: "Looks good" },
    { id: "u2", role: "user", contentType: "text", text: "Next question" },
  ];

  const verdict = judgeInboundOutbound(entry, exit);
  const midInsertions = verdict.violations.filter((v) => v.kind === "mid-insertion");
  assert.equal(
    midInsertions.length,
    0,
    `[bili][resized] proxy annotation must not trigger I1 mid-insertion violation: ${JSON.stringify(midInsertions)}`,
  );
});
