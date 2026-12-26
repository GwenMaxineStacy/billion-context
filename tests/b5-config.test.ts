import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { loadOptions } from "../src/config.js";
import { billingOverrides } from "../src/billing-settings.js";
import { handleAdminRoute } from "../src/server/admin.js";
import { recordAgentProviders } from "../src/agent-providers.js";

const recipe = { baseUrl: "https://b.example", api: "openai" as const, apiKeyEnv: "TEST_KEY", models: { m: {} } };
const compress = { externalSummary: { enabled: true, targets: ["bridge/m"] } };
const original = { providers: { bridge: recipe, "https://old.example": {} }, billing: { prices: { m: { input: 9 } } } };

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "config-"));
    const file = join(root, "config.json");
    for (const key of ["BILI_CONFIG_FILE", "ACP_PROVIDERS", "ACP_UPSTREAM", "ACP_UPDATE_TAG", "BILI_UPSTREAM_PROXY"]) {
        const before = process.env[key];
        delete process.env[key];
        t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    }
    process.env.BILI_CONFIG_FILE = file;
    const raw = "\uFEFF// keep\r\n" + JSON.stringify(original) + "\r\n";
    writeFileSync(file, raw);
    const opts = loadOptions();
    const routes = opts.routes, names = opts.namedProviders;
    async function request(payload?: unknown, log = () => {}) {
        const req = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []), {
            method: payload ? "PUT" : "POST", url: "/__bili/config" + (payload ? "" : "/reload"),
            socket: { remoteAddress: "127.0.0.1", localPort: 8787 }, headers: { host: "127.0.0.1:8787" },
        });
        let status = 0, body = "";
        const res = { writeHead(code: number) { status = code; }, end(data: string) { body = data; } };
        await handleAdminRoute(req as unknown as IncomingMessage, res as unknown as ServerResponse,
            { opts, log } as unknown as Parameters<typeof handleAdminRoute>[2]);
        return { status, body: JSON.parse(body) };
    }
    return { file, root, raw, opts, routes, names, request, put: (obj: unknown) => request({ file: JSON.stringify(obj) }) };
}

for (const bad of [{ upstream: 42 }, { updateTag: 123 }, { mitm: { domains: 42 } }, { providers: null }]) {
    test("invalid candidate rejected before replacement " + JSON.stringify(bad), async (t) => {
        const f = fixture(t);
        const r = await f.put({ ...bad, billing: { prices: { m: { input: 1 } } } });
        assert.equal(r.status, 400);
        assert.ok(r.body.error);
        assert.deepEqual(readFileSync(f.file), Buffer.from(f.raw));
        assert.ok(f.routes["https://old.example"]);
        assert.equal(billingOverrides().m.input, 9);
    });
}

test("startup option failure cannot publish billing", (t) => {
    const f = fixture(t);
    writeFileSync(f.file, '{"updateTag":42}');
    assert.throws(() => loadOptions());
    assert.equal(billingOverrides().m.input, 9);
});

test("whole-file apply supports aliases, identity, recipes and URL lanes", async (t) => {
    const f = fixture(t);
    const providers = {
        bridge: recipe, identity: { compactionOptIn: true },
        alias: { bind: "https://a.example", compactionOptIn: true, compress: { maxContextLimitPct: 0.75 } },
        "https://direct.example": {}, "mitm://a.example": {},
    };
    const r = await f.put({ providers, compress, billing: { prices: { m: { input: 2 } } } });
    assert.equal(r.status, 200, r.body.error);
    assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")).providers, providers);
    assert.equal(f.routes, f.opts.routes);
    assert.equal(f.names, f.opts.namedProviders);
    assert.deepEqual(f.routes["https://a.example"].compress, providers.alias.compress);
    assert.ok(f.names?.bridge);
    assert.equal(billingOverrides().m.input, 2);
    for (const obj of [{ compress: {} }, { bind: "bad", compress: {} }, { ...recipe, compress: {} }, { api: "openai" }]) {
        const bad = { providers: { alias: obj } };
        assert.equal((await f.put(bad)).status, 400);
        assert.equal((await f.request(bad)).status, 400);
    }
});

for (const payload of [{ file: JSON.stringify({ compress }) }, { providers: {} }]) {
    test("provider removal cannot strand an enabled chain " + JSON.stringify(payload), async (t) => {
        const f = fixture(t);
        const raw = JSON.stringify({ ...original, compress });
        writeFileSync(f.file, raw);
        const result = await f.request(payload);
        assert.equal(result.status, 400);
        assert.match(result.body.error, /unknown provider/);
        assert.equal(readFileSync(f.file, "utf8"), raw);
        assert.equal((await f.put({ compress: { externalSummary: { ...compress.externalSummary, enabled: false } } })).status, 200);
    });
}

