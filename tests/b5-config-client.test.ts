import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { WEB_CLIENT, parseConfigDraft, stripJsoncComments } from "../src/web/client.js";

function section(start: string, end: string) {
    const a = WEB_CLIENT.indexOf(start), b = WEB_CLIENT.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return WEB_CLIENT.slice(a, b);
}

class Field {
    value = "";
    disabled = false;
    hidden = true;
    innerHTML = "";
    style = {};
    classList = { add() {}, remove() {} };
    handlers: Record<string, (e?: unknown) => Promise<void>> = {};
    addEventListener(name: string, handler: (e?: unknown) => Promise<void>) { this.handlers[name] = handler; }
    querySelectorAll() { return []; }
    parentElement = { querySelector: () => null };
}

function panel() {
    const elements = new Map<string, Field>();
    function $(id: string) {
        if (!elements.has(id)) elements.set(id, new Field());
        return elements.get(id)!;
    }
    const note = new Field(), messages: string[] = [];
    const puts: Array<Record<string, unknown>> = [];
    let raw = "{}", prices: unknown = { models: [] }, reads = 0;
    let pending: Promise<void> | undefined;
    const noop = () => {};
    const load = runInNewContext([
        section("async function putCfg(", "function fmtW("),
        section("function sortKeysDeep(", "function sessionTitleCell("),
        section("async function loadConfig(", "async function loadResign("),
        section("const su = $(\"save-upstream\")", "const cp = $(\"clear-passthrough\")"),
        "loadConfig",
    ].join("\n"), {
        $, API_ROOT: "", parseConfigDraft, stripJsoncComments, t: String, escapeHtml: String, adminRelayActiveInDraft: () => false,
        refreshPackInventory: noop, hydrateQuickConfig: noop, hydrateSummaryConfig: noop, loadUpstream: noop, loadResign: noop,
        document: { querySelectorAll: () => [note], querySelector: () => ({ value: "manual" }) },
        toast: (msg: string) => messages.push(msg), busy: (btn: Field, on: boolean) => { btn.disabled = on; },
        json: async (url: string, options?: { body: string }) => {
            if (url === "/pricing") { reads++; if (prices instanceof Error) throw prices; return prices; }
            if (!options) { await pending; return { raw }; }
            const payload = JSON.parse(options.body);
            puts.push(payload);
            raw = payload.file ?? JSON.stringify({ ...JSON.parse(raw), ...payload });
            return { ok: true };
        },
    }) as () => Promise<void>;
    return { load, puts, messages, note, $, get reads() { return reads; },
        setRaw(value: string) { raw = value; }, setPricing(value: unknown) { prices = value; },
        delay() { let release!: () => void; pending = new Promise<void>(r => { release = r; }); return release; } };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("pricing save requires a valid snapshot, including during initial load and failure", async () => {
    const p = panel(), save = p.$("save-pricing");
    let release!: () => void;
    p.setPricing(new Promise(resolve => { release = () => resolve(null); }));
    await p.load();
    await save.handlers.click();
    assert.equal(p.puts.length, 0);
    assert.equal(save.disabled, true);
    release();
    await tick();
    for (const bad of [new Error("pricing failed"), {}, { models: [null] }, { models: [], overrides: { m: { input: 9 } } }]) {
        p.setPricing(bad);
        await p.load();
        await tick();
        await save.handlers.click();
        assert.equal(p.puts.length, 0);
        assert.equal(save.disabled, true);
    }
});

test("a pricing response missing the persisted override cannot clear it", async () => {
    const p = panel();
    p.setRaw('{"billing":{"prices":{"m":{"input":9}}}}');
    await p.load();
    await tick();
    await p.$("save-pricing").handlers.click();
    assert.equal(p.puts.length, 0);
});

test("pricing rejects malformed overrides and accepts a valid BOM-prefixed config", async () => {
    const p = panel();
    const save = p.$("save-pricing");
    for (const override of [{ input: 0 }, { input: 1, output: "bad" }, { input: 1, extra: 1 }]) {
        p.setPricing({ models: [{ model: "m", override }] });
        await p.load();
        await tick();
        assert.equal(save.disabled, true);
    }
    p.setRaw('\uFEFF// prices\r\n{"billing":{"prices":{"m":{"input":9}}}}');
    p.setPricing({ models: [{ model: "m", override: { input: 9 } }] });
    await p.load();
    await tick();
    assert.equal(save.disabled, false);
});

test("whole-file save warns when it changes a dirty pricing card", async () => {
    const p = panel();
    await p.load();
    await tick();
    await p.$("pricing-fields").handlers.input();
    p.$("cfg-file-edit").value = '{"billing":{"prices":{"m":{"input":9}}}}';
    await p.$("save-file").handlers.click();
    await tick();
    assert.equal(p.reads, 1);
    assert.ok(p.messages.some(msg => msg.includes("billing")));
});

test("typing during the first load retains the new draft", async () => {
    const p = panel();
    const release = p.delay();
    const load = p.load();
    p.$("cfg-file-edit").value = '{"debug":true}';
    release();
    await load;
    assert.equal(JSON.parse(p.$("cfg-file-edit").value).debug, true);
    assert.equal(p.note.hidden, false);
});

test("successful empty snapshot allows saving and triggers one pricing refresh", async () => {
    const p = panel();
    await p.load();
    await tick();
    assert.equal(p.$("save-pricing").disabled, false);
    await p.$("save-pricing").handlers.click();
    await tick();
    assert.deepEqual(p.puts, [{ billing: { prices: {} } }]);
    assert.equal(p.reads, 2);
});

test("deleting the last override deliberately clears prices and retains the other draft", async () => {
    const p = panel();
    p.setPricing({ models: [{ model: "m", override: { input: 9 } }] });
    await p.load();
    await tick();
    p.$("cfg-file-edit").value = '{"compress":{"injectTool":false}}';
    const row = { getAttribute: () => "m", remove() {} };
    await p.$("pricing-fields").handlers.click({ target: { closest: () => ({ closest: () => row }) } });
    p.setPricing({ models: [] });
    await p.$("save-pricing").handlers.click();
    await tick();
    assert.deepEqual(p.puts, [{ billing: { prices: {} } }]);
    assert.equal(JSON.parse(p.$("cfg-file-edit").value).compress.injectTool, false);
    assert.equal(p.note.hidden, false);
});

test("proxy save merges into current raw draft even after a slow response", async () => {
    const p = panel();
    await p.load();
    await tick();
    const file = p.$("cfg-file-edit");
    file.value = '{"compress":{"injectTool":false}}';
    p.$("proxy-url").value = "http://proxy.example";
    const release = p.delay();
    const save = p.$("save-upstream").handlers.click();
    await tick();
    const newer = { ...JSON.parse(file.value), debug: true };
    file.value = JSON.stringify(newer);
    release();
    await save;
    await tick();
    assert.deepEqual(JSON.parse(file.value), { compress: { injectTool: false }, debug: true, ...p.puts[0] });
    assert.equal(p.note.hidden, false);
});

test("proxy refresh retains invalid text and JSONC draft comments", async () => {
    for (const text of ['{"debug":', '{// draft\n"debug":true,}']) {
        const p = panel();
        await p.load();
        await tick();
        const file = p.$("cfg-file-edit");
        file.value = text;
        p.$("proxy-url").value = "http://new.example";
        await p.$("save-upstream").handlers.click();
        if (text.endsWith("}")) {
            assert.match(file.value, /\/\/ draft/);
            assert.deepEqual(parseConfigDraft(file.value), { debug: true, ...p.puts[0] });
        } else assert.equal(file.value, text);
        assert.equal(p.note.hidden, false);
    }
});

test("conflicting proxy draft survives with a visible warning", async () => {
    const p = panel();
    await p.load();
    await tick();
    p.$("cfg-file-edit").value = '{"upstreamProxy":"http://draft.example"}';
    p.$("proxy-url").value = "http://new.example";
    await p.$("save-upstream").handlers.click();
    await tick();
    assert.equal(JSON.parse(p.$("cfg-file-edit").value).upstreamProxy, "http://draft.example");
    assert.ok(p.messages.some(msg => msg.includes("upstreamProxy")));
});

test("whole file refresh preserves later edits and tracks the committed value", async () => {
    const p = panel();
    await p.load();
    await tick();
    const file = p.$("cfg-file-edit");
    file.value = '{"port":8181}';
    const release = p.delay();
    const save = p.$("save-file").handlers.click();
    await tick();
    file.value = '{"port":8182}';
    release();
    await save;
    await tick();
    assert.equal(JSON.parse(file.value).port, 8182);
    assert.equal(p.note.hidden, false);
    await p.$("save-file").handlers.click();
    await tick();
    assert.equal(p.note.hidden, true);
});

test("custom watermark survives pinning and unpinning, booleans retain default behavior", () => {
    const run = (value: unknown, pin: string) => runInNewContext([
        "let draft = {rollout:{features:{pluginFullResendWatermark:value}}};",
        "const qCtrls = [], box = {appendChild(){}}, commit = f => f(draft);",
        section("const WM_VALUES =", 'const nudge = document.createElement("input")'),
        section("const wf = draft.rollout", "nudge.value = String("),
        "const selected = wmSel.value, note = wmNote.textContent; wmSel.value = pin; wmSel.change();",
        "({ selected, note, hidden: ww.style.display === 'none' && wmNote.hidden, value: draft.rollout?.features?.pluginFullResendWatermark })",
    ].join("\n"), { value, pin, t: String, document: { createElement: () => ({
        style: {}, options: [], appendChild() {}, addEventListener(name: string, fn: () => void) { Object.assign(this, { [name]: fn }); },
    }) } });
    for (const value of [20, { enabled: true, percent: 20, salt: "a", base: "b" }]) {
        const r = run(value, "off");
        assert.equal(r.hidden, false);
        assert.notEqual(r.selected, "default");
        assert.equal(r.note, "cfg.q_wm_custom");
        assert.equal(r.value.enabled, false);
        assert.equal(r.value.percent, 20);
        const restored = run(r.value, "default").value;
        assert.equal(restored.percent, 20);
        assert.equal(restored.enabled, undefined);
        if (typeof value === "object") {
            assert.equal(restored.salt, "a");
            assert.equal(restored.base, "b");
        }
    }
    assert.equal(run(false, "on").value, true);
    assert.equal(run(undefined, "default").hidden, true, "no legacy toggle on fresh installs");
    assert.equal(run(undefined, "off").value, false);
    assert.equal(run(true, "default").value, undefined);
});
