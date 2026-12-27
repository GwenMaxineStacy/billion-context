import assert from "node:assert/strict";
import test from "node:test";
import { Jimp } from "jimp";
import { createCore, createInitialState, defaultConfig, countMessageTokens, type CoreMessage } from "acp-kernel";
import { coreToResponses, responsesToCore, type BiliMessage } from "acp-kernel/wire";
import { hasUnrecoverableMediaPayload } from "../kernel/src/protected.ts";
import { applyImageRescaleItems, applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { bodyMightCarryImages } from "../src/image-restore.ts";
import { getSession } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";

async function makeOpaqueNoisePng(w: number, h: number, grain = false): Promise<string> {
    const img = new Jimp({ width: w, height: h, color: 0x336699ff });
    const data = img.bitmap.data;
    // Smooth gradients can now be re-encoded losslessly by the native path.
    // Small deterministic grain keeps the lossy branch under test as well.
    let seed = 1;
    const mask = grain ? 3 : 0;
    // Deterministic smooth gradient + texture mimicking a 3D Blender/game render (large PNG, small JPEG)
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 4;
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            data[idx] = (x * 3 + y + ((seed >>> 24) & mask)) & 255;
            data[idx + 1] = ((x ^ y) + (y >> 1) + ((seed >>> 16) & mask)) & 255;
            data[idx + 2] = (128 + Math.round(80 * Math.sin((x + y) / 25)) + ((seed >>> 8) & mask)) & 255;
            data[idx + 3] = 255; // 100% opaque
        }
    }
    const buf = await img.getBuffer("image/png");
    return buf.toString("base64");
}

async function makeTransparentPng(w: number, h: number): Promise<string> {
    const img = new Jimp({ width: w, height: h, color: 0x33669900 });
    const data = img.bitmap.data;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 4;
            data[idx] = (x * 5) & 255;
            data[idx + 1] = (y * 3) & 255;
            data[idx + 2] = ((x + y) * 2) & 255;
            data[idx + 3] = (x < w / 2) ? 128 : 255; // semi-transparent half
        }
    }
    const buf = await img.getBuffer("image/png");
    return buf.toString("base64");
}

test("P2.1: Codex mid-history developer items with id/status/phase/internal_chat_message_metadata_passthrough are foldable (0 false BLOCKED)", () => {
    // Exact real shape captured from live game-dev session 01a26791 (765/765 previously BLOCKED!)
    const realCodexDevItem = {
        type: "message",
        role: "developer",
        id: "msg_01a2a209_dev_1",
        status: "completed",
        phase: "commentary",
        internal_chat_message_metadata_passthrough: {
            turn_id: "01a2a209-a8c5-7b40-8555-0bcfe7c2bf85",
            create_time: 1798015741.445,
            content_item_kinds: ["exec.command_sessions"],
            content_item_metadata: [{ provenance: { type: "harness", hook: false } }],
        },
        content: [{ type: "input_text", text: "<command_sessions>none</command_sessions>" }],
    };
    const devCore: CoreMessage = {
        id: "h_dev_1",
        role: "system",
        contentType: "text",
        text: "<command_sessions>none</command_sessions>",
        rawResponsesItem: realCodexDevItem,
    } as unknown as CoreMessage;
    assert.equal(hasUnrecoverableMediaPayload(devCore), false, "Codex plain-text developer item must NOT be marked unrecoverable media");

    // Genuine control-plane item with unknown structural keys MUST stay protected (#4166)
    const controlPlaneItem = {
        type: "message",
        role: "developer",
        output_config: { format: "json" },
        content: [{ type: "input_text", text: "control" }],
    };
    const cpCore: CoreMessage = {
        id: "h_cp_1",
        role: "system",
        contentType: "text",
        text: "control",
        rawResponsesItem: controlPlaneItem,
    } as unknown as CoreMessage;
    assert.equal(hasUnrecoverableMediaPayload(cpCore), true, "developer item with unknown control-plane keys must stay protected");
});

