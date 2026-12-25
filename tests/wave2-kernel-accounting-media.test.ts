import test from "node:test";
import assert from "node:assert/strict";
import {
    createCore,
    createInitialState,
    defaultConfig,
    parseImageDims,
    syncBlocks,
    type CoreMessage,
} from "acp-kernel";
import { applyViewLatch } from "../kernel/src/view-latch.ts";
import { createSession } from "../src/session.ts";
import {
    evaluateSelfHealRound,
    nudgeSuppressed,
    resetSelfHeal,
    SELF_HEAL_WINDOW,
} from "../src/session-self-heal.ts";
import { countImagesInParsedBody, countVisualImagesInParsedBody, decodeImageDims } from "../src/image-tokens.ts";
import {
    learnedImageReserve,
    noteCalibrationPair,
    noteForwardedImageFacts,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { currentCalibrationFactor } from "../src/util.ts";

test("Wave 2: kernel viewLatchNode preserves passthrough-latched messages when a quiet-turn transform tries to hide them", () => {
    const state = createInitialState();
    state.messageRefs = { byRaw: { m1: "m00001", m2: "m00002" }, byRef: { m00001: "m1", m00002: "m2" } };
    state.viewLatches = { m00001: { text: null }, m00002: { text: null } };
    const m1: CoreMessage = { id: "m1", role: "user", contentType: "text", text: "original visible" };
    const m2: CoreMessage = { id: "m2", role: "assistant", contentType: "text", text: "second visible" };

    // Simulate a quiet turn where a transform dropped m1 (post only has m2)
    const res = applyViewLatch({
        messages: [m2],
        state,
        effects: { preTransformMessages: [m1, m2] },
    });
    assert.deepEqual(res.messages.map((m) => m.id), ["m1", "m2"], "passthrough-latched m1 must NOT disappear mid-history on a quiet turn");
});

test("Wave 2: kernel syncBlocks prunes stale tokenSnapshot keys on equal-cardinality churn", () => {
    const state = createInitialState();
    state.messageRefs = {
        byRaw: { old1: "m00001", old2: "m00002", new1: "m00003", new2: "m00004" },
        byRef: { m00001: "old1", m00002: "old2", m00003: "new1", m00004: "new2" },
    };
    // 2 keys in snapshot (old1, old2), 2 live messages (new1, new2) -> equal cardinality!
    state.tokenSnapshot = { m00001: 100, m00002: 200 };
    const msgs: CoreMessage[] = [
        { id: "new1", role: "user", contentType: "text", text: "fresh 1" },
        { id: "new2", role: "assistant", contentType: "text", text: "fresh 2" },
    ];
    const synced = syncBlocks(msgs, state);
    assert.deepEqual(Object.keys(synced.state.tokenSnapshot ?? {}), [], "stale keys must be pruned even when snapshot size equals liveRefs.size");
});

test("Wave 2: kernel parseImageDims and src/image-tokens decodeImageDims share one unified parser", () => {
    // 1x1 PNG
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    assert.deepEqual(parseImageDims(png1x1), { w: 1, h: 1 });
    assert.deepEqual(decodeImageDims(png1x1), { w: 1, h: 1 });

    // 1x1 GIF89a
    const gif1x1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    assert.deepEqual(parseImageDims(gif1x1), { w: 1, h: 1 });
    assert.deepEqual(decodeImageDims(gif1x1), { w: 1, h: 1 });
});

test("Wave 2: countVisualImagesInParsedBody excludes redacted_thinking and opaque non-image parts", () => {
    const anthropicBody = {
        messages: [
            {
                role: "assistant",
                content: [
                    { type: "redacted_thinking", data: "D".repeat(4000) },
                ],
            },
            {
                role: "user",
                content: [
                    { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
                ],
            },
        ],
    };
    // Reserve-lockstep count includes redacted_thinking (#3398)
    assert.equal(countImagesInParsedBody("anthropic", anthropicBody), 2);
    // Vision EMA visual-image counter counts ONLY the actual image
    assert.equal(countVisualImagesInParsedBody("anthropic", anthropicBody), 1);
});

test("Wave 2: session-self-heal persists TakeoverEpoch streaks across session reload and resetSelfHeal clears metadata.epoch", () => {
    const s1 = createSession("w2-self-heal-persist");
    const log = () => {};
    // Accumulate 3 idle rounds on s1
    for (let i = 0; i < 3; i++) {
        evaluateSelfHealRound(s1, {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            nudgeDelivered: true,
            nudgeGated: false,
            biliToolUses: 0,
            degradeAvailable: true,
        }, log);
    }
    assert.equal(nudgeSuppressed(s1), false);

    // Simulate proxy restart: brand new Session instance hydrated with cloned metadata
    const s2 = createSession("w2-self-heal-persist");
    s2.metadata = JSON.parse(JSON.stringify(s1.metadata));
    for (let i = 0; i < SELF_HEAL_WINDOW - 3; i++) {
        evaluateSelfHealRound(s2, {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            nudgeDelivered: true,
            nudgeGated: false,
            biliToolUses: 0,
            degradeAvailable: true,
        }, log);
    }
    assert.equal(nudgeSuppressed(s2), true, "streaks persisted in metadata.epoch must survive proxy restart");

    // resetSelfHeal must clear BOTH metadata.selfHeal AND metadata.epoch
    resetSelfHeal(s2);
    assert.equal(nudgeSuppressed(s2), false);
    assert.equal(s2.metadata["selfHeal"], undefined);
    assert.equal(s2.metadata["epoch"], undefined);
});

test("Wave 2: adjacent-turn delta calibration learns k̂_text on all-image CJK sessions and unlocks accurate vision EMA", async () => {
    const s = createSession("w2-delta-calib");
    const origin = "https://api.deepseek.com";
    const model = "deepseek-chat";
    s.metadata.lastModel = model;
    // True billing: k̂_text = 3.0 (CJK), 2 constant images costing 2 × 1,000 = 2,000 tok
    const trueK = 3.0;
    const trueImageCost = 2_000;
    const imageTokensPrior = 2_210; // constant across all 3 turns

    const turns = [
        { localText: 10_000 },
        { localText: 15_000 }, // Δtext = 5,000, Δbilled = 15,000 -> sample 1 = 3.0
        { localText: 21_000 }, // Δtext = 6,000, Δbilled = 18,000 -> sample 2 = 3.0 (publishes k̂=3.0!)
    ];
    for (const t of turns) {
        const billed = Math.round(t.localText * trueK + trueImageCost);
        await withCacheCapture(s, async () => {
            noteCalibrationPair(s, {
                estimate: t.localText,
                imageTokens: imageTokensPrior,
                origin,
                model,
            });
            noteForwardedImageFacts(s, {
                nImages: 2,
                textSide: t.localText,
                host: "api.deepseek.com",
                fp: "pixels:0",
            });
            settleUsageReport(s, {
                total: billed,
                reportedCached: 0,
                protocol: "openai",
                upstream: origin,
                model,
            }, t.localText);
        });
    }

    const learnedK = currentCalibrationFactor(s.stats, model);
    assert.ok(learnedK !== undefined && Math.abs(learnedK - 3.0) < 0.05, `expected k̂≈3.0 via delta calibration, got ${learnedK}`);

    // One more turn with k̂=3.0 already active converges vision EMA close to true 2,000 tok
    const nextText = 25_000;
    const nextBilled = Math.round(nextText * trueK + trueImageCost);
    await withCacheCapture(s, async () => {
        noteCalibrationPair(s, { estimate: nextText, imageTokens: imageTokensPrior, origin, model });
        noteForwardedImageFacts(s, { nImages: 2, textSide: nextText, host: "api.deepseek.com", fp: "pixels:0" });
        settleUsageReport(s, { total: nextBilled, reportedCached: 0, protocol: "openai", upstream: origin, model }, nextText);
    });
    const reserve = learnedImageReserve(s, "api.deepseek.com", 2, "pixels:0", 0, imageTokensPrior);
    assert.ok(reserve !== undefined && reserve < 10_000, `learned image reserve should converge without CJK poison, got ${reserve}`);
});

test("Wave 2: kernel applyCompression reuses ProjectionShared across multi-range batch cleanly", () => {
    const core = createCore();
    const cfg = defaultConfig(200_000, { preserveRecentMessages: 2, preserveRecentTokens: 0 });
    let state = createInitialState();
    const messages: CoreMessage[] = [];
    for (let i = 0; i < 16; i++) {
        messages.push({
            id: `w2m-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `Block payload ${i}: ` + "architectural design details ".repeat(30),
        });
    }
    const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 50_000 });
    state = turn.state;
    const applied = core.applyCompression({
        messages,
        state,
        config: cfg,
        ranges: [
            { startRef: "m00001", endRef: "m00004", summary: "Summary of messages 1-4 covering early architectural design details cleanly." },
            { startRef: "m00005", endRef: "m00008", summary: "Summary of messages 5-8 covering middle architectural design details cleanly." },
        ],
    });
    assert.equal(applied.result.errors.length, 0);
    assert.equal(applied.result.blocksCreated, 2);
});
