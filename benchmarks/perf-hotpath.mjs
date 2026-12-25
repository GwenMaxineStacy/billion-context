#!/usr/bin/env node
// First-principles local CPU & I/O microbenchmark suite (Wave 1 Phase 0).
// Measures exact per-stage latency across 3 canonical workloads:
//   W1: 200-msg turn (~200 KB)
//   W2: 2,000-msg / 30K-historical-ref / 40-block long session (~3 MB)
//   W3: Oversize JSON (80 MiB) + 4x 1920x1080 photographic PNG rescale
//
// Run: node --import tsx benchmarks/perf-hotpath.mjs [--json] [--save benchmarks/perf-baseline.json]

import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
    createCore,
    createInitialState,
    defaultConfig,
    defaultCountTokens,
    indexToRef,
} from "acp-kernel";
import {
    coreToOpenai,
    openaiToCore,
    responsesToCore,
    coreToResponses,
} from "acp-kernel/wire";
import { parseJsonBuffer, serializeBodySafe } from "../src/large-json.ts";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { maybeRunInvariantJudge, _setInvariantJudgeForTest } from "../src/invariant-judge.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema, STORAGE_PRAGMAS } from "../src/storage/schema.ts";
import { egressReplay, egressStateAppend, egressStateRead } from "../src/storage/egress-state.ts";
import { loadNativeCore, nativeCoreStatus } from "../src/native/loader.ts";
import { NativeSessionEngine, fastCountTokensCjk } from "../src/native/session-arena.ts";

const args = new Set(process.argv.slice(2));
const saveIdx = process.argv.indexOf("--save");
const savePath = saveIdx >= 0 ? process.argv[saveIdx + 1] : null;

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function benchSync(iters, fn) {
    fn(); // warmup
    const samples = [];
    for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        fn();
        samples.push(performance.now() - t0);
    }
    return Number(median(samples).toFixed(3));
}

async function benchAsync(iters, fn) {
    await fn(); // warmup
    const samples = [];
    for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        await fn();
        samples.push(performance.now() - t0);
    }
    return Number(median(samples).toFixed(3));
}

// Build a deterministic noisy/gradient RGBA PNG buffer (zero external deps).
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
}

function makeSyntheticPng(width, height, seed) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB (opaque photographic)
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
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

function makeOpenaiBody(count, cjkMix = true) {
    const pad = cjkMix
        ? "这是一段用于性能基准测试的中英文混合上下文记录，包含代码路径 src/server/relay.ts 与状态指标。".repeat(4)
        : "Benchmark context payload line with code symbols and JSON structure for wire codec profiling. ".repeat(4);
    const messages = [{ role: "system", content: "You are a helpful coding assistant." }];
    for (let i = 0; i < count; i++) {
        messages.push({
            role: i % 2 === 0 ? "user" : "assistant",
            content: `turn-${i}: ${pad} id=${i}`,
        });
    }
    return { model: "gpt-5.4", stream: true, messages };
}

function seedLongSessionState(histCount, blockCount) {
    const state = createInitialState();
    for (let i = 1; i <= histCount; i++) {
        const rawId = `hist_${i}`;
        const ref = indexToRef(i);
        state.messageRefs.byRaw[rawId] = ref;
        state.messageRefs.byRef[ref] = rawId;
        state.tokenSnapshot[ref] = 80;
    }
    const perBlock = Math.floor(histCount / blockCount);
    for (let b = 0; b < blockCount; b++) {
        const start = b * perBlock + 1;
        const end = start + perBlock - 1;
        const ids = [];
        for (let i = start; i <= end; i++) ids.push(`hist_${i}`);
        state.blocks.push({
            blockId: `b${b + 1}`,
            runId: `r${b + 1}`,
            tier: 1,
            summary: `Summary of block b${b + 1} covering ${start}..${end}.`,
            directMessageIds: ids,
            effectiveMessageIds: ids,
            directBlockIds: [],
            compressedTokens: ids.length * 80,
            createdAt: 1700000000000 + b * 1000,
            survivedCount: 3,
            generation: "old",
            active: true,
            startRef: indexToRef(start),
            endRef: indexToRef(end),
        });
    }
    state.nextBlockId = blockCount + 1;
    state.nextRunId = blockCount + 1;
    return state;
}

