import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

process.env.NODE_ENV = "test";

import { createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { judgeInboundOutbound } from "../src/invariant-judge.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import {
  coreToResponses,
  extractResponsesPreservedPrefix,
  type BiliMessage,
  type ResponseInputItem,
} from "acp-kernel/wire";
import { ResponsesWsHistory } from "../src/responses-ws.ts";
import { METADATA_CANONICAL_SYS_FP, METADATA_SYSTEM_FP } from "../src/fold-reconcile.ts";
import { startServer, type ProxyOptions } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function wsSendAndCollect(ws: WebSocket, frame: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  return await new Promise((resolve, reject) => {
    const events: Record<string, unknown>[] = [];
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      events.push(parsed);
      const t = String(parsed.type ?? "");
      if (t === "response.completed" || t === "response.failed" || t === "response.incomplete" || t === "error") {
        cleanup();
        resolve(events);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WebSocket closed early (code=${code}) after ${events.length} event(s)`));
    };
    const cleanup = () => {
      ws.off("message", onMsg);
      ws.off("error", onErr);
      ws.off("close", onClose);
    };
    ws.on("message", onMsg);
    ws.on("error", onErr);
    ws.on("close", onClose);
    ws.send(JSON.stringify(frame));
  });
}

// ---------------------------------------------------------------------------
// 1. Unit: extractResponsesPreservedPrefix + coreToResponses custom_tool_call
// ---------------------------------------------------------------------------

test("extractResponsesPreservedPrefix captures additional_tools, mcp_list_tools, leading developer/system, and native compaction while skipping mid-history developer and bili forged echoes", () => {
  const input = [
    {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "exec" }] }],
    },
    { type: "message", role: "developer", content: "HEAD_DEVELOPER_PROMPT" },
    { type: "mcp_list_tools", server_label: "blender", tools: [] },
    { type: "message", role: "user", content: "first user turn" },
    // Mid-history developer item — tracked as BiliMessage in SQLite, must NOT be hoisted!
    { type: "message", role: "developer", content: "MID_HISTORY_DEVELOPER_UPDATE" },
    // Native OpenAI encrypted compaction item — opaque, must be preserved
    { type: "compaction", id: "cmp_real_1", encrypted_content: "gAAAAABreal_native_blob" },
    // Bili forged compaction echo — replaced with user message in prepareResponses, must NOT be preserved
    { type: "compaction", id: "fc_bili_1", encrypted_content: "bili:acp:summary_payload" },
    // One-shot trigger — must NOT be preserved
    { type: "compaction_trigger" },
    // Mid-history vendor/tool items — must NOT be hoisted ahead of the conversation
    { type: "local_shell_call", call_id: "shell_1", action: { type: "exec" } },
    { type: "apply_patch_call", call_id: "patch_1", status: "completed" },
    { type: "message", role: "assistant", content: "done" },
  ];

  const prefix = extractResponsesPreservedPrefix(input);
  assert.equal(prefix.length, 4);
  assert.equal(JSON.stringify(prefix).includes("local_shell_call"), false);
  assert.equal(JSON.stringify(prefix).includes("apply_patch_call"), false);
  assert.equal(prefix[0]!.type, "additional_tools");
  assert.equal((prefix[1] as { role?: string; content?: string }).content, "HEAD_DEVELOPER_PROMPT");
  assert.equal(prefix[2]!.type, "mcp_list_tools");
  assert.equal((prefix[3] as { id?: string }).id, "cmp_real_1");
});

test("coreToResponses preserves historical custom_tool_call and custom_tool_call_output from rawResponsesItem even when customToolCallIds is empty (anchored WS delta)", () => {
  const msgs: BiliMessage[] = [
    {
      id: "c1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "exec",
      toolCallId: "call_hist_1",
      text: "echo hi",
      rawResponsesItem: {
        type: "custom_tool_call",
        call_id: "call_hist_1",
        name: "exec",
        input: "echo hi",
        status: "completed",
      },
    },
    {
      id: "c2",
      role: "tool",
      contentType: "tool-result",
      toolName: "exec",
      toolCallId: "call_hist_1",
      text: "hi\n",
      rawResponsesItem: {
        type: "custom_tool_call_output",
        call_id: "call_hist_1",
        output: "hi\n",
      },
    },
  ];

  // Simulate anchored WS delta turn where projection.customToolCallIds only saw the NEW delta turn
  const wire = coreToResponses(msgs, new Set());
  assert.equal(wire.length, 2);
  assert.equal(wire[0]!.type, "custom_tool_call", "historical custom_tool_call must NOT downgrade to function_call");
  assert.equal(wire[1]!.type, "custom_tool_call_output", "historical custom_tool_call_output must NOT downgrade to function_call_output");
});

// ---------------------------------------------------------------------------
// 2. Unit: ResponsesWsHistory anchorOnly retains preservedPrefix, drops bulk input
// ---------------------------------------------------------------------------

test("ResponsesWsHistory.commit keeps preservedPrefix on anchorOnly checkpoints without pinning full input[] and chains across delta turns", () => {
  const prevLimit = process.env.BILI_WS_CHECKPOINT_BYTES;
  process.env.BILI_WS_CHECKPOINT_BYTES = "8192";
  try {
    const history = new ResponsesWsHistory(64 * 1024 * 1024);
    const addTools = {
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "exec" }] }],
    };
    const devMsg = { type: "message", role: "developer", content: "SYSTEM_PROMPT_BODY" };
    const bigReq = {
      model: "gpt-6.3-astra",
      store: false,
      input: [addTools, devMsg, { type: "message", role: "user", content: "P".repeat(20_000) }],
    };
    history.commit(
      bigReq,
      { id: "resp_0", status: "completed", output: [{ type: "custom_tool_call", call_id: "c1", name: "exec", input: "ls" }] },
      { tailSig: "sig_0" },
    );

    const cp0 = history.current();
    assert.ok(cp0, "anchorOnly checkpoint must be pinned");
    assert.equal(cp0!.anchorOnly, true);
    assert.equal("input" in cp0!.request, false, "bulk input[] must NOT stay pinned in RAM");
    assert.equal(cp0!.preservedPrefix?.length, 2);
    assert.equal((cp0!.preservedPrefix![0] as { type?: string }).type, "additional_tools");
    assert.equal((cp0!.preservedPrefix![1] as { content?: string }).content, "SYSTEM_PROMPT_BODY");

    // Chained delta commit inherits preservedPrefix even when request.input is omitted
    history.commit(
      { model: "gpt-6.3-astra", store: false },
      { id: "resp_1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] },
      { tailSig: "sig_1", continuedId: "resp_0", anchorOnly: true },
    );
    const cp1 = history.current();
    assert.equal(cp1?.anchorOnly, true);
    assert.equal(cp1?.preservedPrefix?.length, 2, "chained anchorOnly checkpoint must retain preservedPrefix");
  } finally {
    if (prevLimit === undefined) delete process.env.BILI_WS_CHECKPOINT_BYTES;
    else process.env.BILI_WS_CHECKPOINT_BYTES = prevLimit;
  }
});

// ---------------------------------------------------------------------------
// 3. E2E WebSocket: >checkpointLimitBytes Codex anchorOnly chain preserves
//    additional_tools, leading developer prompt, sysFp/canonFp, custom_tool_call,
//    and compress-loop round 2 across 5 consecutive delta turns
// ---------------------------------------------------------------------------

test("E2E Codex WS >checkpointLimitBytes anchorOnly chain preserves additional_tools, leading developer prompt, canonFp, custom_tool_call, and loop round 2", async () => {
  const dir = tmpDir("bili-ws-prefix-e2e-");
  const prevLimit = process.env.BILI_WS_CHECKPOINT_BYTES;
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  // Shrink checkpoint cap to 32 KiB so a ~48 KiB Turn 0 triggers the exact >128 MiB anchorOnly codepath
  process.env.BILI_WS_CHECKPOINT_BYTES = "32768";
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";

  const seenRequests: Array<{ turn: number; body: Record<string, unknown> }> = [];
  let reqSeq = 0;

  const upstream = http.createServer((_req, res) => { res.writeHead(404).end(); });
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (peer) => {
    peer.on("message", (raw) => {
      const body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const seq = ++reqSeq;
      seenRequests.push({ turn: seq, body });

      const sendEvent = (obj: Record<string, unknown>) => {
        peer.send(JSON.stringify(obj));
      };

      if (seq === 1) {
        // Turn 0 (full > 32 KiB): return a custom_tool_call (exec)
        const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_exec_1", name: "exec", input: "ls -la", status: "completed" };
        sendEvent({ type: "response.created", response: { id: "resp_0", status: "in_progress" } });
        sendEvent({ type: "response.output_item.done", output_index: 0, item });
        sendEvent({
          type: "response.completed",
          response: { id: "resp_0", status: "completed", output: [item], usage: { input_tokens: 12000, output_tokens: 20, total_tokens: 12020 } },
        });
      } else if (seq === 2) {
        // Turn 1 (anchorOnly delta #1), round 1: invoke bili's search_context to trigger adapter-responses round 2!
        const item = { type: "function_call", id: "fc_search_1", call_id: "call_search_1", name: "search_context", arguments: JSON.stringify({ query: "yacht" }), status: "completed" };
        sendEvent({ type: "response.created", response: { id: "resp_1_r1", status: "in_progress" } });
        sendEvent({ type: "response.output_item.done", output_index: 0, item });
        sendEvent({
          type: "response.completed",
          response: { id: "resp_1_r1", status: "completed", output: [item], usage: { input_tokens: 12100, output_tokens: 20, total_tokens: 12120 } },
        });
      } else if (seq === 3) {
        // Turn 1 (anchorOnly delta #1), round 2 (inside proxy loop!): return next custom_tool_call
        const item = { type: "custom_tool_call", id: "ctc_2", call_id: "call_exec_2", name: "exec", input: "blender --version", status: "completed" };
        sendEvent({ type: "response.created", response: { id: "resp_1", status: "in_progress" } });
        sendEvent({ type: "response.output_item.done", output_index: 0, item });
        sendEvent({
          type: "response.completed",
          response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 12200, output_tokens: 20, total_tokens: 12220 } },
        });
      } else {
        // Turns 2..5 (chained anchorOnly deltas): return custom_tool_call so next delta chains cleanly
        const id = `resp_${seq - 2}`;
        const callId = `call_exec_${seq}`;
        const item = { type: "custom_tool_call", id: `ctc_${seq}`, call_id: callId, name: "exec", input: `step ${seq}`, status: "completed" };
        sendEvent({ type: "response.created", response: { id, status: "in_progress" } });
        sendEvent({ type: "response.output_item.done", output_index: 0, item });
        sendEvent({
          type: "response.completed",
          response: { id, status: "completed", output: [item], usage: { input_tokens: 12000 + seq * 100, output_tokens: 20, total_tokens: 12020 + seq * 100 } },
        });
      }
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upPort = (upstream.address() as AddressInfo).port;

  const store = new SessionStore({ enabled: true, dir });
  _setStoreForTest(store);
  setRegistryForTest({});

  const proxy = await startServer({
    port: 0,
    host: "127.0.0.1",
    upstream: `http://127.0.0.1:${upPort}`,
    routes: { [`http://127.0.0.1:${upPort}`]: { models: { "gpt-6.3-astra": { context: 272_000 } } } },
    modelContextLimit: 272_000,
    kernelConfig: defaultConfig(272_000),
    compress: { injectTool: true, injectNudge: false },
    promptCache: { routing: "auto" },
    sessionHeader: "session-id",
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
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  const sessionId = `ws-prefix-e2e-${Date.now()}`;
  const additionalToolsV1 = {
    type: "additional_tools",
    role: "developer",
    tools: [
      {
        type: "namespace",
        name: "functions",
        tools: [
          { type: "function", name: "exec", description: "run shell" },
          { type: "function", name: "wait", description: "wait process" },
          { type: "function", name: "blender_execute_python", description: "blender mcp" },
        ],
      },
    ],
  };
  const additionalToolsV2 = {
    type: "additional_tools",
    role: "developer",
    tools: [
      {
        type: "namespace",
        name: "functions",
        tools: [
          { type: "function", name: "exec", description: "run shell v2" },
          { type: "function", name: "blender_mcp_v2", description: "blender mcp v2" },
        ],
      },
    ],
  };
  const devPromptText = "CODEX_HEAD_DEVELOPER_INSTRUCTIONS::" + "D".repeat(4000);

  const ws = new WebSocket(
    `ws://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}/v1/responses`,
    {
      headers: {
        "user-agent": "codex_cli_rs/0.118.0",
        "session-id": sessionId,
        "openai-beta": "responses_websockets=2026-02-06",
      },
    },
  );
  await once(ws, "open");

  try {
    // Turn 0: Full history > 32 KiB (triggers anchorOnly: true on commit!)
    const ev0 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      input: [
        additionalToolsV1,
        { type: "message", role: "developer", content: devPromptText },
        { type: "message", role: "user", content: "Build the yacht hull: " + "Y".repeat(38_000) },
      ],
    });
    const completed0 = ev0.find((e) => e.type === "response.completed") as { response?: { id?: string } } | undefined;
    assert.ok(completed0?.response?.id, "Turn 0 must complete");
    const resp0Id = completed0!.response!.id!;

    const sessAfter0 = listSessions().find((s) => s.meta.label === sessionId || s.id === sessionId);
    assert.ok(sessAfter0, "session must exist after Turn 0");
    const canonFp0 = (sessAfter0!.metadata[METADATA_CANONICAL_SYS_FP] as { fp?: string } | undefined)?.fp;
    const sysFp0 = (sessAfter0!.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp;
    assert.ok(
      typeof canonFp0 === "string" && canonFp0 !== "4f53cda18c2baa0c",
      `Turn 0 canonFp must reflect real developer prompt, got ${String(canonFp0)}`,
    );
    assert.ok(typeof sysFp0 === "string" && sysFp0.length > 4, `Turn 0 sysFp must be recorded, got ${String(sysFp0)}`);

    // Turn 1 (anchorOnly delta #1 — includes in-stream compress/search_context loop round 1 -> round 2!)
    const ev1 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      previous_response_id: resp0Id,
      input: [{ type: "custom_tool_call_output", call_id: "call_exec_1", output: "yacht_hull.blend" }],
    });
    const completed1 = ev1.find((e) => e.type === "response.completed") as { response?: { id?: string } } | undefined;
    assert.ok(completed1?.response?.id, `Turn 1 delta must complete, got ${JSON.stringify(ev1)}`);
    const resp1Id = completed1!.response!.id!;

    // Turn 2 (chained anchorOnly delta #2)
    const ev2 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      previous_response_id: resp1Id,
      input: [{ type: "custom_tool_call_output", call_id: "call_exec_2", output: "Blender 4.3.0" }],
    });
    const completed2 = ev2.find((e) => e.type === "response.completed") as { response?: { id?: string } } | undefined;
    assert.ok(completed2?.response?.id, `Turn 2 delta must complete, got ${JSON.stringify(ev2)}`);
    const resp2Id = completed2!.response!.id!;

    // Turn 3 (chained anchorOnly delta #3)
    const ev3 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      previous_response_id: resp2Id,
      input: [{ type: "custom_tool_call_output", call_id: "call_exec_4", output: "step 4 ok" }],
    });
    const completed3 = ev3.find((e) => e.type === "response.completed") as { response?: { id?: string } } | undefined;
    assert.ok(completed3?.response?.id, `Turn 3 delta must complete, got ${JSON.stringify(ev3)}`);
    const resp3Id = completed3!.response!.id!;

    // Turn 4 (dynamic additional_tools refresh inside delta frame)
    const ev4 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      previous_response_id: resp3Id,
      input: [additionalToolsV2, { type: "custom_tool_call_output", call_id: "call_exec_5", output: "step 5 ok" }],
    });
    const completed4 = ev4.find((e) => e.type === "response.completed") as { response?: { id?: string } } | undefined;
    assert.ok(completed4?.response?.id, `Turn 4 delta must complete, got ${JSON.stringify(ev4)}`);
    const resp4Id = completed4!.response!.id!;

    // Turn 5 (chained after refresh: must carry ONLY v2 additional_tools + original developer prompt!)
    const ev5 = await wsSendAndCollect(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      previous_response_id: resp4Id,
      input: [{ type: "custom_tool_call_output", call_id: "call_exec_6", output: "step 6 ok" }],
    });
    assert.ok(ev5.some((e) => e.type === "response.completed"), `Turn 5 delta must complete, got ${JSON.stringify(ev5)}`);

    // Verify we actually took the anchored WS delta lane for all 5 continuations (zero fallback replays!)
    assert.equal(sessAfter0!.metadata.wsDeltaTurns, 5, "all 5 continuations must stay on the anchored WS delta lane");
    assert.equal(
      (sessAfter0!.metadata[METADATA_CANONICAL_SYS_FP] as { fp?: string } | undefined)?.fp,
      canonFp0,
      "canonFp must remain identical across every anchorOnly WS delta turn (never 4f53cda18c2baa0c)",
    );
    assert.equal(
      (sessAfter0!.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp,
      sysFp0,
      "sysFp must remain identical across every anchorOnly WS delta turn",
    );

    // 7 upstream requests total: Turn 0 (1), Turn 1 round 1 (2), Turn 1 round 2 (3), Turn 2 (4), Turn 3 (5), Turn 4 (6), Turn 5 (7)
    assert.equal(seenRequests.length, 7, `expected 7 upstream requests (incl. loop round 2), got ${seenRequests.length}`);

    for (const { turn, body } of seenRequests) {
      const input = body.input as ResponseInputItem[];
      assert.ok(Array.isArray(input) && input.length >= 3, `req #${turn}: input must be non-empty array`);

      // Invariant 1: input[0] is ALWAYS additional_tools (never lost, never duplicated!)
      const addToolItems = input.filter((it) => it.type === "additional_tools");
      assert.equal(addToolItems.length, 1, `req #${turn}: expected exactly 1 additional_tools item, got ${addToolItems.length}`);
      assert.equal(input[0]!.type, "additional_tools", `req #${turn}: input[0] must remain additional_tools`);
      const serializedTools = JSON.stringify(input[0]);
      if (turn <= 5) {
        assert.ok(serializedTools.includes("blender_execute_python"), `req #${turn}: missing v1 Codex/Blender tools in additional_tools`);
      } else {
        assert.ok(serializedTools.includes("blender_mcp_v2"), `req #${turn}: missing refreshed v2 tools in additional_tools`);
        assert.ok(!serializedTools.includes("blender_execute_python"), `req #${turn}: stale v1 additional_tools must not linger after refresh`);
      }

      // Invariant 2: input[1] is ALWAYS the developer prompt carrying CODEX_HEAD_DEVELOPER_INSTRUCTIONS
      assert.equal(input[1]!.type, "message", `req #${turn}: input[1] must be developer message`);
      assert.equal((input[1] as { role?: string }).role, "developer", `req #${turn}: input[1] must keep developer role`);
      assert.ok(
        String((input[1] as { content?: unknown }).content).includes("CODEX_HEAD_DEVELOPER_INSTRUCTIONS::"),
        `req #${turn}: leading developer system prompt was lost on anchorOnly/loop turn!`,
      );

      // Invariant 3: on Turn 2+ (req #4+), historical custom_tool_call & custom_tool_call_output from Turn 0/1 MUST stay custom_tool_call* (not function_call*)
      if (turn >= 4) {
        const histExecCall = input.find((it) => (it as { call_id?: string }).call_id === "call_exec_1" && it.type !== "custom_tool_call_output");
        const histExecOut = input.find((it) => (it as { call_id?: string }).call_id === "call_exec_1" && it.type !== "custom_tool_call");
        assert.equal(histExecCall?.type, "custom_tool_call", `req #${turn}: historical call_exec_1 downgraded to ${String(histExecCall?.type)}`);
        assert.equal(histExecOut?.type, "custom_tool_call_output", `req #${turn}: historical call_exec_1 output downgraded to ${String(histExecOut?.type)}`);
      }
    }

    // Also verify Turn 1 round 1 and round 2 had byte-identical developer prompt content!
    const devR1 = (seenRequests[1]!.body.input as Array<{ content?: string }>)[1]!.content;
    const devR2 = (seenRequests[2]!.body.input as Array<{ content?: string }>)[1]!.content;
    assert.equal(devR2, devR1, "Turn 1 compress-loop round 2 developer prompt must be byte-identical to round 1");
  } finally {
    ws.terminate();
    for (const client of wss.clients) client.terminate();
    await Promise.all([
      new Promise<void>((resolve) => { proxy.close(() => resolve()); proxy.closeAllConnections?.(); }),
      new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections?.(); }),
    ]);
    wss.close();
    store.closeQuietly();
    _setStoreForTest(new SessionStore({ enabled: false }));
    if (prevLimit === undefined) delete process.env.BILI_WS_CHECKPOINT_BYTES;
    else process.env.BILI_WS_CHECKPOINT_BYTES = prevLimit;
    if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
    else process.env.BILI_STORAGE_UNIFIED = prevUnified;
    if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
    else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------
