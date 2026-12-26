import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { activateZcodePluginMode, restoreZcodeBackup, routeZcodeConfig } from "../src/zcode/native.ts";
import { zcodeStoreCandidates } from "../src/zcode/json-edit.ts";
import { activateKimiPluginMode, routeKimiConfig } from "../src/kimi/native.ts";
import { applyOpencodePluginEntry, inspectLanePresence, pluginInstall, pluginRemove, pluginStatusAll } from "../src/plugin-install.ts";
import { laneCopyRoot } from "../src/plugin-spec.ts";
import { prepareCodexHome } from "../src/launcher.ts";
import { rmrf } from "./tmp-rm.ts";

function sandbox(t: TestContext, ...keys: string[]): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "b5-host-"));
    t.after(() => rmrf(dir));
    for (const key of keys) {
        const before = process.env[key];
        process.env[key] = dir;
        t.after(() => {
            if (before === undefined) delete process.env[key];
            else process.env[key] = before;
        });
    }
    t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
    return dir;
}

const origin = "http://127.0.0.1:18787";
const upstream = "https://example.org/v1";
const log = () => {};

for (const edit of ["none", "before stamp", "before reroute", "before removal"]) {
    test("ZCode route, activate, reroute, restore with user edit: " + edit, async (t) => {
        const dataDir = sandbox(t);
        fs.mkdirSync(path.join(dataDir, "v2"));
        const file = zcodeStoreCandidates(dataDir, "legacy", {})[0];
        const original = JSON.stringify({ provider: { custom: { options: { baseURL: upstream, headers: { keep: "yes" } } } } }) + "\r\n";
        fs.writeFileSync(file, original);
        const opts = { origin, dataDir, log, env: {} };
        const current = () => fs.readFileSync(file, "utf8");
        const change = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(current()), note: "user" }));
        const routed = await routeZcodeConfig(opts);
        assert.ok(routed);
        if (edit === "before stamp") change();
        await activateZcodePluginMode(routed, opts);
        assert.match(current(), /x-bili-plugin/);
        assert.equal(fs.readFileSync(file + ".bili-last", "utf8").trim(), createHash("sha256").update(current()).digest("hex"));
        if (edit === "before reroute") change();
        assert.ok(await routeZcodeConfig({ ...opts, origin: "http://127.0.0.1:28787" }));
        if (edit === "none") assert.equal(fs.readFileSync(file + ".bili-bak", "utf8"), original);
        if (edit === "before removal") change();
        restoreZcodeBackup(opts);
        if (edit === "none") assert.equal(current(), original);
        else assert.deepEqual(JSON.parse(current()), { ...JSON.parse(original), note: "user" });
        assert.ok(!fs.existsSync(file + ".bili-bak") && !fs.existsSync(file + ".bili-last"));
    });
}

for (const edit of ["none", "before stamp", "before reroute", "before removal", "legacy", "append only"]) {
    test("Kimi remove preserves manual model and extra table: " + edit, async (t) => {
        const kimiHome = sandbox(t, "KIMI_CODE_HOME");
        const file = path.join(kimiHome, "config.toml");
        const original = 'default_model = "kimi-k3" # custom\r\n\r\n[providers."managed:kimi-code"]\r\ntype = "kimi"\r\nbase_url = "https://api.kimi.com/coding/v1"\r\napi_key_env = "FAKE_KEY"\r\n';
        fs.writeFileSync(file, original);
        const opts = { origin, kimiHome, log, env: {} };
        const current = () => fs.readFileSync(file, "utf8");
        const change = () => fs.writeFileSync(file, current().replace('"bili-kimi"', '"kimi-k2"') + '\r\n[extra]\r\nkeep = "yes"\r\n');
        const routed = await routeKimiConfig(opts);
        assert.ok(routed);
        if (edit === "before stamp") change();
        await activateKimiPluginMode(routed, opts);
        assert.match(current(), /x-bili-plugin/);
        if (edit === "before reroute") change();
        if (edit === "before reroute" || edit === "none") assert.ok(await routeKimiConfig(opts));
        if (edit === "before removal" || edit === "legacy") change();
        if (edit === "legacy") fs.rmSync(file + ".bili-last", { force: true });
        const extra = '\r\n[extra]\r\nkeep = "yes"';
        if (edit === "append only") fs.appendFileSync(file, extra);
        pluginRemove("kimi");
        if (edit === "none") assert.equal(current(), original);
        else if (edit === "append only") assert.equal(current(), original + extra);
        else {
            assert.match(current(), /^default_model = "kimi-k2"/);
            assert.ok(current().includes('[extra]\r\nkeep = "yes"'));
            assert.doesNotMatch(current(), /# bili begin|bili-kimi|x-bili-plugin/);
        }
        assert.ok(!fs.existsSync(file + ".bili-bak") && !fs.existsSync(file + ".bili-last"));
    });
}

test("Pi lists, replaces and removes materialized git pins only", (t) => {
    const home = sandbox(t, "PI_CODING_AGENT_DIR", "XDG_CACHE_HOME");
    const file = path.join(home, "settings.json");
    const foreign = [path.join(home, "other"), laneCopyRoot("pi", "other"), { source: "other" }];
    fs.mkdirSync(laneCopyRoot("pi", "other"), { recursive: true });
    fs.writeFileSync(path.join(laneCopyRoot("pi", "other"), "package.json"), '{"name":"other"}');
    fs.writeFileSync(file, JSON.stringify({ packages: foreign }));
    const packages = () => JSON.parse(fs.readFileSync(file, "utf8")).packages;
    for (const label of ["pr-42", "branch-new"]) {
        const root = laneCopyRoot("pi", label);
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, "package.json"), '{"name":"billion-context","version":"1.2.3"}');
        pluginInstall("pi", { spec: { kind: "git", root, ref: label, label } });
        assert.deepEqual(inspectLanePresence("pi").pointers, [root]);
        assert.equal(pluginStatusAll().find((row) => row.agent === "pi")?.status, "installed");
        assert.deepEqual(packages(), [...foreign, root]);
    }
    pluginRemove("pi");
    assert.deepEqual(packages(), foreign);
    assert.equal(inspectLanePresence("pi").installed, false);
});

