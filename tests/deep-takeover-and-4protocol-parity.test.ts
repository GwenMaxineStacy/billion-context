import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig, highestUsedIndex, type CoreMessage, type NudgeDecision } from "acp-kernel";
import { createSession, markNativeCompactionBoundary, reconcileNativeCompactionBoundary } from "../src/session.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { evaluateSelfHealRound, nudgeSuppressed, pluginLaneDegraded, SELF_HEAL_WINDOW } from "../src/session-self-heal.js";
import { compressBreakerArmed } from "../src/stream.js";
import {
    createTakeoverEpoch,
    DEFAULT_TAKEOVER_POLICY,
    evaluateTakeoverGate,
    MEDIA_BYTE_CRITICAL_BYTES,
    MEDIA_BYTE_RAMP_BYTES,
    stepTakeover,
    type TakeoverEpoch,
} from "../src/server/takeover-machine.js";
import { evaluateNudgePolicy, resolveInitialTakeoverConfig } from "../src/server/nudge-policy.js";
import { classifyCompactionRequest, resetSessionForCompaction } from "../src/server/compaction-lifecycle.js";
import { hasCodexExecTools, observeWireTools } from "../src/server/tool-surface.js";
import { ResponsesWsSession, codexResponsesCodec } from "../src/responses-ws.js";

function makeNudge(overrides?: Partial<NudgeDecision>): NudgeDecision {
    return {
        shouldInject: false,
        tier: 1,
        reason: "over-limit",
        compressibleRanges: [
            { startRef: "m00001", endRef: "m00004", count: 4, tokens: 3000, chars: 12000, toolPct: 0, textPct: 100 },
        ],
        breakdown: {
            usagePct: 78,
            emergencyOverride: 0,
            maxPending: 3000,
        },
        ...overrides,
    } as NudgeDecision;
}

test("P3.1: compaction reset clears real breaker key compressFailStreak + selfHeal + emergencyGate while preserving egressAuthority & ref high-water mark", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sess = createSession("p31-reset-test");
    // Allocate m00001..m00015 so ref high-water mark = 15
    for (let i = 1; i <= 15; i++) {
        const ref = `m${String(i).padStart(5, "0")}`;
        sess.state.messageRefs.byRaw[`raw_${i}`] = ref;
        sess.state.messageRefs.byRef[ref] = `raw_${i}`;
    }
    // Arm ALL pre-compaction suppression latches (including the real stream.ts key!)
    sess.metadata.compressFailStreak = { n: 5, lastAt: Date.now(), cause: "stale-ref" };
    sess.metadata.compressLoopStreak = { n: 5, lastAt: Date.now() };
    sess.metadata.selfHeal = { detected: "nudge-idle", action: "suppress-nudge", since: Date.now() };
    sess.metadata.emergencyNudgeGate = { at: Date.now(), tokens: 180_000, reductionKey: "1:0" };
    sess.metadata.nudgeDecideFails = 4;
    sess.metadata.egressAuthority = true;

    assert.equal(compressBreakerArmed(sess), true, "pre-condition: compressFailStreak arms breaker");
    assert.equal(nudgeSuppressed(sess), true, "pre-condition: selfHeal suppresses nudges");

    markNativeCompactionBoundary(sess);
    assert.equal(reconcileNativeCompactionBoundary(sess), true);

    // Every pre-compaction suppression latch MUST be cleared!
    assert.equal(compressBreakerArmed(sess), false, "compressFailStreak must be cleared on compaction rebase");
    assert.equal(sess.metadata.compressFailStreak, undefined);
    assert.equal(sess.metadata.compressLoopStreak, undefined);
    assert.equal(nudgeSuppressed(sess), false, "selfHeal must be cleared on compaction rebase");
    assert.equal(sess.metadata.emergencyNudgeGate, undefined);
    assert.equal((sess.metadata.epoch as TakeoverEpoch | undefined)?.generation, 1);

    // Hardening invariants: egressAuthority (KDD#25) AND ref high-water mark (#2592/F5) preserved!
    assert.equal(sess.metadata.egressAuthority, true, "KDD#25: egressAuthority must survive compaction rebase");
    assert.equal(highestUsedIndex(sess.state.messageRefs), 15, "#2592/F5: ref high-water mark must be preserved");

    // Also verify resetSessionForCompaction advances generation cleanly
    sess.metadata.compressFailStreak = { n: 4, lastAt: Date.now() };
    resetSessionForCompaction(sess, { reason: "test-rebase" });
    assert.equal(compressBreakerArmed(sess), false);
    assert.equal((sess.metadata.epoch as TakeoverEpoch).generation, 2);
    assert.equal(sess.metadata.egressAuthority, true);
});