// 4. Metadata-only / folded-shadow saves must NOT clobber raw tail_json or
//    last_ingested_seq (root cause of block-unanchored & slow-ingest path=full)
// ---------------------------------------------------------------------------

test("UnifiedShadow.record preserves existing unfolded raw tail_json and delta watermark on folded or undefined lastMessages saves", () => {
  const dir = tmpDir("bili-preserve-raw-tail-");
  try {
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, (r) => r as never);
    assert.ok(shadow, "shadow must open");
    try {
      const state = createInitialState();
      const rawMsgs: CoreMessage[] = Array.from({ length: 20 }, (_, i) => ({
        id: `raw_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `message ${i}`,
      }));
      const base = {
        id: "preserve-raw-sess",
        createdAt: 1_700_000_000_000,
        lastSeen: 1_700_000_001_000,
        meta: { protocol: "responses" as const, upstreamOrigin: "https://example.test" },
        stats: { requests: 1, contextTokens: 1000 },
        metadata: { tag: "turn1" },
        state,
        blockContents: new Map(),
        lastMessages: rawMsgs,
        lastMessagesFolded: false,
      };
      shadow.record(base as never, { lastMessages: rawMsgs, lastMessagesFolded: false });

      shadow.record({
        ...base,
        stats: { requests: 1, contextTokens: 1000, lastInputTokens: 5000 },
        metadata: { tag: "after-fold" },
        lastMessages: rawMsgs.slice(-2),
        lastMessagesFolded: true,
      } as never, undefined, undefined, { preserveStoredRawTail: true });

      shadow.record({
        ...base,
        stats: { requests: 2, contextTokens: 1200, lastInputTokens: 5200 },
        metadata: { tag: "after-delta-usage" },
        lastMessages: undefined,
        lastMessagesFolded: undefined,
      } as never, undefined, undefined, { preserveStoredRawTail: true });

      const syncStore = (shadow as unknown as { sync: { ingestWatermark: (id: string) => { seq: number; tailSeqs: number[] } | null; getSessionRow: (id: string) => { metadataJson: string } | null } }).sync;
      const mark = syncStore.ingestWatermark("preserve-raw-sess");
      assert.ok(mark, "delta watermark must survive metadata-only/folded saves");
      assert.equal(mark!.tailSeqs.length, 20, "all 20 raw tailSeqs must remain intact");
      assert.equal(JSON.parse(syncStore.getSessionRow("preserve-raw-sess")!.metadataJson).tag, "after-delta-usage");

      const deltasBefore = shadow.stats.deltaIngests;
      const rawTurn2: CoreMessage[] = [
        ...rawMsgs,
        { id: "raw_20", role: "user", contentType: "text", text: "turn 2 question" },
        { id: "raw_21", role: "assistant", contentType: "text", text: "turn 2 answer" },
      ];
      shadow.record({ ...base, stats: { requests: 3 }, lastMessages: rawTurn2, lastMessagesFolded: false } as never, {
        lastMessages: rawTurn2,
        lastMessagesFolded: false,
      });
      assert.equal(shadow.stats.deltaIngests, deltasBefore + 1, "next raw turn must hit O(delta) fast path instead of path=full");
      assert.equal(shadow.stats.verifyDrift, 0, "must produce zero false DIGEST DRIFT");
    } finally {
      shadow.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. invariant-judge: inline [bili][resized] note appended to a rescaled
//    tool-result must NOT trigger false I2 mid-history-rewrite violations
// ---------------------------------------------------------------------------

test("judgeInboundOutbound exempts inline [bili][resized] annotation appended to rescaled tool-result messages", () => {
  const inbound: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "render the yacht" },
    { id: "a1", role: "assistant", contentType: "tool-call", toolName: "exec", toolCallId: "call_1", text: "render.py" },
    { id: "t1", role: "tool", contentType: "tool-result", toolName: "exec", toolCallId: "call_1", text: "Script completed Wall time 0.1 seconds Output: ok" },
  ];
  const outbound: CoreMessage[] = [
    inbound[0]!,
    inbound[1]!,
    {
      ...inbound[2]!,
      text: "Script completed Wall time 0.1 seconds Output: ok\n[bili][resized] 本图已降采样/downsampled: now 1024×576 (42KB), original 2560×1440 (680KB).",
    },
  ];
  const verdict = judgeInboundOutbound(inbound, outbound);
  assert.equal(verdict.ok, true, `unexpected false violation on rescaled tool-result: ${JSON.stringify(verdict.violations)}`);
});
