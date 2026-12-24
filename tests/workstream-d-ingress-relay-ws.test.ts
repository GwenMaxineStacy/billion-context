import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once, EventEmitter } from "node:events";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_CONFIG_FILE = path.join(os.tmpdir(), `bili-wsd-absent-${process.pid}.json`);

import { defaultConfig } from "acp-kernel";
import { estimateJsonBytes, serializeJsonToBuffer } from "../src/large-json.ts";
import { DecodedRequestAdmission, LARGE_DECODED_ADMISSION_BYTES } from "../src/request-body-budget.ts";
import {
  startServer,
  _resetRequestWatchdogSeamsForTest,
  _requestWatchdogRearmCountForTest,
  type ProxyOptions,
} from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";
import { ResponsesWsSession, codexResponsesCodec } from "../src/responses-ws.ts";
import { APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_HEADER, APIG_RESIGN_SCHEME, encodeApigCredential, signApigHeaders, type ApigCredential } from "../src/apig-resign.ts";
import { verifySdkHmac } from "./wire-contract-fakes.ts";

// ---------------------------------------------------------------------------
// WS-D1: large-json escape-aware byte estimation + linear nested serialization
// ---------------------------------------------------------------------------

test("WS-D1: estimateJsonBytes accounts for JSON escape expansion so ~240MiB escaped strings never blow V8 string limit", () => {
  // 2000 bytes of quotes and backslashes expand to 4000+ bytes in JSON.stringify
  const escapedHeavy = '"\\'.repeat(1000);
  const actualJsonBytes = Buffer.byteLength(JSON.stringify({ text: escapedHeavy }), "utf8");
  const estimated = estimateJsonBytes({ text: escapedHeavy });
  assert.ok(
    estimated >= actualJsonBytes - 16,
    `estimateJsonBytes (${estimated}) grossly underestimated heavily escaped JSON (${actualJsonBytes} bytes)`,
  );

  // Nested serialization round-trip at small threshold
  let nested: Record<string, unknown> = { leaf: "hello \"world\"\n\\test\u0001" };
  for (let i = 0; i < 30; i++) nested = { level: i, child: nested, pad: "x".repeat(128) };
  const buf = serializeJsonToBuffer(nested, 64);
  assert.deepEqual(JSON.parse(buf.toString("utf8")), nested);
});

// ---------------------------------------------------------------------------
// WS-D2: beginStreamKeepalive must NOT re-arm armRequestWatchdog and must
//        NOT emit SSE comments onto ResponsesWsResponse
// ---------------------------------------------------------------------------

test("WS-D2: beginStreamKeepalive does NOT re-arm armRequestWatchdog on a stalled upstream", async () => {
  const prevIdle = process.env.BILI_STREAM_KEEPALIVE_MS;
  const prevWd = process.env.BILI_REQUEST_WATCHDOG_MS;
  process.env.BILI_STREAM_KEEPALIVE_MS = "150";
  process.env.BILI_REQUEST_WATCHDOG_MS = "600";
  _resetRequestWatchdogSeamsForTest();

  let upstreamRes: http.ServerResponse | undefined;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      upstreamRes = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      // Immediately send one initial SSE frame, then stall forever!
      res.write('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n');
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
    promptCache: { routing: "auto" },
    compress: { injectTool: false, injectNudge: false },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  try {
    const ac = new AbortController();
    const guard = setTimeout(() => ac.abort(), 3000);
    guard.unref?.();
    const started = Date.now();
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acp-session": `wsd2-${Date.now()}` },
      body: JSON.stringify({ model: "gpt-test", max_tokens: 1024, stream: true, messages: [{ role: "user", content: "hello" }] }),
      signal: ac.signal,
    });
    let text = "";
    try {
      for await (const chunk of resp.body!) text += Buffer.from(chunk).toString("utf8");
    } catch {
      /* watchdog closes stream */
    } finally {
      clearTimeout(guard);
    }
    const elapsed = Date.now() - started;
    assert.ok(
      text.includes(": bili-keepalive"),
      `expected keepalive comments while upstream stalled, got body=${JSON.stringify(text)}`,
    );
    assert.ok(
      elapsed < 2200,
      `stalled stream was kept alive forever (${elapsed}ms) because beginStreamKeepalive re-armed armRequestWatchdog! body=${JSON.stringify(text.slice(0, 120))}`,
    );
    assert.equal(
      _requestWatchdogRearmCountForTest(),
      1,
      `only the 1 real upstream SSE chunk should re-arm the watchdog (not synthetic keepalives), got ${_requestWatchdogRearmCountForTest()}`,
    );
  } finally {
    if (prevIdle === undefined) delete process.env.BILI_STREAM_KEEPALIVE_MS;
    else process.env.BILI_STREAM_KEEPALIVE_MS = prevIdle;
    if (prevWd === undefined) delete process.env.BILI_REQUEST_WATCHDOG_MS;
    else process.env.BILI_REQUEST_WATCHDOG_MS = prevWd;
    _resetRequestWatchdogSeamsForTest();
    try { upstreamRes?.destroy(); } catch {}
    proxy.close();
    proxy.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});

