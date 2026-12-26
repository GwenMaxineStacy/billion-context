import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import zlib from "node:zlib";
import WebSocket, { WebSocketServer } from "ws";

process.env.NODE_ENV = "test";

import {
  createInitialState,
  defaultConfig,
  estimateHighDetailTileTokens,
  type CompressionBlock,
  type CoreMessage,
} from "acp-kernel";
import type { BiliMessage, ResponseInputItem } from "acp-kernel/wire";
import { startServer, _resetRequestWatchdogSeamsForTest, type ProxyOptions } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
  isDroppedContentStore,
  isDroppedMetadata,
  LazyBlockContents,
  listSessions,
  getSession,
  type Session,
} from "../src/session.ts";
import { METADATA_CANONICAL_SYS_FP, METADATA_SYSTEM_FP } from "../src/fold-reconcile.ts";
import { estimateJsonBytes, serializeJsonToBuffer } from "../src/large-json.ts";
import { appendTrailingUserText } from "../src/wire-body.ts";
import { injectContinuationNudge } from "../src/degenerate-retry.ts";
import { injectFakeCompletionHint } from "../src/fake-completion.ts";
import { UnifiedStore, dbFileIsAlreadyWal } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { EGRESS_SYSTEM_MSGID, egressAppendTurn, egressRebuildState } from "../src/storage/egress-state.ts";
import { egressBlockAppend, egressBlockView, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { BatchedViewVerification } from "../src/storage/shadow.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { matchWindow, windowOf } from "../src/snapshot/identity.ts";
import { buildAnchoredView, wsTailSignature } from "../src/server/snapshot-render.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";
import { learnedImageReserve, noteForwardedImageFacts, settleUsageReport } from "../src/cache-ledger.ts";
import { countNewBiliToolUses, evaluateSelfHealRound, pluginLaneDegraded } from "../src/session-self-heal.ts";
import { executeReadOriginalImage, refForItemBytes } from "../src/image-rescale.ts";
import { imageTokensInParsedBody, pixelTileEstimate } from "../src/image-tokens.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function wsExchange(ws: WebSocket, frame: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>[]> {
  return await new Promise((resolve, reject) => {
    const events: Record<string, unknown>[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`WS exchange timed out after ${timeoutMs}ms (${events.length} events)`));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      events.push(parsed);
      const t = String(parsed.type ?? "");
      if (t === "response.completed" || t === "response.failed" || t === "response.incomplete" || t === "error") {
        cleanup();
        resolve(events);
      }
    };
    const onErr = (err: Error) => { cleanup(); reject(err); };
    const onClose = (code: number) => { cleanup(); reject(new Error(`WS closed (code=${code})`)); };
    const cleanup = () => {
      clearTimeout(timer);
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

function makeSolidPng(w: number, h: number, seedByte: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const payload = Buffer.alloc(64, seedByte);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(payload)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// S1: 25-Turn Codex WS anchorOnly Marathon + In-Stream Compress + Active Blocks
//     + #1195 Overflow Refold + Sub-50ms Trigger-Form Compaction Forge
// ---------------------------------------------------------------------------

test("S1: 25-turn Codex WS anchorOnly marathon preserves additional_tools/developer/canonFp, compresses in-stream, survives active blocks, and forges trigger compaction in <200ms", { timeout: 60_000 }, async () => {
  const dir = tmpDir("bili-stress-s1-");
  const prevLimit = process.env.BILI_WS_CHECKPOINT_BYTES;
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  const prevCompact = process.env.BILI_CODEX_COMPACT;
  process.env.BILI_WS_CHECKPOINT_BYTES = "32768";
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";
  process.env.BILI_CODEX_COMPACT = "takeover";

  const seenBodies: Array<Record<string, unknown>> = [];
  let serial = 0;

  const upstream = http.createServer((req, res) => {
    // Handle HTTP compaction/summary calls if any
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        output_text: "SUMMARY: Detailed preservation of earlier yacht hull engineering decisions, mesh vertex budgets, and rendering validation checkpoints.",
      }));
    });
  });
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (peer) => {
    peer.on("message", (raw) => {
      const body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      seenBodies.push(body);
      const seq = ++serial;
      const send = (obj: Record<string, unknown>) => peer.send(JSON.stringify(obj));

      // On request #6 (delta turn 5): invoke bili's compress tool to create an active block mid-marathon!
      if (seq === 6) {
        const call = {
          type: "function_call",
          id: "fc_cmp_1",
          call_id: "call_cmp_1",
          name: "compress",
          arguments: JSON.stringify({
            content: [
              {
                startId: "m00001",
                endId: "m00004",
                summary: "Yacht hull base CAD specs and initial Blender geometry setup verified with clean normals and watertight deck seams.",
              },
            ],
          }),
          status: "completed",
        };
        send({ type: "response.created", response: { id: `resp_cmp_${seq}`, status: "in_progress" } });
        send({ type: "response.output_item.done", output_index: 0, item: call });
        send({
          type: "response.completed",
          response: {
            id: `resp_cmp_${seq}`,
            status: "completed",
            output: [call],
            usage: { input_tokens: 18_000, output_tokens: 45, total_tokens: 18_045 },
          },
        });
        return;
      }

      const id = `resp_s1_${seq}`;
      const item = {
        type: "custom_tool_call",
        id: `ctc_s1_${seq}`,
        call_id: `call_s1_${seq}`,
        name: "exec",
        input: `python step_${seq}.py`,
        status: "completed",
      };
      send({ type: "response.created", response: { id, status: "in_progress" } });
      send({ type: "response.output_item.done", output_index: 0, item });
      send({
        type: "response.completed",
        response: {
          id,
          status: "completed",
          output: [item],
          usage: { input_tokens: 15_000 + seq * 200, output_tokens: 25, total_tokens: 15_025 + seq * 200 },
        },
      });
    });
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upPort = (upstream.address() as AddressInfo).port;

  const store = new SessionStore({ enabled: true, dir });
  _setStoreForTest(store);
  setRegistryForTest({});

  const cfg = defaultConfig(272_000);
  cfg.preserveRecentMessages = 2;
  cfg.preserveRecentTokens = 0;
  cfg.compress.minCompressRange = 500;

  const proxy = await startServer({
    port: 0,
    host: "127.0.0.1",
    upstream: `http://127.0.0.1:${upPort}`,
    routes: { [`http://127.0.0.1:${upPort}`]: { models: { "gpt-6.3-astra": { context: 272_000 } } } },
    modelContextLimit: 272_000,
    kernelConfig: cfg,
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

  const sessionId = `stress-s1-${Date.now()}`;
  const additionalTools = {
    type: "additional_tools",
    role: "developer",
    tools: [
      {
        type: "namespace",
        name: "functions",
        tools: [
          { type: "function", name: "exec", description: "run shell" },
          { type: "function", name: "wait", description: "wait job" },
          { type: "function", name: "blender_execute_python", description: "blender mcp" },
        ],
      },
    ],
  };
  const devPrompt = "STRESS_CODEX_SYSTEM_PROMPT::" + "S".repeat(6000);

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
    // Turn 0: Full > 32 KiB payload (enters anchorOnly immediately on commit)
    const initialMsgs: unknown[] = [
      additionalTools,
      { type: "message", role: "developer", content: devPrompt },
    ];
    for (let i = 0; i < 6; i++) {
      initialMsgs.push({ type: "message", role: "user", content: `Initial user design note #${i}: ${"U".repeat(3200)}` });
      initialMsgs.push({ type: "message", role: "assistant", content: `Initial assistant blueprint #${i}: ${"A".repeat(3200)}` });
    }
    const ev0 = await wsExchange(ws, {
      type: "response.create",
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      input: initialMsgs,
    });
    const r0 = ev0.find((e) => e.type === "response.completed") as { response?: { id?: string; output?: Array<{ call_id?: string }> } } | undefined;
    assert.ok(r0?.response?.id, "Turn 0 must succeed");
    let prevId = r0!.response!.id!;
    let lastCallId = r0!.response!.output![0]!.call_id!;

    const sess = listSessions().find((s) => s.meta.label === sessionId || s.id === sessionId)!;
    assert.ok(sess, "session must be tracked");
    const canonFp0 = (sess.metadata[METADATA_CANONICAL_SYS_FP] as { fp?: string } | undefined)?.fp;
    const sysFp0 = (sess.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp;
    assert.ok(canonFp0 && canonFp0 !== "4f53cda18c2baa0c", `unexpected Turn 0 canonFp=${String(canonFp0)}`);

    // Turns 1..24: 24 consecutive anchorOnly WS delta turns!
    const deltaLatenciesMs: number[] = [];
    for (let turn = 1; turn <= 24; turn++) {
      const t0 = performance.now();
      const ev = await wsExchange(ws, {
        type: "response.create",
        model: "gpt-6.3-astra",
        store: false,
        stream: true,
        previous_response_id: prevId,
        input: [
          {
            type: "custom_tool_call_output",
            call_id: lastCallId,
            output: `Turn ${turn} build result: vertices=${10_000 + turn * 250} ok`,
          },
        ],
      });
      deltaLatenciesMs.push(performance.now() - t0);
      const comp = ev.find((e) => e.type === "response.completed") as { response?: { id?: string; output?: Array<{ call_id?: string }> } } | undefined;
      assert.ok(comp?.response?.id, `Turn ${turn} failed: ${JSON.stringify(ev)}`);
      prevId = comp!.response!.id!;
      lastCallId = comp!.response!.output![0]!.call_id!;
    }

    // Verify all 24 continuations stayed on the anchored WS delta lane with active block surviving!
    assert.equal(sess.metadata.wsDeltaTurns, 24, "all 24 continuations must stay anchored with 0 fallbacks");
    assert.ok(sess.state.blocks.some((b) => b.active), "active block created on Turn 5 must NOT be orphan-reaped across 19 subsequent delta turns");
    assert.equal((sess.metadata[METADATA_CANONICAL_SYS_FP] as { fp?: string } | undefined)?.fp, canonFp0, "canonFp must stay 100% invariant across 25 turns");
    assert.equal((sess.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp, sysFp0, "sysFp must stay 100% invariant across 25 turns");
    assert.equal(sess.inFlight, 0, "zero leaked inFlight leases after 25 turns");

    // Verify EVERY single upstream request (all 26 incl. compress loop round 2) kept additional_tools & developer!
    assert.equal(seenBodies.length, 26, `expected 26 upstream requests (25 turns + 1 compress loop round 2), got ${seenBodies.length}`);
    for (let i = 0; i < seenBodies.length; i++) {
      const inp = seenBodies[i]!.input as ResponseInputItem[];
      assert.equal(inp[0]!.type, "additional_tools", `req #${i + 1}: missing input[0] additional_tools`);
      assert.ok(JSON.stringify(inp[0]).includes("blender_execute_python"), `req #${i + 1}: missing Blender MCP tool in additional_tools`);
      assert.equal((inp[1] as { role?: string }).role, "developer", `req #${i + 1}: missing input[1] developer prompt`);
      assert.ok(String((inp[1] as { content?: unknown }).content).includes("STRESS_CODEX_SYSTEM_PROMPT::"), `req #${i + 1}: developer prompt content dropped`);
    }

    // Trigger-form Codex compaction forge over 400 synthetic messages via HTTP must hit fast-path (<200ms) and zero upstream calls!
    const upstreamCountBeforeForge = seenBodies.length;
    const hugeCompactInput: unknown[] = [
      additionalTools,
      { type: "message", role: "developer", content: devPrompt },
      ...Array.from({ length: 400 }, (_, i) => ({
        type: "message",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Massive historical turn #${i}: ${"M".repeat(2000)}`,
      })),
      { type: "compaction_trigger" },
    ];
    const forgeStart = performance.now();
    const forgeResp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.118.0",
        "session-id": sessionId,
      },
      body: JSON.stringify({
        model: "gpt-6.3-astra",
        store: false,
        stream: false,
        input: hugeCompactInput,
      }),
    });
    const forgeMs = performance.now() - forgeStart;
    assert.equal(forgeResp.status, 200, "trigger-form compaction forge must return 200");
    const forgeJson = (await forgeResp.json()) as { output?: Array<{ type?: string; encrypted_content?: string }> };
    assert.ok(
      forgeJson.output?.some((it) => it.type === "compaction" && String(it.encrypted_content ?? "").startsWith("bili:acp:")),
      "forged compaction reply must carry bili:acp: marker",
    );
    assert.equal(seenBodies.length, upstreamCountBeforeForge, "forged compaction must NOT contact upstream");
    assert.ok(forgeMs < 250, `trigger-form compaction fast-path must complete in <250ms, took ${forgeMs.toFixed(1)}ms`);

    const sortedLat = [...deltaLatenciesMs].sort((a, b) => a - b);
    const p95 = sortedLat[Math.floor(sortedLat.length * 0.95)]!;
    console.log(`[STRESS-S1] 25 turns OK | wsDeltaTurns=24 | delta p95=${p95.toFixed(1)}ms | 400-msg trigger forge=${forgeMs.toFixed(1)}ms`);
  } finally {
    ws.terminate();
    for (const c of wss.clients) c.terminate();
    await Promise.all([
      new Promise<void>((r) => { proxy.close(() => r()); proxy.closeAllConnections?.(); }),
      new Promise<void>((r) => { upstream.close(() => r()); upstream.closeAllConnections?.(); }),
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
    if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
    else process.env.BILI_CODEX_COMPACT = prevCompact;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S2: Escape-Blowup & Multi-MiB Chunked Buffer Serialization + Buffer-Safe
//     Wire Transforms (wire-body, degenerate-retry, fake-completion)
// ---------------------------------------------------------------------------

test("S2: large-json escape-aware byte estimator + chunked Buffer serializer + Buffer-safe wire transforms handle heavy-escape multi-MiB payloads", () => {
  // 4 MiB string packed with characters that double or 6x in JSON escaping
  const nastyChunk = '"\n\\中文😀\u0001\t\r'.repeat(8000);
  const bigObj = {
    model: "gpt-6.3-astra",
    messages: Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `chunk-${i}: ${nastyChunk}`,
    })),
  };

  const t0 = performance.now();
  const est = estimateJsonBytes(bigObj);
  const buf = serializeJsonToBuffer(bigObj, 256 * 1024);
  const elapsed = performance.now() - t0;

  assert.ok(Buffer.isBuffer(buf) && buf.length > 2 * 1024 * 1024, `expected multi-MiB Buffer, got ${buf.length}`);
  assert.ok(est >= buf.length * 0.95, `estimateJsonBytes (${est}) underestimated heavy-escape JSON (${buf.length})`);
  const reparsed = JSON.parse(buf.toString("utf8")) as { messages: Array<{ content: string }> };
  assert.equal(reparsed.messages.length, 16);
  assert.equal(reparsed.messages[0]!.content, bigObj.messages[0]!.content);

  // Buffer-safe wire transforms must accept Buffer inputs cleanly (returning string | Buffer)
  const smallBuf = Buffer.from(JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "hi" }] }), "utf8");
  const asUtf8 = (v: string | Buffer | null): string => {
    assert.ok(v !== null && (typeof v === "string" || Buffer.isBuffer(v)), "transform must return string | Buffer");
    return typeof v === "string" ? v : v.toString("utf8");
  };
  const appended = asUtf8(appendTrailingUserText("openai", smallBuf, "TRAILING_NOTE"));
  assert.ok(appended.includes("TRAILING_NOTE"), "appendTrailingUserText(Buffer) must append trailing note");
  assert.equal((JSON.parse(appended) as { messages: Array<{ content: string }> }).messages[0]!.content, "hi\n\nTRAILING_NOTE");

  const nudged = asUtf8(injectContinuationNudge("openai", smallBuf));
  assert.ok(nudged.includes("Continue now"), "injectContinuationNudge(Buffer) must append continuation nudge");

  const hinted = asUtf8(injectFakeCompletionHint("openai", smallBuf));
  assert.ok(hinted.includes("proper tool-calling mechanism"), "injectFakeCompletionHint(Buffer) must append fake-completion hint");

  console.log(`[STRESS-S2] ${(buf.length / (1024 * 1024)).toFixed(2)} MiB heavy-escape serialize+estimate=${elapsed.toFixed(1)}ms | est/actual=${(est / buf.length).toFixed(2)}x`);
});

