import http from "node:http";
import { maskUrlForLog } from "../log-mask.js";
import { abortRequest } from "../request-abort.js";
import {
    preflightHoldGraceMs as knobPreflightHoldGraceMs,
    requestWatchdogBudgetMs as knobRequestWatchdogBudgetMs,
    streamKeepAliveMs as knobStreamKeepAliveMs,
} from "../knobs.js";
import { wrapV1ResponseJson, wrapV1SseFrame } from "../v1internal.js";
import { createSseFramer } from "../sse-util.js";

/** Symbol allowing non-SSE synthetic responses (e.g. `ResponsesWsResponse`)
 *  to opt out of `: bili-keepalive\n\n` SSE comment injection. */
export const SKIP_SSE_KEEPALIVE_PROP = Symbol.for("bili.skipSseKeepalive");

const PREFLIGHT_KEEPALIVE_MS = 15_000;

let requestWatchdogDelayOverrideMs: number | null = null;
let requestWatchdogRearmCount = 0;

export function requestWatchdogBudgetMs(): number {
    return knobRequestWatchdogBudgetMs();
}

export function _setRequestWatchdogDelayForTest(ms: number | null): void {
    requestWatchdogDelayOverrideMs = ms;
}

export function _requestWatchdogRearmCountForTest(): number {
    return requestWatchdogRearmCount;
}

export function _resetRequestWatchdogSeamsForTest(): void {
    requestWatchdogDelayOverrideMs = null;
    requestWatchdogRearmCount = 0;
}

function toUtf8String(chunk: unknown): string {
    if (typeof chunk === "string") return chunk;
    if (chunk == null) return "";
    if (Buffer.isBuffer(chunk)) return chunk.toString("utf8");
    return Buffer.from(chunk as Uint8Array).toString("utf8");
}

function pickWriteCallback(a?: unknown, b?: unknown): (() => void) | undefined {
    if (typeof a === "function") return a as () => void;
    if (typeof b === "function") return b as () => void;
    return undefined;
}

function endsWithNewline(chunk: unknown): boolean | undefined {
    if (typeof chunk === "string") {
        return chunk.length > 0 ? chunk.endsWith("\n") : undefined;
    }
    if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        return chunk.length > 0 ? chunk[chunk.length - 1] === 0x0a : undefined;
    }
    return undefined;
}

/** Single unified owner of response write interception (watchdog idle timer,
 *  SSE line-boundary keepalive comments, preflight hold, and v1internal SSE/JSON
 *  framing). Installs at most ONE `res.write`/`res.end` hook per ServerResponse
 *  via a WeakMap, eliminating stacked monkey-patches and ad-hoc Symbol hacks. */
class ResponseSink {
    private static readonly registry = new WeakMap<http.ServerResponse, ResponseSink>();

    private readonly rawWrite: typeof http.ServerResponse.prototype.write;
    private readonly rawEnd: typeof http.ServerResponse.prototype.end;
    private atLineBoundary = true;
    private watchdogTimer: NodeJS.Timeout | undefined;
    private watchdogRearm: (() => void) | undefined;
    private keepaliveStop: (() => void) | undefined;
    private v1FramingEnabled = false;
    private v1Decoder: InstanceType<typeof TextDecoder> | undefined;
    private v1Framer: ReturnType<typeof createSseFramer> | undefined;
    private v1EmittedSse = false;