// ---------------------------------------------------------------------------
// WS-D3: ResponsesWsSession warmup abort on onClose + no 502 after destroy +
//        malformed SSE data does not throw uncaught out of write()
// ---------------------------------------------------------------------------

test("WS-D3: ResponsesWsSession aborts generate:false warmup on client disconnect and never emits 502 after res.destroy()", async () => {
  // Part A: hung upstream for generate:false warmup -> onClose MUST abort it!
  let warmupRequestClosed = false;
  let upstreamReqSocket: http.IncomingMessage | undefined;
  const hungUpstream = http.createServer((req, _res) => {
    upstreamReqSocket = req;
    req.resume();
    req.on("close", () => {
      warmupRequestClosed = true;
    });
    // Never respond (simulates hung warmup HTTP fallback when WS upgrade returns 404)
  });
  hungUpstream.listen(0, "127.0.0.1");
  await once(hungUpstream, "listening");
  const upPort = (hungUpstream.address() as AddressInfo).port;

  const sentFrames: string[] = [];
  const fakePeer = Object.assign(new EventEmitter(), {
    readyState: 1, // OPEN
    bufferedAmount: 0,
    send: (msg: string) => { sentFrames.push(String(msg)); },
    close: () => { fakePeer.readyState = 3; },
  });
  const fakeSource = {
    url: `/bili/http://127.0.0.1:${upPort}/responses`,
    headers: { host: "127.0.0.1", "session-id": "wsd3-warmup" },
    socket: new EventEmitter(),
  };

  const wsSession = new ResponsesWsSession({
    peer: fakePeer as never,
    source: fakeSource as never,
    upstreamUrl: `http://127.0.0.1:${upPort}/responses`,
    codec: codexResponsesCodec,
    log: () => {},
    dispatch: async () => {},
  });

  try {
    wsSession.onMessage(
      Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5", input: [], generate: false, stream: true })),
      false,
    );
    // Give HTTP fallback request time to reach upstream
    await new Promise((r) => setTimeout(r, 150));
    wsSession.onClose(1001);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      warmupRequestClosed,
      true,
      "client disconnect during generate:false warmup MUST abort the upstream fetch via AbortSignal",
    );
  } finally {
    try { upstreamReqSocket?.destroy(); } catch {}
    hungUpstream.close();
    hungUpstream.closeAllConnections?.();
  }

  // Part B: ResponsesWsResponse destroyed (e.g. interrupt/fallback) + end() must NOT send synthetic 502,
  // and malformed SSE data in write() must NOT throw uncaught SyntaxError.
  const sentFramesB: string[] = [];
  const fakePeerB = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send: (msg: string) => { sentFramesB.push(String(msg)); },
    close: () => { fakePeerB.readyState = 3; },
  });
  let dispatchErr: unknown;
  const wsSessionB = new ResponsesWsSession({
    peer: fakePeerB as never,
    source: { url: "/bili/http://127.0.0.1:9/responses", headers: { host: "127.0.0.1" }, socket: new EventEmitter() } as never,
    upstreamUrl: "http://127.0.0.1:9/responses",
    codec: codexResponsesCodec,
    log: () => {},
    dispatch: async (_req, res) => {
      try {
        // Malformed SSE frame must not throw out of write()
        res.write("data: {malformed-json\n\n");
        // Now destroy response (as interrupt/anchor-fallback does) and then end()
        res.destroy();
        res.end();
      } catch (e) {
        dispatchErr = e;
      }
    },
  });
  wsSessionB.onMessage(
    Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5", input: [{ type: "message", role: "user", content: "hi" }], stream: true })),
    false,
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(dispatchErr, undefined, `malformed SSE block must not throw uncaught out of write(): ${String(dispatchErr)}`);
  assert.equal(
    sentFramesB.some((f) => f.includes("incomplete_response")),
    false,
    `res.destroy() followed by res.end() must NOT emit synthetic 502 incomplete_response: ${JSON.stringify(sentFramesB)}`,
  );
});

