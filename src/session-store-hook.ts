import type { MessageContentStore } from "acp-kernel";
import type { Session } from "./session.js";

type FileStorageMode = "legacy" | "shadow" | "full";

interface SessionStorePort {
    readonly enabled: boolean;
    boot(opts?: { maxSessions?: number; maxBytes?: number }): Promise<Map<string, Session>>;
    loadSync(id: string, meta?: { protocol?: string; upstreamOrigin?: string; label?: string }, target?: "complete" | "resident"): Session | null;
    loadAsync(id: string, meta?: { protocol?: string; upstreamOrigin?: string; label?: string }, target?: "complete" | "resident"): Promise<Session | null>;
    unifiedCcrFor(id: string): MessageContentStore | null;
    loadContentStore(session: Session): MessageContentStore | null;
    persistForkSession(parentId: string, session: Session): Promise<void>;
    onInFlightReleased(session: Session): void;
    onRawTailRestored(session: Session): void;
    scheduleSave(session: Session): void;
    flushSync(session: Session): boolean;
    forgetSessionTracking(id: string): void;
    flushAll(sessions: Iterable<Session>): Promise<void>;
}

const NOOP_STORE: SessionStorePort = {
    enabled: false,
    async boot() { return new Map(); },
    loadSync() { return null; },
    async loadAsync() { return null; },
    unifiedCcrFor() { return null; },
    loadContentStore() { return null; },
    async persistForkSession() {},
    onInFlightReleased() {},
    onRawTailRestored() {},
    scheduleSave() {},
    flushSync() { return true; },
    forgetSessionTracking() {},
    async flushAll() {},
};

let storeProvider: (() => SessionStorePort) | null = null;
let modeProvider: (() => FileStorageMode) | null = null;

/** Registered once by src/persist.ts at module initialization, breaking the
 *  runtime import cycle between src/session.ts and src/persist.ts. */
export function registerSessionStoreHooks(
    getStoreFn: () => SessionStorePort,
    getModeFn: () => FileStorageMode,
): void {
    storeProvider = getStoreFn;
    modeProvider = getModeFn;
}

export function getRegisteredSessionStore(): SessionStorePort {
    return storeProvider ? storeProvider() : NOOP_STORE;
}

export function getRegisteredFileStorageMode(): FileStorageMode {
    return modeProvider ? modeProvider() : "full";
}
