import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Jimp } from "jimp";

process.env.NODE_ENV = "test";

import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import type { BiliMessage, ResponseInputItem } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { warnUnknownTopLevelKeys } from "../src/config.ts";
import { setLogCapture } from "../src/logger.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { createSession, listSessions, markNativeCompactionBoundary, reconcileNativeCompactionBoundary, _resetSessionsForTest } from "../src/session.ts";
import {
    ARCHIVED_IMAGE_NOTE_PREFIX,
    dehydrateOlderImagesCore,
    dehydrateOlderImagesResponsesItems,
    emergencyDehydrateSessionImages,
} from "../src/image-dehydrate.ts";
import { executeReadOriginalImage, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { refreshIncomingImageIndexFromCores } from "../src/image-restore.ts";
import { judgeInboundOutbound } from "../src/invariant-judge.ts";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR } from "../src/codex-compact.ts";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "../src/compress-tool.ts";
import { imageRescaleMaxDim, imageRetentionMaxImages } from "../src/knobs.ts";
import { handleConfigPut } from "../src/web/api.ts";
import { preflightCompress } from "../src/preflight.ts";
import { rmrf } from "./tmp-rm.ts";

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";

async function makeUniquePng(seed: number, width = 96, height = 96): Promise<{ b64: string; bytes: number; sha256: string }> {
    const img = new Jimp({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const r = (x * 7 + seed * 31) & 0xff;
            const g = (y * 11 + seed * 17) & 0xff;
            const b = ((x ^ y) + seed * 13) & 0xff;
            img.setPixelColor(((0xff << 24) | (r << 16) | (g << 8) | b) >>> 0, x, y);
        }
    }
    const buf = await img.getBuffer("image/png");
    return {
        b64: buf.toString("base64"),
        bytes: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
    };
}

const SAMPLE_PNGS = await Promise.all(Array.from({ length: 12 }, (_, i) => makeUniquePng(i + 1, 64, 64)));
const LARGE_PNG = await makeUniquePng(99, 1024, 1024);

function anthropicImgCore(id: string, b64: string): BiliMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text: "[image]",
        rawAnthropicBlock: {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: b64 },
        },
    };
}

function openaiImgCore(id: string, b64: string): BiliMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text: "inspect screenshot",
        rawOpenaiContentParts: [
            { type: "text", text: "inspect screenshot" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
        ],
    };
}

function googleImgCore(id: string, b64: string): BiliMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text: "inspect google screenshot",
        rawGoogleParts: [
            { text: "inspect google screenshot" },
            { inlineData: { mimeType: "image/png", data: b64 } },
        ],
    };
}

function refStr(n: number): string {
    return `m${String(n).padStart(5, "0")}`;
}

