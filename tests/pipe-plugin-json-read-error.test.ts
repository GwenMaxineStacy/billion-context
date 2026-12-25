import assert from "node:assert/strict";
import test from "node:test";
import type { ServerResponse } from "node:http";

process.env.NODE_ENV = "test";

import { pipePluginJson } from "../src/plugin.ts";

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
