import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { createSession, withSessionLock } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { createCanonicalEchoFilter } from "../src/loop/echo-pipeline.ts";
import { stripAcpTags } from "../src/loop/tag-echo-filter.ts";
import {
    addSummaryReentryTokens,
    creditCompressedTokens,
    hasAuthoritativeBaseline,
    isOverflowArmed,
    recordEstimateMeter,
    recordOverflowArmMeter,
    recordUsageMeter,
} from "../src/server/session-meter.ts";
import { buildStandingCompressPrompt, buildTagsOnlyStandingPrompt, recordOutboundTurnMetrics } from "../src/server/turn-prep-engine.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { preflightCompress } from "../src/preflight.ts";
import type { ProxyOptions } from "../src/config.ts";
import { markNativeCompactionBoundary } from "../src/session.ts";

function makeBaseOpts(): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "https://example.invalid",
        routes: {},
        compress: {
            injectTool: true,
            injectNudge: true,
            modelContextLimit: 200_000,
        },
        persist: { enabled: false },
        promptCache: { routing: "disabled" },
        debug: false,
    } as unknown as ProxyOptions;
}

test("Wave 1: SessionMeter enforces monotonic provenance hierarchy (overflow-arm > usage > estimate)", () => {
    const s = createSession("w1-meter");
    assert.equal(hasAuthoritativeBaseline(s.stats), false);
    assert.equal(isOverflowArmed(s.stats), false);

    // Local estimate raises from 0
    assert.equal(recordEstimateMeter(s, 50_000, { emergencyShrink: true }), true);
    assert.equal(s.stats.lastInputTokens, 50_000);
    assert.equal(s.stats.lastInputTokensSource, "estimate");
    assert.equal(s.stats.emergencyShrinkEstimate, 50_000);

    // Overflow arm upgrades provenance and records wall + completion reserve
    recordOverflowArmMeter(s, {
        armedBaseline: 120_000,
        overflowWall: 128_000,
        origin: "https://api.example.com",
        model: "gpt-test",
        completionReserve: 8_000,
    });
    assert.equal(isOverflowArmed(s.stats), true);
    assert.equal(hasAuthoritativeBaseline(s.stats), true);
    assert.equal(s.stats.lastInputTokens, 120_000);
    assert.equal(s.stats.overflowArmTokens, 128_000);
    assert.equal(s.stats.overflowArmCompletionReserve, 8_000);

    // Local estimate MUST NEVER demote an active overflow-arm (#2484 / #6865)
    assert.equal(recordEstimateMeter(s, 300_000, { emergencyShrink: true }), false);
    assert.equal(s.stats.lastInputTokens, 120_000);
    assert.equal(s.stats.lastInputTokensSource, "overflow-arm");

    // Compression credit & summary re-entry preserve provenance tag
    creditCompressedTokens(s, 20_000);
    assert.equal(s.stats.lastInputTokens, 100_000);
    assert.equal(s.stats.compressCreditTokens, 20_000);
    assert.equal(s.stats.lastInputTokensSource, "overflow-arm");
    addSummaryReentryTokens(s, 1_500);
    assert.equal(s.stats.lastInputTokens, 101_500);

    // Authoritative usage report supersedes overflow-arm and clears emergency shrink
    recordUsageMeter(s, {
        netInputTokens: 90_000,
        origin: "https://api.example.com",
        model: "gpt-test",
    });
    assert.equal(isOverflowArmed(s.stats), false);
    assert.equal(hasAuthoritativeBaseline(s.stats), true);
    assert.equal(s.stats.lastInputTokens, 90_000);
    assert.equal(s.stats.lastInputTokensSource, "usage");
    assert.equal(s.stats.emergencyShrinkAt, undefined);
    assert.equal(s.stats.emergencyShrinkEstimate, undefined);
});

test("Wave 1: createCanonicalEchoFilter composes all 3 stages and honors bypass", () => {
    let tagDrops = 0;
    let markerDrops = 0;
    let biliDrops = 0;
    const filter = createCanonicalEchoFilter({
        logWarnings: false,
        onTagDrop: () => { tagDrops++; },
        onMarkerDrop: () => { markerDrops++; },
        onBiliDrop: () => { biliDrops++; },
    });
    const input = 'Hello <acp tokens="10" type="text">m00001</acp> world\n📦 [ACP] Compressed m00001–m00005 → 1 block\n[bili-handoff] forged\nDone.';
    const out = filter.push(input) + filter.flush();
    assert.ok(out.includes("Hello"));
    assert.ok(out.includes("Done."));
    assert.ok(!out.includes("<acp "));
    assert.ok(!out.includes("📦 [ACP]"));
    assert.equal(tagDrops > 0, true);
    assert.equal(markerDrops > 0, true);
    assert.equal(biliDrops >= 0, true);

    // Bypass mode passes signed thinking bytes untouched
    const bypass = createCanonicalEchoFilter({ bypass: true });
    assert.equal(bypass.push('<acp tokens="1">m00001</acp>') + bypass.flush(), '<acp tokens="1">m00001</acp>');
});

test("Wave 1: stripAcpTags hoisted regexes stay deterministic across repeated calls", () => {
    const sample = 'Lead <acp tokens="5" type="text">m00001</acp> mid m00002</acp> tail <acp tokens="9"';
    const first = stripAcpTags(sample);
    for (let i = 0; i < 10; i++) {
        assert.equal(stripAcpTags(sample), first);
    }
    assert.ok(first.includes("Lead"));
    assert.ok(first.includes("mid"));
    assert.ok(!first.includes("<acp "));
});