for (const explicit of [true, false]) {
    test("OpenCode considers pins in both plugin keys, explicit = " + explicit, (t) => {
        const root = sandbox(t);
        const foreign = { package: "other", options: { debug: false } };
        const data = { plugin: ["billion-context@1.2.3", foreign], plugins: { other: { enabled: true } } };
        const touched = new Set<string>();
        const shimDir = path.join(root, "shim");
        applyOpencodePluginEntry({ data, root, shimDir, agentJs: "fake.js", key: "plugins", touched, entryOverride: explicit ? "billion-context@2.3.4" : undefined });
        assert.deepEqual(data.plugin, explicit ? [foreign] : ["billion-context@1.2.3", foreign]);
        assert.deepEqual(data.plugins, { other: { enabled: true }, ...(explicit ? { "billion-context@2.3.4": true } : {}) });
        assert.deepEqual(touched, new Set(explicit ? ["plugin", "plugins"] : []));
        assert.equal(fs.existsSync(shimDir), false);
    });
}

test("OpenCode upgrades a pin through the host's effective key and removes only managed entries", (t) => {
    const dir = sandbox(t, "OPENCODE_CONFIG", "BILI_CLIENT_BIN");
    const file = path.join(dir, "opencode.jsonc");
    const win = process.platform === "win32";
    const cli = path.join(dir, win ? "fake.cmd" : "fake");
    fs.writeFileSync(cli, win ? "@echo 2.0.0\r\n" : "#!/bin/sh\necho 2.0.0\n", { mode: 0o755 });
    process.env.OPENCODE_CONFIG = file;
    process.env.BILI_CLIENT_BIN = cli;
    const foreign = { other: { option: "keep" } };
    fs.writeFileSync(file, JSON.stringify({ plugin: ["billion-context@1.2.3"], plugins: foreign }));
    pluginInstall("opencode", { spec: { kind: "version", value: "2.0.0" } });
    const config = () => JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(config().plugin, undefined);
    assert.deepEqual(config().plugins, { ...foreign, "billion-context@2.0.0": true });
    pluginRemove("opencode");
    assert.deepEqual(config().plugins, foreign);
});

test("Codex overlay replaces just the real commented table", (t) => {
    const home = sandbox(t, "CODEX_HOME");
    const before = 'instructions = """\n[mcp_servers.bili]\nexample\n"""\n';
    const after = "  [[other]] # keep\nvalue = 1\n";
    fs.writeFileSync(path.join(home, "config.toml"), before + '[mcp_servers.bili] # local\ncommand = "stale"\n' + after);
    const overlay = prepareCodexHome({ codexHome: home, origin, conversationId: "test-1", caPath: path.join(home, "test.pem"), manageRouting: false });
    assert.ok(overlay);
    t.after(() => rmrf(overlay));
    const merged = fs.readFileSync(path.join(overlay, "config.toml"), "utf8");
    assert.ok(merged.startsWith(before));
    assert.ok(merged.includes(after));
    assert.doesNotMatch(merged, /stale/);
    assert.match(merged, /BILI_CONVERSATION_ID = "test-1"/);
    assert.equal(merged.match(/\[mcp_servers\.bili\]/g)?.length, 2);
});

test("Codex recognizes a commented header across inspection, refresh and removal", (t) => {
    const home = sandbox(t, "CODEX_HOME");
    const file = path.join(home, "config.toml");
    const before = 'model = "test"\r\n';
    const after = '  [mcp_servers.other] # keep\r\ncommand = "other"\r\n';
    fs.writeFileSync(file, before + '  [mcp_servers.bili] # local\r\ncommand = "stale"\r\n' + after);
    assert.ok(inspectLanePresence("codex").installed);
    assert.equal(pluginStatusAll().find((row) => row.agent === "codex")?.status, "installed");
    assert.match(pluginInstall("codex"), /refreshed/);
    const updated = fs.readFileSync(file, "utf8");
    assert.ok(updated.includes("  [mcp_servers.bili] # local\r\n"));
    assert.equal(updated.match(/\[mcp_servers\.bili\]/g)?.length, 1);
    assert.doesNotMatch(updated, /stale/);
    assert.match(pluginInstall("codex"), /already installed/);
    assert.equal(fs.readFileSync(file, "utf8"), updated);
    pluginRemove("codex");
    assert.equal(fs.readFileSync(file, "utf8"), before + after);
});