test("route and model summary chains use the same candidate recipes", async (t) => {
    const f = fixture(t);
    for (const route of [{ compress }, { models: { m: { compress } } }]) {
        const providers = { "https://a.example": route };
        assert.equal((await f.put({ providers })).status, 400);
        assert.equal((await f.request({ providers })).status, 400);
        assert.equal((await f.put({ providers: { ...providers, bridge: recipe } })).status, 200);
    }
});

test("failed publication restores original BOM, comments and line endings", async (t) => {
    const f = fixture(t);
    const r = await f.request({ file: JSON.stringify({ passthrough: !f.opts.passthrough }) }, () => { throw new Error("publication failed"); });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /publication failed/);
    assert.deepEqual(readFileSync(f.file), Buffer.from(f.raw));
    assert.equal(billingOverrides().m.input, 9);
    assert.ok(f.routes["https://old.example"]);
});

test("candidate providersPath, env priority and agent fallback", async (t) => {
    const f = fixture(t);
    const providersPath = join(f.root, "providers.json");
    writeFileSync(providersPath, JSON.stringify({ bridge: recipe }));
    assert.equal((await f.put({ providersPath, providers: {}, compress })).status, 200);
    assert.equal((await f.put({ compress })).status, 400);
    process.env.ACP_PROVIDERS = providersPath;
    assert.equal((await f.put({ providersPath: "unused", providers: {}, compress })).status, 200);
    delete process.env.ACP_PROVIDERS;
    recordAgentProviders("fixture", { bridge: { ...recipe, apiKey: "test-only" } });
    t.after(() => recordAgentProviders("fixture", {}));
    assert.equal((await f.put({ compress })).status, 200);
});

test("reload rejects corrupt, unreadable or missing files and accepts deliberate JSONC clear", async (t) => {
    const f = fixture(t);
    for (const path of [f.file, f.root, join(f.root, "missing")]) {
        writeFileSync(f.file, '{"providers":');
        process.env.BILI_CONFIG_FILE = path;
        const r = await f.request();
        assert.ok(r.status >= 400 && r.body.error && !r.body.ok);
        assert.ok(f.routes["https://old.example"]);
        assert.ok(f.names?.bridge);
        assert.equal(billingOverrides().m.input, 9);
    }
    process.env.BILI_CONFIG_FILE = f.file;
    writeFileSync(f.file, '\uFEFF// clear\n{"providers":{},}');
    const r = await f.request();
    assert.deepEqual(r.body, { ok: true, count: 0, routes: [] });
    assert.equal(f.routes, f.opts.routes);
    assert.equal(f.names, f.opts.namedProviders);
    assert.deepEqual(f.routes, {});
    assert.deepEqual(f.names, {});
    assert.deepEqual(billingOverrides(), {});
});

test("reload rejects invalid provider entries, billing, and unreadable external sources", async (t) => {
    const f = fixture(t);
    for (const config of [{ providers: { "https://new.example": 42 } }, { billing: { prices: null } }, { providersPath: join(f.root, "missing") }]) {
        writeFileSync(f.file, JSON.stringify(config));
        const r = await f.request();
        assert.equal(r.status, 400);
        assert.ok(f.routes["https://old.example"]);
        assert.ok(f.names?.bridge);
        assert.equal(billingOverrides().m.input, 9);
    }
});

test("reload does not mix a second file revision into the published routes", async (t) => {
    const f = fixture(t);
    writeFileSync(f.file, JSON.stringify({ ...original, passthrough: !f.opts.passthrough }));
    const r = await f.request(undefined, () => writeFileSync(f.file, "{}"));
    assert.equal(r.status, 200);
    assert.ok(f.routes["https://old.example"]);
    assert.ok(f.names?.bridge);
    assert.equal(billingOverrides().m.input, 9);
});

test("live changes validate named aliases in external and inline sources alike", async (t) => {
    const f = fixture(t);
    const providersPath = join(f.root, "providers.json");
    for (const alias of [{ bind: "bad", compress: {} }, { compress: {} }, { bind: "https://a.example", credentialRef: "missing" }]) {
        const providers = { alias };
        writeFileSync(providersPath, JSON.stringify(providers));
        assert.equal((await f.put({ providersPath })).status, 400);
        assert.equal((await f.put({ providers })).status, 400);
        assert.deepEqual(readFileSync(f.file), Buffer.from(f.raw));
    }
});
