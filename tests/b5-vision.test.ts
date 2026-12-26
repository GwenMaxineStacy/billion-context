import assert from "node:assert/strict";
import test from "node:test";
import { coreToGoogle, googleToCore } from "acp-kernel/wire";
import { Jimp } from "jimp";
import type { ProxyOptions } from "../src/config.js";
import { applyImageRescalePass, executeReadOriginalImage } from "../src/image-rescale.js";
import { refreshIncomingImageIndexFromCores } from "../src/image-restore.js";
import { dehydrateOlderImagesCore } from "../src/image-dehydrate.js";
import {
    countImagesInParsedBody, countImagesInRawBody, countVisualImagesInRawBody,
    imageTokensInParsedBody, imageTokensInRawBody,
} from "../src/image-tokens.js";
import { imagePriorTokensFor, imageReserveFor } from "../src/server/prepare-helpers.js";
import { createSession } from "../src/session.js";

delete process.env.BILI_IMAGE_RESCALE;
delete process.env.BILI_IMAGE_TOKEN_CAP;
delete process.env.BILI_IMAGE_BILLING;

const png = await new Jimp({ width: 256, height: 256, color: 0x3070a0ff }).getBuffer("image/png", { deflateLevel: 0 });
const inlineData = { mimeType: "image/png", data: png.toString("base64") };

function context(sessionId: string) {
    return { sessionId, session: createSession(sessionId), maxDim: 128, toolArmed: true, log: () => {} };
}

test("Google archival preserves signed image parts after the watermark passes them", () => {
    const ctx = context("vision-signed-archive");
    const signed = [{ thoughtSignature: "sig", inlineData }, { thoughtSignature: "", inlineData }];
    const { msgs } = googleToCore({ contents: [
        { role: "model", parts: signed },
        { role: "user", parts: Array.from({ length: 6 }, () => ({ inlineData })) },
        { role: "model", parts: [{ text: "OK" }] },
    ] });
    msgs.forEach((msg, i) => { ctx.session.state.messageRefs.byRaw[msg.id] = "m" + String(i + 1).padStart(5, "0"); });
    ctx.session.incomingImageIndex = refreshIncomingImageIndexFromCores(msgs, ctx.session.state, ctx.sessionId, undefined);
    const result = dehydrateOlderImagesCore(msgs, { ...ctx, maxImages: 1 });
    assert.ok(result[2] !== msgs[2], "unsigned old image should be archived");
    const wire = coreToGoogle(result);
    assert.ok(JSON.stringify(wire[0].parts) === JSON.stringify(signed), "signed bytes changed during archival");
    assert.equal(wire[1].parts.filter(p => p.text?.includes("[archived-image]")).length, 5);
    assert.equal(wire[1].parts.filter(p => p.inlineData).length, 1);
});

test("Google signed images survive a rebuild and replay byte-for-byte alongside unsigned media", async () => {
    const ctx = context("vision-signed");
    const signed = { thoughtSignature: "sig", inlineData, extra: { value: 7 } };
    const before = JSON.stringify(signed);
    const { msgs } = googleToCore({ contents: [{ role: "model", parts: [signed, { inlineData }] }] });
    const result = await applyImageRescalePass(msgs, ctx);
    assert.ok(result[0] === msgs[0]);
    const contents = coreToGoogle(result);
    assert.equal(contents.length, 1);
    assert.equal(contents[0].role, "model");
    assert.equal(contents[0].parts.length, 3);
    const [original, smaller, note] = contents[0].parts;
    assert.ok(JSON.stringify(original) === before);
    assert.ok(smaller.inlineData && smaller.inlineData.data !== inlineData.data);
    const kb = Math.round(Buffer.from(smaller.inlineData.data, "base64").length / 1024);
    assert.equal(note.text, `[bili][resized] 本图已降采样/downsampled: now 128×128 (${kb}KB), original 256×256 (256KB)。`);
    const replay = googleToCore({ contents: JSON.parse(JSON.stringify(contents)) });
    assert.ok(JSON.stringify(coreToGoogle(await applyImageRescalePass(replay.msgs, ctx))) === JSON.stringify(contents));
});

test("Google image cores emit one adjacent note, with an exact original only when armed and referenced", async () => {
    const ctx = context("vision-original");
    const { msgs } = googleToCore({ contents: [{ role: "user", parts: [{ text: "before" }, { inlineData }, { text: "after" }] }] });
    const before = JSON.stringify(msgs);
    assert.equal(msgs[1].imagePart, true);
    ctx.session.state.messageRefs.byRaw[msgs[1].id] = "m12345";
    ctx.session.incomingImageIndex = refreshIncomingImageIndexFromCores(msgs, ctx.session.state, ctx.sessionId, undefined);
    for (const toolArmed of [true, false]) {
        const contents = coreToGoogle(await applyImageRescalePass(msgs, { ...ctx, toolArmed }));
        assert.equal(contents.length, 1);
        const parts = contents[0].parts;
        assert.equal(parts.length, 4);
        assert.deepEqual(parts[0], { text: "before" });
        assert.deepEqual(parts[3], { text: "after" });
        const scaled = Buffer.from(parts[1].inlineData!.data, "base64");
        assert.equal((await Jimp.read(scaled)).width, 128);
        const head = `[bili][resized] 本图已降采样/downsampled: now 128×128 (${Math.round(scaled.length / 1024)}KB), original 256×256 (256KB)`;
        const tail = `. (≈${(png.length / scaled.length).toFixed(1)}×) Call acp_read_original_image("m12345") to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。`;
        assert.deepEqual(parts[2], { text: head + (toolArmed ? tail : "。") });
    }
    const restored = await executeReadOriginalImage({ ref: "m12345" }, ctx.session, ctx.log);
    assert.ok(restored.image?.base64 === inlineData.data);
    assert.ok(JSON.stringify(msgs) === before);
});

