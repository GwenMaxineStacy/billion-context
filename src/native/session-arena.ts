import { defaultCountTokens } from "acp-kernel";
import { loadNativeCore, type NativeSessionArenaInstance, type NativeTurnOutput } from "./loader.js";

/** Fast CJK-aware token estimator:
 *  - For UTF-8 `Buffer` inputs: dispatches directly to Rust SWAR scanner (zero copy).
 *  - For JS UTF-16 `string` inputs: stays in zero-alloc `charCodeAt` loop to avoid
 *    UTF-16 -> UTF-8 FFI transcoding copy overhead. */
export function fastCountTokensCjk(input: string | Buffer): number {
    if (Buffer.isBuffer(input)) {
        if (input.length === 0) return 0;
        const native = loadNativeCore();
        if (native !== null) return native.countTokensCjkBuffer(input);
        return defaultCountTokens(input.toString("utf8"));
    }
    return defaultCountTokens(input);
}

/** Persistent per-session compression arena backed by Rust `NativeSessionArena`
 *  when the native addon is loaded. Returns `null` when running in pure-TS
 *  fallback mode so callers stay transparently on the TS kernel path. */
export class NativeSessionEngine {
    private constructor(private readonly arena: NativeSessionArenaInstance) {}

    static create(): NativeSessionEngine | null {
        const native = loadNativeCore();
        if (!native) return null;
        return new NativeSessionEngine(new native.NativeSessionArena());
    }

    seedFromJson(json: Buffer | string): void {
        const buf = Buffer.isBuffer(json) ? json : Buffer.from(json, "utf8");
        this.arena.seedFromJson(buf);
    }

    processOpenaiTurnBuffer(body: Buffer, cfg?: Record<string, unknown>): NativeTurnOutput {
        return this.arena.processOpenaiTurnBuffer(body, cfg ? JSON.stringify(cfg) : undefined);
    }

    applyBlock(block: Record<string, unknown>): string {
        return this.arena.applyBlockJson(Buffer.from(JSON.stringify(block), "utf8"));
    }

    stats(): { refCount: number; blockCount: number; maxRefIndex: number } {
        return {
            refCount: this.arena.refCount(),
            blockCount: this.arena.blockCount(),
            maxRefIndex: this.arena.maxRefIndex(),
        };
    }
}
