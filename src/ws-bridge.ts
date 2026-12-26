import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { limitsReceiveBytes } from "./knobs.js";
import { checkTunnelDestination, tunnelAllowlistFromEnv } from "./tunnel-guard.js";
import { isLoopbackAddress } from "./util.js";

// Generic WebSocket bridge (#1467 phase-2 shell).
//
// The bridge owns everything protocol-independent about intercepting a
// WebSocket client: admission (loopback source, bili plugin lane markers,
// tunnel-destination guard), the upgrade handshake, per-connection
// bookkeeping, and server-shutdown teardown. Each protocol rides as a codec
// that parses client frames into HTTP-shaped envelopes, runs them through the
// ordinary ACP request pipeline (`dispatch`), and carries the pipeline's
// outbound fetches back over a WebSocket transport.
//
// Compression is inherently protocol-aware: folding history requires knowing
// where the history lives in the wire format, so an unknown protocol cannot
// be compressed — it stays on the #1472 transparent passthrough lane. The
// codec table is the extension point: a new wire protocol is a new codec
// file plus one registration entry, with zero shell changes.

type WsBridgeLog = (level: "debug" | "info" | "warn", message: string) => void;

export interface WsBridgeSession {
    /** A client frame arrived. */
    onMessage(data: Buffer, binary: boolean): void;
    /** The client socket closed; release session-owned resources. */
    onClose(code: number): void;
    /** True when an exchange or warmup is actively in flight on this socket. */
    isBusy?(): boolean;
    /** Begin graceful drain for server shutdown. When an exchange is actively in
     *  flight, refuse new turns, let the active turn finish delivering its
     *  terminal frame, then clean up and invoke `onDrained` (returning `true`).
     *  When idle, clean up immediately and return `false`. */
    drain?(reason: string, onDrained: () => void): boolean;
    /** The server is shutting down; fail in-flight exchanges and drop upstream transports. */
    shutdown(reason: string): void;
}

export interface WsBridgeContext {
    /** Per-connection labeled logger (connection id + conversation id). */
    log: WsBridgeLog;
    /** The upgraded client socket. */
    peer: WebSocket;
    /** The original HTTP upgrade request (headers reused for envelope reconstruction). */
    source: http.IncomingMessage;
    /** Upstream URL the codec extracted from the request path. */
    upstreamUrl: string;
    /** The ACP request pipeline entry point (compression, preflight, tools, usage). */
    dispatch: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
    /** The codec that claimed this upgrade (per-protocol transport policy). */
    codec: WsBridgeCodec;
    /** #300/#3073: this server's per-instance identity. Codecs that own their
     *  upstream WebSocket transport stamp it into x-bili-hop on EVERY upstream
     *  handshake — probe and turns alike — so a chained bili sees one
     *  consistent processor marker instead of marker-less probes. */
    instanceId?: string;
}

export interface WsBridgeCodec {
    /** Log label and admission identity, e.g. "responses-ws". */
    name: string;
    /**
     * Required `x-bili-plugin` marker value (bili plugin lane identity).
     * Prefix-lane codecs (no plugin marker on the wire) omit this and admit
     * on their transport headers instead — same trust level as prefix-mode
     * HTTP: loopback client, conversation header, tunnel-guarded upstream.
     */
    pluginMarker?: string;
    /**
     * Header carrying the client's conversation id. Defaults to the plugin
     * lane header; prefix-lane codecs point this at their client's own
     * session header (e.g. codex sends `session-id`).
     */
    conversationHeader?: string;
    /** Additional accepted conversation-header spellings (e.g. `session_id`). */
    conversationHeaders?: readonly string[];
    /** Return the upstream URL when this codec claims the upgrade path, else undefined. */
    matchUpgrade(url: string | undefined): string | undefined;
    /**
     * Clients of this codec may send an explicit `stream: true` flag inside
     * response.create frames. Default keeps the strict policy — the flag must
     * not appear at all (opencode frames carry no stream field; the lane adds
     * its own). Codex always sends stream:true, so its codec opts in.
     */
    readonly allowStreamFlag?: boolean;
    /** Per-connection session factory; log the "connected" line from here. */
    createSession(context: WsBridgeContext): WsBridgeSession;
}

const forceCloseByServer = new WeakMap<http.Server, () => void>();
const activeCountByServer = new WeakMap<http.Server, () => number>();