test("Google small, signed-only and original-tool images get no annotation or rewrite", async () => {
    const ctx = context("vision-exempt");
    const tiny = await new Jimp({ width: 1, height: 1 }).getBuffer("image/png");
    const contents = [{ role: "user", parts: [
        { inlineData: { ...inlineData, data: tiny.toString("base64") } },
        { inlineData, thoughtSignature: "" }, { inlineData, thoughtSignature: "sig" }, { inlineData },
    ] }];
    const { msgs } = googleToCore({ contents });
    msgs[3].toolName = "acp_read_original_image";
    const out = await applyImageRescalePass(msgs, ctx);
    assert.ok(JSON.stringify(coreToGoogle(out)) === JSON.stringify(contents));
});

const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "C".repeat(8192) } };
const redacted = { type: "redacted_thinking", data: "D".repeat(8000) };
const nested = { type: "tool_result", content: [image] };
const anthropic = (...content: unknown[]) => ({ messages: [{ role: "user", content }] });
const opts = { imageBilling: "bytes", routes: {} } as ProxyOptions;
const host = "https://vision.invalid";

test("visual EMA replaces just the image share across parsed, string and buffer bodies", () => {
    const { session } = context("vision-ema");
    const entry = { ts: Date.now(), cost: 1000, seen: 1, fp: "bytes:0" };
    session.metadata.learnedImageCosts = { "vision.invalid": entry };
    const mixed = anthropic(nested, redacted);
    for (const body of [mixed, JSON.stringify(mixed), Buffer.from(JSON.stringify(mixed))]) {
        assert.equal(imagePriorTokensFor("anthropic", body, opts, host), 4048);
        assert.equal(imageReserveFor(session, "anthropic", body, opts, host), 3000);
    }
    assert.equal(imageReserveFor(session, "anthropic", anthropic(image, nested), opts, host), 2000);
    assert.equal(imageReserveFor(session, "anthropic", anthropic(redacted), opts, host), 2000);
    entry.ts = 0;
    assert.equal(imageReserveFor(session, "anthropic", mixed, opts, host), 4048);
});

test("opaque files, custom user content and non-image Google media retain their capped prior", () => {
    const { session } = context("vision-other");
    session.metadata.learnedImageCosts = { "vision.invalid": { ts: Date.now(), cost: 1000, seen: 1, fp: "bytes:500" } };
    const capped = { ...opts, imageTokenCap: 500 };
    const url = "data:image/png;base64,AAAA";
    const opaque = { type: "custom", value: "abc" };
    const openai = anthropic({ type: "image_url", image_url: url }, { type: "file", file_id: "f" });
    const responses = { input: [{ role: "user", type: "message", content: [{ type: "input_image", image_url: url }, opaque] }] };
    const google = { contents: [{ parts: [{ functionResponse: { parts: [
        { inlineData: { data: "AAAA", mimeType: "image/png" } },
        { fileData: { fileUri: "gs://audio", mimeType: "audio/wav" } },
    ] } }] }] };
    assert.equal(imageReserveFor(session, "openai", openai, capped, host), 15 + 500);
    assert.equal(imageReserveFor(session, "responses", responses, capped, host), 15 + Math.ceil(JSON.stringify(opaque).length / 4));
    assert.equal(imageReserveFor(session, "google", google, capped, host), 15 + 500);
});

test("Google raw probe sees standalone unknown parts, mixed media and text-only negatives", () => {
    const unknown = { weird: { x: "abc" } };
    const text = { text: "hello" };
    for (const parts of [[unknown], [text, unknown, { inlineData: { data: "AAAA" } }], [text]]) {
        const body = { contents: [{ role: "user", parts }] };
        const raw = JSON.stringify(body, null, 2);
        for (const data of [raw, Buffer.from(raw), raw.replace('"parts"', '"p\\u0061rts"')]) {
            assert.equal(countImagesInRawBody("google", data), countImagesInParsedBody("google", body));
            assert.equal(imageTokensInRawBody("google", data), imageTokensInParsedBody("google", body));
            assert.equal(countVisualImagesInRawBody("google", data), parts.length === 3 ? 1 : 0);
        }
    }
});
