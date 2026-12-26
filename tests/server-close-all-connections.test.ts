// #4380: server.closeAllConnections() must cut through the post-response
// linger (#1982) — before the fix, idle keep-alive pooled sockets sat out the
// linger budget (3-5s) after an explicit closeAllConnections() call, taxing
// every embedded startServer/close cycle (test teardown, graceful shutdown).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { startServer, restartForceCloseOf } from "../src/server.ts";
import net from "node:net";
import { defaultConfig } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";

const UPSTREAM_BODY = JSON.stringify({
    id: "linger-cut", role: "assistant",
    content: [{ type: "text", text: "answer" }],
    usage: { input_tokens: 5, output_tokens: 1 },
});

async function harness(): Promise<{ proxy: http.Server; origin: string; upstream: http.Server; upstreamUrl: string }> {
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(UPSTREAM_BODY);
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}`;
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { "model-test": { context: 64_000 } } } },
        modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as import("node:net").AddressInfo).port}`;
    return { proxy, origin, upstream, upstreamUrl };
}

// A pooled fetch can send FIN as soon as the server closes. Keep the peer
// half-open so both tests exercise the actual post-response linger.
async function holdResponse(origin: string, upstreamUrl: string): Promise<net.Socket> {
    const peer = net.createConnection({ host: "127.0.0.1", port: Number(new URL(origin).port), allowHalfOpen: true });
    try {
        await once(peer, "connect");
        let response = "";
        peer.on("data", data => { response += data.toString(); });
        const body = JSON.stringify({ model: "model-test", messages: [{ role: "user", content: "hi" }], max_tokens: 8 });
        const ended = once(peer, "end");
        peer.write([
            `POST /bili/${upstreamUrl}/v1/messages HTTP/1.1`, "Host: 127.0.0.1",
            "Connection: close", "Content-Type: application/json", "X-ACP-Session: linger-cut",
            `Content-Length: ${Buffer.byteLength(body)}`, "", body,
        ].join("\r\n"));
        await ended;
        assert.match(response, /^HTTP\/1\.1 200 /);
        assert.match(response, /answer/);
        return peer;
    } catch (error) {
        peer.destroy();
        throw error;
    }
}

for (const cut of [true, false]) {
    test(`#4380: ${cut ? "closeAllConnections() cuts" : "plain close() preserves"} an armed post-response linger`, { timeout: 30_000 }, async () => {
        const { proxy, origin, upstream, upstreamUrl } = await harness();
        let peer: net.Socket | undefined;
        try {
            peer = await holdResponse(origin, upstreamUrl);
            let fired = false;
            const closed = once(proxy, "close").then(() => { fired = true; });
            const started = performance.now();
            proxy.close();
            if (cut) {
                proxy.closeAllConnections();
                await closed;
                assert.ok(performance.now() - started < 2_500, "explicit cut must bypass the linger budget");
            } else {
                await new Promise(r => setTimeout(r, 1_200));
                assert.equal(proxy.listening, false);
                assert.equal(fired, false, "plain close must preserve the half-open peer");
                assert.ok((restartForceCloseOf(proxy)?.() ?? 0) > 0);
                await closed;
            }
        } finally {
            peer?.destroy();
            if (proxy.listening) proxy.close();
            proxy.closeAllConnections();
            upstream.close();
            upstream.closeAllConnections();
        }
    });
}
