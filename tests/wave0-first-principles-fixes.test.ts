import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import {
    createCore,
    createInitialState,
    defaultConfig,
    restampRefsToLedger,
} from "acp-kernel";
import { coreToResponses, responsesToCore } from "acp-kernel/wire";
import {
    SKIP_SSE_KEEPALIVE_PROP,
    _requestWatchdogRearmCountForTest,
    _resetRequestWatchdogSeamsForTest,
    _setRequestWatchdogDelayForTest,
    armRequestWatchdog,
    beginPreflightHold,
    beginStreamKeepalive,
} from "../src/transport/response-sink.ts";
import { createPiDirectSendGuard, __resetPiIncrementalOriginalsForTests, __stashPiIncrementalOriginalForTests } from "../src/agent/pi.ts";
import { createPrepareDirectSend } from "../src/agent/incremental-client.ts";
import { clearEstimateCoreMessagesMemoForTests, estimateCoreMessages } from "../src/core-estimate.ts";

function makeStubRes(extra?: Record<symbol | string, unknown>): {
    res: http.ServerResponse;
    chunks: string[];
    statusCode: () => number | undefined;
    ended: () => boolean;
} {
    const chunks: string[] = [];
    let written = 0;
    let status: number | undefined;
    let isEnded = false;
    const emitter = new EventEmitter() as unknown as Record<string | symbol, unknown>;
    emitter.destroyed = false;
    emitter.writableEnded = false;
    emitter.headersSent = false;
    emitter.socket = {
        destroyed: false,
        get bytesWritten(): number { return written; },
    };
    emitter.writeHead = (code: number) => {
        status = code;
        emitter.headersSent = true;
        return emitter;
    };
    emitter.write = (chunk: string | Buffer | Uint8Array): boolean => {
        const s = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        chunks.push(s);
        written += Buffer.byteLength(s);
        return true;
    };
    emitter.end = (chunk?: string | Buffer | Uint8Array) => {
        if (chunk !== undefined) {
            const s = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
            chunks.push(s);
            written += Buffer.byteLength(s);
        }
        isEnded = true;
        emitter.writableEnded = true;
        return emitter;
    };
    if (extra) {
        for (const k of [...Object.keys(extra), ...Object.getOwnPropertySymbols(extra)]) {
            emitter[k] = extra[k];
        }
    }
    return {
        res: emitter as unknown as http.ServerResponse,
        chunks,
        statusCode: () => status,
        ended: () => isEnded,
    };
}

test("Wave 0: beginPreflightHold bypasses watchdog rearm and honors SKIP_SSE_KEEPALIVE_PROP", () => {
    _resetRequestWatchdogSeamsForTest();
    try {
        // 1. SKIP_SSE_KEEPALIVE_PROP (e.g. ResponsesWsResponse) must skip preflight SSE comments
        const ws = makeStubRes({ [SKIP_SSE_KEEPALIVE_PROP]: true });
        const wsStop = beginPreflightHold(ws.res, true, "ws-sess", () => {});
        assert.equal(wsStop, undefined, "preflight hold must skip responses with SKIP_SSE_KEEPALIVE_PROP");
        assert.equal(ws.chunks.length, 0);
        assert.equal(ws.res.headersSent, false);

        // 2. Normal HTTP response: preflight hold writes directly via rawWrite without rearming watchdog
        _setRequestWatchdogDelayForTest(60_000);
        const httpStub = makeStubRes();
        armRequestWatchdog({ method: "POST", url: "/v1/messages" } as http.IncomingMessage, httpStub.res, () => {});
        assert.equal(_requestWatchdogRearmCountForTest(), 0);
        const stop = beginPreflightHold(httpStub.res, true, "http-sess", () => {});
        assert.ok(stop, "preflight hold should arm on normal HTTP response");
        assert.equal(httpStub.chunks[0], ": bili-preflight\n\n");
        assert.equal(_requestWatchdogRearmCountForTest(), 0, "preflight hold keepalive must NEVER rearm the request watchdog");
        stop();
        (httpStub.res as unknown as EventEmitter).emit("close");
    } finally {
        _resetRequestWatchdogSeamsForTest();
    }
});