test("P3.2: D1 idleStreak counts ONLY delivered nudges (not backoff-gated rounds) while D2 zombieStreak still degrades dead plugin lanes", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));

    // 1. Proxy session with 10 consecutive backoff-gated rounds -> D1 MUST NOT arm suppress-nudge!
    const sProxy = createSession("p32-gated-no-starve");
    for (let i = 0; i < SELF_HEAL_WINDOW * 2; i++) {
        evaluateSelfHealRound(
            sProxy,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                nudgeDelivered: false,
                nudgeGated: true,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            () => {},
        );
    }
    assert.equal(nudgeSuppressed(sProxy), false, "backoff-gated rounds that never delivered a nudge must NOT arm D1 suppress-nudge");

    // 2. Delivering SELF_HEAL_WINDOW actual nudges with zero reduction -> D1 DOES arm
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) {
        evaluateSelfHealRound(
            sProxy,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                nudgeDelivered: true,
                nudgeGated: false,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            () => {},
        );
    }
    assert.equal(nudgeSuppressed(sProxy), true, "SELF_HEAL_WINDOW actually delivered nudges with 0 reduction must arm D1");

    // 3. Dead plugin session with SELF_HEAL_WINDOW gated rounds -> D2 STILL degrades to proxy!
    const sZombie = createSession("p32-zombie-gated");
    sZombie.metadata.pluginAgent = "zcode";
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) {
        evaluateSelfHealRound(
            sZombie,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                nudgeDelivered: false,
                nudgeGated: true,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            () => {},
        );
    }
    assert.equal(pluginLaneDegraded(sZombie), true, "D2 zombie detection must still degrade dead plugin lane under gated pressure");
});