    private decodeV1Chunk(chunk: unknown, final = false): string {
        if (!this.v1Decoder) this.v1Decoder = new TextDecoder("utf-8");
        if (typeof chunk === "string") {
            return final ? chunk + this.v1Decoder.decode() : chunk;
        }
        if (chunk == null) {
            return final ? this.v1Decoder.decode() : "";
        }
        const bytes = Buffer.isBuffer(chunk) ? chunk : (chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8"));
        return this.v1Decoder.decode(bytes, { stream: !final });
    }

    private constructor(private readonly res: http.ServerResponse) {
        this.rawWrite = typeof res.write === "function"
            ? res.write.bind(res)
            : ((() => true) as unknown as typeof http.ServerResponse.prototype.write);
        this.rawEnd = typeof res.end === "function"
            ? res.end.bind(res)
            : ((() => res) as unknown as typeof http.ServerResponse.prototype.end);

        res.write = ((chunk?: unknown, a?: unknown, b?: unknown): boolean => {
            if (this.watchdogRearm) {
                this.watchdogRearm();
                requestWatchdogRearmCount += 1;
            }
            if (this.v1FramingEnabled) {
                const cb = pickWriteCallback(a, b);
                if (chunk == null) {
                    if (cb) setImmediate(cb);
                    return true;
                }
                if (!this.v1Framer) this.v1Framer = createSseFramer();
                const text = this.decodeV1Chunk(chunk, false);
                let out = "";
                for (const frame of this.v1Framer.push(text)) {
                    if (frame.trim().length > 0) {
                        this.v1EmittedSse = true;
                        out += wrapV1SseFrame(frame) + "\n\n";
                    }
                }
                if (out.length > 0) {
                    this.observeBoundary(out);
                    return this.rawWrite(out, cb);
                }
                if (cb) setImmediate(cb);
                return true;
            }
            this.observeBoundary(chunk);
            return this.rawWrite(chunk as Parameters<typeof this.rawWrite>[0], a as never, b as never);
        }) as typeof res.write;

        res.end = ((chunk?: unknown, a?: unknown, b?: unknown): http.ServerResponse => {
            if (this.v1FramingEnabled) {
                const cb = pickWriteCallback(a, b);
                if (!this.v1Framer) this.v1Framer = createSseFramer();
                const text = this.decodeV1Chunk(chunk, true);
                let out = "";
                if (text.length > 0) {
                    for (const frame of this.v1Framer.push(text)) {
                        if (frame.trim().length > 0) {
                            this.v1EmittedSse = true;
                            out += wrapV1SseFrame(frame) + "\n\n";
                        }
                    }
                }
                for (const tail of this.v1Framer.finish()) {
                    if (tail.trim().length === 0) continue;
                    const isSse = this.v1EmittedSse || /(^|\n)\s*data:/.test(tail);
                    const wrapped = isSse
                        ? wrapV1SseFrame(tail) + "\n\n"
                        : wrapV1ResponseJson(tail);
                    out += wrapped;
                }
                this.v1Framer = undefined;
                this.v1Decoder = undefined;
                if (out.length > 0) {
                    this.observeBoundary(out);
                    this.rawWrite(out);
                }
                return cb ? this.rawEnd(cb) : this.rawEnd();
            }
            return this.rawEnd(chunk as Parameters<typeof this.rawEnd>[0], a as never, b as never);
        }) as typeof res.end;

        res.once("close", () => this.dispose());
    }

    static for(res: http.ServerResponse): ResponseSink {
        let sink = ResponseSink.registry.get(res);
        if (!sink) {
            sink = new ResponseSink(res);
            ResponseSink.registry.set(res, sink);
        }
        return sink;
    }

    private observeBoundary(chunk: unknown): void {
        try {
            const nl = endsWithNewline(chunk);
            if (nl !== undefined) this.atLineBoundary = nl;
        } catch {
            /* observation must never break writes */
        }
    }

    /** Write synthetic keepalive bytes directly to the socket without re-arming
     *  the request idle watchdog (so a hung upstream cannot keep the watchdog
     *  alive forever). */
    writeKeepalive(data: string): void {
        this.rawWrite(data);
    }

    armWatchdog(req: http.IncomingMessage, log: (level: string, msg: string) => void): void {
        const budgetMs = requestWatchdogBudgetMs();
        if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
        const startedAt = Date.now();
        const fire = (): void => {
            this.watchdogTimer = undefined;
            if (this.res.writableEnded || this.res.destroyed || !this.res.socket || this.res.socket.destroyed) return;
            const secs = Math.round((Date.now() - startedAt) / 1000);
            log("error", `[watchdog] ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} produced no output for ${secs}s (idle budget ${Math.round(budgetMs / 1000)}s) — closing the request so the client can fail fast instead of hanging forever`);
            abortRequest(this.res);
            try {
                if (!this.res.headersSent) {
                    this.res.writeHead(504, { "content-type": "application/json", "connection": "close" });
                    this.rawEnd(JSON.stringify({ error: { type: "gateway_timeout", message: `billion-context watchdog: no output within ${Math.round(budgetMs / 1000)}s; retry the request` } }));
                } else if (!this.res.writableEnded) {
                    this.rawEnd();
                }
            } catch { /* client already gone */ }
        };
        const arm = (): void => {
            if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
            this.watchdogTimer = setTimeout(fire, requestWatchdogDelayOverrideMs ?? budgetMs);
            this.watchdogTimer.unref?.();
        };
        this.watchdogRearm = arm;
        arm();
    }

    beginStreamKeepalive(sid: string, log: (level: string, msg: string) => void): void {
        const idleMs = knobStreamKeepAliveMs();
        if (idleMs <= 0 || this.res.destroyed || this.res.writableEnded) return;
        if ((this.res as unknown as Record<symbol, unknown>)[SKIP_SSE_KEEPALIVE_PROP] === true) return;
        const sock = this.res.socket;
        if (!sock) return;
        // Stop any earlier keepalive interval before re-arming.
        this.keepaliveStop?.();
        let baseline = sock.bytesWritten;
        let lastActivityAt = Date.now();
        let warned = false;
        let stopped = false;
        const stop = (): void => {
            if (stopped) return;
            stopped = true;
            clearInterval(iv);
            if (this.keepaliveStop === stop) this.keepaliveStop = undefined;
        };
        this.keepaliveStop = stop;
        const iv = setInterval(() => {
            try {
                if (this.res.destroyed || this.res.writableEnded || !this.res.socket) {
                    stop();
                    return;
                }
                const now = Date.now();
                const written = this.res.socket.bytesWritten;
                if (written > baseline) {
                    baseline = written;
                    lastActivityAt = now;
                    return;
                }
                if (now - lastActivityAt < idleMs) return;
                if (!this.atLineBoundary) return;
                this.writeKeepalive(": bili-keepalive\n\n");
                lastActivityAt = now;
                baseline = this.res.socket.bytesWritten;
                if (!warned) {
                    warned = true;
                    log("info", `[${sid}] stream silent ${idleMs}ms — holding client with SSE keep-alive comments past its undici body timeout (#1647)`);
                }
            } catch {
                stop();
            }
        }, Math.max(50, Math.floor(idleMs / 3)));
        iv.unref?.();
    }

    beginPreflightHold(stream: boolean, sid: string, log: (level: string, msg: string) => void): (() => void) | undefined {
        if (this.res.headersSent || this.res.destroyed || this.res.writableEnded) return undefined;
        if ((this.res as unknown as Record<symbol, unknown>)[SKIP_SSE_KEEPALIVE_PROP] === true) return undefined;
        const keepAlive = stream ? ": bili-preflight\n\n" : " ";
        try {
            if (stream) {
                this.res.writeHead(200, {
                    "content-type": "text/event-stream",
                    "cache-control": "no-cache",
                    "x-accel-buffering": "no",
                    "x-bili-preflight": "compressing",
                });
            } else {
                this.res.writeHead(200, { "content-type": "application/json", "x-bili-preflight": "compressing" });
            }
        } catch {
            return undefined;
        }
        log("info", `[${sid}] preflight still running after ${knobPreflightHoldGraceMs()}ms grace — committed early ${stream ? "SSE" : "JSON"} headers + keep-alive to hold the client (#568)`);
        try {
            this.writeKeepalive(keepAlive);
        } catch { /* client gone */ }
        const iv = setInterval(() => {
            try {
                if (this.res.destroyed || this.res.writableEnded) {
                    clearInterval(iv);
                    return;
                }
                this.writeKeepalive(keepAlive);
            } catch {
                clearInterval(iv);
            }
        }, PREFLIGHT_KEEPALIVE_MS);
        iv.unref?.();
        return () => clearInterval(iv);
    }

    enableV1Framing(): void {
        this.v1FramingEnabled = true;
    }

    private dispose(): void {
        if (this.watchdogTimer) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = undefined;
        }
        this.watchdogRearm = undefined;
        this.keepaliveStop?.();
    }
}

export function armRequestWatchdog(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    ResponseSink.for(res).armWatchdog(req, log);
}

export function beginStreamKeepalive(res: http.ServerResponse, sid: string, log: (level: string, msg: string) => void): void {
    ResponseSink.for(res).beginStreamKeepalive(sid, log);
}

export function beginPreflightHold(res: http.ServerResponse, stream: boolean, sid: string, log: (level: string, msg: string) => void): (() => void) | undefined {
    return ResponseSink.for(res).beginPreflightHold(stream, sid, log);
}

export function installV1ResponseFramer(res: http.ServerResponse): void {
    ResponseSink.for(res).enableV1Framing();
}