test("Wave 0: beginStreamKeepalive waits full idleMs before firing", async () => {
    const prev = process.env.BILI_STREAM_KEEPALIVE_MS;
    process.env.BILI_STREAM_KEEPALIVE_MS = "180";
    const stub = makeStubRes();
    beginStreamKeepalive(stub.res, "ka-timing", () => {});
    try {
        // After ~90ms (< 180ms idleMs), keepalive must NOT have fired yet.
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(stub.chunks.length, 0, `keepalive fired prematurely at ~90ms (<180ms): ${JSON.stringify(stub.chunks)}`);
        // After another ~170ms (total ~260ms >= 180ms), keepalive must fire cleanly.
        await new Promise((r) => setTimeout(r, 170));
        assert.ok(stub.chunks.some((c) => c.startsWith(": bili-keepalive")), "keepalive did not fire after full idleMs");
    } finally {
        if (prev === undefined) delete process.env.BILI_STREAM_KEEPALIVE_MS;
        else process.env.BILI_STREAM_KEEPALIVE_MS = prev;
        (stub.res as unknown as EventEmitter).emit("close");
    }
});

test("Wave 0: kernel processTurn/decideNudge does not mutate caller state.nudge in place", () => {
    const state = createInitialState();
    const cfg = defaultConfig(100_000);
    assert.equal(state.nudge.estimateHoldStreak, undefined);
    const core = createCore();
    const out = core.processTurn({
        messages: [{ id: "u1", role: "user", contentType: "text", text: "x".repeat(20_000) }],
        tokenCount: 95_000,
        tokenCountSource: "estimate",
        config: cfg,
        state,
    });
    assert.equal(state.nudge.estimateHoldStreak, undefined, "caller's input state.nudge must not be mutated in place");
    assert.equal(out.state.nudge.estimateHoldStreak, 1, "returned state.nudge must record estimateHoldStreak=1");
});

test("Wave 0: restampRefsToLedger atomically remaps all ref-keyed latches, snapshots, dead/orphan refs, and block bounds", () => {
    const state = createInitialState();
    state.messageRefs = {
        byRaw: { r1: "m00001", r2: "m00002" },
        byRef: { m00001: "r1", m00002: "r2" },
    };
    state.tokenSnapshot = { m00001: 42, m00002: 99 };
    state.viewLatches = { m00001: { text: "latched" } };
    state.emergencyTruncateLatch = [{ ref: "m00001", text: "clipped" }];
    state.renderDeferredRefs = ["m00001"];
    state.deadRefs = ["m00002"];
    state.hiddenOrphanRefs = ["m00002"];
    state.blocks = [{
        blockId: "b1",
        tier: 1,
        active: true,
        summary: "sum",
        startRef: "m00001",
        endRef: "m00002",
        directMessageIds: ["r1", "r2"],
        effectiveMessageIds: ["r1", "r2"],
        compressedTokens: 100,
        summaryTokens: 10,
        createdAt: Date.now(),
    } as never];

    const out = restampRefsToLedger(state, new Map([["r1", 9], ["r2", 10]]));
    assert.equal(out.restamped, 2);
    assert.equal(state.messageRefs.byRaw.r1, "m00010");
    assert.equal(state.messageRefs.byRaw.r2, "m00011");
    assert.equal(state.tokenSnapshot.m00010, 42);
    assert.equal(state.tokenSnapshot.m00011, 99);
    assert.equal(state.viewLatches?.m00010?.text, "latched");
    assert.equal(state.emergencyTruncateLatch?.[0]?.ref, "m00010");
    assert.deepEqual(state.renderDeferredRefs, ["m00010"]);
    assert.deepEqual(new Set(state.deadRefs), new Set(["m00011", "m00001", "m00002"]), "moved refs remain reserved against aliasing");
    assert.deepEqual(state.hiddenOrphanRefs, ["m00011"]);
    assert.equal(state.blocks[0]?.startRef, "m00010");
    assert.equal(state.blocks[0]?.endRef, "m00011");
});