test("Batch 4 T1: core rolling image dehydration honors hysteresis, monotonic watermark, unseen tail, receipt guard, and lossless restore", async () => {
    const logs: string[] = [];
    const log = (level: string, msg: string) => logs.push(`${level} ${msg}`);

    for (const [wire, makeCore] of [
        ["anthropic", anthropicImgCore],
        ["openai", openaiImgCore],
        ["google", googleImgCore],
    ] as const) {
        const session = createSession(`b4-dehydrate-${wire}`);
        const msgs: BiliMessage[] = [];
        let nextRef = 1;
        const push = (m: BiliMessage): string => {
            const ref = refStr(nextRef++);
            session.state.messageRefs.byRaw[m.id] = ref;
            session.state.messageRefs.byRef[ref] = m.id;
            msgs.push(m);
            return ref;
        };

        // 8 seen images (maxImages=4, hysteresis=4 => threshold 8: must NOT dehydrate yet).
        const imgRefs: string[] = [];
        for (let i = 0; i < 8; i++) {
            imgRefs.push(push(makeCore(`img_${wire}_${i}`, SAMPLE_PNGS[i]!.b64)));
            push({ id: `asst_${wire}_${i}`, role: "assistant", contentType: "text", text: `seen ${i}` });
        }
        session.incomingImageIndex = refreshIncomingImageIndexFromCores(msgs, session.state, session.id, session.incomingImageIndex);

        const pass1 = dehydrateOlderImagesCore(msgs, { session, sessionId: session.id, log, toolArmed: true, maxImages: 4 });
        assert.equal(pass1, msgs, `${wire}: <= maxImages+hysteresis (8) must not dehydrate`);
        assert.equal(session.metadata.imageDehydrateWatermarkRefSeq, undefined, `${wire}: watermark stays unset`);

        // Add 9th seen image + an acp_read_original_image receipt + an UNSEEN trailing image.
        const ninthRef = push(makeCore(`img_${wire}_8`, SAMPLE_PNGS[8]!.b64));
        assert.ok(ninthRef);
        // Receipt carrying original bytes (must NEVER be dehydrated even if below watermark).
        const receiptMsg: BiliMessage = {
            id: `receipt_${wire}`,
            role: "user",
            contentType: "tool-result",
            toolName: READ_ORIGINAL_IMAGE_TOOL_NAME,
            text: `Original image restored\nBillion original image receipt v1 sha256=${SAMPLE_PNGS[0]!.sha256}`,
            rawAnthropicBlock: wire === "anthropic" ? {
                type: "tool_result",
                tool_use_id: "tu_rcpt",
                content: [
                    { type: "text", text: `Billion original image receipt v1 sha256=${SAMPLE_PNGS[0]!.sha256}` },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: SAMPLE_PNGS[0]!.b64 } },
                ],
            } : undefined,
        };
        push(receiptMsg);
        push({ id: `asst_${wire}_8`, role: "assistant", contentType: "text", text: "seen 8" });
        // Unseen trailing image strictly AFTER last assistant message.
        const unseenMsg = makeCore(`img_${wire}_unseen`, SAMPLE_PNGS[9]!.b64);
        push(unseenMsg);
        session.incomingImageIndex = refreshIncomingImageIndexFromCores(msgs, session.state, session.id, session.incomingImageIndex);

        const pass2 = dehydrateOlderImagesCore(msgs, { session, sessionId: session.id, log, toolArmed: true, maxImages: 4 });
        assert.notEqual(pass2, msgs, `${wire}: >8 seen images advances watermark and dehydrates oldest 5`);
        const wm1 = session.metadata.imageDehydrateWatermarkRefSeq as unknown as number;
        assert.equal(wm1, 9, `${wire}: watermark latches at 5th seen image refSeq (m00009)`);

        // First 5 images dehydrated into deterministic archived notes; newest 4 seen + unseen stay inline.
        for (let i = 0; i < 5; i++) {
            const outMsg = pass2[i * 2]!;
            assert.ok((outMsg.text ?? "").includes(ARCHIVED_IMAGE_NOTE_PREFIX), `${wire}: old image ${i} archived`);
            assert.ok((outMsg.text ?? "").includes(`acp_read_original_image("${imgRefs[i]}")`), `${wire}: archived note names ref`);
        }
        for (let i = 5; i < 8; i++) {
            assert.equal(pass2[i * 2], msgs[i * 2], `${wire}: recent seen image ${i} stays live`);
        }
        assert.equal(pass2[pass2.length - 1], unseenMsg, `${wire}: unseen trailing image NEVER dehydrated`);
        const receiptOut = pass2.find((m) => m.id === receiptMsg.id)!;
        assert.equal(receiptOut, receiptMsg, `${wire}: acp_read_original_image receipt NEVER dehydrated`);

        // Byte-stability on next turn (add 1 more seen image => 5 live <= 8): watermark stays latched at wm1.
        push({ id: `asst_${wire}_9`, role: "assistant", contentType: "text", text: "seen unseen" });
        const pass3 = dehydrateOlderImagesCore(msgs, { session, sessionId: session.id, log, toolArmed: true, maxImages: 4 });
        assert.equal(session.metadata.imageDehydrateWatermarkRefSeq, wm1, `${wire}: watermark stays monotonic/latched within hysteresis band`);
        assert.equal(pass3[0]!.text, pass2[0]!.text, `${wire}: archived prefix note is byte-identical across turns`);

        // Lossless recovery via acp_read_original_image still returns exact original bytes.
        const restored = await executeReadOriginalImage({ ref: imgRefs[0]! }, session, log);
        assert.equal(restored.outcome, "success", `${wire}: lossless restore succeeds`);
        assert.equal(restored.image?.base64, SAMPLE_PNGS[0]!.b64, `${wire}: exact original bytes restored`);

        // Native compaction boundary resets the watermark cleanly.
        markNativeCompactionBoundary(session);
        assert.equal(reconcileNativeCompactionBoundary(session), true);
        assert.equal(session.metadata.imageDehydrateWatermarkRefSeq, undefined, `${wire}: rebase clears dehydration watermark`);
    }
});