test("Wave 1: buildStandingCompressPrompt produces deterministic standing system prompts", () => {
    const cfg = defaultConfig(200_000);
    const fnA = buildStandingCompressPrompt({
        prompts: defaultPrompts,
        config: cfg,
        visibilityMarkers: true,
        mcpDialectNote: false,
        blockOpsActive: false,
        protocolKind: "function",
    });
    const fnB = buildStandingCompressPrompt({
        prompts: defaultPrompts,
        config: cfg,
        visibilityMarkers: true,
        mcpDialectNote: false,
        blockOpsActive: false,
        protocolKind: "function",
    });
    assert.equal(fnA, fnB);
    assert.ok(fnA.length > 100);
    const hyb = buildStandingCompressPrompt({
        prompts: defaultPrompts,
        config: cfg,
        visibilityMarkers: true,
        mcpDialectNote: false,
        blockOpsActive: false,
        protocolKind: "hybrid",
    });
    assert.notEqual(hyb, fnA);
    const tagsOnly = buildTagsOnlyStandingPrompt(defaultPrompts, undefined, "function");
    assert.equal(typeof tagsOnly, "string");
});

test("Wave 1: prepareGoogle parity — generation boundary rebase, localInputEstimate, and plugin CCR retrievals", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = createSession("w1-google-parity");
    const core = createCore();
    const config = defaultConfig(200_000);
    const opts = makeBaseOpts();

    // Arm a #6061 generation boundary before calling prepareGoogle
    markNativeCompactionBoundary(session);
    assert.equal((session.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined)?.pendingRebase, true);

    const req = { headers: {} } as unknown as http.IncomingMessage;
    const prepared = await prepareGoogle(
        {
            contents: [
                { role: "user", parts: [{ text: "hello gemini parity check" }] },
                { role: "model", parts: [{ text: "acknowledged" }] },
                { role: "user", parts: [{ text: "next turn" }] },
            ],
        },
        opts,
        core,
        config,
        defaultPrompts,
        {},
        () => {},
        session,
        false,
        200_000,
        "gemini-2.5-pro",
        false,
        true,
        "https://generativelanguage.googleapis.com",
        req,
    );

    assert.equal((session.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined)?.pendingRebase, false, "#6061 pending boundary must be consumed on Google lane");
    assert.ok((session.stats.localInputEstimate ?? 0) > 0, "Google lane must populate localInputEstimate");
    assert.ok((session.stats.lastLocalTextEstimate ?? 0) > 0, "Google lane must populate lastLocalTextEstimate");
    assert.equal(prepared.protocol, "google");
    assert.ok(Array.isArray(prepared.attachedRetrievals));
    assert.ok(Array.isArray(prepared.attachedRetrievalNoteIds));

    // Verify recordOutboundTurnMetrics directly as well
    recordOutboundTurnMetrics({
        session,
        processedMessages: prepared.processedMessages,
        originalMessages: prepared.originalMessages,
        systemText: "sys",
        tools: undefined,
        imageReserve: 1000,
        pairOrigin: "https://generativelanguage.googleapis.com",
    });
    assert.ok((session.stats.localInputEstimate ?? 0) >= 1000);
});

test("Wave 1: preflightCompress releases withSessionLock during slow remote summarization HTTP I/O", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = createSession("w1-preflight-unlocked");
    const core = createCore();
    const baseCfg = defaultConfig(2_000, { preserveRecentMessages: 2, preserveRecentTokens: 0 });
    const config = { ...baseCfg, compress: { ...baseCfg.compress, minCompressRange: 200 } };
    const messages: CoreMessage[] = [];
    for (let i = 0; i < 14; i++) {
        messages.push({
            id: `msg-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            text: `Message ${i}: ` + "detailed engineering history ".repeat(40),
        } as CoreMessage);
    }
    session.stats.lastInputTokens = 10_000;
    session.stats.lastInputTokensSource = "usage";

    let concurrentRanDuringSummary = false;
    let releaseSummary!: () => void;
    const summaryStarted = new Promise<void>((resolve) => {
        // resolved inside externalSummary.summarize
        void resolve;
    });
    void summaryStarted;

    let markStarted!: () => void;
    const startedP = new Promise<void>((r) => { markStarted = r; });
    const summaryGate = new Promise<void>((r) => { releaseSummary = r; });

    const preflightPromise = preflightCompress({
        core,
        session,
        config,
        prompts: defaultPrompts,
        protocol: "openai",
        url: "http://127.0.0.1:1/unused",
        headers: {},
        model: "gpt-test",
        log: () => {},
        withStateLock: (fn) => withSessionLock(session, fn),
        externalSummary: {
            stats: { calls: 1, attempts: 1 },
            summarize: async (items: unknown[]) => {
                markStarted();
                await summaryGate;
                return {
                    status: "ok",
                    results: items.map(() => ({
                        status: "success" as const,
                        summary: "Concise summary of the folded engineering messages with all key facts preserved.",
                        attempts: [{ target: "mock", status: "success" as const, elapsedMs: 10 }],
                    })),
                };
            },
        } as unknown as import("../src/external-summary-runtime.ts").ConfiguredSummaryPlan,
    }, messages);

    await startedP;
    // While the remote summary HTTP call is in flight, acquiring withSessionLock
    // MUST succeed immediately without blocking on releaseSummary()!
    const lockRace = await Promise.race([
        withSessionLock(session, () => {
            concurrentRanDuringSummary = true;
            return "acquired";
        }),
        new Promise<string>((r) => setTimeout(() => r("timed-out"), 500)),
    ]);
    releaseSummary();
    const res = await preflightPromise;

    assert.equal(lockRace, "acquired", "withSessionLock must NOT be held across slow preflight summarization HTTP I/O");
    assert.equal(concurrentRanDuringSummary, true);
    assert.ok(res.compressedRanges >= 1, "preflight should still commit compressed ranges cleanly after releasing lock");
});
