import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { test } from "node:test";
import { renderNudgeText } from "acp-kernel";

const ledger = new URL("../scripts/gate/ledger/", import.meta.url);
const { createStubServer } = await import(new URL("stubs/upstream.mjs", ledger).href);
const { stubDshPlan } = await import(new URL("drivers/_stub-dsh.mjs", ledger).href);

type Step = { label: string; prompt?: string };
const workDir = "/tmp/语料/MiXeD";
const steps = (ew: string): Step[] => stubDshPlan({ cell: { ew }, workDir }, () => {}).steps;
const user = (content: unknown) => ({ role: "user", type: "message", content });
const part = (text: string) => ({ type: "input_text", text });
const tag = (id: number, tokens = 5) =>
  '\x3cacp tokens="' + tokens + '" type="text"\x3em' + String(id).padStart(5, "0") + "\x3c/acp\x3e\n";
const refs = [1, 8, 10].map(id => ({ role: "assistant", content: tag(id) + "done" }));
const plan = (count: number, start = 1) =>
  Array.from({ length: count }, (_, i) => "read /x (offset " + (start + i) + ", limit 1)").join("\n");
const result = (call_id: string) => ({ type: "function_call_output", call_id, output: "ok" });

function nudge(growth: number, emergency = false) {
  return renderNudgeText({
    shouldInject: true, reason: "growth", tier: 1, contextUsage: 0.8, compressibleRanges: [],
    contextBreakdown: { system: 0, tool: growth, summaries: 0, code: 0, text: 0, total: growth, growth },
    breakdown: {
      usage: 0.8, growth, growthReference: 0, effectiveThreshold: 0, nudgeGrowthTokens: 0,
      growthFloor: 0, hasPendingNudge: 1, overLimit: 0, emergencyOverride: Number(emergency),
      pendingT1: growth, pendingT2: 0, pendingT3: 0, maxPending: growth,
    },
  }, undefined, {}, "responses").text;
}

function offlineStub() {
  const { srv, state }: {
    srv: Server;
    state: { turnReads: number; readIssued: Set<string>; stubEvents: { kind: string }[] };
  } = createStubServer();
  function send(url: string, body: unknown) {
    const req = Object.assign(new EventEmitter(), { url });
    let payload = "";
    srv.emit("request", req, {
      writeHead(status: number) { assert.equal(status, 200); },
      end(bytes: string) { payload = bytes; },
    });
    req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
    assert.ok(payload);
    return payload;
  }
  function ir(input: unknown, stream = false) {
    const raw = send("/v1/responses", { input, stream });
    const body = stream
      ? JSON.parse(raw.split("event: response.completed\ndata: ")[1]).response
      : JSON.parse(raw);
    assert.equal(body.status, "completed");
    return body.output[0] as { type: string; name?: string; arguments: string; call_id: string };
  }
  return { send, ir, state };
}

test("DSH IR title quotes and trailing injected context do not replace the first human read plan", () => {
  const { ir, send, state } = offlineStub();
  const prompt = steps("IR").find(step => step.label === "t1")!.prompt!;
  const title = [{ role: "system", content: "Create a concise title for an AI coding-assistant session from the supplied human messages." },
    user("Generate the session title from this JSON array of human messages:\n" + JSON.stringify([{ seq: 8, text: prompt }]))];
  const context: unknown[] = [user(tag(1) + prompt), user(tag(2) + "<system-reminder>\nWorkspace instructions\n</system-reminder>"),
    user(tag(3) + "Current runtime context. This snapshot supersedes earlier runtime context."),
    user(tag(4) + "<system-reminder>\nA skill is a reusable set of instructions.\n</system-reminder>")];
  assert.equal(ir(title, true).type, "message");
  for (let i = 1; i <= 13; i++) {
    const next = ir(context, true);
    assert.equal(next.name, "read");
    assert.equal(state.turnReads, i);
    if (i === 3) {
      assert.equal(ir(title, true).type, "message");
      assert.equal(ir([{ ...title[0], role: "developer" }, title[1]]).type, "message");
      const summary = send("/v1/responses", { instructions: "Compression Philosophy:\nSummarize previous messages.",
        input: [user("Historical text")], stream: false });
      assert.match(summary, /stub-summary:/);
      assert.equal(state.turnReads, i);
    }
    context.push(result(next.call_id));
  }
  assert.equal(ir(context).type, "message");
  assert.equal(state.readIssued.size, 13);
});