// ---------------------------------------------------------------------------
// WS-D4: gzip decompression bomb aborts at 32 MiB when decode budget is full
// ---------------------------------------------------------------------------

test("WS-D4: compressed payload expanding past 32 MiB aborts decompression immediately when budget slots are busy", async () => {
  const prevWait = process.env.BILI_LARGE_DECODE_WAIT_MS;
  process.env.BILI_LARGE_DECODE_WAIT_MS = "30";

  // Build a tiny gzip bomb: ~40 KB compressed -> 36 MiB of spaces/JSON
  const raw36MiB = Buffer.concat([
    Buffer.from('{"model":"gpt-5","messages":[{"role":"user","content":"'),
    Buffer.alloc(36 * 1024 * 1024, 0x61), // 'a'
    Buffer.from('"}]}'),
  ]);
  const gz = zlib.gzipSync(raw36MiB);
  assert.ok(gz.byteLength < 256 * 1024, `expected tiny gzip bomb (<256KB), got ${gz.byteLength}`);

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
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
    promptCache: { routing: "auto" },
    compress: { injectTool: false, injectNudge: false },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  // Occupy both admission slots externally
  const slot1 = new DecodedRequestAdmission();
  const slot2 = new DecodedRequestAdmission();
  slot1.observe(LARGE_DECODED_ADMISSION_BYTES + 1);
  slot2.observe(LARGE_DECODED_ADMISSION_BYTES + 1);

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "x-acp-session": `wsd4-bomb-${Date.now()}`,
      },
      body: gz,
    });
    assert.equal(resp.status, 503, "busy decode budget must reject with 503");
    const errBody = (await resp.json()) as { error?: { type?: string } };
    assert.equal(errBody.error?.type, "request_body_busy");
  } finally {
    slot1.release();
    slot2.release();
    if (prevWait === undefined) delete process.env.BILI_LARGE_DECODE_WAIT_MS;
    else process.env.BILI_LARGE_DECODE_WAIT_MS = prevWait;
    proxy.close();
    proxy.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});

// ---------------------------------------------------------------------------
// WS-D5: Gzipped Zed /completions request decodes BEFORE probing provider
// ---------------------------------------------------------------------------

test("WS-D5: gzipped Zed /completions envelope decodes before wire classification and routes as Zed", async () => {
  let upstreamSawBody = "";
  let upstreamSawEncoding: string | undefined;
  const upstream = http.createServer((req, res) => {
    upstreamSawEncoding = req.headers["content-encoding"];
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      upstreamSawBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end('{"event":{"type":"message_stop"}}\n');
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
    promptCache: { routing: "auto" },
    compress: { injectTool: false, injectNudge: false },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  const threadId = `zed-gz-thread-${Date.now()}`;
  const zedBody = {
    thread_id: threadId,
    prompt_id: "p1",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    provider_request: {
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "hello gzipped zed" }] }],
    },
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(zedBody), "utf8"));

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: gz,
    });
    assert.equal(resp.status, 200);
    await resp.text();
    assert.equal(upstreamSawEncoding, undefined, "decoded Zed body must be processed & forwarded unzipped (not raw gzip passthrough)");
    const parsedOut = JSON.parse(upstreamSawBody) as { thread_id?: string; provider?: string };
    assert.equal(parsedOut.provider, "anthropic");
    assert.equal(parsedOut.thread_id, threadId);
    const created = listSessions().some((s) => s.id.includes(threadId) || s.metadata?.label === threadId);
    assert.equal(created, true, `expected Zed session for thread_id=${threadId} to be recognized and tracked after gzip decode`);
  } finally {
    proxy.close();
    proxy.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});

// ---------------------------------------------------------------------------
// WS-D6: relay.ts applyResign signs AFTER v1Wrap so APIG HMAC matches exact
//        shipped bytes on v1internal routes
// ---------------------------------------------------------------------------

