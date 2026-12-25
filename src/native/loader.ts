import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface NativeRescaleRequest {
    mime: string;
    data: Buffer;
    maxDim: number;
}

interface NativeRescaleOutput {
    data: Buffer;
    width: number;
    height: number;
    origWidth: number;
    origHeight: number;
    origBytes: number;
    newBytes: number;
    mime: string;
}

export interface NativeTurnOutput {
    body: Buffer;
    inputMessages: number;
    outputMessages: number;
    newlyAssignedRefs: number;
    prunedMessages: number;
    activeBlocks: number;
    totalTokens: number;
    invariantOk: boolean;
}

export interface NativeSessionArenaInstance {
    seedFromJson(jsonBuf: Buffer): void;
    processOpenaiTurnBuffer(bodyBuf: Buffer, cfgJson?: string): NativeTurnOutput;
    applyBlockJson(blockJson: Buffer): string;
    refCount(): number;
    blockCount(): number;
    maxRefIndex(): number;
}

interface NativeCoreBindings {
    nativeAbiVersion(): number;
    countTokensCjk(text: string): number;
    countTokensCjkBuffer(buf: Buffer): number;
    sha256Hex(buf: Buffer): string;
    sha256Raw(buf: Buffer): Buffer;
    sha256BatchHexNative(items: Buffer[]): string[];
    refToIndex(raw: string): number | null;
    stripOwnAcpTagNative(text: string, ownRef: string): string;
    stripEchoedAcpTagsNative(text: string): string;
    jsonEscapedUtf8Len(buf: Buffer): number;
    compactJsonBuffer(buf: Buffer): Buffer;
    projectResponsesBuffer(buf: Buffer): Buffer;
    rescaleImage(mime: string, data: Buffer, maxDim: number): NativeRescaleOutput | null;
    rescaleImagesBatchAsync(items: NativeRescaleRequest[]): Promise<Array<NativeRescaleOutput | null>>;
    egressReplayJson(baseJson: Buffer, opsJson: Buffer): Buffer;
    NativeSessionArena: new () => NativeSessionArenaInstance;
}

function platformBinaryName(): string {
    const plat = process.platform;
    const arch = process.arch;
    if (plat === "win32") return `bili-core.win32-${arch}-msvc.node`;
    if (plat === "darwin") return `bili-core.darwin-${arch}.node`;
    return `bili-core.${plat}-${arch}-gnu.node`;
}

function candidateBinaryPaths(): string[] {
    const candidates: string[] = [];
    const envPath = process.env.BILI_NATIVE_CORE_PATH;
    if (typeof envPath === "string" && envPath.trim().length > 0) {
        candidates.push(path.resolve(envPath.trim()));
    }
    const filename = platformBinaryName();
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Covers both source layout (src/native/loader.ts -> ../../native/)
    // and bundled layout (dist/chunks/bili-*.js -> ../../native/ and dist/*.js -> ../native/).
    candidates.push(path.resolve(here, "..", "..", "native", filename));
    candidates.push(path.resolve(here, "..", "native", filename));
    candidates.push(path.resolve(process.cwd(), "native", filename));
    return candidates;
}

let resolved: NativeCoreBindings | null | undefined = undefined;
let resolvedPath: string | null = null;
let lastLoadError: string | null = null;

/** Lazily load the optional Rust N-API native core (`bili-core.<platform>.node`).
 *  Uses opaque runtime `createRequire` indirection so `dist/` stays 100%
 *  self-contained (KDD #1, passes `check-dist-external.mjs`) and transparently
 *  falls back to pure TypeScript whenever the native binary is absent or
 *  `BILI_DISABLE_NATIVE_CORE=1` is set. */
export function loadNativeCore(): NativeCoreBindings | null {
    if (process.env.BILI_DISABLE_NATIVE_CORE === "1") return null;
    if (resolved !== undefined) return resolved;

    const req = createRequire(import.meta.url);
    for (const candidate of candidateBinaryPaths()) {
        if (!existsSync(candidate)) continue;
        try {
            // Opaque runtime path keeps native addon invisible to static bundlers.
            const mod = req(candidate) as NativeCoreBindings;
            if (typeof mod?.nativeAbiVersion === "function" && mod.nativeAbiVersion() === 1) {
                resolved = mod;
                resolvedPath = candidate;
                lastLoadError = null;
                return resolved;
            }
        } catch (err) {
            lastLoadError = err instanceof Error ? err.message : String(err);
        }
    }
    resolved = null;
    resolvedPath = null;
    return null;
}

export function nativeCoreStatus(): { loaded: boolean; path: string | null; error: string | null } {
    const mod = loadNativeCore();
    return {
        loaded: mod !== null,
        path: mod !== null ? resolvedPath : null,
        error: mod !== null ? null : lastLoadError,
    };
}

export function _resetNativeLoaderForTest(): void {
    resolved = undefined;
    resolvedPath = null;
    lastLoadError = null;
}