test("P2.2: Responses multi-image split stores 1x media (no O(K^2)) and coreToResponses single-core does not resurrect folded siblings", () => {
    const K = 6;
    const b64s = Array.from({ length: K }, (_, i) => Buffer.from(`img-hdr-${i}-`).toString("base64") + String.fromCharCode(65 + i).repeat(100_000));
    const uniqueBytes = b64s.reduce((s, b) => s + b.length, 0);
    const body = {
        model: "gpt-5.2",
        input: [
            {
                type: "message" as const,
                role: "user" as const,
                id: "msg_user_multi",
                content: [
                    { type: "input_text" as const, text: "compare these 6 renders" },
                    ...b64s.map((b) => ({ type: "input_image" as const, image_url: `data:image/png;base64,${b}` })),
                ],
            },
        ],
    };
    const coreMsgs = responsesToCore(body as never).msgs;
    const imgCores = coreMsgs.filter((m) => (m as BiliMessage).imagePart === true);
    assert.equal(imgCores.length, K);

    const serializedBytes = Buffer.byteLength(JSON.stringify(coreMsgs), "utf8");
    // Before fix: K*(K+2) = 48x duplication (~4.8 MB for 600 KB unique images!)
    // After fix: <= 1.35x unique image bytes!
    assert.ok(serializedBytes <= uniqueBytes * 1.35, `expected ~1x serialized media (<= ${Math.round(uniqueBytes * 1.35)}B), got ${serializedBytes}B (${(serializedBytes / uniqueBytes).toFixed(1)}x)`);

    for (const ic of imgCores) {
        const bm = ic as unknown as Record<string, unknown>;
        assert.equal(bm.rawResponsesItem, undefined, "split image core must not duplicate parent rawResponsesItem");
        assert.equal(bm.imageBase64, undefined, "split image core must not duplicate imageBase64");
        assert.ok(bm.rawResponseImagePart, "split image core must keep its own single rawResponseImagePart");
    }

    // Single surviving image core (e.g. siblings folded) must emit ONLY 1 image on wire!
    const singleOut = coreToResponses([imgCores[2]]) as Array<{ content?: unknown[] }>;
    assert.equal(singleOut.length, 1);
    assert.ok(Array.isArray(singleOut[0].content));
    assert.equal(singleOut[0].content.length, 1, "single image core must emit only its own image, never resurrecting folded siblings");
});

test("a smooth screenshot keeps a lossless result pixel-exact when the encoder selects PNG", async () => {
    clearRescaleEncodeCache();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = getSession("smooth-native-or-js");
    const source = Buffer.from(await makeOpaqueNoisePng(1600, 900), "base64");
    const url = "data:image/png;base64," + source.toString("base64");
    const items = [{ type: "custom_tool_call_output", call_id: "smooth",
        output: [{ type: "input_image", image_url: url }] }];
    const result = await applyImageRescaleItems(items, {
        session, sessionId: session.id, maxDim: 1600, toolArmed: false, log: () => {},
    }) as typeof items;
    const [mime, payload] = result[0].output[0].image_url.split(",");
    const out = Buffer.from(payload, "base64");
    assert.ok(out.length < source.length * 0.5);
    const decoded = await Jimp.read(out);
    assert.deepEqual([decoded.width, decoded.height], [1600, 900]);
    if (mime === "data:image/png;base64") {
        assert.equal(out.readUInt32BE(), 0x89504e47);
        assert.ok(decoded.bitmap.data.equals((await Jimp.read(source)).bitmap.data));
    } else {
        assert.equal(mime, "data:image/jpeg;base64");
        assert.equal(out.readUInt16BE(), 0xffd8);
    }
});

test("P2.3: image-heavy turns fold cleanly (effectiveMessageChars/Tokens) without double-counting images in countMessageTokens", async () => {
    const pngB64 = await makeOpaqueNoisePng(1200, 676);
    const body = {
        model: "gpt-5.2",
        input: [
            ...Array.from({ length: 4 }, (_, i) => ([
                {
                    type: "message" as const,
                    role: "user" as const,
                    content: [
                        { type: "input_text" as const, text: `shot ${i}` },
                        { type: "input_image" as const, image_url: `data:image/png;base64,${pngB64}` },
                    ],
                },
                {
                    type: "message" as const,
                    role: "assistant" as const,
                    content: [{ type: "output_text" as const, text: `noted shot ${i}` }],
                },
            ])).flat(),
            // Recent protected tail so earlier 4 screenshot turns are eligible to fold
            ...Array.from({ length: 12 }, (_, i) => ({
                type: "message" as const,
                role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
                content: [{ type: (i % 2 === 0 ? "input_text" : "output_text") as "input_text" | "output_text", text: `recent turn ${i} ` + "detail ".repeat(40) }],
            })),
        ],
    };
    const coreMsgs = responsesToCore(body as never).msgs;
    const imgCore = coreMsgs.find((m) => (m as BiliMessage).imagePart === true)!;
    // Graft 1 invariant: countMessageTokens stays text+thinking ONLY (never double-counts images into k-hat calibration!)
    assert.ok(countMessageTokens(imgCore) < 20, `countMessageTokens must stay text-only (<20), got ${countMessageTokens(imgCore)}`);

    const core = createCore();
    const cfg = defaultConfig(100_000);
    cfg.preserveRecentMessages = 4;
    cfg.preserveRecentTokens = 200;
    const turn = core.processTurn({ messages: coreMsgs, state: createInitialState(), config: cfg, tokenCount: 80_000 });
    const firstRef = turn.state.messageRefs.byRaw[coreMsgs[0].id];
    const lastShotRef = turn.state.messageRefs.byRaw[coreMsgs[11].id];
    assert.ok(firstRef && lastShotRef && firstRef !== "BLOCKED" && lastShotRef !== "BLOCKED");
    // Recommended ranges must include the screenshot turns with real vision mass!
    const recTokens = (turn.nudge?.compressibleRanges ?? []).reduce((s, r) => s + r.tokens, 0);
    assert.ok(recTokens >= 4000, `recommended ranges must credit vision mass (>=4000 tok), got ${recTokens}`);

    const applied = core.applyCompression({
        state: turn.state,
        messages: coreMsgs,
        config: cfg,
        ranges: [{ startRef: firstRef, endRef: lastShotRef, summary: "Four 1200x676 Blender render screenshots reviewed; lighting and hull geometry confirmed across all camera angles." }],
    });
    assert.equal(applied.result.blocksCreated, 1, `screenshot-heavy range must clear minCompressRange and fold: errors=${JSON.stringify(applied.result.errors)} warnings=${JSON.stringify(applied.result.warnings)}`);
    const block = applied.state.blocks[0];
    assert.ok((block.compressedTokens ?? 0) >= 2000, `folded 4-screenshot block must credit real image mass (>=2000 tok), got ${block.compressedTokens}`);
});