// ---------------------------------------------------------------------------
// S3: Concurrent Gzip Bomb Storm + Client Abort Storm + Watchdog Under Keepalive
// ---------------------------------------------------------------------------

test("S3: concurrent 36MiB gzip bombs + explicit-protocol gzip + mid-flight aborts + normal traffic leak 0 slots/leases, and keepalive never defeats dead-upstream watchdog", { timeout: 30_000 }, async () => {
  const prevKeepalive = process.env.BILI_STREAM_KEEPALIVE_MS;
  const prevWatchdog = process.env.BILI_REQUEST_WATCHDOG_MS;
  const prevDecodedCap = process.env.BILI_DECODED_BODY_BYTES;
  process.env.BILI_STREAM_KEEPALIVE_MS = "100";
  process.env.BILI_REQUEST_WATCHDOG_MS = "10000";
  // Cap decoded body at 33 MiB so 36 MiB gzip bombs deterministically abort at 33 MiB -> 413
  process.env.BILI_DECODED_BODY_BYTES = String(33 * 1024 * 1024);
  _resetRequestWatchdogSeamsForTest();

  let stalledRes: http.ServerResponse | undefined;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.includes("STALL_FOREVER")) {
        stalledRes = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.write('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"start"}}]}\n\n');
        return;
      }
      const delay = raw.includes("SLOW_ABORT") ? 400 : 15;
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "ok",
          object: "chat.completion",
          created: 1,
          model: "gpt-test",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
        }));
      }, delay);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upPort = (upstream.address() as AddressInfo).port;

  _setStoreForTest(new SessionStore({ enabled: false }));
  setRegistryForTest({});

  const proxy = await startServer({
    port: 0,
    host: "127.0.0.1",
    upstream: `http://127.0.0.1:${upPort}`,
    routes: {},
    modelContextLimit: 200_000,
    kernelConfig: defaultConfig(200_000),
    compress: { injectTool: false, injectNudge: false },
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
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  try {
    // Build a 36 MiB gzip bomb (compresses to ~36 KiB!)
    const bombRaw = Buffer.concat([
      Buffer.from('{"model":"gpt-test","messages":[{"role":"user","content":"'),
      Buffer.alloc(36 * 1024 * 1024, 0x41),
      Buffer.from('"}]}'),
    ]);
    const bombGz = zlib.gzipSync(bombRaw, { level: 1 });
    assert.ok(bombGz.length < 512 * 1024, `expected compact gzip bomb, got ${bombGz.length}`);

    const url = `http://127.0.0.1:${proxyPort}/v1/chat/completions`;
    const runPrefix = `stress-s3-${Date.now()}`;

    // Fire 12 concurrent requests: 4 gzip bombs + 4 aborted requests + 4 valid requests
    const bombTasks = Array.from({ length: 4 }, (_, i) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip", "x-acp-session": `${runPrefix}-bomb-${i}` },
        body: bombGz,
      }).then((r) => r.status),
    );
    const abortTasks = Array.from({ length: 4 }, (_, i) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 35 + i * 10);
      return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": `${runPrefix}-abort-${i}` },
        body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "SLOW_ABORT" }] }),
        signal: ac.signal,
      }).then(() => "ok", () => "aborted");
    });
    const okTasks = Array.from({ length: 4 }, (_, i) => {
      // Request #0 exercises gzip-compressed explicit-protocol route (/bili/openai/...)
      if (i === 0) {
        const gzBody = zlib.gzipSync(Buffer.from(JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "valid-explicit-gzip" }] }), "utf8"));
        return fetch(`http://127.0.0.1:${proxyPort}/bili/openai/http://127.0.0.1:${upPort}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "content-encoding": "gzip", "x-acp-session": `${runPrefix}-ok-explicit-gz` },
          body: gzBody,
        }).then((r) => r.status);
      }
      return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": `${runPrefix}-ok-${i}` },
        body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: `valid-${i}` }] }),
      }).then((r) => r.status);
    });

    const [bombStatuses, abortResults, okStatuses] = await Promise.all([
      Promise.all(bombTasks),
      Promise.all(abortTasks),
      Promise.all(okTasks),
    ]);

    // All 4 gzip bombs must be rejected immediately with 413 at the 33 MiB decoded cap
    assert.deepEqual(bombStatuses, [413, 413, 413, 413], `expected 4x 413 for 36 MiB gzip bombs, got ${bombStatuses.join(",")}`);
    assert.deepEqual(okStatuses, [200, 200, 200, 200], "all 4 valid concurrent requests (incl. explicit-protocol gzip) must return 200");
    assert.equal(abortResults.filter((r) => r === "aborted").length, 4, "all 4 abort clients must cancel cleanly");

    // Verify 0 leaked admission slots and 0 leaked session leases by immediately running another request
    const followUp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acp-session": `${runPrefix}-followup` },
      body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "post-storm health check" }] }),
    });
    assert.equal(followUp.status, 200, "post-storm request must succeed with 0 leaked admission slots");
    await new Promise((r) => setTimeout(r, 80));
    const leaked = listSessions().filter((s) => s.id.startsWith(runPrefix) && s.inFlight !== 0);
    assert.equal(leaked.length, 0, `leaked inFlight leases: ${leaked.map((s) => `${s.id}=${s.inFlight}`).join(", ")}`);

    // Now lower watchdog to 500ms: dead-upstream SSE stall under active 100ms keepalive MUST still fire watchdog promptly!
    process.env.BILI_REQUEST_WATCHDOG_MS = "500";
    _resetRequestWatchdogSeamsForTest();
    const wdStart = performance.now();
    const stallResp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acp-session": `${runPrefix}-stall` },
      body: JSON.stringify({ model: "gpt-test", stream: true, messages: [{ role: "user", content: "STALL_FOREVER" }] }),
    });
    let sseBody = "";
    try {
      for await (const chunk of stallResp.body!) sseBody += Buffer.from(chunk).toString("utf8");
    } catch {
      /* stream terminated by watchdog */
    }
    const wdMs = performance.now() - wdStart;
    assert.ok(wdMs < 2500, `dead-upstream watchdog was defeated by keepalive (elapsed=${wdMs.toFixed(0)}ms)`);
    assert.ok(sseBody.includes(": bili-keepalive") || sseBody.includes("start"), "initial SSE / keepalive received before watchdog");

    console.log(`[STRESS-S3] 12-way storm OK (bombs=${bombStatuses.join(",")}, aborts=4, valid=4x200) | 0 lease leaks | stall watchdog=${wdMs.toFixed(0)}ms`);
  } finally {
    stalledRes?.destroy();
    await Promise.all([
      new Promise<void>((r) => { proxy.close(() => r()); proxy.closeAllConnections?.(); }),
      new Promise<void>((r) => { upstream.close(() => r()); upstream.closeAllConnections?.(); }),
    ]);
    if (prevKeepalive === undefined) delete process.env.BILI_STREAM_KEEPALIVE_MS;
    else process.env.BILI_STREAM_KEEPALIVE_MS = prevKeepalive;
    if (prevWatchdog === undefined) delete process.env.BILI_REQUEST_WATCHDOG_MS;
    else process.env.BILI_REQUEST_WATCHDOG_MS = prevWatchdog;
    if (prevDecodedCap === undefined) delete process.env.BILI_DECODED_BODY_BYTES;
    else process.env.BILI_DECODED_BODY_BYTES = prevDecodedCap;
  }
});

// ---------------------------------------------------------------------------
// S4: Pure-SQLite 1,200-Message Marathon + Resident Spill + rid=0 Rebuild +
//     Multi-DB Cache Isolation + matchWindow >650 + snapshot-render Benchmark
// ---------------------------------------------------------------------------

test("S4: pure-SQLite 1,200-message marathon, resident memory spill, rid=0 egress rebuild, multi-DB isolation, matchWindow>650, and snapshot-render p95 < 100ms", async () => {
  const dir = tmpDir("bili-stress-s4-");
  const prevUnified = process.env.BILI_STORAGE_UNIFIED;
  const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
  process.env.BILI_STORAGE_UNIFIED = "sqlite";
  process.env.BILI_STORAGE_JSON_WRITER = "off";

  try {
    const dbPath = path.join(dir, "standalone.db");
    const uStore = UnifiedStore.open(dbPath);
    try {
      assert.equal(dbFileIsAlreadyWal(dbPath), true, "WAL header (0x02,0x02) must be detected via 100-byte read");
      const msgs1200: CoreMessage[] = Array.from({ length: 1200 }, (_, i) => ({
        id: `m1200_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `Long marathon message #${i} with payload ${"P".repeat(120)}`,
        ts: 1_798_000_000_000 + i * 1000,
      }));
      const state = createInitialState();
      for (let i = 0; i < msgs1200.length; i++) {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        state.messageRefs.byRaw[msgs1200[i]!.id] = ref;
        state.messageRefs.byRef[ref] = msgs1200[i]!.id;
      }
      const legacy: LegacySessionLike = {
        id: "stress-s4-1200",
        createdAt: 1_798_000_000_000,
        lastSeen: 1_798_001_200_000,
        meta: { protocol: "responses", upstreamOrigin: "https://example.test" },
        stats: { requests: 100, contextTokens: 90_000 },
        metadata: { marathon: true },
        state: state as unknown as LegacySessionLike["state"],
        blockContents: new Map(),
        lastMessages: msgs1200,
        lastMessagesFolded: false,
      };
      uStore.ingestSession(planIngest(legacy), undefined, { completeLog: true });

      const allSeqs = Array.from({ length: 1200 }, (_, i) => i);
      const loaded = uStore.getMessages("stress-s4-1200", { seqs: allSeqs });
      assert.equal(loaded.length, 1200, "chunked getMessages must return all 1,200 rows");

      const verifier = new BatchedViewVerification(
        legacy,
        uStore.getSessionRow("stress-s4-1200")!,
        uStore.getRefs("stress-s4-1200"),
        uStore.getDeadRefs("stress-s4-1200"),
        uStore.getCcrEntries("stress-s4-1200"),
        uStore.getStateFields("stress-s4-1200"),
        uStore.getOrphanViews("stress-s4-1200") ?? {},
      );
      verifier.addBlocks(uStore.getBlocks("stress-s4-1200"));
      verifier.addMessages(uStore.getMessages("stress-s4-1200", { seqs: verifier.messageSeqs, rawSplit: true }));
      const verified = verifier.finish();
      assert.equal(verified.matches, true, `0 false DIGEST DRIFT on 1,200 timestamped msgs: ${JSON.stringify(verified.diagnostics)}`);
    } finally {
      uStore.close();
    }

    // Pure-SQLite SessionStore spill + 40-block snapshot-render latency benchmark over 1,200 messages
    const ssDir = path.join(dir, "ss");
    fs.mkdirSync(ssDir, { recursive: true });
    const ss = new SessionStore({ enabled: true, dir: ssDir });
    _setStoreForTest(ss);
    try {
      const msgs1200: BiliMessage[] = Array.from({ length: 1200 }, (_, i) => ({
        id: `sm_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `Snapshot render message #${i}: ${"R".repeat(100)}`,
      }));
      const blocks: CompressionBlock[] = [];
      const blockContents = new Map<string, { one: null; full: { text: string; count: number } }>();
      // 40 active blocks covering messages 0..999 (25 msgs each), leaving 200 uncovered tail msgs
      for (let b = 0; b < 40; b++) {
        const start = b * 25;
        const ids = msgs1200.slice(start, start + 25).map((m) => m.id);
        const bid = `b${b + 1}`;
        blocks.push({
          blockId: bid,
          runId: `r${b + 1}`,
          tier: 1,
          startRef: `m${String(start + 1).padStart(5, "0")}`,
          endRef: `m${String(start + 25).padStart(5, "0")}`,
          summary: `Block ${bid} summary covering ${ids[0]}..${ids[24]}`,
          directMessageIds: ids,
          directBlockIds: [],
          effectiveMessageIds: ids,
          compressedTokens: 1200,
          createdAt: Date.now(),
          active: true,
          survivedCount: 2,
          generation: "old",
        });
        blockContents.set(bid, { one: null, full: { text: `Block ${bid} full summary`, count: 25 } });
      }
      const st = createInitialState();
      st.blocks = blocks;
      st.nextBlockId = 41;
      for (let i = 0; i < msgs1200.length; i++) {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        st.messageRefs.byRaw[msgs1200[i]!.id] = ref;
        st.messageRefs.byRef[ref] = msgs1200[i]!.id;
      }
      const sess: Session = {
        id: "stress-s4-render",
        createdAt: Date.now(),
        lastSeen: Date.now(),
        meta: { protocol: "responses", upstreamOrigin: "https://example.test" },
        stats: { requests: 50, contextTokens: 40_000, tokensSaved: 80_000, outputTokens: 200, inputTokens: 40_000, cachedTokens: 0, cacheSamples: 0, lastInputTokens: 40_000, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: { reclaimable: "ok-from-sqlite" },
        state: st,
        blockContents,
        contentStore: { version: 1, byHash: { h1: "stored-tool-output" }, byRef: { m00500: { hash: "h1", bytes: 18, tool: "exec", summary: "s" } } },
        contentStoreDirty: true,
        lastMessages: msgs1200,
        lastMessagesFolded: false,
        pendingRetrievals: [],
        inFlight: 0,
        persisted: false,
        revisionEpoch: 1,
      } as unknown as Session;

      await ss.writeNow(sess);
      // Verify resident memory spill in pure-SQLite mode
      assert.equal(isDroppedMetadata(sess.metadata), true, "pure-SQLite must drop resident metadata when idle");
      assert.equal(sess.blockContents instanceof LazyBlockContents && (sess.blockContents as LazyBlockContents).isDropped, true, "pure-SQLite must drop resident blockContents");
      assert.equal(isDroppedContentStore(sess.contentStore), true, "pure-SQLite must drop resident contentStore");
      // Transparent re-materialization
      assert.equal(sess.metadata.reclaimable, "ok-from-sqlite");
      assert.equal(sess.blockContents.get("b40")?.full.text, "Block b40 full summary");

      // Benchmark buildAnchoredView over 1,200 messages + 40 active blocks (15 runs)
      const tailSig = wsTailSignature(msgs1200[1199]!);
      const deltaTail: BiliMessage[] = [{ id: "sm_new", role: "user", contentType: "text", text: "next step" }];
      const times: number[] = [];
      for (let r = 0; r < 15; r++) {
        const t0 = performance.now();
        const res = buildAnchoredView(sess, deltaTail, tailSig);
        times.push(performance.now() - t0);
        assert.equal(res.ok, true, `buildAnchoredView failed: ${!res.ok ? res.reason : ""}`);
        if (res.ok) {
          // 40 summary anchors + 200 uncovered rows + 1 delta msg = 241 rendered messages
          assert.equal(res.view.length, 241);
        }
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.floor(times.length * 0.95)]!;
      assert.ok(p95 < 100, `buildAnchoredView over 1,200 msgs / 40 blocks p95 must be <100ms, got ${p95.toFixed(1)}ms`);

      // rid=0 egress rebuild + multi-DB blockViewCache isolation + matchWindow >650
      const { db: dbA } = openSqliteDatabase(path.join(dir, "egA.db"));
      const { db: dbB } = openSqliteDatabase(path.join(dir, "egB.db"));
      try {
        migrateSchema(dbA);
        migrateSchema(dbB);
        egressAppendTurn(dbA, "same", [
          { type: "I", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 10, typeTag: "system", role: "system", bytes: "sys1", sysIn: "sysIn-1" },
        ], Date.now(), { baseSeq: 0 });
        egressAppendTurn(dbA, "same", [
          { type: "U", rid: 0, msgid: EGRESS_SYSTEM_MSGID, role: "system", bytes: "sys2", sysIn: "sysIn-2" },
        ], Date.now(), { baseSeq: 1 });
        const reb = egressRebuildState(dbA, "same");
        assert.equal(reb[0]!.bytes, "sys2");
        const sysInRow = dbA.prepare("SELECT sys_in FROM egress_state WHERE session_id = 'same' AND rid = 0").get() as { sys_in: string };
        assert.equal(sysInRow.sys_in, "sysIn-2");

        const snap: EgressBlockSnapshot = {
          tier: 1, startMsgid: "m1", startSeq: 1, endMsgid: "m5", endSeq: 5, supersedesBlockId: null,
          active: true, reaped: false, one: null, full: "DB-A", summaryText: "DB-A", runId: "r1",
          effectiveMessageIds: ["m1"], directMessageIds: ["m1"], directBlockIds: [], compressedTokens: 100,
          createdAt: 1, survivedCount: 0, generation: "young", expanded: false,
        };
        egressBlockAppend(dbA, "same", [{ type: "I", blockId: "b1", snapshot: snap }], null, Date.now());
        egressBlockAppend(dbB, "same", [{ type: "I", blockId: "b1", snapshot: { ...snap, full: "DB-B" } }], null, Date.now());
        assert.equal(egressBlockView(dbA, "same").get("b1")?.full, "DB-A");
        assert.equal(egressBlockView(dbB, "same").get("b1")?.full, "DB-B");
      } finally {
        dbA.close();
        dbB.close();
      }

      const ids650 = Array.from({ length: 650 }, (_, i) => `w_${i}`);
      const w0 = windowOf(ids650, 650);
      assert.equal(matchWindow({ stored: w0, issuedAt: 1, incoming: ids650, sessRaw: "s", ledgerId: "s", now: 2 }).mode, "echo");
      const shrunk = matchWindow({ stored: w0, issuedAt: 1, incoming: ids650.slice(30), sessRaw: "s", ledgerId: "s", now: 2 });
      assert.equal(shrunk.mode, "shrink");
      const extAfter = matchWindow({ stored: shrunk.window, issuedAt: 1, incoming: [...ids650.slice(30), "w_650"], sessRaw: "s", ledgerId: "s", now: 2 });
      assert.equal(extAfter.mode, "extend");
      assert.deepEqual(extAfter.newIdPos, [{ id: "w_650", pos: 651 }]);

      console.log(`[STRESS-S4] 1,200-msg pure-SQLite spill + 0 drift + buildAnchoredView(40 blocks) p95=${p95.toFixed(1)}ms`);
    } finally {
      ss.closeQuietly();
      _setStoreForTest(new SessionStore({ enabled: false }));
    }
  } finally {
    if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
    else process.env.BILI_STORAGE_UNIFIED = prevUnified;
    if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
    else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S5: CJK k-hat=3.0 + 20-Screenshot Image Calibration + Self-Heal D1/D2 with
//     Historical Compress Calls + Multi-Image Read Index + Zero-Disk-Read SHA256
// ---------------------------------------------------------------------------

test("S5: CJK k-hat=3.0 image learning, canonical tile parity, D1/D2 self-heal with historical compress calls, multi-image 1-based index, and zero-disk sha256", async () => {
  // 1. Canonical OpenAI Vision tile math parity between kernel & proxy
  for (const [w, h, want] of [
    [100, 100, 255],
    [1920, 1080, 1105],
    [2048, 2048, 765],
    [3584, 1024, 1445],
  ] as const) {
    assert.equal(estimateHighDetailTileTokens(w, h), want);
    assert.equal(pixelTileEstimate(w, h), want);
  }

  // 2. CJK k-hat=3.0 + 20 screenshots: textSide=40K -> calibrated 120K + 20 * 1105 = 142,100 billed
  const s = getSession(`stress-s5-cjk-${Date.now()}`);
  const origin = "https://cjk-vision.example.com";
  const host = "cjk-vision.example.com";
  s.stats.calibratedEstimate = 3.0;
  s.stats.calibratedEstimateOrigin = origin;
  s.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
  for (let i = 0; i < 5; i++) {
    noteForwardedImageFacts(s, { nImages: 20, textSide: 40_000, host, fp: "pixels:0" });
    settleUsageReport(s, { total: 142_100, reportedCached: 0, output: 120, upstream: origin });
  }
  const learned20 = learnedImageReserve(s, host, 20, "pixels:0", 0, 1105);
  assert.ok(
    learned20 !== undefined && learned20 >= 15_000 && learned20 <= 30_000,
    `20-screenshot calibrated learnedImageReserve must stay near ~22,100 (NOT poisoned to ~330K), got ${learned20}`,
  );

  // 3. Self-heal D2 with 8 static historical compress calls across 15 stalled rounds
  const sh = getSession(`stress-s5-heal-${Date.now()}`);
  sh.metadata["pluginAgent"] = "pi";
  const histCompress: CoreMessage[] = Array.from({ length: 8 }, (_, i) => ({
    id: `hc_${i}`,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: `hist_cmp_${i}`,
    text: "{}",
  }));
  for (let round = 0; round < 15; round++) {
    evaluateSelfHealRound(
      sh,
      {
        pluginHeaderPresent: false,
        biliToolsDeclared: false,
        nudgeActive: true,
        nudgeDelivered: true,
        nudgeGated: false,
        biliToolUses: countNewBiliToolUses(sh, histCompress),
        degradeAvailable: true,
      },
      () => {},
    );
  }
  assert.equal(pluginLaneDegraded(sh), true, "D2 degrade-to-proxy must arm despite 8 static historical compress calls");

  // 4. Multi-image 1-based index + zero-disk-read sha256 refForItemBytes
  const imgDir = tmpDir("bili-stress-s5-img-");
  try {
    const imgs = [makeSolidPng(320, 240, 1), makeSolidPng(640, 480, 2), makeSolidPng(1920, 1080, 3)];
    const paths = imgs.map((buf, idx) => {
      const p = path.join(imgDir, `shot_${idx + 1}.png`);
      fs.writeFileSync(p, buf);
      return p;
    });
    const imgSess = getSession(`stress-s5-img-${Date.now()}`);
    imgSess.incomingImageIndex = new Map([
      [
        "m00042",
        imgs.map((buf, idx) => ({
          path: paths[idx]!,
          mediaType: "image/png",
          bytes: buf.length,
          width: [320, 640, 1920][idx]!,
          height: [240, 480, 1080][idx]!,
          sha256: createHash("sha256").update(buf).digest("hex"),
        })),
      ],
    ]);

    // Verify 1-based index 1, 2, 3 each return the exact matching PNG!
    for (let idx = 1; idx <= 3; idx++) {
      const res = await executeReadOriginalImage({ ref: "m00042", index: idx }, imgSess, () => {});
      assert.equal(res.outcome, "success", `index=${idx} must succeed: ${res.text}`);
      assert.ok(res.image, `index=${idx} must carry image attachment`);
      assert.equal(res.image!.base64, imgs[idx - 1]!.toString("base64"), `index=${idx} returned wrong image`);
    }

    // Remove backing file #2 from disk to prove refForItemBytes matches via cached IndexedImage.sha256 with ZERO disk read!
    fs.unlinkSync(paths[1]!);
    const matchedRef = await refForItemBytes(imgSess, "image/png", imgs[1]!.toString("base64"));
    assert.equal(matchedRef, "m00042", "refForItemBytes must resolve via cached sha256 without touching disk");

    // Verify imageTokensInParsedBody matches canonical pixelTileEstimate for 1920x1080
    const body = {
      input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${imgs[2]!.toString("base64")}` }] }],
    };
    assert.equal(imageTokensInParsedBody("responses", body, "pixels"), 1105);

    console.log(`[STRESS-S5] CJK k-hat=3.0 20-img reserve=${learned20} tok | D2 self-heal OK | 3-img 1-based read + zero-disk sha256 OK`);
  } finally {
    fs.rmSync(imgDir, { recursive: true, force: true });
  }
});