test("AM separates title, standing compression rules and billing-prefixed summary from real reads", () => {
  const { send, state } = offlineStub();
  const sys = (text: string) => ({ type: "text", text });
  const philosophy = sys("Compression Philosophy:\n- All compression serves the primary task");
  const prompt = user(plan(13));
  const url = "/v1/messages";
  const title = { system: [sys("Create a concise title for an AI coding-assistant session.")],
    messages: [user("Generate a title from " + JSON.stringify([prompt]))] };
  const normal = { system: [sys("You are an AI agent."), philosophy], tools: [{ name: "read" }], messages: [prompt] };
  const summary = { system: [sys("x-anthropic-billing-header: cc_version=2.0"), philosophy], messages: [prompt] };
  send(url, title);
  for (let i = 0; i < 13; i++) {
    send(url, i === 0 ? normal : { ...normal, messages: [prompt,
      { role: "assistant", content: [{ type: "tool_use", id: "r" + i, name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r" + i, content: "ok" }] }] });
    if (i === 3) {
      send(url, title);
      assert.match(send(url, summary), /stub-summary:/);
      assert.match(send(url, { ...summary, system: philosophy.text }), /stub-summary:/);
    }
    assert.equal(state.turnReads, i + 1);
  }
  assert.equal(state.readIssued.size, 13);
  assert.deepEqual(state.stubEvents.slice(0, 7).map(e => e.kind), ["title", "read", "read", "read", "read", "title", "summary"]);
});

for (const ew of ["IC", "IR", "ir", "Ir", "AM"]) {
  test(ew + " S0 plans have disjoint 13/40/46 reads and six answer turns", () => {
    const prompts = steps(ew).filter(s => s.prompt);
    assert.deepEqual(prompts.map(s => s.label), ["t1", "t2", "t2b", "t5a", "t5b", "t6"]);
    assert.deepEqual(prompts.map(s => s.prompt!.split("\n").filter(line => line.startsWith("read ")).length),
      [13, 40, 0, 46, 0, 0]);
    assert.ok(prompts[3].prompt!.includes("read " + workDir + "/corpus5.md (offset 1401, limit 35)"));
  });
}

for (const [inject, truncate] of [[false, false], [true, false], [false, true], [true, true]]) {
  test("IR S0 streaming, sparse refs, changing reminders=" + inject + ", truncated t5a=" + truncate, () => {
    const { ir, state } = offlineStub();
    const history: unknown[] = [];
    const reads: unknown[] = [];
    const compress: number[] = [];
    let id = 0;
    for (const step of steps("IR")) {
      if (!step.prompt) continue;
      const at = history.length;
      const header = tag(++id);
      history.push(user([part(header), part(step.prompt)]));
      for (let round = 0; ; round++) {
        assert.ok(round < 50, step.label);
        const tail = inject && round >= 22 && round <= 25
          ? [user(round % 2 ? nudge(round * 1000) : [part(nudge(round * 1000, true))])] : [];
        if (truncate && step.label === "t5a" && reads.length === 13 + 40 + 41) {
          history[at] = user([part(header), part(step.prompt.split("\n").slice(0, 42).join("\n"))]);
        }
        const reply = ir([...history, ...tail], true);
        if (reply.type === "message") {
          history.push({ role: "assistant", content: tag(++id) + "done" });
          break;
        }
        assert.equal(reply.type, "function_call");
        if (reply.name === "read") reads.push(JSON.parse(reply.arguments));
        else {
          assert.equal(reply.name, "compress");
          compress.push(reads.length);
          const [range] = JSON.parse(JSON.parse(reply.arguments).content);
          assert.match(range.startId, /^m\d{5}$/);
          assert.match(range.endId, /^m\d{5}$/);
          assert.ok(range.startId < range.endId);
        }
        history.push(reply, result(reply.call_id));
        id += 2;
      }
    }
    assert.deepEqual(reads, [13, 86].flatMap((count, index) => Array.from({ length: count },
      (_, i) => ({ path: workDir + (index ? "/corpus5.md" : "/corpus.md"), offset: 1 + 35 * i, limit: 35 }))));
    assert.equal(state.readIssued.size, 99);
    assert.deepEqual(compress, [13 + 24, 13 + 40 + 24]);
    assert.equal(state.stubEvents.length, 107);
  });
}

test("IR ignores only transient and non-text items, across content encodings", () => {
  const { ir, state } = offlineStub();
  const text = plan(46);
  for (let i = 0; i < 23; i++) assert.equal(ir([...refs, user(text)]).name, "read");
  const prompt = { role: "user", input_content: [part(tag(12, 123)), part(text)] };
  assert.equal(ir([...refs, prompt, user([{ type: "input_image" }]), user(" "), user(nudge(1000))]).name, "read");
  assert.equal(state.turnReads, 24);
  assert.equal(ir([...refs, user([part(text)]), user([part(nudge(2000, true))])]).name, "compress");
  assert.equal(ir([...refs, user(text)]).name, "read");
  assert.equal(state.turnReads, 1);
});

test("IR keeps the real prompt across context tool replies and case variations", () => {
  const { send, ir, state } = offlineStub();
  const prompt = user(plan(25));
  const body = send("/v1/responses", {
    input: [prompt],
    tools: [{ name: "read", parameters: { properties: { filePath: {}, startLine: {}, count: {} } } }],
  });
  assert.deepEqual(JSON.parse(JSON.parse(body).output[0].arguments), { filePath: "/x", startLine: 1, count: 1 });
  const context = [
    { type: "function_call", name: "acp_status", call_id: "ctx" },
    { ...result("ctx"), output: "Context limit reached\n" + plan(1, 900) },
    user([{ type: "tool_result", content: plan(1, 901) }]),
    user([part("THIS IS AN EFFICIENCY NUDGE")]),
    user("⚠️ context limit reached — compress now."),
  ];
  for (let i = 2; i <= 24; i++) {
    const call = ir([...refs, prompt, ...context]);
    assert.equal(JSON.parse(call.arguments).offset, i);
    assert.equal(state.turnReads, i);
  }
  assert.equal(ir([...refs, prompt, ...context]).name, "compress");
  assert.equal(ir([...refs, prompt, ...context, user("请直接回答，不再读取")]).type, "message");
  assert.equal(state.readIssued.size, 24);
});

test("IR reads decoded text only, including split input_text and scalar input", () => {
  const { ir } = offlineStub();
  const path = "C:\\MiXeD 语料\\Corpus.md";
  const text = "请执行\nread " + path + " (offset 4, limit 35)";
  const output = { ...result("other"), output: plan(3) };
  const call = ir([output, user([part(text.slice(0, 6)), part(text.slice(6))])]);
  assert.equal(call.name, "read");
  assert.deepEqual(JSON.parse(call.arguments), { path, offset: 4, limit: 35 });
  assert.equal(ir([output, user("回答 DONE")]).type, "message");
  assert.equal(ir(plan(1)).name, "read");
  const mixed = ir([user("请按顺序执行\nReAd /测试/Mix (OFFSET 5, Limit 2)")]);
  assert.deepEqual(JSON.parse(mixed.arguments), { path: "/测试/Mix", offset: 5, limit: 2 });
});

test("IR only continues a missing or truncated plan on its matching tool result", () => {
  const { ir, state } = offlineStub();
  const text = plan(46);
  let call = ir([...refs, user(text)]);
  for (let i = 1; i < 47; i++) {
    const prompt = i < 23 ? [user(text)] : i < 41 ? [] : [user(plan(41))];
    call = ir([...refs, ...prompt, call, result(call.call_id)]);
    assert.equal(call.name, i === 24 ? "compress" : "read", "step " + i);
  }
  assert.equal(state.readIssued.size, 46);
  assert.equal(ir([result(call.call_id)]).type, "message");
  const other = offlineStub();
  const first = other.ir([user(text)]);
  assert.equal(other.ir([user(text), result(first.call_id), user("不要继续")]).type, "message");
  assert.equal(other.state.turnReads, 0);
  const next = other.ir([user(text)]);
  assert.equal(other.ir([result("unrelated")]).type, "message");
  assert.equal(other.ir([result(next.call_id)]).type, "message");
  const last = other.ir([user(text)]);
  assert.equal(other.ir([result(last.call_id), result("unrelated")]).type, "message");
});

test("IR new prompts reset the count even with equal length, common suffix and quoted reminders", () => {
  const { ir, state } = offlineStub();
  const text = plan(40);
  for (let i = 0; i < 24; i++) ir([...refs, user("A\n" + text)]);
  assert.equal(ir([...refs, user("B\n" + text)]).name, "read");
  assert.equal(state.turnReads, 1);
  assert.equal(ir([...refs, user(text), user("解释 Context limit reached")]).type, "message");
  assert.equal(state.turnReads, 0);
});

test("IR summary, insufficient refs and recent compress guard preserve cadence", () => {
  const { ir, state } = offlineStub();
  const prompt = user(plan(27));
  for (let i = 0; i < 24; i++) ir([prompt]);
  const summary = { role: "system", content: "Compression Philosophy" };
  assert.equal(ir([summary, ...refs, prompt]).type, "message");
  assert.equal(ir([{ role: "system", input_content: [part(summary.content)] }, ...refs, prompt]).type, "message");
  assert.equal(state.turnReads, 24);
  assert.equal(ir([refs[0], prompt]).name, "read");
  const recent = [{ type: "function_call", name: "compress" }, result("old")];
  assert.equal(ir([...refs, prompt, ...recent]).name, "read");
  assert.equal(ir([...recent, ...refs, prompt]).name, "compress");
  assert.equal(state.turnReads, 0);
});

for (const [wire, url] of [["IC", "/v1/chat/completions"], ["AM", "/v1/messages"], ["GA", "/v1beta/models/stub:generateContent"]]) {
  test(wire + " preserves its reminder and tool-result exclusions", () => {
    const { send, state } = offlineStub();
    const messages = [...refs, user(plan(30))];
    for (let i = 0; i <= 24; i++) {
      const tail = i === 23 ? [user(nudge(1234)), user([{ type: "tool_result", content: "ok" }])] : [];
      const all = [...messages, ...tail];
      send(url, wire === "GA" ? { contents: all.map(m => ({
        role: m.role, parts: typeof m.content === "string" ? [{ text: m.content }] : [{ functionResponse: {} }],
      })) } : { messages: all });
      assert.equal(state.stubEvents.at(-1)?.kind, i === 24 ? "compress" : "read");
    }
  });
}
