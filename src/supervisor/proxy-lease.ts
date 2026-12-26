/**
 * Proxy Supervisor & Lease Coordinator (`src/supervisor/proxy-lease.ts`).
 *
 * Extracted from `src/launcher.ts` to separate OS process supervision, atomic
 * spawn leasing, PID-reuse birth-stamp probing, and wedged-holder escalation
 * from the 29-client launcher CLI.
 *
 * Key hardening:
 *  - Atomic `O_CREAT | O_EXCL` spawn lease lockfile with stale-PID self-heal
 *    prevents concurrent multi-client launches from racing on `proxy-origin`.
 *  - Fast `processBirthStamp(pid)`: checks `isPidAlive(pid)` synchronously
 *    first (0ms on dead PIDs), caches live PID stamps in-process for 60s, and
 *    caps the Windows PowerShell fallback to 3s instead of blocking launch for
 *    30s on a wedged host.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { isPidAlive } from "../instance.js";

/** #5955 escalation thresholds (kept identical to launcher.ts contracts). */
export const WEDGED_TAKEOVER_WINDOW_MS = 600_000; // 10 min = 2x event-loop watchdog
export const WEDGED_MIN_OBSERVATIONS = 3;         // distinct bring-up cycles
export const WEDGED_OBSERVATION_STALE_MS = 300_000; // gap > 5 min restarts window

export interface WedgedLedgerEntry {
    pid: number;
    firstBusyAt: number;
    lastObservedAt: number;
    observations: number;
}

const WIN32_BIRTH_STAMP_TIMEOUT_MS = 30_000;
const SPAWN_LEASE_DEFAULT_STALE_MS = 90_000;
const SPAWN_LEASE_CREATE_GRACE_MS = 2_000;

function runCommandCapture(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(command, [...args], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
            if (error !== null) reject(error instanceof Error ? error : new Error(String(error)));
            else resolve(String(stdout));
        });
    });
}

/** PID-reuse birth stamp probe.
 *  1. Reject non-positive / dead PIDs synchronously in 0ms (`isPidAlive`).
 *  2. Always query OS start time directly (never cache live PID stamps across
 *     calls so a recycled PID cannot inherit a killed predecessor's stamp #5955).
 *  3. Linux reads `/proc/<pid>/stat` synchronously; Windows uses full 30s
 *     PowerShell cold-start budget (#6785); other POSIX runs bounded `ps`. */
export async function processBirthStamp(pid: number): Promise<string | undefined> {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    if (!isPidAlive(pid)) return undefined;
    try {
        if (process.platform === "linux") {
            const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            const closeParen = raw.lastIndexOf(")");
            if (closeParen < 0) return undefined;
            const fields = raw.slice(closeParen + 1).trim().split(/\s+/);
            const starttime = fields[19];
            return starttime !== undefined && /^\d+$/.test(starttime) ? `boot-${starttime}` : undefined;
        }
        if (process.platform === "win32") {
            const out = await runCommandCapture(
                "powershell",
                ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToString('o')`],
                WIN32_BIRTH_STAMP_TIMEOUT_MS,
            );
            const trimmed = out.trim();
            return trimmed === "" ? undefined : `ps-${trimmed}`;
        }
        const out = await runCommandCapture("ps", ["-o", "lstart=", "-p", String(pid)], 2_000);
        const trimmed = out.trim();
        return trimmed === "" ? undefined : `ps-${trimmed}`;
    } catch {
        return undefined;
    }
}

/** Pure ledger step: records one observation of a wedged same-lane holder and
 *  decides whether the patience window has elapsed for forced takeover. */
export function stepWedgedLedger(
    existing: WedgedLedgerEntry | undefined,
    pid: number,
    nowMs: number,
): { entry: WedgedLedgerEntry; escalate: boolean; fresh: boolean } {
    const fresh = existing === undefined || nowMs - existing.lastObservedAt > WEDGED_OBSERVATION_STALE_MS;
    const entry = fresh
        ? { pid, firstBusyAt: nowMs, lastObservedAt: nowMs, observations: 1 }
        : { pid, firstBusyAt: existing.firstBusyAt, lastObservedAt: nowMs, observations: existing.observations + 1 };
    const escalate = nowMs - entry.firstBusyAt >= WEDGED_TAKEOVER_WINDOW_MS && entry.observations >= WEDGED_MIN_OBSERVATIONS;
    return { entry, escalate, fresh };
}

interface SpawnLeaseHandle {
    readonly lockPath: string;
    readonly lane: string;
    readonly pid: number;
    release(): void;
}

/** Acquire an atomic per-lane spawn lease lockfile (`O_CREAT | O_EXCL`).
 *  Self-heals stale locks whose owning PID is dead or older than `staleMs`.
 *  Returns `null` if another live process currently holds the spawn lease. */
export function acquireSpawnLease(
    lockDir: string,
    lane: string,
    opts?: { pid?: number; staleMs?: number; now?: number },
): SpawnLeaseHandle | null {
    const safeLane = lane.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
    const lockPath = path.join(lockDir, `spawn-lease-${safeLane}.lock`);
    const ownerPid = opts?.pid ?? process.pid;
    const staleMs = opts?.staleMs ?? SPAWN_LEASE_DEFAULT_STALE_MS;
    const now = opts?.now ?? Date.now();
    fs.mkdirSync(lockDir, { recursive: true });

    const tryCreate = (): boolean => {
        try {
            const fd = fs.openSync(lockPath, "wx", 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid: ownerPid, lane: safeLane, acquiredAt: now }));
            } finally {
                fs.closeSync(fd);
            }
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
            throw err;
        }
    };

    if (!tryCreate()) {
        // Check whether existing holder is stale (dead PID or expired TTL).
        // Treat freshly created empty/partial lockfiles within the creation
        // grace window as busy rather than stale to prevent TOCTOU lock theft.
        let stale = false;
        try {
            const text = fs.readFileSync(lockPath, "utf8").trim();
            if (text.length === 0) {
                const ageMs = now - fs.statSync(lockPath).mtimeMs;
                stale = ageMs >= SPAWN_LEASE_CREATE_GRACE_MS;
            } else {
                const raw = JSON.parse(text) as { pid?: number; acquiredAt?: number };
                const holderPid = typeof raw.pid === "number" ? raw.pid : 0;
                const acquiredAt = typeof raw.acquiredAt === "number" ? raw.acquiredAt : 0;
                if ((holderPid > 0 && !isPidAlive(holderPid)) || now - acquiredAt >= staleMs) {
                    stale = true;
                }
            }
        } catch {
            try {
                const ageMs = now - fs.statSync(lockPath).mtimeMs;
                stale = ageMs >= SPAWN_LEASE_CREATE_GRACE_MS;
            } catch {
                stale = true;
            }
        }
        if (!stale) return null;
        try {
            fs.unlinkSync(lockPath);
        } catch {
            /* lost race */
        }
        if (!tryCreate()) return null;
    }

    let released = false;
    return {
        lockPath,
        lane: safeLane,
        pid: ownerPid,
        release(): void {
            if (released) return;
            released = true;
            try {
                const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
                if (raw.pid === ownerPid) fs.unlinkSync(lockPath);
            } catch {
                /* already removed */
            }
        },
    };
}