test("WS-D6: APIG resign signature covers the v1internal-wrapped body actually transmitted on the wire", async () => {
  const cred: ApigCredential = { ak: "AK_V1_TEST", sk: "SK_V1_SECRET", token: "tok-v1" };
  let receivedHeaders: http.IncomingHttpHeaders = {};
  let receivedBody = Buffer.alloc(0);
  let receivedPath = "";

  const upstream = http.createServer((req, res) => {
    receivedHeaders = req.headers;
    receivedPath = req.url ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedBody = Buffer.concat(chunks);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] } }));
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
    promptCache: { routing: "auto" },
    compress: { injectTool: false, injectNudge: false },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: {} },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  const v1Url = `http://127.0.0.1:${upPort}/v1internal:generateContent`;
  const v1Envelope = {
    project: "proj-test",
    model: "gemini-2.5-pro",
    request: {
      contents: [{ role: "user", parts: [{ text: "hello v1 signed" }] }],
      generationConfig: { maxOutputTokens: 512 },
    },
  };
  const bodyStr = JSON.stringify(v1Envelope);
  const signedHdrs: Record<string, string> = {
    "content-type": "application/json",
    "x-acp-session": `wsd6-v1sign-${Date.now()}`,
    [APIG_RESIGN_HEADER]: APIG_RESIGN_SCHEME,
    [APIG_RESIGN_CREDENTIAL_HEADER]: encodeApigCredential(cred),
  };
  signApigHeaders(signedHdrs, cred, "POST", v1Url, Buffer.from(bodyStr, "utf8"));

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:generateContent`, {
      method: "POST",
      headers: signedHdrs,
      body: bodyStr,
    });
    assert.equal(resp.status, 200);
    await resp.text();
    const outObj = JSON.parse(receivedBody.toString("utf8")) as { request?: unknown; project?: string };
    assert.ok(outObj.request && outObj.project === "proj-test", "upstream must receive v1internal-wrapped envelope");
    const verified = verifySdkHmac({
      method: "POST",
      url: `http://127.0.0.1:${upPort}${receivedPath}`,
      headers: receivedHeaders,
      body: receivedBody,
      sk: cred.sk,
      ak: cred.ak,
    });
    assert.equal(
      verified.ok,
      true,
      `APIG HMAC signature did NOT verify against v1internal-wrapped wire bytes (signed before v1Wrap!): ${verified.reason ?? "mismatch"}`,
    );
  } finally {
    proxy.close();
    proxy.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});

// ---------------------------------------------------------------------------
// WS-D7: relay.ts makeContinuationRefetch replays compiled wireBody (after
//        compat.roles), NOT raw pre-transform body
// ---------------------------------------------------------------------------

test("WS-D7: degenerate-turn continuation retry sends compiled wireBody (compat.roles applied), not pre-transform body", async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenBodies.push(parsed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (seenBodies.length === 1) {
        // Echo-only turn (render tag stripped -> empty visible turn -> triggers degenerate-turn continuation refetch!)
        res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');
        res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"<acp tokens=\\"247\\" type=\\"text\\">m00155</acp>"},"finish_reason":null}]}\n\n');
        res.write('data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        res.write('data: {"id":"c2","choices":[{"index":0,"delta":{"role":"assistant","content":"recovered"},"finish_reason":"stop"}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      }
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
    promptCache: { routing: "auto" },
    compress: { injectTool: false, injectNudge: false, degenerateRetry: { maxAttempts: 1 } },
    sessionHeader: "x-acp-session",
    log: false,
    debug: false,
    passthrough: false,
    autoUpdate: false,
    compat: { roles: { developer: "system" } },
    streamErrorShape: "protocol",
    passthroughSource: null,
    autoRestartOnUpdate: false,
    updateTag: "latest",
    advisoryCheck: false,
    releaseNotesCheck: false,
    mitm: { enabled: false, domains: [] },
  } as ProxyOptions);
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as AddressInfo).port;

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-acp-session": `wsd7-retry-${Date.now()}`,
      },
      body: JSON.stringify({
        model: "gpt-test",
        max_tokens: 1024,
        stream: true,
        messages: [
          { role: "developer", content: "You are a helpful coding agent." },
          { role: "user", content: "Do the work." },
        ],
      }),
    });
    assert.equal(resp.status, 200);
    await resp.text();
    assert.equal(seenBodies.length, 2, `expected initial request + 1 degenerate continuation retry, got ${seenBodies.length}`);
    const firstMsgs = seenBodies[0].messages as Array<{ role: string }>;
    const retryMsgs = seenBodies[1].messages as Array<{ role: string }>;
    assert.equal(firstMsgs[0].role, "system", "initial request rewrites developer -> system");
    assert.equal(
      retryMsgs[0].role,
      "system",
      `continuation retry MUST replay compiled wireBody (role=system), got role=${retryMsgs[0].role}`,
    );
  } finally {
    proxy.close();
    proxy.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});