test("Batch 4 T2: Responses item dehydration handles mixed messages, tool outputs, duplicate bytes, and passes invariant-judge with 0 violations", async () => {
    const logs: string[] = [];
    const log = (level: string, msg: string) => logs.push(`${level} ${msg}`);
    const session = createSession("b4-resp-items");

    const items: ResponseInputItem[] = [];
    // Turn 0..8: alternating mixed user [text, image], function_call + function_call_output with image.
    // Intentionally reuse SAMPLE_PNGS[0] at Turn 0 (old seen) AND Turn 8 (recent seen) AND Turn 9 (unseen)!
    for (let i = 0; i < 9; i++) {
        const png = i === 8 ? SAMPLE_PNGS[0]! : SAMPLE_PNGS[i]!;
        if (i % 2 === 0) {
            items.push({
                type: "message",
                role: "user",
                content: [
                    { type: "input_text", text: `Check turn ${i}` },
                    { type: "input_image", image_url: `data:image/png;base64,${png.b64}` },
                ],
            });
            items.push({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: `Reviewed turn ${i}` }],
            });
        } else {
            const cid = `call_img_${i}`;
            items.push({ type: "function_call", call_id: cid, name: "capture_view", arguments: "{}" });
            items.push({
                type: "function_call_output",
                call_id: cid,
                output: [
                    { type: "input_text", text: `Captured view ${i}` },
                    { type: "input_image", image_url: `data:image/png;base64,${png.b64}` },
                ],
            });
            items.push({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: `Saw capture ${i}` }],
            });
        }
    }
    // Unseen trailing message carrying the SAME bytes as Turn 0!
    items.push({
        type: "message",
        role: "user",
        content: [
            { type: "input_text", text: "Unseen trailing turn" },
            { type: "input_image", image_url: `data:image/png;base64,${SAMPLE_PNGS[0]!.b64}` },
        ],
    });

    const entryProjection = responsesToCoreWithToolImages({ model: "gpt-resp", input: items });
    let refN = 1;
    for (const m of entryProjection.msgs) {
        const ref = refStr(refN++);
        session.state.messageRefs.byRaw[m.id] = ref;
        session.state.messageRefs.byRef[ref] = m.id;
    }
    session.incomingImageIndex = refreshIncomingImageIndexFromCores(entryProjection.msgs, session.state, session.id, session.incomingImageIndex);

    const outItems = dehydrateOlderImagesResponsesItems(items, {
        session,
        sessionId: session.id,
        log,
        toolArmed: true,
        maxImages: 4,
        originalMessages: entryProjection.msgs,
    }) as ResponseInputItem[];

    const serialized = JSON.stringify(outItems);
    const archivedNotes = serialized.match(/\[bili\]\[archived-image\]/g) ?? [];
    assert.equal(archivedNotes.length, 5, "oldest 5 seen images archived off wire");

    // Count remaining inline data URLs: 4 recent seen + 1 unseen trailing = 5.
    const liveDataUrls = serialized.match(/data:image\/png;base64,/g) ?? [];
    assert.equal(liveDataUrls.length, 5, "4 newest seen (incl. duplicate at turn 8) + 1 unseen trailing stay live");

    // Invariant judge MUST pass with 0 violations on inbound vs dehydrated outbound!
    const exitProjection = responsesToCoreWithToolImages({ model: "gpt-resp", input: outItems });
    const verdict = judgeInboundOutbound(entryProjection.msgs, exitProjection.msgs);
    assert.equal(verdict.ok, true, `invariant-judge must pass cleanly, got: ${JSON.stringify(verdict.violations)}`);
    assert.equal(verdict.violations.length, 0);

    // Negative test: tampered text alongside [bili][archived-image] MUST still be caught as mid-history-rewrite!
    const tamperedExit: CoreMessage[] = exitProjection.msgs.map((m, idx) =>
        idx === 0 ? { ...m, text: `TAMPERED TEXT\n${ARCHIVED_IMAGE_NOTE_PREFIX}fake` } : m,
    );
    const tamperedVerdict = judgeInboundOutbound(entryProjection.msgs, tamperedExit);
    assert.equal(tamperedVerdict.ok, false, "tampered text with archived-image prefix must still fail judge");
    assert.ok(tamperedVerdict.violations.some((v) => v.kind === "mid-history-rewrite"));
});