test("P3.3: 10,000-step randomized property test of pure stepTakeover + evaluateTakeoverGate invariants", () => {
    let seed = 0x51a9e301;
    const rand = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };

    let epoch = createTakeoverEpoch(1_000_000, 0);
    let now = 1_000_000;
    let blockId = 1;
    let deliveredSinceReductionOrRebase = 0;

    for (let step = 0; step < 10_000; step++) {
        now += Math.floor(rand() * 120_000);
        const roll = rand();
        if (roll < 0.08) {
            const prevGen = epoch.generation;
            const res = stepTakeover(epoch, { type: "Rebase", now, reason: "prop" });
            epoch = res.epoch;
            deliveredSinceReductionOrRebase = 0;
            // Invariant 1 (P0): Rebase ALWAYS increments generation and leaves zero latches/streaks.
            assert.equal(epoch.generation, prevGen + 1);
            assert.equal(epoch.selfHeal, undefined);
            assert.equal(epoch.idleStreak, 0);
            assert.equal(epoch.zombieStreak, 0);
        } else if (roll < 0.14) {
            const res = stepTakeover(epoch, { type: "PluginHeaderSeen", now });
            epoch = res.epoch;
            assert.notEqual(epoch.selfHeal?.action, "degrade-to-proxy");
        } else {
            const reduced = rand() < 0.15;
            const effectiveReduction = epoch.lastReductionKey !== undefined && reduced;
            if (reduced) {
                blockId++;
            }
            if (effectiveReduction) {
                deliveredSinceReductionOrRebase = 0;
            }
            const pluginBound = rand() < 0.4;
            const pluginHeaderPresent = pluginBound && rand() < 0.5;
            const biliToolsDeclared = pluginHeaderPresent || rand() < 0.3;
            const nudgeDelivered = rand() < 0.4;
            const nudgeGated = !nudgeDelivered && rand() < 0.4;
            const biliToolUses = rand() < 0.1 ? 1 : 0;
            if (biliToolUses > 0) deliveredSinceReductionOrRebase = 0;
            if (nudgeDelivered && !effectiveReduction && biliToolUses === 0) deliveredSinceReductionOrRebase++;

            const res = stepTakeover(epoch, {
                type: "RoundEvaluated",
                now,
                reductionKey: `${blockId}:0`,
                biliToolUses,
                pluginBound,
                pluginHeaderPresent,
                biliToolsDeclared,
                nudgeDelivered,
                nudgeGated,
                degradeAvailable: true,
            });
            epoch = res.epoch;

            // Invariant 2: D1 nudge-idle NEVER arms without at least selfHealWindow delivered nudges since last evidence/rebase
            if (res.transition === "armed-suppress-idle") {
                assert.ok(deliveredSinceReductionOrRebase >= DEFAULT_TAKEOVER_POLICY.selfHealWindow);
            }
        }

        // Invariant 3 (P1 Critical): >=95% token overflow OR >=64 MiB compressible inline media
        // MUST punch through suppress-nudge when standing surface & breaker allow!
        const critToken = evaluateTakeoverGate({
            injectNudge: true,
            hasNudgePlan: true,
            compressSurfaceOn: true,
            compactionTrigger: false,
            nudgeHeldAfterReject: false,
            nudgeSuppressed: epoch.selfHeal?.action === "suppress-nudge",
            decideFallbackOverride: false,
            tokenCriticalOverride: true,
            compressibleInlineMediaBytes: 0,
            hasViableRange: true,
            breakerArmed: false,
            breakerRescue: false,
            autoFoldActive: false,
            kernelWantsIt: true,
            hostEmergencyArmed: false,
        });
        assert.equal(critToken.willInjectNudge, true, "P1 token critical override must always punch through suppress-nudge");

        const critMedia = evaluateTakeoverGate({
            injectNudge: true,
            hasNudgePlan: true,
            compressSurfaceOn: true,
            compactionTrigger: false,
            nudgeHeldAfterReject: false,
            nudgeSuppressed: epoch.selfHeal?.action === "suppress-nudge",
            decideFallbackOverride: false,
            tokenCriticalOverride: false,
            compressibleInlineMediaBytes: MEDIA_BYTE_CRITICAL_BYTES,
            hasViableRange: true,
            breakerArmed: false,
            breakerRescue: false,
            autoFoldActive: false,
            kernelWantsIt: false,
            hostEmergencyArmed: false,
        });
        assert.equal(critMedia.willInjectNudge, true, "P1 >=64 MiB media critical override must always punch through suppress-nudge");
    }
});