test("Wave 0: responses wire preserves file_id-only input_image in split messages and never drops sibling user msg via fullCover", () => {
    const parsed = responsesToCore({
        model: "gpt-5",
        input: [
            {
                type: "message",
                role: "user",
                content: [
                    { type: "input_text", text: "check this attachment" },
                    { type: "input_image", file_id: "file-abc123" },
                ],
            },
        ],
    } as never);
    assert.equal(parsed.msgs.length, 2, "file_id-only input_image must not be silently dropped");
    assert.equal(parsed.msgs[1]?.rawResponseImagePart?.file_id, "file-abc123");

    // Rebuilding two consecutive user messages where msg2 has 2-part rawResponsesItem
    // must NOT match fullCover and swallow msg1.
    const rawMsg2 = {
        type: "message",
        role: "user",
        content: [
            { type: "input_text", text: "part A" },
            { type: "input_text", text: "part B" },
        ],
    };
    const rebuilt = coreToResponses([
        { id: "u1", role: "user", contentType: "text", text: "earlier user msg" },
        { id: "u2", role: "user", contentType: "text", text: "part A\npart B", rawResponsesItem: rawMsg2 } as never,
    ]);
    const allText = JSON.stringify(rebuilt);
    assert.ok(allText.includes("earlier user msg"), "sibling user message was dropped by fullCover");
});

test("Wave 0: direct-send guards restore or fail-closed on minimal x_bili_env bodies", async () => {
    __resetPiIncrementalOriginalsForTests();
    const minimalEnvBody = JSON.stringify({ model: "claude-opus-4", x_bili_env: { v: 1, cmd: "append", anchorId: "m1", entries: [] } });
    const fullOriginal = { model: "claude-opus-4", messages: [{ role: "user", content: "real prompt" }] };

    // 1. Pi guard restores stashed original when available
    __stashPiIncrementalOriginalForTests("sess-env-1", fullOriginal);
    const piGuard = createPiDirectSendGuard();
    const restored = await piGuard("https://api.example.com/v1/messages", "https://api.example.com/v1/messages", {
        headers: { "x-acp-session": "sess-env-1" },
        body: minimalEnvBody,
    });
    assert.equal(restored.outcome, "restored");
    assert.ok("body" in restored && restored.body.includes("real prompt"));

    // 2. Pi guard fails closed (unrestorable) instead of leaking minimal x_bili_env upstream
    const unrestorable = await piGuard("https://api.example.com/v1/messages", "https://api.example.com/v1/messages", {
        headers: { "x-acp-session": "sess-missing" },
        body: minimalEnvBody,
    });
    assert.equal(unrestorable.outcome, "unrestorable");

    // 3. Shared createPrepareDirectSend fails closed on raw x_bili_env without x-bili-turn-id
    const sharedGuard = createPrepareDirectSend();
    const sharedRes = await sharedGuard("https://api.example.com/v1/messages", "https://api.example.com/v1/messages", {
        body: minimalEnvBody,
    });
    assert.equal(sharedRes.outcome, "unrestorable");
});

test("Wave 0: estimateCoreMessages strong-ref LRU caches deterministically", () => {
    clearEstimateCoreMessagesMemoForTests();
    const m = { id: "h_0123456789abcdef", role: "user" as const, contentType: "text" as const, text: "中文测试文本".repeat(500) };
    const t1 = estimateCoreMessages([m]);
    const t2 = estimateCoreMessages([m]);
    assert.ok(t1 > 2000);
    assert.equal(t1, t2);
});