test("Batch 4 T3: emergency preflight dehydration collapses image-dominated payload with 0 LLM preflight calls", async () => {
    clearRescaleEncodeCache();
    _resetSessionsForTest();
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevRet = process.env.BILI_IMAGE_RETENTION_MAX_IMAGES;
    const prevBill = process.env.BILI_IMAGE_BILLING;
    const prevRescale = process.env.BILI_IMAGE_RESCALE;
    const root = mkdtempSync(path.join(tmpdir(), "b4-emg-dehydrate-"));
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            upstreamBodies.push(raw);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`event: response.completed\ndata: ${JSON.stringify({ response: { id: "resp_ok", status: "completed", output: [], usage: { input_tokens: 4000, output_tokens: 10, total_tokens: 4010 } } })}\n\n`);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upAddr = upstream.address() as { port: number };
    const cfgPath = path.join(root, "bili.json");
    writeFileSync(cfgPath, JSON.stringify({}), "utf8");
    process.env.BILI_CONFIG_FILE = cfgPath;
    // Set normal rolling retention high (30) so normal pass won't trigger on 10 images,
    // forcing emergency preflight dehydration to fire when imageTokens > 35% of window!
    process.env.BILI_IMAGE_RETENTION_MAX_IMAGES = "30";
    process.env.BILI_IMAGE_BILLING = "bytes";
    process.env.BILI_IMAGE_RESCALE = "0";

    const store = new SessionStore({ enabled: false });
    _setStoreForTest(store);
    setRegistryForTest({});

    const opts = {
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upAddr.port}`,
        routes: { [`http://127.0.0.1:${upAddr.port}`]: { models: { "gpt-img": { context: 60_000 } } } },
        modelContextLimit: 60_000,
        kernelConfig: defaultConfig(60_000),
        compress: { injectTool: false, injectNudge: true },
        promptCache: { routing: "disabled" },
        sessionHeader: "x-session-id",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pAddr = proxy.address() as { port: number };

    try {
        // 10 seen 1024x1024 PNGs under bytes billing -> each ~100K+ tokens (>1M total >> 60K window!).
        const input: ResponseInputItem[] = [];
        for (let i = 0; i < 10; i++) {
            input.push({
                type: "message",
                role: "user",
                content: [
                    { type: "input_text", text: `Turn ${i}` },
                    { type: "input_image", image_url: `data:image/png;base64,${LARGE_PNG.b64}` },
                ],
            });
            input.push({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: `Reply ${i}` }],
            });
        }
        input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "Final question" }] });

        const resp = await fetch(`http://127.0.0.1:${pAddr.port}/bili/http://127.0.0.1:${upAddr.port}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-session-id": "b4-emg-sess" },
            body: JSON.stringify({ model: "gpt-img", stream: true, input }),
        });
        assert.equal(resp.status, 200);
        await resp.text();
        // Emergency dehydration must have reduced images before LLM preflight:
        // check no store:false preflight summary calls were spent (or at most the main forward ran!).
        const summaryCalls = upstreamBodies.filter((b) => {
            try { return (JSON.parse(b) as { store?: unknown }).store === false; } catch { return false; }
        });
        assert.equal(summaryCalls.length, 0, "emergency dehydration should avoid unnecessary LLM preflight calls");
        assert.equal(upstreamBodies.length, 1, "main forward succeeded");
        const sent = upstreamBodies[0]!;
        const liveImgs = sent.match(/data:image\/png;base64,/g) ?? [];
        const archived = sent.match(/\[bili\]\[archived-image\]/g) ?? [];
        assert.ok(archived.length >= 6, `expected >=6 archived seen images, got ${archived.length}`);
        assert.ok(liveImgs.length <= 4, `expected <=4 remaining seen images, got ${liveImgs.length}`);
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevRet === undefined) delete process.env.BILI_IMAGE_RETENTION_MAX_IMAGES; else process.env.BILI_IMAGE_RETENTION_MAX_IMAGES = prevRet;
        if (prevBill === undefined) delete process.env.BILI_IMAGE_BILLING; else process.env.BILI_IMAGE_BILLING = prevBill;
        if (prevRescale === undefined) delete process.env.BILI_IMAGE_RESCALE; else process.env.BILI_IMAGE_RESCALE = prevRescale;
        rmrf(root);
    }
});

test("Batch 4 T4: preflight prioritizes image-heavy ranges and avoids #4288 zero-fold early stop when images dominate", async () => {
    const session = createSession("b4-preflight-img-rank");
    const logs: string[] = [];
    const log = (level: string, msg: string) => logs.push(`${level} ${msg}`);

    // Build a conversation where:
    // - Range A (msgs 0..3): small text (~800 tok) + 2 huge images (estimated ~30k media mass)
    // - Range B (msgs 4..7): larger text (~3,000 tok), 0 images
    // - Recent tail (msgs 8..9): protected
    const msgs: BiliMessage[] = [];
    for (let i = 0; i < 4; i++) {
        msgs.push(
            i % 2 === 0
                ? {
                    id: `h_${String(i).padStart(16, "a")}`,
                    role: "user",
                    contentType: "text",
                    text: `Image turn ${i} ` + "a".repeat(600),
                    rawOpenaiContentParts: [
                        { type: "text", text: `Image turn ${i} ` + "a".repeat(600) },
                        { type: "image_url", image_url: { url: `data:image/png;base64,${LARGE_PNG.b64}` } },
                    ],
                }
                : {
                    id: `h_${String(i).padStart(16, "b")}`,
                    role: "assistant",
                    contentType: "text",
                    text: `Noted image ${i} ` + "b".repeat(600),
                },
        );
    }
    for (let i = 4; i < 8; i++) {
        msgs.push({
            id: `h_${String(i).padStart(16, "c")}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `Text turn ${i} ` + "text_payload_".repeat(250),
        });
    }
    msgs.push({ id: `h_${"8".repeat(16)}`, role: "user", contentType: "text", text: "recent user prompt" });
    msgs.push({ id: `h_${"9".repeat(16)}`, role: "assistant", contentType: "text", text: "recent assistant reply" });

    const core = createCore();
    const cfg = {
        ...defaultConfig(20_000),
        preserveRecentMessages: 2,
        preserveRecentTokens: 200,
        minCompressRange: 200,
    };

    const summaryServer = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content: "IMAGE-HEAVY-SUMMARY: archived the screenshot inspection turns with dimensions and context preserved." } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
    });
    summaryServer.listen(0, "127.0.0.1");
    await once(summaryServer, "listening");
    const sAddr = summaryServer.address() as { port: number };

    try {
        const imageIds = new Set([msgs[0]!.id, msgs[2]!.id]);
        const res = await preflightCompress({
            core,
            session,
            config: cfg,
            compressionTarget: 20_000,
            prompts: defaultPrompts,
            protocol: "openai",
            url: `http://127.0.0.1:${sAddr.port}/v1/chat/completions`,
            headers: { "content-type": "application/json" },
            model: "gpt-4o",
            log,
            imageReserve: 18_000, // >= 50% of 20_000 window!
            measureImageReserve: (view) => {
                let remaining = 0;
                for (const m of view) if (imageIds.has(m.id)) remaining += 9_000;
                return remaining;
            },
            wireOverhead: 0,
            entryTextEstimate: 4_000,
            unknownBaseline: false,
        }, msgs);

        assert.ok(res.compressedRanges >= 1, `expected >=1 fold when images dominate, got ${res.compressedRanges}`);
        // Confirm the first committed block covered the image-bearing messages!
        const firstBlock = session.state.blocks[0];
        assert.ok(firstBlock, "at least one block created");
        assert.ok(
            firstBlock.effectiveMessageIds.includes(msgs[0]!.id) || firstBlock.effectiveMessageIds.includes(msgs[2]!.id),
            `expected image-heavy range to be prioritized first; got ${firstBlock.effectiveMessageIds.join(",")}`,
        );
    } finally {
        summaryServer.close();
    }
});

