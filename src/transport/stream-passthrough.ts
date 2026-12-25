import type http from "node:http";

/** Pure streaming transport layer — strictly ZERO imports from compression,
 *  summarization, preflight, or storage modules. Handles raw byte pumping,
 *  backpressure, and optional pure byte/text transforms decoupled from any
 *  session mutation or summary execution. */
export async function pipeReadableToResponse(
    source: ReadableStream<Uint8Array>,
    res: http.ServerResponse,
    opts?: {
        signal?: AbortSignal;
        onChunk?: (chunk: Uint8Array) => Uint8Array | null;
        onFirstByte?: () => void;
    },
): Promise<{ bytesWritten: number; chunks: number }> {
    const reader = source.getReader();
    let bytesWritten = 0;
    let chunks = 0;
    let sawFirst = false;
    let completed = false;
    const cancel = (): void => { void reader.cancel().catch(() => {}); };
    res.once("close", cancel);
    res.once("error", cancel);
    try {
        if (res.destroyed || res.writableEnded) return { bytesWritten, chunks };
        for (;;) {
            if (opts?.signal?.aborted || res.destroyed || res.writableEnded) {
                break;
            }
            const { done, value } = await reader.read();
            if (done) {
                completed = true;
                break;
            }
            if (!value || value.byteLength === 0) continue;
            if (res.destroyed || res.writableEnded) break;
            if (!sawFirst) {
                sawFirst = true;
                opts?.onFirstByte?.();
            }
            const out = opts?.onChunk ? opts.onChunk(value) : value;
            if (!out || out.byteLength === 0) continue;
            bytesWritten += out.byteLength;
            chunks += 1;
            const ok = res.write(Buffer.from(out));
            if (!ok && !res.destroyed && !res.writableEnded) {
                await new Promise<void>((resolve) => {
                    const onDone = () => {
                        res.removeListener("drain", onDone);
                        res.removeListener("close", onDone);
                        res.removeListener("error", onDone);
                        resolve();
                    };
                    res.once("drain", onDone);
                    res.once("close", onDone);
                    res.once("error", onDone);
                });
            }
        }
    } finally {
        res.removeListener("close", cancel);
        res.removeListener("error", cancel);
        if (!completed) cancel();
        reader.releaseLock();
    }
    return { bytesWritten, chunks };
}
