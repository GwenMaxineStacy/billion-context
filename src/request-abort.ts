import type http from "node:http";

const requestAborts = new WeakMap<http.ServerResponse, AbortController>();
const requestInterrupts = new WeakMap<http.ServerResponse, Set<() => void>>();

export function registerRequestAbort(res: http.ServerResponse, ac: AbortController): void {
    if (requestAborts.get(res)?.signal.aborted || res.destroyed || res.writableEnded || res.socket?.destroyed) ac.abort();
    requestAborts.set(res, ac);
}

export function unregisterRequestAbort(res: http.ServerResponse): void {
    requestAborts.delete(res);
}

export function peekRequestAbort(res: http.ServerResponse): AbortController | undefined {
    return requestAborts.get(res);
}

export function abortRequest(res: http.ServerResponse): boolean {
    const ac = requestAborts.get(res);
    if (!ac || ac.signal.aborted) return false;
    ac.abort();
    return true;
}

export function registerRequestInterrupt(res: http.ServerResponse, handler: () => void): () => void {
    let handlers = requestInterrupts.get(res);
    if (!handlers) {
        handlers = new Set();
        requestInterrupts.set(res, handlers);
    }
    handlers.add(handler);
    return () => {
        handlers?.delete(handler);
    };
}

export function interruptRequest(res: http.ServerResponse): boolean {
    const handlers = requestInterrupts.get(res);
    if (!handlers || handlers.size === 0) return false;
    for (const handler of [...handlers]) {
        try {
            handler();
        } catch {
            // best-effort
        }
    }
    return true;
}
