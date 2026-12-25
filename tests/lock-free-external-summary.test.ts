import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { applyConfiguredCompressionWithLock } from "../src/external-summary-compress.ts";
import { SummaryCredentialStore } from "../src/external-summary-credentials.ts";
import { _resetSessionsForTest, getSession, withSessionLock } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

test("applyConfiguredCompressionWithLock releases session lock across external summary HTTP I/O", async () => {
    _resetSessionsForTest();
    const root = mkdtempSync(join(tmpdir(), "bili-lock-free-summary-"));
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = join(root, "config.json");

    let resolveStarted!: () => void;
    let releaseUpstream!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const upstreamGate = new Promise<void>((resolve) => { releaseUpstream = resolve; });

    const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", async () => {
            resolveStarted();
            await upstreamGate;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-lock-test",
                choices: [{
                    index: 0,
                    message: {
                        role: "assistant",
                        content: "Summary of messages m00001-m00006 covering configuration, design rationale, exact file paths, error handling, and next concrete steps with full fidelity.",
                    },
                    finish_reason: "stop",
                }],
            }));
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;

    const credStore = new SummaryCredentialStore();
    credStore.set("lock-test", "sk-test-lock");

    try {
        const core = createCore();
        const session = getSession("lock-free-summary-session");
        const messages: CoreMessage[] = [];
        for (let i = 1; i <= 14; i++) {
            messages.push({
                id: `msg_${i}`,
                role: i % 2 === 1 ? "user" : "assistant",
                contentType: "text",
                text: `Message ${i}: ${"detailed technical discussion about architecture and state machines ".repeat(12)}`,
            });
        }
        const baseCfg = defaultConfig(200_000);
        baseCfg.preserveRecentMessages = 2;
        baseCfg.preserveRecentTokens = 0;
        baseCfg.compress.minCompressRange = 100;
        const turn = core.processTurn({ messages, state: createInitialState(), config: baseCfg, tokenCount: 25_000 });
        session.state = turn.state;
        const cfg = {
            ...baseCfg,
            externalSummary: {
                enabled: true,
                targets: [{
                    name: "local-mock",
                    protocol: "openai",
                    url: `http://127.0.0.1:${port}/v1/chat/completions`,
                    model: "mock-summarizer",
                    credentialRef: "secret:lock-test",
                }],
            },
        };
        const ctx = {
            core,
            config: cfg,
            messages: turn.messages,
            compressMessages: messages,
            session,
            log: () => {},
        };

        const compressPromise = applyConfiguredCompressionWithLock(
            { startRef: "m00001", endRef: "m00006", summary: "" },
            ctx,
            (fn) => withSessionLock(session, fn),
            "call_lock_free_1",
        );

        await Promise.race([
            upstreamStarted,
            compressPromise.then((early) => {
                throw new Error(`compressPromise settled before hitting upstream: ${JSON.stringify(early)}`);
            }),
        ]);

        // While the external summary HTTP request is blocked on upstreamGate,
        // acquiring withSessionLock MUST succeed immediately (not stall behind HTTP!).
        const t0 = Date.now();
        const concurrentValue = await Promise.race([
            withSessionLock(session, () => "lock-acquired-immediately"),
            new Promise<string>((_, reject) => setTimeout(() => reject(new Error("session lock stayed blocked during external summary HTTP I/O")), 300)),
        ]);
        const elapsed = Date.now() - t0;
        assert.equal(concurrentValue, "lock-acquired-immediately");
        assert.ok(elapsed < 150, `expected <150ms lock acquisition while HTTP in flight, got ${elapsed}ms`);

        releaseUpstream();
        const result = await compressPromise;
        assert.equal(result.outcome, "applied", `expected applied outcome, got: ${result.outcome} (${result.text})`);
        assert.equal(session.state.blocks.filter((b) => b.active).length, 1);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(root);
    }
});
