import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

/** Shared WAL protection and in-place cutover must agree through junctions. */
export function sameStorageDir(a: string, b: string): boolean {
    if (relative(a, b) === "") return true;
    try { return relative(realpathSync.native(a), realpathSync.native(b)) === ""; }
    catch (err) {
        // An explicit private open need not have a default sessions directory.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
    }
}

function alive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    try { process.kill(pid, 0); return true; }
    catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class ArchiveBusy extends Error {}

// Publish before scanning, as for claimV1. Each contender removes only its
// own unique name, including when two writers share a PID. Keep the claims
// flat so an idle archive contains only its JSONL logs.
export function claimArchive(file: string): { target: string; release: () => void } {
    // Resolve the parent exactly once. A dangling final symlink must not
    // create a second spelling of a log under a different claim.
    const resolved = join(realpathSync.native(dirname(file)), basename(file));
    const target = lstatSync(resolved, { throwIfNoEntry: false }) ? realpathSync.native(resolved) : resolved;
    const dir = dirname(target);
    const base = basename(target);
    const prefix = "." + (process.platform === "win32" ? base.toLowerCase() : base) + ".claim-";
    const name = prefix + process.pid + "-" + randomUUID();
    const path = join(dir, name);
    writeFileSync(path, "", { flag: "wx" });
    const release = () => {
        try { unlinkSync(path); } catch { /* a later scan can reap abandoned claims */ }
    };
    try {
        for (const other of readdirSync(dir)) {
            if (other === name || !other.startsWith(prefix)) continue;
            const match = /^(\d+)-[a-f0-9-]{36}$/.exec(other.slice(prefix.length));
            if (!match) continue;
            const pid = Number(match[1]);
            if (alive(pid)) throw new ArchiveBusy(`archive log busy (pid ${pid})`);
            try { unlinkSync(join(dir, other)); } catch { /* concurrent reaper */ }
        }
        return { target, release };
    } catch (error) {
        release();
        throw error;
    }
}

// The compatibility .lock represents the first live process only (#8167).
// Publish one distinct name per open before checking for conflicting opens.
// A maintenance operation checks BOTH roles, ordinary writers only maintenance.
// If two contenders overlap, at least the later scan sees the earlier claim.
// No two claimants ever clean up the same *new* name, even on PID reuse.
type Role = "writer" | "maintenance";
function peer(dbPath: string, role: Role | null, ignore?: string, skipPid?: number): number | null {
    const dir = dbPath + ".opens";
    let names: string[];
    try { names = readdirSync(dir); }
    catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
    for (const name of names) {
        if (name === ignore) continue;
        const match = /^(writer|maintenance)-(\d+)-[a-f0-9-]{36}$/.exec(name);
        if (!match) continue;
        const pid = Number(match[2]);
        if (!alive(pid)) {
            try { unlinkSync(join(dir, name)); } catch { /* another scan can reap it */ }
        } else if ((!role || role === match[1]) && pid !== skipPid) return pid;
    }
    return null;
}

export function liveWriterPid(dbPath: string, skipPid?: number, ownClaim?: string): number | null {
    const lock = dbPath + ".lock";
    if (existsSync(lock)) {
        try {
            const { pid } = JSON.parse(readFileSync(lock, "utf8"));
            if (pid !== skipPid && alive(pid)) return pid;
        } catch { /* legacy malformed or concurrently removed lock */ }
    }
    return peer(dbPath, "writer", ownClaim, ownClaim === undefined ? skipPid : undefined);
}

export function claimV1(dbPath: string, role: Role): (() => void) & { otherWriter: () => number | null } {
    const dir = dbPath + ".opens";
    mkdirSync(dir, { recursive: true });
    const name = `${role}-${process.pid}-${randomUUID()}`;
    const file = join(dir, name);
    writeFileSync(file, "", { flag: "wx" });
    const release = () => {
        try { unlinkSync(file); } catch { /* stale entries expire on process exit */ }
    };
    try {
        const pid = peer(dbPath, role === "writer" ? "maintenance" : null, name);
        if (pid !== null) {
            throw new Error(`[storage] refused: active v1 writer or maintenance (pid ${pid}) for ${dbPath}`);
        }
        // A PID can own several handles. Only this claim is ours to ignore.
        return Object.assign(release, { otherWriter: () => liveWriterPid(dbPath, process.pid, name) });
    } catch (err) {
        release();
        throw err;
    }
}
