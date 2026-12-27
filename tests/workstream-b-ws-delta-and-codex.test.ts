import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";

import { createCore, defaultConfig, defaultPrompts, type CompressionBlock, type PackSurface } from "acp-kernel";
import { prepareResponses } from "../src/server/prepare-responses.ts";
import { prepareAnthropic } from "../src/server/prepare-anthropic.ts";
import { WS_ANCHORED_REQ_PROP, wsTailSignature, wsCommitAnchor, type WsAnchoredPayload } from "../src/server/snapshot-render.ts";
import { getSession, resetSessionCompression, snapshotMessages } from "../src/session.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { CODEX_COMPACT_SENTINEL, mergeForgedSummaries, renderForgedSummary } from "../src/codex-compact.ts";
import { codexAlignedWindow } from "../src/codex-models.ts";
import { noteSystemPromptFingerprint } from "../src/fold-reconcile.ts";
import { EgressInvariantFaultError } from "../src/storage/egress-record.ts";
import type { ProxyOptions } from "../src/config.ts";

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: string }): CompressionBlock {
  return {
    runId: "r1",
    tier: 1,
    summary: `Summary for ${overrides.blockId}: important facts locked in.`,
    directMessageIds: ["m1", "m2"],
    effectiveMessageIds: ["m1", "m2"],
    directBlockIds: [],
    compressedTokens: 5000,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

function minimalOpts(): ProxyOptions {
  return {
    port: 0,
    host: "127.0.0.1",
    upstream: "http://127.0.0.1:9999",
    routes: {},
    modelContextLimit: 200_000,
    kernelConfig: defaultConfig(200_000),
    compress: { injectTool: true, injectNudge: false },
    promptCache: { routing: "auto" },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    mitm: { enabled: false, domains: [] },
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
  } as unknown as ProxyOptions;
}

function makeFakeReq(headers: Record<string, string>, anchor?: WsAnchoredPayload): http.IncomingMessage {
  const req = { headers } as unknown as http.IncomingMessage;
  if (anchor) {
    Object.defineProperty(req, WS_ANCHORED_REQ_PROP, {
      value: anchor,
      enumerable: false,
      configurable: true,
    });
  }
  return req;
}

function makeTmpStore(): { store: SessionStore; cleanup: () => void } {
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-wsb-"));
  const store = new SessionStore({ enabled: true, dir });
  _setStoreForTest(store);
  return {
    store,
    cleanup: () => {
      try { store.flushAll(); } catch { /* ignore */ }
      try { store.closeQuietly(); } catch { /* ignore */ }
      _setStoreForTest(new SessionStore({ enabled: false }));
      if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
      else process.env.BILI_STORAGE_UNIFIED = prevUnified;
      if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
      else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test("WS-B1: 4 consecutive wsAnchored delta turns must NOT orphan-reap active blocks, flap system prompt fingerprint, or truncate originalMessages", async () => {
  const { store, cleanup } = makeTmpStore();
  try {
    const core = createCore();
    const opts = minimalOpts();
    const cfg = defaultConfig(200_000);
    const sid = `wsb-anchor-${Date.now()}`;
    const session = getSession(sid);
    const logs: string[] = [];
    const log = (_lvl: string, msg: string) => logs.push(msg);

    // Seed initial full conversation into SQLite with 2 active blocks covering the early messages
    const fullInput = [
      { type: "message", role: "user", content: "msg 1 old" },
      { type: "message", role: "assistant", content: "reply 1 old" },
      { type: "message", role: "user", content: "msg 2 old" },
      { type: "message", role: "assistant", content: "reply 2 old" },
      { type: "message", role: "user", content: "recent question" },
      { type: "message", role: "assistant", content: "recent answer" },
    ];
    const req0 = makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" });
    const p0 = await prepareResponses(
      { model: "gpt-5", stream: true, instructions: "A".repeat(18_000), input: fullInput } as never,
      req0,
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );
    const ids = p0.originalMessages.map((m) => m.id);
    session.state.blocks.push(
      makeBlock({ blockId: "b1", directMessageIds: [ids[0]!, ids[1]!], effectiveMessageIds: [ids[0]!, ids[1]!] }),
      makeBlock({ blockId: "b2", directMessageIds: [ids[2]!, ids[3]!], effectiveMessageIds: [ids[2]!, ids[3]!] }),
    );
    snapshotMessages(session, p0.originalMessages);
    await store.writeNow(session);

    const fpBefore = session.metadata.systemPromptFingerprint;
    let tailSig: WsAnchoredPayload = { tailSig: wsTailSignature(p0.originalMessages[p0.originalMessages.length - 1]! as never), transcript: { sessionId: sid, key: store.committedTranscript(p0.originalMessages)! } };

    // Run 4 consecutive wsAnchored delta turns (ORPHAN_THRESHOLD = 3)
    for (let t = 1; t <= 4; t++) {
      const deltaInput = [
        { type: "message", role: "user", content: `delta user turn ${t}` },
        { type: "message", role: "assistant", content: `delta assistant turn ${t}` },
      ];
      const reqDelta = makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" }, tailSig);
      const pDelta = await prepareResponses(
        { model: "gpt-5", stream: true, input: deltaInput } as never,
        reqDelta,
        opts,
        core,
        cfg,
        defaultPrompts,
        ({} as PackSurface),
        log,
        session,
        { value: sid, source: "body-session", clientProvided: true },
        false,
        "https://api.openai.com",
        200_000,
        undefined,
        true,
      );
      assert.ok(
        pDelta.originalMessages.length >= 6,
        `turn ${t}: originalMessages must be canonical full view, not 2-msg delta (got ${pDelta.originalMessages.length})`,
      );
      tailSig = wsCommitAnchor(reqDelta)!;
      assert.ok(tailSig.transcript);
    }

    assert.equal(
      session.state.blocks.filter((b) => b.active).length,
      2,
      `active blocks were wiped by orphan GC across 4 wsAnchored delta turns! blocks=${JSON.stringify(session.state.blocks.map((b) => ({ id: b.blockId, active: b.active })))}`,
    );
    assert.equal(
      session.metadata.systemPromptFingerprint,
      fpBefore,
      "wsAnchored delta turns with absent instructions must NOT overwrite systemPromptFingerprint",
    );
    assert.ok(
      !logs.some((l) => l.includes("system prompt changed")),
      `wsAnchored delta must not log spurious system prompt changed: ${logs.filter((l) => l.includes("system prompt changed")).join("; ")}`,
    );
  } finally {
    cleanup();
  }
});

test("an uncommitted full re-prepare cannot inherit the first projection's WS receipt", async t => {
  const { cleanup } = makeTmpStore();
  try {
    const sid = `wsb-failed-reentry-${Date.now()}`;
    const req = makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" });
    const session = getSession(sid);
    const prepare = (content: string) => prepareResponses(
      { model: "gpt-5", stream: true, input: [{ type: "message", role: "user", content }] } as never,
      req, minimalOpts(), createCore(), defaultConfig(200_000), defaultPrompts, ({} as PackSurface), () => {},
      session, { value: sid, source: "body-session", clientProvided: true }, false, "https://api.openai.com", 200_000, undefined, true,
    );
    await prepare("old");
    assert.ok(wsCommitAnchor(req)?.transcript);
    t.mock.method(SessionStore, "flushOrSkip", async () => ({ ok: false }));
    await prepare("new");
    assert.equal(wsCommitAnchor(req), undefined);
  } finally { cleanup(); }
});

test("WS-B2: wsAnchored prepareResponses is idempotent on re-prepare (preflight / #1195 overflow refold on same req)", async () => {
  const { store, cleanup } = makeTmpStore();
  try {
    const core = createCore();
    const opts = minimalOpts();
    const cfg = defaultConfig(200_000);
    const sid = `wsb-reentry-${Date.now()}`;
    const session = getSession(sid);
    const log = () => {};

    const fullInput = [
      { type: "message", role: "user", content: "old 1" },
      { type: "message", role: "assistant", content: "old 2" },
      { type: "message", role: "user", content: "recent 1" },
    ];
    const p0 = await prepareResponses(
      { model: "gpt-5", stream: true, instructions: "System.", input: fullInput } as never,
      makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" }),
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );
    const ids = p0.originalMessages.map((m) => m.id);
    session.state.blocks.push(
      makeBlock({ blockId: "b1", directMessageIds: [ids[0]!, ids[1]!], effectiveMessageIds: [ids[0]!, ids[1]!] }),
    );
    snapshotMessages(session, p0.originalMessages);
    await store.writeNow(session);

    const tailSig = { tailSig: wsTailSignature(p0.originalMessages[p0.originalMessages.length - 1]! as never), transcript: { sessionId: sid, key: store.committedTranscript(p0.originalMessages)! } };
    const reqDelta = makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" }, tailSig);
    const body = { model: "gpt-5", stream: true, input: [{ type: "message", role: "user", content: "new delta turn" }] };

    // First prepare (commits anchored delta)
    await prepareResponses(
      { ...body } as never,
      reqDelta,
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );
    // Second prepare on the SAME req (simulating preflight / #1195 overflow refold re-entry)
    // Pre-fix this threw SnapshotAnchorFallbackError("anchor-mismatch")!
    const p2 = await prepareResponses(
      { ...body } as never,
      reqDelta,
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );
    assert.equal(p2.originalMessages.length, 3, "re-prepare on same wsAnchored req must return canonical 3-msg view (acp_summary_b1 + recent 1 + delta), not 1-msg delta");
    await assert.rejects(prepareResponses(
      { ...body, input: [{ type: "message", role: "user", content: "a different delta" }] } as never,
      reqDelta, opts, core, cfg, defaultPrompts, ({} as PackSurface), log, session,
      { value: sid, source: "body-session", clientProvided: true }, false, "https://api.openai.com", 200_000, undefined, true,
    ), /anchor-input-changed/);
    // Entry on the very same request cannot bypass a competing commit.
    const replacement = p0.originalMessages.map((m, i) => i === 0 ? { ...m, text: "another writer" } : m);
    snapshotMessages(session, replacement);
    await store.writeNow(session);
    await assert.rejects(prepareResponses(
      { ...body } as never, reqDelta, opts, core, cfg, defaultPrompts, ({} as PackSurface), log,
      session, { value: sid, source: "body-session", clientProvided: true },
      false, "https://api.openai.com", 200_000, undefined, true,
    ), /anchor-transcript-changed/);
  } finally {
    cleanup();
  }
});

test("WS-B3a: mergeForgedSummaries supersedes consumed blocks and caps total entries instead of growing infinitely", () => {
  const b1 = makeBlock({ blockId: "b1", active: false, summary: "OLD_B1_TEXT" });
  const b2 = makeBlock({ blockId: "b2", active: false, summary: "OLD_B2_TEXT" });
  const b3 = makeBlock({ blockId: "b3", active: true, tier: 2, directBlockIds: ["b1", "b2"], summary: "DISTILLED_B3_TEXT" });
  const existing = [renderForgedSummary(b1), renderForgedSummary(b2)];
  const afterDistill = mergeForgedSummaries(existing, [b1, b2, b3]);
  assert.ok(afterDistill.some((s) => s.includes("DISTILLED_B3_TEXT")));
  assert.ok(
    !afterDistill.some((s) => s.includes("OLD_B1_TEXT")),
    "consumed block b1 summary must be superseded when b3 consumes b1",
  );

  let acc: string[] | undefined;
  for (let i = 1; i <= 30; i++) {
    acc = mergeForgedSummaries(acc, [makeBlock({ blockId: `bx${i}`, summary: `Block ${i} summary `.repeat(20) })]);
  }
  assert.ok((acc?.length ?? 0) <= 16, `codexForgedSummaries must be bounded (got ${acc?.length})`);
});

test("WS-B3b: resetSessionCompression clears codexForgedSummaries, incomingImageIndex, retrieveCountsByRef, and transient", () => {
  const session = getSession(`wsb-reset-${Date.now()}`);
  session.metadata.codexForgedSummaries = ["stale forged summary"];
  session.metadata.codexForgedEchoPresent = true;
  session.incomingImageIndex = new Map([["m00001", [{ path: "/tmp/x.png", bytes: 100, mediaType: "image/png" }]]]);
  session.retrieveCountsByRef = new Map([["m00001", 3]]);
  session.transient = { nudgeHeldAfterReject: true } as never;

  resetSessionCompression(session);

  assert.equal(session.metadata.codexForgedSummaries, undefined, "codexForgedSummaries must be cleared on compaction rebase");
  assert.equal(session.metadata.codexForgedEchoPresent, undefined);
  assert.equal(session.incomingImageIndex, undefined, "incomingImageIndex must be cleared on compaction rebase");
  assert.equal(session.retrieveCountsByRef, undefined, "retrieveCountsByRef must be cleared on compaction rebase");
  assert.equal(session.transient, undefined, "transient must be cleared on compaction rebase");
});

test("WS-B3c: wsAnchored delta turn keeps forgedSummaries suppressed when prior full turn had echoReplaced", async () => {
  const { store, cleanup } = makeTmpStore();
  try {
    const core = createCore();
    const opts = minimalOpts();
    const cfg = defaultConfig(200_000);
    const sid = `wsb-forged-delta-${Date.now()}`;
    const session = getSession(sid);
    const log = () => {};

    session.metadata.codexForgedSummaries = ["[Compressed conversation section]\nFORGED_STALE_MARKER"];
    // Full replay WITH echoed bili compaction item -> echoReplaced = true
    const fullInput = [
      { type: "compaction", id: "fc_bili_test1", encrypted_content: `${CODEX_COMPACT_SENTINEL}FORGED_STALE_MARKER` },
      { type: "message", role: "user", content: "old 1" },
      { type: "message", role: "assistant", content: "old 2" },
      { type: "message", role: "user", content: "recent 1" },
    ];
    const pFull = await prepareResponses(
      { model: "gpt-5", stream: true, instructions: "System prompt.", input: fullInput } as never,
      makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" }),
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );
    const ids = pFull.originalMessages.map((m) => m.id);
    session.state.blocks.push(
      makeBlock({ blockId: "b1", directMessageIds: [ids[1]!, ids[2]!], effectiveMessageIds: [ids[1]!, ids[2]!] }),
    );
    snapshotMessages(session, pFull.originalMessages);
    await store.writeNow(session);

    const tailSig = { tailSig: wsTailSignature(pFull.originalMessages[pFull.originalMessages.length - 1]! as never), transcript: { sessionId: sid, key: store.committedTranscript(pFull.originalMessages)! } };
    const pDelta = await prepareResponses(
      { model: "gpt-5", stream: true, input: [{ type: "message", role: "user", content: "next delta" }] } as never,
      makeFakeReq({ "user-agent": "codex_cli_rs/0.116.0" }, tailSig),
      opts,
      core,
      cfg,
      defaultPrompts,
      ({} as PackSurface),
      log,
      session,
      { value: sid, source: "body-session", clientProvided: true },
      false,
      "https://api.openai.com",
      200_000,
      undefined,
      true,
    );

    const parsedDelta = JSON.parse(typeof pDelta.body === "string" ? pDelta.body : pDelta.body.toString("utf8")) as {
      input: Array<{ role?: string; content?: unknown }>;
    };
    const devItem = parsedDelta.input.find((i) => i.role === "developer");
    assert.ok(
      !JSON.stringify(devItem ?? "").includes("FORGED_STALE_MARKER"),
      "wsAnchored delta turn must NOT re-inject forgedSummaries into developer message when anchored transcript already carries the echoed handoff",
    );
  } finally {
    cleanup();
  }
});

test("WS-B4a: codexAlignedWindow exempts declared plugin hosts (isCodexHost, #3686)", () => {
  const res = codexAlignedWindow(400_000, "gpt-5", {
    "user-agent": "codex_cli_rs/0.116.0",
    "x-bili-plugin": "pi",
  });
  assert.equal(res.clamped, false, "declared plugin host with codex UA must NOT be clamped to Codex 272K table");
  assert.equal(res.limit, 400_000);
});

test("WS-B4b: prepareResponses lastLocalTextEstimate excludes imageReserve so k-hat text calibration stays uncontaminated", async () => {
  const { cleanup } = makeTmpStore();
  try {
    const core = createCore();
    const opts = minimalOpts();
    const cfg = defaultConfig(200_000);
    const sid = `wsb-text-est-${Date.now()}`;
    const session = getSession(sid);
    const log = () => {};

    const fakePng = (() => {
      const b = Buffer.alloc(24);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      b.writeUInt32BE(1920, 16);
      b.writeUInt32BE(1080, 20);
      return b.toString("base64");
    })();
    const bodyNoImg = { model: "gpt-5", stream: true, instructions: "Sys.", input: [{ type: "message", role: "user", content: "hello world" }] };
    const bodyWithImgs = {
      model: "gpt-5",
      stream: true,
      instructions: "Sys.",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "hello world" },
            { type: "input_image", image_url: `data:image/png;base64,${fakePng}` },
            { type: "input_image", image_url: `data:image/png;base64,${fakePng}` },
            { type: "input_image", image_url: `data:image/png;base64,${fakePng}` },
          ],
        },
      ],
    };
    const sNo = getSession(`${sid}-no`);
    await prepareResponses(bodyNoImg as never, makeFakeReq({}), opts, core, cfg, defaultPrompts, ({} as PackSurface), log, sNo, { value: `${sid}-no`, source: "body-session", clientProvided: true }, false, "https://api.openai.com", 200_000, undefined, true);
    await prepareResponses(bodyWithImgs as never, makeFakeReq({}), opts, core, cfg, defaultPrompts, ({} as PackSurface), log, session, { value: sid, source: "body-session", clientProvided: true }, false, "https://api.openai.com", 200_000, undefined, true);

    const diff = Math.abs((session.stats.lastLocalTextEstimate ?? 0) - (sNo.stats.lastLocalTextEstimate ?? 0));
    assert.ok(
      diff < 200,
      `lastLocalTextEstimate must NOT include imageReserve (3x1105=3315 tok), got diff=${diff}`,
    );
  } finally {
    cleanup();
  }
});
