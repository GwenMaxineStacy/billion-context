import assert from "node:assert/strict";
import test from "node:test";
import type { ServerResponse } from "node:http";

process.env.NODE_ENV = "test";

import { pipePluginJson } from "../src/plugin.ts";
import { createCore, defaultConfig } from "acp-kernel";
import { createSession } from "../src/session.ts";
import { createOpenaiAdapter, runCompressLoop } from "../src/loop/index.ts";

interface FakeRes {
    chunks: string[];
    destroyed: boolean;
    writableEnded: boolean;
    write(chunk: Buffer | string): boolean;
    end(chunk?: Buffer | string): void;
}

function makeRes(): { res: ServerResponse; fake: FakeRes } {
    const fake: FakeRes = {
        chunks: [],
        destroyed: false,
        writableEnded: false,
        write(chunk: Buffer | string) {
            fake.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
            return true;
        },
        end(chunk?: Buffer | string) {
            if (chunk !== undefined) fake.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
            fake.writableEnded = true;
        },
    };
    return { res: fake as unknown as ServerResponse, fake };
}

function failingStream(error: Error, clientDestroyed: boolean): { stream: ReadableStream<Uint8Array>; res: ServerResponse; fake: FakeRes } {
    const { res, fake } = makeRes();
    let delivered = false;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (!delivered) {
                delivered = true;
                controller.enqueue(new TextEncoder().encode('{"id":"partial"'));
                return;
            }
            fake.destroyed = clientDestroyed;
            controller.error(error);
        },
    });
    return { stream, res, fake };
}

test("pipePluginJson propagates an upstream body read failure when the client is still connected", async () => {
    const upstreamError = new Error("upstream JSON body cut");
    const { stream, res, fake } = failingStream(upstreamError, false);
    await assert.rejects(pipePluginJson(stream, res), (err: unknown) => err === upstreamError);
    assert.equal(fake.writableEnded, false, "a truncated upstream body must not be clean-ended as if complete");
    assert.equal(fake.chunks.join(""), "", "no complete JSON body was produced");
});

test("pipePluginJson ends quietly on client abort mid-body", async () => {
    const { stream, res, fake } = failingStream(new Error("client aborted"), true);
    await pipePluginJson(stream, res);
    assert.equal(fake.writableEnded, true);
});

test("runCompressLoop catches mid-stream read error before visible output and succeeds via #413 retry", async () => {
    const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.error(new Error("ECONNRESET mid-stream"));
        },
    });
    const prevFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
        fetches++;
        const sse =
            `data: ${JSON.stringify({ id: "c_retry", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "RECOVERED" } }] })}\n\n` +
            `data: ${JSON.stringify({ id: "c_retry", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\n` +
            "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const session = createSession("loop-read-retry");
        const chunks: Buffer[] = [];
        for await (const chunk of runCompressLoop(
            upstream,
            { core: createCore(), config: defaultConfig(200_000), messages: [], session, protocol: "openai", log: () => {} },
            { model: "gpt-test", stream: true, messages: [] },
            { url: "https://unused.example/v1/chat/completions", headers: { "content-type": "application/json" } },
            createOpenaiAdapter({ model: "gpt-test" }),
            "",
        )) {
            chunks.push(chunk);
        }
        assert.equal(fetches, 1, "transport read error before visible output triggers #413 blind retry");
        assert.ok(Buffer.concat(chunks).toString("utf8").includes("RECOVERED"));
    } finally {
        globalThis.fetch = prevFetch;
    }
});

test("runCompressLoop exits cleanly without throwing when client aborts mid-stream", async () => {
    const ac = new AbortController();
    const upstream = new ReadableStream<Uint8Array>({
        pull(controller) {
            ac.abort(new DOMException("Aborted", "AbortError"));
            controller.error(new DOMException("Aborted", "AbortError"));
        },
    });
    const session = createSession("loop-client-abort");
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(
        upstream,
        { core: createCore(), config: defaultConfig(200_000), messages: [], session, protocol: "openai", log: () => {} },
        { model: "gpt-test", stream: true, messages: [] },
        { url: "https://unused.example/v1/chat/completions", headers: { "content-type": "application/json" } },
        createOpenaiAdapter({ model: "gpt-test" }),
        "",
        ac.signal,
    )) {
        chunks.push(chunk);
    }
    assert.equal(chunks.length, 0, "client abort emits no synthetic error frame and does not throw");
});
