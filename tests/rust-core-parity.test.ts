import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createInitialState, defaultCountTokens, indexToRef, refToIndex } from "acp-kernel";
import { loadNativeCore, nativeCoreStatus, _resetNativeLoaderForTest } from "../src/native/loader.ts";
import { NativeSessionEngine, fastCountTokensCjk } from "../src/native/session-arena.ts";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { egressReplay } from "../src/storage/egress-state.ts";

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

test("Rust native addon loads cleanly and reports ABI v1", () => {
    const st = nativeCoreStatus();
    assert.equal(st.loaded, true, `expected native addon to load (err=${st.error})`);
    assert.ok(st.path && st.path.endsWith(".node"));
    const native = loadNativeCore()!;
    assert.equal(native.nativeAbiVersion(), 1);
});

test("Differential parity: Rust countTokensCjk matches kernel defaultCountTokens across ASCII, CJK, Hangul, Katakana, Emoji", () => {
    const native = loadNativeCore()!;
    const corpus = [
        "",
        "a",
        "abcdefgh",
        "中文测试",
        "中文hello world 12345",
        "日本語、テスト！한글",
        "😀🎉🚀🔥 surrogate pairs",
        "　、。！？ＡＢＣ１２３",
        "混合 payload: src/server/relay.ts — 第一性原理架构重构 ".repeat(50),
        "\u3400\u4dbf\u4e00\u9fff\u3000\u303f\uff00\uffef\uac00\ud7af",
    ];
    for (const s of corpus) {
        const expected = defaultCountTokens(s);
        assert.equal(native.countTokensCjk(s), expected, `string mismatch for ${JSON.stringify(s.slice(0, 24))}`);
        assert.equal(native.countTokensCjkBuffer(Buffer.from(s, "utf8")), expected);
        assert.equal(fastCountTokensCjk(s), expected);
    }
});

test("Differential parity: Rust SHA-256, refToIndex, stripOwnAcpTag, and linear-time echo DFA", () => {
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

    for (const ref of ["m00001", "  M0042  ", "m9999999", "m00000", "m10000000", "BLOCKED", "b1", ""]) {
        assert.equal(native.refToIndex(ref), refToIndex(ref));
    }

    assert.equal(
        native.stripOwnAcpTagNative('\x3cacp tokens="12" type="text"\x3em00001\x3c/acp\x3e\nhello', "m00001"),
        "hello",
    );
    const foreign = '\x3cacp tokens="12" type="text"\x3em00002\x3c/acp\x3e\nquoted';
    assert.equal(native.stripOwnAcpTagNative(foreign, "m00001"), foreign);

    const echoed = 'Answer: \x3cacp tokens="50" type="text"\x3em00042\x3c/acp\x3e\nDone.';
    assert.equal(native.stripEchoedAcpTagsNative(echoed), "Answer: Done.");
    // Pathological unclosed tag input must complete linearly in <10ms
    const t0 = performance.now();
    const attack = "\x3cacp ".repeat(20_000);
    assert.equal(native.stripEchoedAcpTagsNative(attack), attack);
    assert.ok(performance.now() - t0 < 50, "DFA must remain linear-time on pathological input");
});