test("P2.4: bodyMightCarryImages supports zero-copy Buffer scan (>256 MiB safe without .toString)", () => {
    const bufWithImg = Buffer.from('{"model":"gpt-5.2","input":[{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,abc"}]}]}', "utf8");
    const bufNoImg = Buffer.from('{"model":"gpt-5.2","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}]}', "utf8");
    // Fail loudly if Buffer.toString() is ever called (would throw ERR_STRING_TOO_LONG past 0x1fffffe8 bytes)
    const poisonToString = () => { throw new Error("Buffer.toString must NOT be called by bodyMightCarryImages"); };
    Object.defineProperty(bufWithImg, "toString", { value: poisonToString });
    Object.defineProperty(bufNoImg, "toString", { value: poisonToString });
    assert.equal(bodyMightCarryImages(bufWithImg, "responses"), true);
    assert.equal(bodyMightCarryImages(bufNoImg, "responses"), false);
});

test("P2.5: opaque <=1600px PNG screenshots transcode to JPEG with r.mime in both applyImageRescaleItems (custom_tool_call_output) and applyImageRescalePass (rawResponseImagePart)", async () => {
    clearRescaleEncodeCache();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sess = getSession("p25-rescale-test");
    const opaquePngB64 = await makeOpaqueNoisePng(1600, 900, true);
    const origBytes = Buffer.from(opaquePngB64, "base64").length;
    assert.ok(origBytes > 100 * 1024, `expected >100 KiB opaque PNG fixture, got ${origBytes}`);

    // 1. Steady Responses path: custom_tool_call_output (exact 01a26791 Blender render shape!)
    const items = [
        {
            type: "custom_tool_call_output",
            call_id: "call_blender_1",
            output: [
                { type: "input_text", text: "Render complete" },
                { type: "input_image", image_url: `data:image/png;base64,${opaquePngB64}` },
            ],
        },
    ];
    const rescaledItems = await applyImageRescaleItems(items, { session: sess, sessionId: sess.id, maxDim: 1600, toolArmed: false, log: () => {} }) as Array<{ output: Array<{ type: string; image_url?: string }> }>;
    const imgPart = rescaledItems[0].output.find((p) => p.type === "input_image")!;
    assert.ok(typeof imgPart.image_url === "string" && imgPart.image_url.startsWith("data:image/jpeg;base64,"), `expected opaque PNG transcoded to data:image/jpeg;base64,..., got ${imgPart.image_url?.slice(0, 40)}`);
    const newB64 = imgPart.image_url.slice("data:image/jpeg;base64,".length);
    assert.equal(Buffer.from(newB64, "base64").readUInt16BE(), 0xffd8);
    const newBytes = Buffer.from(newB64, "base64").length;
    console.log(`[P2.5-MEASURE] 1600x900 opaque PNG ${origBytes}B -> JPEG ${newBytes}B (${((1 - newBytes / origBytes) * 100).toFixed(1)}% shrink)`);
    assert.ok(newBytes < origBytes * 0.5, `expected >=50% shrink on opaque 1600x900 PNG, got ${newBytes}/${origBytes}`);

    // 2. Transparent PNG must NOT be transcoded to JPEG (alpha preserved!)
    const transPngB64 = await makeTransparentPng(800, 600);
    const transItems = [
        {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: `data:image/png;base64,${transPngB64}` }],
        },
    ];
    const rescaledTrans = await applyImageRescaleItems(transItems, { session: sess, sessionId: sess.id, maxDim: 1600, toolArmed: false, log: () => {} }) as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    assert.ok(rescaledTrans[0].content[0].image_url?.startsWith("data:image/png;base64,"), "transparent PNG must never lose alpha to JPEG");

    // 3. Streaming compress-loop path: applyImageRescalePass on split rawResponseImagePart core
    const splitCore: BiliMessage = {
        id: "split-img-1",
        role: "user",
        contentType: "text",
        text: "[image]",
        imagePart: true,
        rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${opaquePngB64}` },
    };
    const passOut = await applyImageRescalePass([splitCore], { session: sess, sessionId: sess.id, maxDim: 1600, toolArmed: false, log: () => {} });
    const updatedPart = (passOut[0] as BiliMessage).rawResponseImagePart as { image_url?: string } | undefined;
    assert.ok(updatedPart?.image_url?.startsWith("data:image/jpeg;base64,"), "applyImageRescalePass must rescale split rawResponseImagePart cores");
});