/** Immediately terminate all live/draining WebSocket sessions attached to
 *  `server` (used by hard shutdown backstops after graceful drain expires). */
export function forceCloseWebSockets(server: http.Server): void {
    forceCloseByServer.get(server)?.();
}

/** Count active (busy/draining) WebSocket sessions attached to `server`,
 *  including `generate: false` warmups and pre-`acquireInFlight` turns so
 *  `performSelfRestart` never force-closes active WS work prematurely. */
export function wsBridgeActiveCount(server: http.Server): number {
    return activeCountByServer.get(server)?.() ?? 0;
}

const WS_DRAIN_CLOSE_GRACE_MS = 500;

export function installWebSocketBridge(
    server: http.Server,
    dispatch: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
    log: (level: string, message: string) => void,
    codecs: readonly WsBridgeCodec[],
    /** #2124: whether a WS-upstream destination's egress leaves through an upstream proxy (its hostname is then resolved remotely by that proxy, not the local resolver). */
    isEgressProxied?: (destinationUrl: string) => boolean,
    /** #300/#3073: this server's per-instance identity for the x-bili-hop chain stamp (see WsBridgeContext.instanceId). */
    instanceId?: string,
): (req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean {
    // ws 8.22 coerces maxPayload to a signed int32 in Receiver. Passing the
    // 5 GiB default directly turns it into 1 GiB. Start with a bounded cap
    // even on an incompatible receiver and restore the full budget below.
    const receiveLimit = limitsReceiveBytes();
    const receiverCap = Math.min(receiveLimit, 0x7fff_ffff);
    const wss = new WebSocketServer({ noServer: true, maxPayload: receiverCap, perMessageDeflate: false });
    const sessions = new Set<{ session: WsBridgeSession; peer: WebSocket }>();
    const draining = new Set<{ session: WsBridgeSession; peer: WebSocket }>();
    const pendingUpgrades = new Set<Duplex>();
    let closing = false;
    const stopPendingUpgrades = (): void => {
        closing = true;
        for (const socket of pendingUpgrades) socket.destroy();
        pendingUpgrades.clear();
    };
    const closeDrainedPeer = (entry: { session: WsBridgeSession; peer: WebSocket }): void => {
        draining.delete(entry);
        sessions.delete(entry);
        const { peer } = entry;
        if (peer.readyState === WebSocket.OPEN) {
            try {
                peer.close(1001, "server shutting down");
            } catch {
                peer.terminate();
                return;
            }
            const timer = setTimeout(() => {
                if (peer.readyState !== WebSocket.CLOSED) peer.terminate();
            }, WS_DRAIN_CLOSE_GRACE_MS);
            timer.unref?.();
            peer.once("close", () => clearTimeout(timer));
        } else if (peer.readyState !== WebSocket.CLOSED) {
            peer.terminate();
        }
    };
    const forceCloseAll = (): void => {
        stopPendingUpgrades();
        const all = new Set([...sessions, ...draining]);
        sessions.clear();
        draining.clear();
        for (const { session, peer } of all) {
            session.shutdown("server-close");
            peer.terminate();
        }
        for (const peer of wss.clients) peer.terminate();
    };
    forceCloseByServer.set(server, forceCloseAll);
    activeCountByServer.set(server, () => {
        let active = draining.size;
        for (const { session } of sessions) {
            if (typeof session.isBusy === "function" && session.isBusy()) active += 1;
        }
        return active;
    });
    const origCloseAllConnections = server.closeAllConnections?.bind(server);
    if (origCloseAllConnections !== undefined) {
        server.closeAllConnections = () => {
            forceCloseAll();
            origCloseAllConnections();
        };
    }
    let connectionId = 0;
    const close = server.close.bind(server);
    server.close = callback => {
        stopPendingUpgrades();
        const live = [...sessions];
        sessions.clear(); // exactly-once: the 'close' event backstop below must not re-run
        for (const entry of live) {
            const { session, peer } = entry;
            if (typeof session.drain === "function" && session.drain("server-close", () => closeDrainedPeer(entry))) {
                draining.add(entry);
            } else {
                session.shutdown("server-close");
                peer.terminate();
            }
        }
        for (const peer of wss.clients) {
            let isDrainingPeer = false;
            for (const entry of draining) {
                if (entry.peer === peer) { isDrainingPeer = true; break; }
            }
            if (!isDrainingPeer) peer.terminate();
        }
        return close(callback);
    };
    server.on("listening", () => {
        // Re-arm WS upgrades if the server re-listens after a port-ladder retry
        // or an aborted performSelfRestart (`resumeListening`).
        closing = false;
    });
    server.on("close", () => {
        // Terminate any remaining WS sockets, but keep the `{ noServer: true }`
        // WebSocketServer instance intact so a subsequent `server.listen(...)`
        // (port-ladder retry or aborted self-restart) does not brick all future
        // WebSocket upgrades for the lifetime of the process.
        forceCloseAll();
    });
    return (source, socket, head) => {
        const admitted = isLoopbackAddress(source.socket.remoteAddress);
        const claim = admitted ? codecs.flatMap(candidate => {
            const headerNames = candidate.conversationHeaders ?? [candidate.conversationHeader ?? "x-bili-plugin-conversation"];
            let conversationId = "";
            for (const name of headerNames) {
                const conversation = source.headers[name];
                if (typeof conversation === "string" && conversation.trim().length > 0) {
                    conversationId = conversation;
                    break;
                }
            }
            if (conversationId.trim().length === 0) return [];
            if (candidate.pluginMarker !== undefined && source.headers["x-bili-plugin"] !== candidate.pluginMarker) return [];
            const upstream = candidate.matchUpgrade(source.url);
            return upstream === undefined ? [] : [{ codec: candidate, upstream, conversationId }];
        })[0] : undefined;
        if (!claim) return false;
        if (closing) { socket.destroy(); return true; }
        const { codec, upstream, conversationId } = claim;
        // HTTP has already handed this socket to the upgrade listener, but it
        // is not a WebSocket client until async destination admission finishes.
        // Keep it in the shutdown set throughout that gap, including DNS waits.
        pendingUpgrades.add(socket);
        const forgetPending = (): void => { pendingUpgrades.delete(socket); };
        socket.once("close", forgetPending);
        // Stamp the codec name onto the upgrade request BEFORE the session is
        // created: codecs rebuild in-process HTTP envelopes from `source`, so
        // every envelope inherits this marker and the request pipeline can tell
        // a WS-lane envelope from an omp-style HTTP request (#1897 demotion
        // must not fire here — this lane IS the conversation mainline, and its
        // side requests are identified by the #1699 persona header instead).
        source.headers["x-bili-ws-lane"] = codec.name;
        void (async () => {
            const verdict = await checkTunnelDestination(upstream, { selfPort: source.socket.localPort, clientLoopback: true, allowlist: tunnelAllowlistFromEnv(), egressProxied: isEgressProxied?.(upstream) });
            if (closing || socket.destroyed) return;
            if (!verdict.ok) {
                socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
                return;
            }
            wss.handleUpgrade(source, socket, head, peer => {
                if (receiveLimit > receiverCap) {
                    // setSocket has constructed the receiver. No input is
                    // dispatched until after this synchronous callback.
                    const receiver = (peer as unknown as { _receiver?: { _maxPayload?: number } })._receiver;
                    if (receiver?._maxPayload === receiverCap) receiver._maxPayload = receiveLimit;
                    else if (receiver?._maxPayload !== receiveLimit) {
                        log("warn", `[${codec.name}] ws receiver does not expose a compatible maxPayload, using ${receiverCap} bytes`);
                    }
                }
                const label = `[${codec.name}] [conn=${++connectionId}] [session=${JSON.stringify(conversationId.slice(0, 128))}]`;
                const trace: WsBridgeLog = (level, message) => log(level, `${label} ${message}`);
                const session = codec.createSession({ log: trace, peer, source, upstreamUrl: upstream, dispatch, codec, instanceId });
                const entry = { session, peer };
                sessions.add(entry);
                peer.on("error", () => {});
                peer.on("close", (code: number) => {
                    session.onClose(code);
                    sessions.delete(entry);
                    draining.delete(entry);
                });
                peer.on("message", (data: Buffer, binary: boolean) => session.onMessage(data, binary));
            });
        })().catch((err) => {
            log("warn", `[${codec.name}] upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
            if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        }).finally(() => {
            forgetPending();
            socket.off("close", forgetPending);
        });
        return true;
    };
}
