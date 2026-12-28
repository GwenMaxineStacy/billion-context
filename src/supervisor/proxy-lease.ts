/**
 * Proxy Supervisor & Lease Coordinator (`src/supervisor/proxy-lease.ts`).
 *
 * Extracted from `src/launcher.ts` to separate OS process supervision, atomic
 * spawn leasing, PID-reuse birth-stamp probing, and wedged-holder escalation
 * from the 29-client launcher CLI.
 *
 * Key hardening:
 *  - Exclusive spawn lease publication with stale-PID self-heal
 *    prevents concurrent multi-client launches from racing on `proxy-origin`.
 *  - Recheck live PID birth stamps without caching across observations.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { isPidAlive } from "../instance.js";
import { randomUUID } from "node:crypto";
import { claimOwnerAlive, FileClaimBusy, publicationReleased, publishExclusiveSync, releasePublication, removeFileIfUnchanged } from "../write-all.js";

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
    isCurrent(): boolean;
    release(): void;
}

/** A live owner keeps its lease even if suspended past the startup budget.
 * Age only applies to malformed legacy publications without a usable PID. */
export function acquireSpawnLease(
    lockDir: string,
    lane: string,
    opts?: { pid?: number; staleMs?: number; now?: number },
): SpawnLeaseHandle | null {
    const safeLane = lane.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
    const lockPath = path.join(lockDir, `spawn-lease-${safeLane}.lock`);
    const ownerPid = opts?.pid ?? process.pid;
    const now = opts?.now ?? Date.now();
    fs.mkdirSync(lockDir, { recursive: true });

    const token = randomUUID();
    const content = JSON.stringify({ pid: ownerPid, lane: safeLane, acquiredAt: now, token });
    const tryCreate = () => {
        try { return publishExclusiveSync(lockPath, content, 0o600); }
        catch (err) {
            if (err instanceof FileClaimBusy) return false;
            throw err;
        }
    };

    // An unreadable lease is not evidence of a dead peer. Legacy writers
    // publish in place, so keep the creation grace for partial JSON.
    const stale = (text: string): boolean => {
        try {
            const raw = JSON.parse(text);
            if (Number.isSafeInteger(raw?.pid) && raw.pid > 0 && raw.pid <= 0x7fffffff) {
                return !claimOwnerAlive(raw.pid) || publicationReleased(lockPath, text);
            }
        } catch { /* partial legacy writer */ }
        return now - fs.statSync(lockPath).mtimeMs >= (opts?.staleMs ?? SPAWN_LEASE_CREATE_GRACE_MS);
    };
    if (!tryCreate()) {
        try {
            const raw = fs.readFileSync(lockPath, "utf8");
            if (!stale(raw) || !removeFileIfUnchanged(lockPath, raw, stale)) return null;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (!tryCreate()) return null;
    }

    let released = false;
    return {
        lockPath,
        lane: safeLane,
        pid: ownerPid,
        isCurrent(): boolean {
            if (released) return false;
            try { return fs.readFileSync(lockPath, "utf8") === content; }
            catch { return false; }
        },
        release(): void {
            if (released) return;
            released = true;
            releasePublication(lockPath, raw => raw === content);
        },
    };
}
