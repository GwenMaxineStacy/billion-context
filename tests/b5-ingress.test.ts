import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import type http from "node:http";
import * as bridge from "../src/responses-ws.ts";
import { BodyTooLargeError, readBody } from "../src/server/http-io.ts";
import { fetchWithTimeout } from "../src/fetch-util.ts";
import type { WsBridgeContext } from "../src/ws-bridge.ts";

const MiB = 1024 * 1024;
function incoming(length?: string) {
    const req = Object.assign(new EventEmitter(), {
        headers: length === undefined ? {} : { "content-length": length },
        destroyed: false,
        destroy() { this.destroyed = true; },
    });
    return req;
}
for (const length of [undefined, String(3 * MiB), String(2 * MiB), "99999999999999", "not-a-length"]) {
    test(`readBody keeps a single growing copy of large chunks (declared ${length})`, async () => {
        const req = incoming(length);
        const done = readBody(req as never);
        const concat = Buffer.concat;
        let copied = 0;
        try {
            Buffer.concat = (chunks, length) => {
                const b = concat(chunks, length);
                if (b.length >= 2 * MiB) copied += b.length;
                return b;
            };
            for (let i = 0; i < 48; i++) req.emit("data", Buffer.alloc(65536, i));
            req.emit("end");
        } finally {
            Buffer.concat = concat;
        }
        const b = await done;
        assert.equal(b.length, 3 * MiB);
        for (let i = 0; i < 48; i++) assert(b.subarray(i * 65536, (i + 1) * 65536).equals(Buffer.alloc(65536, i)));
        assert.equal(copied, 0, "must not retain all input chunks and concatenate a second full wire copy");
    });
}

test("small network chunks grow receive capacity in batches and publish only the bytes read", async () => {
    const req = incoming("700000000");
    const done = readBody(req as never);
    const resize = ArrayBuffer.prototype.resize;
    const sizes: number[] = [];
    try {
        ArrayBuffer.prototype.resize = function (size) {
            assert.ok(size !== undefined);
            sizes.push(size);
            return resize.call(this, size);
        };
        const part = Buffer.alloc(16 * 1024, 11);
        for (let i = 0; i < 256; i++) req.emit("data", part);
        req.emit("data", Buffer.from([1, 2, 3]));
        req.emit("end");
    } finally {
        ArrayBuffer.prototype.resize = resize;
    }
    const body = await done;
    assert.equal(body.length, 4 * MiB + 3);
    assert.equal(body.buffer.byteLength, body.length);
    assert.deepEqual([...body.subarray(-4)], [11, 1, 2, 3]);
    assert.ok(sizes.length <= 6, `unexpected resize count ${sizes.length}`);
    assert.ok(sizes.every(n => n <= 8 * MiB));
});

test("direct fetch accepts a growable receive buffer without sending unused bytes or detaching the retry source", async t => {
    const source = new ArrayBuffer(11, { maxByteLength: 64 });
    const body = Buffer.from(source, 2, 6);
    body.write("abcdef");
    const sent: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        sent.push(init.body);
        return new Response(null, { status: 204 });
    });
    const fixed = Buffer.from("fixed");
    for (const bytes of [body, fixed]) {
        const result = await fetchWithTimeout("http://127.0.0.1:1/", { method: "POST", body: bytes }, 2000, undefined, true);
        result.clearTimer();
    }
    assert.equal((sent[0] as Buffer<ArrayBuffer>).buffer.resizable, false);
    assert.deepEqual(sent[0], Buffer.from("abcdef"));
    assert.equal(body.toString(), "abcdef");
    assert.equal(source.byteLength, 11);
    assert.strictEqual(sent[1], fixed);
});

test("readBody counts actual bytes after the large allocation and preserves cancellation", async (t) => {
    const original = process.env.BILI_RECEIVE_BODY_BYTES;
    t.after(() => { if (original === undefined) delete process.env.BILI_RECEIVE_BODY_BYTES; else process.env.BILI_RECEIVE_BODY_BYTES = original; });
    process.env.BILI_RECEIVE_BODY_BYTES = String(2 * MiB);
    for (const cancel of [false, true]) {
        const req = incoming("1");
        const done = readBody(req as never);
        req.emit("data", Buffer.alloc(MiB));
        req.emit("data", Buffer.alloc(MiB));
        if (cancel) req.emit("close");
        else req.emit("data", Buffer.alloc(1));
        if (cancel) await assert.rejects(done, /closed/);
        else await assert.rejects(done, BodyTooLargeError);
        assert.equal(req.destroyed, !cancel);
        assert.deepEqual(req.eventNames(), []);
    }
});

for (const consume of [true, false]) {
    test(`Responses dispatch transfers body ownership only once, stream fallback=${!consume}`, async () => {
        const socket = new Socket();
        const input = [{ type: "message", role: "user", content: "汉".repeat(24000) }];
        const finished = Promise.withResolvers<void>();
        const session = new bridge.ResponsesWsSession({
            codec: { allowStreamFlag: true, conversationHeader: "session-id" },
            peer: { readyState: 1, send() {}, close() {} },
            source: { socket, url: "/v1/responses", headers: {} },
            upstreamUrl: "https://example.invalid/responses", log() {},
            async dispatch(req: http.IncomingMessage) {
                try {
                    if (consume) {
                        const body = bridge.takeWsPreParsedBody(req);
                        assert.deepEqual(body?.parsed.input, input);
                        assert.equal(bridge.takeWsPreParsedBody(req), undefined);
                        assert(!Object.getOwnPropertySymbols(req).includes(bridge.WS_PRE_PARSED_BODY_PROP));
                        assert.deepEqual(JSON.parse(body!.serialize().toString()).input, input, "raw passthrough remains possible for the owner");
                        assert.equal((await readBody(req)).length, 0, "no second reference from req._read");
                    } else {
                        assert.deepEqual(JSON.parse((await readBody(req)).toString()).input, input);
                    }
                    finished.resolve();
                } catch (error) { finished.reject(error); }
            },
        } as unknown as WsBridgeContext);
        try {
            session.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "m", input })), false);
            await finished.promise;
        } finally {
            session.shutdown("done");
            socket.destroy();
        }
    });
}