// Shared harness for Batch 4 T5/T6/T7 (codexCompact takeover with active blocks >=90%).
function conversation(count: number) {
    const input: { type: string; role: string; content: string }[] = [];
    for (let i = 0; i < count; i++) {
        input.push({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Message ${i} of the working session. ` + `WORK_${i}_content_`.repeat(290),
        });
    }
    return input;
}

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function withCodexTakeoverHarness(
    opts: { mode: string; failSummaries?: boolean },
    fn: (h: { url: string; compactUrl: string; bodies: string[]; isSummary: (raw: string) => boolean }) => Promise<void>,
): Promise<void> {
    const bodies: string[] = [];
    const isSummary = (raw: string): boolean => {
        try { return (JSON.parse(raw) as { store?: unknown }).store === false; } catch { return false; }
    };
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            bodies.push(raw);
            if (isSummary(raw)) {
                if (opts.failSummaries) {
                    res.writeHead(500, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "summary upstream failed" } }));
                    return;
                }
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(sse("response.completed", {
                    response: {
                        id: "resp_sum",
                        status: "completed",
                        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "CATCHUP-TAKEOVER-SUMMARY: folded all unsummarized turns cleanly into reversible SQLite blocks." }] }],
                        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                    },
                }));
                return;
            }
            if ((req.url ?? "").includes("/responses/compact")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "UPSTREAM-NATIVE-COMPACT-FALLBACK" }] }] }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (bodies.length === 1) {
                const args = JSON.stringify({
                    content: [{ startId: "m00001", endId: "m00002", topic: "setup", summary: "MAIN-SETUP-SUMMARY-LONG-ENOUGH-TO-SATISFY-KERNEL-MINIMUM-SUMMARY-LENGTH-REQUIREMENT" }],
                });
                res.write(sse("response.output_item.added", { item: { type: "function_call", id: "fc_c1", call_id: "c1", name: "compress" }, output_index: 0 }));
                res.write(sse("response.function_call_arguments.delta", { item_id: "fc_c1", delta: args }));
                res.write(sse("response.output_item.done", { item: { type: "function_call", id: "fc_c1", call_id: "c1", name: "compress", arguments: args }, output_index: 0 }));
            }
            res.write(sse("response.completed", {
                response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: 15000, output_tokens: 5, total_tokens: 15005 } },
            }));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upAddr = upstream.address() as { port: number };

    const prevMode = process.env.BILI_CODEX_COMPACT;
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CODEX_COMPACT = opts.mode;
    process.env.BILI_CONFIG_FILE = "/nonexistent/b4-takeover-cfg.json";
    _resetSessionsForTest();
    const dir = mkdtempSync(path.join(tmpdir(), "b4-takeover-"));
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upAddr.port}`]: { models: { "gpt-resp": { context: 15_000 } } } },
        modelContextLimit: 15_000,
        kernelConfig: defaultConfig(15_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const pAddr = proxy.address() as { port: number };
    const base = `http://127.0.0.1:${pAddr.port}/bili/http://127.0.0.1:${upAddr.port}/v1`;

    try {
        await fn({
            url: `${base}/responses`,
            compactUrl: `${base}/responses/compact`,
            bodies,
            isSummary,
        });
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        if (prevMode === undefined) delete process.env.BILI_CODEX_COMPACT; else process.env.BILI_CODEX_COMPACT = prevMode;
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
}

for (const form of ["trigger", "endpoint", "prompt"] as const) {
    test(`Batch 4 T5: codexCompact="takeover" intercepts ${form} form WITH active blocks at >=90% via catch-up preflight and forges locally`, async () => {
        await withCodexTakeoverHarness({ mode: "takeover" }, async (h) => {
            const sid = `takeover-active-${form}`;
            // Turn 1: creates active block b1 AND stamps usage=15000 (>=90% of 15000).
            const r1 = await fetch(h.url, {
                method: "POST",
                headers: { "content-type": "application/json", "user-agent": CODEX_UA },
                body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: sid, instructions: "Test agent.", input: conversation(7) }),
            });
            assert.equal(r1.status, 200);
            await r1.text();
            const afterSetup = h.bodies.length;
            const sess = listSessions().find((s) => s.meta.label === sid)!;
            assert.ok(sess.state.blocks.some((b) => b.active), "has active block");
            assert.ok(sess.stats.lastInputTokens >= 13500, "usage >= 90%");

            const bigInput = conversation(14);
            let r2: Response;
            if (form === "trigger") {
                r2 = await fetch(h.url, {
                    method: "POST",
                    headers: { "content-type": "application/json", "user-agent": CODEX_UA },
                    body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: sid, instructions: "Test agent.", input: [...bigInput, { type: "compaction_trigger" }] }),
                });
            } else if (form === "endpoint") {
                r2 = await fetch(h.compactUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json", "user-agent": CODEX_UA },
                    body: JSON.stringify({ model: "gpt-resp", stream: false, session_id: sid, instructions: "Test agent.", input: bigInput }),
                });
            } else {
                r2 = await fetch(h.url, {
                    method: "POST",
                    headers: { "content-type": "application/json", "user-agent": CODEX_UA },
                    body: JSON.stringify({
                        model: "gpt-resp",
                        stream: true,
                        session_id: sid,
                        instructions: "Test agent.",
                        input: [...bigInput, { type: "message", role: "user", content: [{ type: "input_text", text: `${CODEX_COMPACT_PROMPT_ANCHOR} Create a handoff summary.` }] }],
                    }),
                });
            }
            assert.equal(r2.status, 200);
            const text = await r2.text();
            const postBodies = h.bodies.slice(afterSetup);
            assert.ok(postBodies.length >= 1, `${form}: catch-up preflight ran`);
            assert.ok(postBodies.every(h.isSummary), `${form}: native compaction request NEVER leaked upstream`);
            assert.ok(text.includes("CATCHUP-TAKEOVER-SUMMARY"), `${form}: forged reply includes newly folded catch-up summary`);
            assert.ok(sess.state.blocks.filter((b) => b.active).length >= 2, `${form}: new reversible block committed alongside prior block`);
        });
    });
}