test("P3.4: NudgePolicy media byte-pressure ramp (32/64 MiB), 0-block Codex early cap (<=0.65), and prompt-form compaction classification", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sess = createSession("p34-policy-test");
    const cfg = defaultConfig(200_000);
    // 0-block Codex session gets early pressure cap (<=0.65)
    const earlyCfg = resolveInitialTakeoverConfig(sess, cfg, { codexLane: true });
    assert.ok(earlyCfg.nudge.maxContextLimitPct <= 0.65, `expected 0-block Codex cap <=0.65, got ${earlyCfg.nudge.maxContextLimitPct}`);
    // Non-Codex session stays untouched
    assert.equal(resolveInitialTakeoverConfig(sess, cfg, { codexLane: false }).nudge.maxContextLimitPct, cfg.nudge.maxContextLimitPct);

    // Media byte-pressure ramp: low text tokens (30% usage), but 36 MiB of compressible inline PNGs!
    const fakeBigB64 = "A".repeat(Math.ceil((MEDIA_BYTE_RAMP_BYTES + 4 * 1024 * 1024) * 4 / 3));
    const msgs: CoreMessage[] = [
        {
            id: "img_heavy_1",
            role: "user",
            contentType: "text",
            text: "[image]",
            imageBase64: fakeBigB64,
            imageMediaType: "image/png",
        } as unknown as CoreMessage,
    ];
    sess.state.messageRefs.byRaw["img_heavy_1"] = "m00001";
    sess.state.messageRefs.byRef["m00001"] = "img_heavy_1";

    const decisionRamp = evaluateNudgePolicy({
        session: sess,
        nudge: makeNudge({ shouldInject: false, breakdown: { usagePct: 30, emergencyOverride: 0, maxPending: 3000 } as unknown as NudgeDecision["breakdown"] }),
        loopConfig: cfg,
        tokenCount: 60_000,
        injectNudge: true,
        compressSurfaceOn: true,
        compactionTrigger: false,
        nudgeHeldAfterReject: false,
        decide: undefined,
        messages: msgs,
    });
    assert.equal(decisionRamp.mediaBytePressureActive, true, ">=32 MiB inline media must activate byte-pressure ramp");
    assert.equal(decisionRamp.willInjectNudge, true, ">=32 MiB inline media must inject nudge even at 30% text usage");

    // Prompt-form Codex compaction is classified explicitly (so handle.ts schedules resetAfterSuccess)
    const codexPromptBody = {
        input: [
            {
                type: "message",
                role: "user",
                content: "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
            },
        ],
    };
    assert.equal(
        classifyCompactionRequest("responses", codexPromptBody, { "user-agent": "codex_cli_rs/0.147.0" }),
        "codex-prompt",
    );
});

test("P3.5: ToolSurfaceObserver recursively observes Codex namespaces and Responses input[].additional_tools", () => {
    const body = {
        tools: [
            {
                type: "namespace",
                name: "mcp__bili",
                tools: [{ type: "function", name: "compress" }],
            },
        ],
        input: [
            {
                type: "additional_tools",
                tools: [
                    {
                        type: "namespace",
                        name: "functions",
                        tools: [{ type: "custom", name: "exec" }],
                    },
                ],
            },
        ],
    };
    const obs = observeWireTools(body, "responses");
    assert.equal(obs.declaresMcpBili, true, "must detect mcp__bili namespace");
    assert.equal(obs.hasCodexExec, true, "must detect functions.exec inside input[].additional_tools");
    assert.equal(hasCodexExecTools(body), true);
});