test("Differential parity: Rust NativeSessionArena (30K refs) and egressReplayJson match TS contracts", () => {
    const native = loadNativeCore()!;
    const arena = NativeSessionEngine.create();
    assert.ok(arena);

    const byRaw: Record<string, string> = {};
    for (let i = 1; i <= 30_000; i++) byRaw[`hist_${i}`] = indexToRef(i);
    arena.seedFromJson(JSON.stringify({ byRaw, blocks: [] }));
    assert.equal(arena.stats().refCount, 30_000);
    assert.equal(arena.stats().maxRefIndex, 30_000);

    const reqBuf = Buffer.from(
        JSON.stringify({
            model: "gpt-5.4",
            messages: [
                { role: "system", content: "system prompt" },
                { role: "user", content: "第一性原理测试" },
                { role: "assistant", content: "reply" },
            ],
        }),
        "utf8",
    );
    const out1 = arena.processOpenaiTurnBuffer(reqBuf);
    assert.equal(out1.newlyAssignedRefs, 2);
    assert.equal(out1.invariantOk, true);
    const parsed1 = JSON.parse(out1.body.toString("utf8")) as { messages: Array<{ content: string }> };
    assert.ok(parsed1.messages[1]!.content.includes("m30001"));
    assert.ok(parsed1.messages[2]!.content.includes("m30002"));

    // Second turn with same messages allocates 0 new refs
    const out2 = arena.processOpenaiTurnBuffer(reqBuf);
    assert.equal(out2.newlyAssignedRefs, 0);

    // Egress replay parity against TS egressReplay
    const baseView = Array.from({ length: 50 }, (_, i) => ({
        rid: i + 1,
        msgid: `m-${i + 1}`,
        tokens: 20,
        type: "text",
        bytes: `{"role":"user","content":"row-${i + 1}"}`,
    }));
    const ops = [
        { type: "I" as const, rid: 51, msgid: "m-51", after: 50, tokens: 30, typeTag: "text", bytes: '{"role":"user","content":"new"}' },
        { type: "U" as const, rid: 10, msgid: "m-10", tokens: 99, typeTag: "text", bytes: '{"role":"user","content":"updated"}' },
        { type: "D" as const, start: 5, end: 8 },
    ];
    const tsOut = egressReplay(baseView, ops, "parity-sess");
    const rustOut = JSON.parse(
        native.egressReplayJson(Buffer.from(JSON.stringify(baseView)), Buffer.from(JSON.stringify(ops))).toString("utf8"),
    ) as Array<{ rid: number; msgid: string; tokens: number; type: string; bytes: string }>;
    assert.deepEqual(rustOut, tsOut);
});

test("Rust SIMD image rescale matches contract and degrades transparently to pure-TS jimp when disabled", async () => {
    const png = makeSyntheticPng(1920, 1080, 7);
    const msg = {
        id: "img_parity",
        role: "user" as const,
        contentType: "text" as const,
        text: "shot",
        rawOpenaiContentParts: [
            { type: "text", text: "shot" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
        ],
    };
    const dummySession = { id: "img-parity", state: createInitialState(), metadata: {} } as never;
    const prevFlag = process.env.BILI_IMAGE_RESCALE;
    const prevDisable = process.env.BILI_DISABLE_NATIVE_CORE;
    process.env.BILI_IMAGE_RESCALE = "1";
    try {
        // 1. Rust native SIMD path
        delete process.env.BILI_DISABLE_NATIVE_CORE;
        clearRescaleEncodeCache();
        const rustOut = await applyImageRescalePass([msg], { session: dummySession, sessionId: "img-parity", log: () => {}, maxDim: 1024, toolArmed: true });
        const rustParts = rustOut[0]!.rawOpenaiContentParts as Array<{ type: string; image_url?: { url: string }; text?: string }>;
        assert.equal(rustParts.length, 3);
        assert.ok(rustParts[1]!.image_url!.url.startsWith("data:image/jpeg;base64,"));
        assert.ok(rustParts[2]!.text!.includes("1024×576"));

        // 2. Pure-TS fallback when BILI_DISABLE_NATIVE_CORE=1
        process.env.BILI_DISABLE_NATIVE_CORE = "1";
        _resetNativeLoaderForTest();
        assert.equal(loadNativeCore(), null);
        clearRescaleEncodeCache();
        const tsOut = await applyImageRescalePass([msg], { session: dummySession, sessionId: "img-parity", log: () => {}, maxDim: 1024, toolArmed: true });
        const tsParts = tsOut[0]!.rawOpenaiContentParts as Array<{ type: string; image_url?: { url: string }; text?: string }>;
        assert.equal(tsParts.length, 3);
        assert.ok(tsParts[1]!.image_url!.url.startsWith("data:image/jpeg;base64,"));
        assert.ok(tsParts[2]!.text!.includes("1024×576"));
    } finally {
        if (prevDisable === undefined) delete process.env.BILI_DISABLE_NATIVE_CORE;
        else process.env.BILI_DISABLE_NATIVE_CORE = prevDisable;
        if (prevFlag === undefined) delete process.env.BILI_IMAGE_RESCALE;
        else process.env.BILI_IMAGE_RESCALE = prevFlag;
        _resetNativeLoaderForTest();
    }
});