test("Batch 4 T6: codexCompact='takeover' falls back cleanly to upstream native compaction when catch-up preflight fails (no stale forge, no 502)", async () => {
    await withCodexTakeoverHarness({ mode: "takeover", failSummaries: true }, async (h) => {
        const sid = "takeover-fallback-endpoint";
        const r1 = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: sid, instructions: "Test agent.", input: conversation(7) }),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        const rawCompact = JSON.stringify({ model: "gpt-resp", stream: false, session_id: sid, instructions: "Test agent.", input: conversation(14) });
        const r2 = await fetch(h.compactUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: rawCompact,
        });
        assert.equal(r2.status, 200, "must fall back to upstream 200, NOT fail-fast 502");
        const text = await r2.text();
        assert.ok(text.includes("UPSTREAM-NATIVE-COMPACT-FALLBACK"), "upstream native compaction answered fallback");
        assert.ok(!text.includes("fc_bili_"), "must NOT forge stale summary when catch-up failed");
    });
});

test("Batch 4 T8: imageRescaleMaxDim & imageRetentionMaxImages config precedence, unknown-key allowance, and web API validation", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "b4-knobs-"));
    const cfgFile = path.join(dir, "billion-context.json");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevDim = process.env.BILI_IMAGE_RESCALE_MAX_DIM;
    const prevRet = process.env.BILI_IMAGE_RETENTION_MAX_IMAGES;
    delete process.env.BILI_IMAGE_RESCALE_MAX_DIM;
    delete process.env.BILI_IMAGE_RETENTION_MAX_IMAGES;
    process.env.BILI_CONFIG_FILE = cfgFile;

    try {
        writeFileSync(cfgFile, JSON.stringify({}), "utf8");
        assert.equal(imageRescaleMaxDim(), 1600);
        assert.equal(imageRetentionMaxImages(), 16);

        writeFileSync(cfgFile, JSON.stringify({ imageRescaleMaxDim: 1024, imageRetentionMaxImages: 8 }), "utf8");
        assert.equal(imageRescaleMaxDim(), 1024);
        assert.equal(imageRetentionMaxImages(), 8);

        process.env.BILI_IMAGE_RESCALE_MAX_DIM = "768";
        process.env.BILI_IMAGE_RETENTION_MAX_IMAGES = "0";
        assert.equal(imageRescaleMaxDim(), 768, "env wins over file for imageRescaleMaxDim");
        assert.equal(imageRetentionMaxImages(), 0, "env=0 disables rolling dehydration");
        delete process.env.BILI_IMAGE_RESCALE_MAX_DIM;
        delete process.env.BILI_IMAGE_RETENTION_MAX_IMAGES;

        const warns: string[] = [];
        setLogCapture((lvl, msg) => { if (lvl === "warn") warns.push(msg); });
        try {
            warnUnknownTopLevelKeys({ imageRescaleMaxDim: 1024, imageRetentionMaxImages: 8, codexCompact: "takeover" });
            assert.equal(warns.filter((w) => w.includes("unknown top-level")).length, 0, "new top-level keys produce zero unknown-key warnings");
        } finally {
            setLogCapture(null);
        }

        // Web API PUT validation (valid + invalid bounds).
        const invokePut = async (payload: unknown): Promise<{ status: number; body: string }> => {
            const { EventEmitter } = await import("node:events");
            const req = new EventEmitter() as unknown as http.IncomingMessage;
            let status = 0;
            let body = "";
            const res = {
                writeHead(code: number) { status = code; return this; },
                end(chunk?: string) { if (chunk) body += chunk; return this; },
            } as unknown as http.ServerResponse;
            const p = handleConfigPut(req, res);
            req.emit("data", Buffer.from(JSON.stringify(payload), "utf8"));
            req.emit("end");
            await p;
            return { status, body };
        };

        const badDim = await invokePut({ imageRescaleMaxDim: 64 });
        assert.equal(badDim.status, 400);
        const badRet = await invokePut({ imageRetentionMaxImages: 5000 });
        assert.equal(badRet.status, 400);
        const badMode = await invokePut({ codexCompact: "bogus" });
        assert.equal(badMode.status, 400);

        const good = await invokePut({ imageRescaleMaxDim: 1024, imageRetentionMaxImages: 8, codexCompact: "takeover" });
        assert.equal(good.status, 200, good.body);
        assert.equal(imageRescaleMaxDim(), 1024);
        assert.equal(imageRetentionMaxImages(), 8);
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevDim === undefined) delete process.env.BILI_IMAGE_RESCALE_MAX_DIM; else process.env.BILI_IMAGE_RESCALE_MAX_DIM = prevDim;
        if (prevRet === undefined) delete process.env.BILI_IMAGE_RETENTION_MAX_IMAGES; else process.env.BILI_IMAGE_RETENTION_MAX_IMAGES = prevRet;
        rmrf(dir);
    }
});