async function run() {
    // Isolate from host config files so sandbox runs stay hermetic.
    const cfgDir = mkdtempSync(join(tmpdir(), "bili-bench-cfg-"));
    process.env.BILI_CONFIG_FILE = join(cfgDir, "empty.json");
    writeFileSync(process.env.BILI_CONFIG_FILE, "{}\n", "utf8");
    const core = createCore();
    const config = defaultConfig(200_000);
    _setInvariantJudgeForTest(true, () => {});

    // ---- W1: 200-msg turn ----
    const w1Obj = makeOpenaiBody(200);
    const w1Str = JSON.stringify(w1Obj);
    const w1State = createInitialState();
    const w1Core = openaiToCore(w1Obj).msgs;
    const w1ParseMs = benchSync(15, () => JSON.parse(w1Str));
    const w1WireInMs = benchSync(15, () => openaiToCore(w1Obj));
    const w1KernelMs = benchSync(15, () => core.processTurn({ messages: w1Core, state: w1State, config, tokenCount: 25_000 }));
    const w1Out = core.processTurn({ messages: w1Core, state: w1State, config, tokenCount: 25_000 });
    const w1WireOutMs = benchSync(15, () => coreToOpenai(w1Out.messages));
    const w1JudgeMs = benchSync(15, () =>
        maybeRunInvariantJudge({
            parsed: w1Obj,
            originalMessages: w1Core,
            body: w1Str,
            protocol: "openai",
            sessionId: "bench-w1",
        }),
    );

    // ---- W2: 2,000-msg / 30K-historical-ref / 40-block turn ----
    const w2Obj = makeOpenaiBody(2000);
    const w2Str = JSON.stringify(w2Obj);
    const w2State = seedLongSessionState(30_000, 40);
    const w2Core = openaiToCore(w2Obj).msgs;
    const w2CjkBlob = "中文性能测试文本块，包含代码与指标字段 src/storage/engine.ts ".repeat(10_000);

    const w2ParseMs = benchSync(7, () => JSON.parse(w2Str));
    const w2WireInMs = benchSync(7, () => openaiToCore(w2Obj));
    const w2KernelMs = benchSync(7, () => core.processTurn({ messages: w2Core, state: w2State, config, tokenCount: 110_000 }));
    const w2TokenizeCjkMs = benchSync(15, () => fastCountTokensCjk(w2CjkBlob));
    const w2Out = core.processTurn({ messages: w2Core, state: w2State, config, tokenCount: 110_000 });
    const w2WireOutMs = benchSync(7, () => coreToOpenai(w2Out.messages));
    const w2SerializeMs = benchSync(7, () => serializeBodySafe(w2Obj));
    const w2JudgeMs = benchSync(7, () =>
        maybeRunInvariantJudge({
            parsed: w2Obj,
            originalMessages: w2Core,
            body: w2Str,
            protocol: "openai",
            sessionId: "bench-w2",
        }),
    );

    // Rust single-crossing Buffer -> Buffer W1 & W2 + W3 benchmarks (when native addon loaded)
    const native = loadNativeCore();
    let rustMetrics = null;
    if (native) {
        const w1Buf = Buffer.from(w1Str, "utf8");
        const w1Arena = NativeSessionEngine.create();
        w1Arena.processOpenaiTurnBuffer(w1Buf); // warm ref table
        const rustW1FullTurnMs = benchSync(15, () => w1Arena.processOpenaiTurnBuffer(w1Buf));

        const w2Buf = Buffer.from(w2Str, "utf8");
        const w2Arena = NativeSessionEngine.create();
        const seedByRaw = {};
        for (let i = 1; i <= 30_000; i++) seedByRaw[`hist_${i}`] = indexToRef(i);
        w2Arena.seedFromJson(JSON.stringify({ byRaw: seedByRaw, blocks: w2State.blocks }));
        w2Arena.processOpenaiTurnBuffer(w2Buf); // warm refs for steady-state turn
        const rustW2FullTurnMs = benchSync(11, () => w2Arena.processOpenaiTurnBuffer(w2Buf));
        const w2CjkBuf = Buffer.from(w2CjkBlob, "utf8");
        const rustTokenizeCjkMs = benchSync(25, () => native.countTokensCjkBuffer(w2CjkBuf));

        rustMetrics = {
            nativeLoaded: nativeCoreStatus().loaded,
            w1_full_turn_buf_ms: rustW1FullTurnMs,
            w2_full_turn_buf_ms: rustW2FullTurnMs,
            w2_tokenize_cjk_buf_ms: rustTokenizeCjkMs,
        };
    }

    // W2 Egress replay + SQLite turn
    const baseView = [];
    for (let i = 1; i <= 2000; i++) {
        baseView.push({ rid: i, msgid: `msg-${i}`, tokens: 50, type: "text", bytes: `{"role":"user","content":"row-${i}"}` });
    }
    const replayOps = [];
    for (let i = 0; i < 100; i++) {
        replayOps.push({ type: "I", rid: 2001 + i, msgid: `msg-${2001 + i}`, after: 2000 + i, tokens: 50, typeTag: "text", bytes: `{"role":"user","content":"new-${i}"}` });
    }
    replayOps.push({ type: "D", start: 10, end: 110 });
    const w2EgressReplayMs = benchSync(11, () => egressReplay(baseView, replayOps, "bench-w2"));

    const tmpDir = mkdtempSync(join(tmpdir(), "bili-bench-"));
    let w2SqliteAppendMs = 0;
    let w2SqliteReadMs = 0;
    try {
        const dbPath = join(tmpDir, "bench.db");
        const { db } = openSqliteDatabase(dbPath);
        for (const p of STORAGE_PRAGMAS) db.exec(p);
        migrateSchema(db);
        const seedOps = baseView.map((r, idx) => ({
            type: "I",
            rid: r.rid,
            msgid: r.msgid,
            after: idx === 0 ? null : baseView[idx - 1].rid,
            tokens: r.tokens,
            typeTag: r.type,
            bytes: r.bytes,
        }));
        egressStateAppend(db, "bench-w2", seedOps, Date.now());
        let nextRid = 2001;
        w2SqliteAppendMs = benchSync(5, () => {
            const batch = [];
            for (let k = 0; k < 20; k++) {
                const rid = nextRid++;
                batch.push({ type: "I", rid, msgid: `m-${rid}`, after: rid - 1, tokens: 50, typeTag: "text", bytes: `{"role":"user","content":"t-${rid}"}` });
            }
            egressStateAppend(db, "bench-w2", batch, Date.now());
        });
        w2SqliteReadMs = benchSync(11, () => egressStateRead(db, "bench-w2"));
        db.close();
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }

    // ---- W3: Oversize JSON (80 MiB) + 4x 1920x1080 PNG Rescale ----
    const pngs = [1, 2, 3, 4].map((s) => makeSyntheticPng(1920, 1080, s));
    const imgMsgs = pngs.map((buf, i) => ({
        id: `img_${i}`,
        role: "user",
        contentType: "text",
        text: `screenshot ${i}`,
        rawOpenaiContentParts: [
            { type: "text", text: `screenshot ${i}` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${buf.toString("base64")}` } },
        ],
    }));
    process.env.BILI_IMAGE_RESCALE = "1";
    const dummySession = { id: "bench-w3", state: createInitialState(), metadata: {} };
    let rescaledVerified = 0;
    const w3ImageRescaleMs = await benchAsync(2, async () => {
        clearRescaleEncodeCache();
        const out = await applyImageRescalePass(imgMsgs, { session: dummySession, sessionId: "bench-w3", log: () => {}, maxDim: 1024, toolArmed: true });
        rescaledVerified = out.filter((m) => Array.isArray(m.rawOpenaiContentParts) && m.rawOpenaiContentParts.length === 3).length;
    });
    if (rescaledVerified !== pngs.length) {
        throw new Error(`Expected ${pngs.length} rescaled images, got ${rescaledVerified}`);
    }

    const bigText = "A".repeat(100_000);
    const bigInput = Array.from({ length: 800 }, (_, i) => ({
        type: "message",
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "input_text", text: `${i}:${bigText}` }],
    }));
    const bigObj = { model: "gpt-5.4", input: bigInput };
    const bigBuf = Buffer.from(JSON.stringify(bigObj), "utf8");
    const w3LargeParseMs = benchSync(3, () => parseJsonBuffer(bigBuf, 32 * 1024 * 1024));
    const w3LargeSerializeMs = benchSync(3, () => serializeBodySafe(bigObj, 32 * 1024 * 1024));
    const w3ResponsesInMs = benchSync(3, () => responsesToCore(bigObj));
    const w3RespCores = responsesToCore(bigObj).msgs;
    const w3ResponsesOutMs = benchSync(3, () => coreToResponses(w3RespCores));

    if (native && rustMetrics) {
        rustMetrics.w3_responses_project_buf_ms = benchSync(5, () => native.projectResponsesBuffer(bigBuf));
        rustMetrics.w3_compact_json_buf_ms = benchSync(3, () => native.compactJsonBuffer(bigBuf));
    }

    const report = {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        nativeCore: nativeCoreStatus(),
        w1_200msg: {
            bytes: Buffer.byteLength(w1Str),
            json_parse_ms: w1ParseMs,
            wire_in_ms: w1WireInMs,
            kernel_process_turn_ms: w1KernelMs,
            wire_out_ms: w1WireOutMs,
            invariant_judge_ms: w1JudgeMs,
            total_ms: Number((w1ParseMs + w1WireInMs + w1KernelMs + w1WireOutMs + w1JudgeMs).toFixed(3)),
        },
        w2_2000msg_30k_refs: {
            bytes: Buffer.byteLength(w2Str),
            json_parse_ms: w2ParseMs,
            wire_in_ms: w2WireInMs,
            kernel_process_turn_ms: w2KernelMs,
            tokenize_cjk_ms: w2TokenizeCjkMs,
            wire_out_ms: w2WireOutMs,
            serialize_ms: w2SerializeMs,
            invariant_judge_ms: w2JudgeMs,
            egress_replay_ms: w2EgressReplayMs,
            sqlite_append_20ops_ms: w2SqliteAppendMs,
            sqlite_read_2k_ms: w2SqliteReadMs,
            total_ms: Number((w2ParseMs + w2WireInMs + w2KernelMs + w2WireOutMs + w2SerializeMs + w2JudgeMs + w2SqliteAppendMs + w2SqliteReadMs).toFixed(3)),
        },
        w3_oversize_and_images: {
            json_bytes: bigBuf.length,
            image_rescale_4x1080p_ms: w3ImageRescaleMs,
            large_json_parse_ms: w3LargeParseMs,
            large_json_serialize_ms: w3LargeSerializeMs,
            responses_wire_in_ms: w3ResponsesInMs,
            responses_wire_out_ms: w3ResponsesOutMs,
        },
        rust_native_dataplane: rustMetrics,
    };

    rmSync(cfgDir, { recursive: true, force: true });
    if (savePath) {
        writeFileSync(savePath, JSON.stringify(report, null, 2) + "\n", "utf8");
    }
    if (args.has("--json")) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log("=== billion-context hotpath benchmark ===");
        console.log(JSON.stringify(report, null, 2));
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
