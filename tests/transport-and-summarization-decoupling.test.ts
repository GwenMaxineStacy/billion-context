import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import {
    armRequestWatchdog,
    beginStreamKeepalive,
    installV1ResponseFramer,
    _resetRequestWatchdogSeamsForTest,
    _requestWatchdogRearmCountForTest,
    _setRequestWatchdogDelayForTest,
} from "../src/transport/response-sink.ts";
import { pipeReadableToResponse } from "../src/transport/stream-passthrough.ts";
import { SummarizationCoordinator } from "../src/summarization/coordinator.ts";
import { _resetSessionsForTest, getSession, withSessionLock } from "../src/session.ts";

test("ResponseSink unifies watchdog, non-rearming keepalive, and v1 framing without stacking res.write patches", async () => {
    _resetRequestWatchdogSeamsForTest();
    const prevKeepalive = process.env.BILI_STREAM_KEEPALIVE_MS;
    const prevWatchdog = process.env.BILI_REQUEST_WATCHDOG_MS;
    process.env.BILI_STREAM_KEEPALIVE_MS = "120";
    process.env.BILI_REQUEST_WATCHDOG_MS = "5000";
    _setRequestWatchdogDelayForTest(5000);

    const server = http.createServer(async (req, res) => {
        armRequestWatchdog(req, res, () => {});
        const writeAfterWatchdog = res.write;
        beginStreamKeepalive(res, "sink-test", () => {});
        assert.equal(res.write, writeAfterWatchdog, "beginStreamKeepalive must not stack a second res.write wrapper");
        installV1ResponseFramer(res);
        assert.equal(res.write, writeAfterWatchdog, "installV1ResponseFramer must not stack a third res.write wrapper");

        res.writeHead(200, { "content-type": "text/event-stream" });
        const rearmsBefore = _requestWatchdogRearmCountForTest();
        // Wait long enough for at least one keepalive beat while silent.
        await new Promise((r) => setTimeout(r, 180));
        assert.equal(
            _requestWatchdogRearmCountForTest(),
            rearmsBefore,
            "keepalive comments must NOT re-arm the request watchdog",
        );

        res.write('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n');
        assert.ok(
            _requestWatchdogRearmCountForTest() > rearmsBefore,
            "real payload writes MUST re-arm the request watchdog",
        );
        res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
        const resp = await fetch(`http://127.0.0.1:${port}/v1/stream`);
        const body = await resp.text();
        assert.equal(resp.status, 200);
        assert.ok(body.includes(": bili-keepalive\n\n"), `expected keepalive comment, got: ${JSON.stringify(body)}`);
        assert.ok(body.includes('"response":{"candidates"'), `expected v1-wrapped SSE frame, got: ${JSON.stringify(body)}`);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        _resetRequestWatchdogSeamsForTest();
        if (prevKeepalive === undefined) delete process.env.BILI_STREAM_KEEPALIVE_MS;
        else process.env.BILI_STREAM_KEEPALIVE_MS = prevKeepalive;
        if (prevWatchdog === undefined) delete process.env.BILI_REQUEST_WATCHDOG_MS;
        else process.env.BILI_REQUEST_WATCHDOG_MS = prevWatchdog;
    }
});

test("pipeReadableToResponse streams chunks cleanly with zero compression coupling", async () => {
    const server = http.createServer(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(enc.encode("data: one\n\n"));
                controller.enqueue(enc.encode("data: two\n\n"));
                controller.close();
            },
        });
        const stats = await pipeReadableToResponse(stream, res);
        assert.equal(stats.chunks, 2);
        res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
        const resp = await fetch(`http://127.0.0.1:${port}/pass`);
        assert.equal(await resp.text(), "data: one\n\ndata: two\n\n");
    } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
    }
});

test("SummarizationCoordinator runs unlocked, coalesces single-flight per session, and drops stale revisionEpoch commits", async () => {
    _resetSessionsForTest();
    const session = getSession("coord-test-session");
    session.revisionEpoch = 1;
    const coord = new SummarizationCoordinator();

    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const startedP = new Promise<void>((r) => { firstStarted = r; });
    const gateP = new Promise<void>((r) => { releaseFirst = r; });
    const committed: string[] = [];

    assert.equal(coord.schedule({
        session,
        reason: "job-1-stale",
        prepare: () => ({ work: "payload-1", revision: session.revisionEpoch }),
        execute: async (work) => {
            firstStarted();
            await gateP;
            return `summary:${String(work)}`;
        },
        commit: (out) => { committed.push(String(out)); },
    }), true);

    await startedP;
    assert.equal(coord.inFlightCount(), 1);

    // Concurrent session lock acquisition succeeds immediately while job-1 executes unlocked.
    const lockOk = await Promise.race([
        withSessionLock(session, () => {
            // Mutate revisionEpoch while job-1 is in flight -> job-1 must drop its stale commit!
            session.revisionEpoch = 2;
            return true;
        }),
        new Promise<boolean>((_, rej) => setTimeout(() => rej(new Error("session lock blocked by background summary")), 200)),
    ]);
    assert.equal(lockOk, true);

    // Scheduling while active coalesces into the single follow-up slot.
    assert.equal(coord.schedule({
        session,
        reason: "job-2-coalesced",
        prepare: () => ({ work: "payload-2", revision: session.revisionEpoch }),
        execute: async (work) => `summary:${String(work)}`,
        commit: (out) => { committed.push(String(out)); },
    }), false);

    releaseFirst();
    await coord.drain();
    assert.deepEqual(committed, ["summary:payload-2"], "stale job-1 commit must drop while coalesced job-2 commits");
    assert.equal(coord.inFlightCount(), 0);
    coord.shutdown();
});
