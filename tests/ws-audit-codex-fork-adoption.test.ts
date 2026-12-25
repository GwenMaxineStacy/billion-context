/** WS audit §3.4 regressions: authoritative Codex rollout `forked_from_id`
 *  lineage resumes the parent even when the child fork is equal-depth,
 *  truncated, or head-divergent (fork_context developer directive). */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

const PARENT = "11111111-1111-4111-8111-111111111111";
const CHILD_HEAD = "22222222-2222-4222-8222-222222222222";
const CHILD_TRUNC = "33333333-3333-4333-8333-333333333333";
const CHILD_SUBAGENT = "44444444-4444-4444-8444-444444444444";

function sseBlock(type: string, data: Record<string, unknown>): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function startMockResponsesUpstream(): http.Server {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(sseBlock("response.created", { response: { id: "resp_1", status: "in_progress" } }));
        res.write(sseBlock("response.output_item.added", {
            output_index: 0,
            item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
        }));
        res.write(sseBlock("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" }));
        res.write(sseBlock("response.output_text.done", { item_id: "msg_1", output_index: 0, text: "ok" }));
        res.write(sseBlock("response.output_item.done", {
            output_index: 0,
            item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] },
        }));
        res.write(sseBlock("response.completed", {
            response: {
                id: "resp_1",
                status: "completed",
                output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }],
                usage: { input_tokens: 10, output_tokens: 2 },
            },
        }));
        res.end();
    });
    server.listen(0, "127.0.0.1");
    return server;
}

const message = (role: "user" | "assistant", text: string) => ({
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
});

const HISTORY = [
    message("user", "history user one"),
    message("assistant", "history assistant one"),
    message("user", "history user two"),
    message("assistant", "history assistant two"),
    message("user", "history user three"),
];

function writeRollout(codexHome: string, childId: string, parentId: string): void {
    const dir = join(codexHome, "sessions", "2026", "12", "25");
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: "session_meta", payload: { id: childId, forked_from_id: parentId } });
    writeFileSync(join(dir, `rollout-2026-12-25T00-00-00-${childId}.jsonl`), `${line}\n`, "utf8");
}

test("§3.4: Codex rollout forked_from_id adopts parent blocks across fork shapes", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "ws-audit-codex-home-"));
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetSessionsForTest();
    const upstream = startMockResponsesUpstream();
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 1_000_000 } } } } as ProxyOptions["routes"],
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" },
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
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
    const post = async (sessionId: string, input: unknown[], extraHeaders: Record<string, string> = {}) => {
        const res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "session-id": sessionId, "thread-id": sessionId, "user-agent": "codex-cli/1.0", ...extraHeaders },
            body: JSON.stringify({ model: "gpt-test", stream: true, instructions: "", input }),
            duplex: "half",
        } as RequestInit);
        assert.equal(res.status, 200, `request ${sessionId}: ${await res.text()}`);
    };
    try {
        await post(PARENT, HISTORY);
        const parent = peekSession(PARENT);
        assert.ok(parent, "parent session resident");
        const rawIds = Object.keys(parent!.state.messageRefs.byRaw);
        assert.ok(rawIds.length >= 3, `parent assigned refs (${rawIds.length})`);
        const seededIds = rawIds.slice(0, 3);
        parent!.state.blocks.push({
            blockId: "b-fork",
            runId: "run-1",
            tier: 1,
            active: true,
            summary: "folded parent prefix",
            directMessageIds: seededIds,
            effectiveMessageIds: seededIds,
            directBlockIds: [],
            survivedCount: seededIds.length,
            generation: "young",
            createdAt: 0,
            compressedTokens: 900,
        });
        parent!.blockContents.set("b-fork", { full: { text: "folded parent prefix", count: 1 }, one: null });

        const shapes: Array<{ id: string; input: unknown[]; label: string }> = [
            {
                id: CHILD_HEAD,
                label: "head-divergent equal-depth fork (fork_context directive prepended)",
                input: [message("user", "fork_context: new developer directive not present in parent"), ...HISTORY],
            },
            {
                id: CHILD_TRUNC,
                label: "truncated fork (earlier-turn slice)",
                input: HISTORY.slice(0, 3),
            },
        ];
        for (const shape of shapes) {
            writeRollout(codexHome, shape.id, PARENT);
            await post(shape.id, shape.input);
            const child = peekSession(shape.id);
            assert.ok(child, `${shape.label}: child session created`);
            assert.equal(child!.metadata.derivedFromSessionId, PARENT, `${shape.label}: rollout lineage recorded`);
            assert.equal(child!.state.blocks.filter((b) => b.active).length, 1, `${shape.label}: parent block adopted`);
            assert.ok(child!.blockContents.has("b-fork"), `${shape.label}: block content adopted`);
        }

        // `codexTurnIdentity` partitions `thread-id === session-id` + `x-openai-subagent`
        // into `${threadId}|subagent:...`; rollout lineage must resolve the thread UUID.
        writeRollout(codexHome, CHILD_SUBAGENT, PARENT);
        const subSessionId = `${CHILD_SUBAGENT}|subagent:fork_context`;
        await post(CHILD_SUBAGENT, [message("user", "subagent directive"), ...HISTORY.slice(0, 3)], { "x-openai-subagent": "fork_context" });
        const subChild = peekSession(subSessionId);
        assert.ok(subChild, `subagent session created under partitioned id ${subSessionId}`);
        assert.equal(subChild!.metadata.derivedFromSessionId, PARENT, "subagent fork adopts rollout parent lineage");
        assert.equal(subChild!.state.blocks.filter((b) => b.active).length, 1, "subagent fork adopts parent block");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
        try {
            rmSync(codexHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            /* harmless temp cleanup */
        }
    }
});
