import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createInitialState } from "acp-kernel";
import { loadNativeCore, nativeCoreStatus, _resetNativeLoaderForTest } from "../src/native/loader.ts";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i]!;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const typeBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
}

function makeSyntheticPng(width: number, height: number, seed: number): Buffer {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2; // RGB opaque
    const stride = width * 3 + 1;
    const raw = Buffer.alloc(stride * height);
    let x = (seed * 2654435761) >>> 0;
    for (let y = 0; y < height; y++) {
        const rowOff = y * stride;
        raw[rowOff] = 0;
        for (let col = 0; col < width; col++) {
            x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
            const o = rowOff + 1 + col * 3;
            raw[o] = ((col * 255) / width + (x & 31)) & 255;
            raw[o + 1] = ((y * 255) / height + ((x >>> 8) & 31)) & 255;
            raw[o + 2] = (((col + y) * 127) / (width + height) + ((x >>> 16) & 63)) & 255;
        }
    }
    const idat = deflateSync(raw, { level: 1 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", idat),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

test("Rust native addon loads cleanly and reports slimmed ABI v2", () => {
    const st = nativeCoreStatus();
    assert.equal(st.loaded, true, `expected native addon to load (err=${st.error})`);
    assert.ok(st.path && st.path.endsWith(".node"));
    const native = loadNativeCore()!;
    assert.equal(native.nativeAbiVersion(), 2);
});

test("Differential parity: Rust SHA-256 and word-chunked byteLcpLen match Node/JS contracts", () => {
    const native = loadNativeCore()!;
    const samples = [Buffer.alloc(0), Buffer.from("hello"), Buffer.from("中文数据".repeat(1000))];
    for (const buf of samples) {
        const expectedHex = createHash("sha256").update(buf).digest("hex");
        const expectedRaw = createHash("sha256").update(buf).digest();
        assert.equal(native.sha256Hex(buf), expectedHex);
        assert.equal(native.sha256Raw(buf).equals(expectedRaw), true);
    }
    assert.deepEqual(
        native.sha256BatchHexNative(samples),
        samples.map((b) => createHash("sha256").update(b).digest("hex")),
    );

    const a = Buffer.concat([Buffer.alloc(16384, 0x41), Buffer.from("XYZ")]);
    const b = Buffer.concat([Buffer.alloc(16384, 0x41), Buffer.from("X!Z")]);
    assert.equal(native.byteLcpLen(a, b), 16385);
    assert.equal(native.byteLcpLen(Buffer.alloc(0), a), 0);
    assert.equal(native.byteLcpLen(a, a), a.length);
});

test("Rust SIMD microtask-batched image rescale matches contract and degrades transparently to pure-TS jimp when disabled", async () => {
    const png1 = makeSyntheticPng(1920, 1080, 7);
    const png2 = makeSyntheticPng(1920, 1080, 19);
    const msgs = [
        {
            id: "img_parity_1",
            role: "user" as const,
            contentType: "text" as const,
            text: "shot1",
            rawOpenaiContentParts: [
                { type: "text", text: "shot1" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${png1.toString("base64")}` } },
            ],
        },
        {
            id: "img_parity_2",
            role: "user" as const,
            contentType: "text" as const,
            text: "shot2",
            rawOpenaiContentParts: [
                { type: "text", text: "shot2" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${png2.toString("base64")}` } },
            ],
        },
    ];
    const dummySession = { id: "img-parity", state: createInitialState(), metadata: {} } as never;
    const prevFlag = process.env.BILI_IMAGE_RESCALE;
    const prevDisable = process.env.BILI_DISABLE_NATIVE_CORE;
    process.env.BILI_IMAGE_RESCALE = "1";
    try {
        delete process.env.BILI_DISABLE_NATIVE_CORE;
        clearRescaleEncodeCache();
        const rustOut = await applyImageRescalePass(msgs, { session: dummySession, sessionId: "img-parity", log: () => {}, maxDim: 1024, toolArmed: true });
        for (const item of rustOut) {
            const rustParts = item.rawOpenaiContentParts as Array<{ type: string; image_url?: { url: string }; text?: string }>;
            assert.equal(rustParts.length, 3);
            assert.ok(rustParts[1]!.image_url!.url.startsWith("data:image/jpeg;base64,"));
            assert.ok(rustParts[2]!.text!.includes("1024×576"));
        }

        // Pure-TS fallback when BILI_DISABLE_NATIVE_CORE=1
        process.env.BILI_DISABLE_NATIVE_CORE = "1";
        _resetNativeLoaderForTest();
        clearRescaleEncodeCache();
        assert.equal(loadNativeCore(), null);
        const tsOut = await applyImageRescalePass([msgs[0]!], { session: dummySession, sessionId: "img-parity", log: () => {}, maxDim: 1024, toolArmed: true });
        const tsParts = tsOut[0]!.rawOpenaiContentParts as Array<{ type: string; image_url?: { url: string }; text?: string }>;
        assert.equal(tsParts.length, 3);
        assert.ok(tsParts[1]!.image_url!.url.startsWith("data:image/jpeg;base64,"));
        assert.ok(tsParts[2]!.text!.includes("1024×576"));
    } finally {
        if (prevFlag === undefined) delete process.env.BILI_IMAGE_RESCALE;
        else process.env.BILI_IMAGE_RESCALE = prevFlag;
        if (prevDisable === undefined) delete process.env.BILI_DISABLE_NATIVE_CORE;
        else process.env.BILI_DISABLE_NATIVE_CORE = prevDisable;
        _resetNativeLoaderForTest();
    }
});