test("P3.6: ResponsesWsSession handles response.interrupt cleanly both when idle (no 400 error!) and when busy (forwards upstream, no 409!)", { timeout: 10_000 }, async () => {
    // 1. Idle response.interrupt (exact live 01a26791 crash repro): MUST NOT emit 400 invalid_request!
    const sentToClient: string[] = [];
    const fakePeer = {
        readyState: WebSocket.OPEN,
        send: (msg: string) => sentToClient.push(msg),
        close: () => {},
    } as unknown as WebSocket;
    let dispatched = 0;
    const session = new ResponsesWsSession({
        codec: codexResponsesCodec,
        peer: fakePeer,
        source: { url: "/bili/http://127.0.0.1:9999/v1/responses", headers: {}, socket: new http.IncomingMessage(null as never).socket } as unknown as http.IncomingMessage,
        upstreamUrl: "http://127.0.0.1:9999/v1/responses",
        dispatch: async () => { dispatched++; },
        log: () => {},
    });

    session.onMessage(Buffer.from(JSON.stringify({ type: "response.interrupt", response_id: "resp_1", mode: "discard_partial_items" }), "utf8"), false);
    session.onMessage(Buffer.from(JSON.stringify({ type: "response.cancel", response_id: "resp_1" }), "utf8"), false);
    assert.equal(sentToClient.length, 0, `idle response.interrupt/cancel must NOT send 400 error frame, got: ${JSON.stringify(sentToClient)}`);
    assert.equal(dispatched, 0);

    // 2. Busy response.interrupt: start a real local WS upstream server, verify interrupt frame is forwarded verbatim!
    const upstreamFrames: string[] = [];
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;
    const upstreamGotInterrupt = new Promise<string>((resolve) => {
        wss.on("connection", (ws) => {
            ws.on("message", (raw) => {
                const txt = String(raw);
                upstreamFrames.push(txt);
                const parsed = JSON.parse(txt) as { type?: string };
                if (parsed.type === "response.create") {
                    ws.send(JSON.stringify({ type: "response.created", response: { id: "resp_live_1", status: "in_progress" } }));
                    ws.send(JSON.stringify({ type: "response.output_text.delta", delta: "hi" }));
                } else if (parsed.type === "response.interrupt") {
                    resolve(txt);
                    ws.send(JSON.stringify({ type: "response.incomplete", response: { id: "resp_live_1", status: "incomplete", output: [] } }));
                }
            });
        });
    });

    try {
        const busyClientFrames: string[] = [];
        let createdSeenResolve!: () => void;
        const createdSeen = new Promise<void>((r) => { createdSeenResolve = r; });
        const peer2 = {
            readyState: WebSocket.OPEN,
            send: (msg: string) => {
                busyClientFrames.push(msg);
                if (msg.includes("response.created")) createdSeenResolve();
            },
            close: () => {},
        } as unknown as WebSocket;

        const session2 = new ResponsesWsSession({
            codec: codexResponsesCodec,
            peer: peer2,
            source: { url: `/bili/http://127.0.0.1:${port}/v1/responses`, headers: {}, socket: new http.IncomingMessage(null as never).socket } as unknown as http.IncomingMessage,
            upstreamUrl: `http://127.0.0.1:${port}/v1/responses`,
            dispatch: async (_req, res) => {
                // Pipe through the active WS fetch transport like relay.ts does
                const { currentFetchTransport } = await import("../src/fetch-transport.js");
                const transportFetch = currentFetchTransport()!;
                const upstreamResp = await transportFetch(`http://127.0.0.1:${port}/v1/responses`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ model: "gpt-5.2", input: [{ type: "message", role: "user", content: "hi" }], stream: true }),
                });
                res.writeHead(200, { "content-type": "text/event-stream" });
                const reader = upstreamResp.body!.getReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    res.write(value);
                }
                res.end();
            },
            log: () => {},
        });

        session2.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5.2", input: [{ type: "message", role: "user", content: "hi" }], stream: true }), "utf8"), false);
        await createdSeen;

        // Send response.interrupt while busy!
        const interruptPayload = JSON.stringify({ type: "response.interrupt", response_id: "resp_live_1", mode: "discard_partial_items" });
        session2.onMessage(Buffer.from(interruptPayload, "utf8"), false);

        const forwarded = await upstreamGotInterrupt;
        assert.equal(forwarded, interruptPayload, "busy response.interrupt must be forwarded verbatim to upstream WS");
        assert.equal(
            busyClientFrames.some((f) => f.includes("response_in_progress") || f.includes("expected a response.create")),
            false,
            `busy response.interrupt must NOT return 409 or 400 error frame, got: ${JSON.stringify(busyClientFrames)}`,
        );
        session2.shutdown("test-done");
    } finally {
        await new Promise<void>((r) => wss.close(() => r()));
    }
});

test("P3.7: static drift guard — all 4 prepare-*.ts lanes route through evaluateNudgePolicy and reconcilePreTurnCompaction", () => {
    const serverDir = path.join(process.cwd(), "src", "server");
    for (const file of ["prepare-responses.ts", "prepare-openai.ts", "prepare-anthropic.ts", "prepare-google.ts"]) {
        const src = fs.readFileSync(path.join(serverDir, file), "utf8");
        assert.ok(src.includes("evaluateNudgePolicy("), `${file} must route nudge evaluation through evaluateNudgePolicy`);
        assert.ok(src.includes("reconcilePreTurnCompaction("), `${file} must reconcile pending native compaction boundary at entry`);
    }
});
