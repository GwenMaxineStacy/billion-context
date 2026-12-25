import { log as loggerLog } from "../logger.js";
import { withSessionLock, type Session } from "../session.js";

/** Decoupled execution seam between streaming transport and summarization.
 *  Streaming passthrough emits turn-completion observations and NEVER awaits
 *  background summarization HTTP I/O; background jobs run outside per-session
 *  locks with single-flight per-session coalescing and optimistic CAS commits
 *  guarded by `session.revisionEpoch`. */
interface BackgroundSummaryJob {
    readonly session: Session;
    readonly reason: string;
    /** Phase 1 (sync under lock): capture immutable work snapshot & revisionEpoch. */
    readonly prepare: () => { work: unknown; revision: number | undefined } | null;
    /** Phase 2 (async, UNLOCKED): execute network summarization I/O. */
    readonly execute: (work: unknown, signal: AbortSignal) => Promise<unknown>;
    /** Phase 3 (sync under lock): commit result iff revisionEpoch still matches. */
    readonly commit: (output: unknown) => void;
}

interface InFlightEntry {
    readonly controller: AbortController;
    readonly promise: Promise<void>;
    queued?: BackgroundSummaryJob;
}

export class SummarizationCoordinator {
    private readonly active = new Map<string, InFlightEntry>();
    private closed = false;

    /** Schedule a background summarization job for a session without blocking
     *  the calling transport stream. At most one job executes per session at a
     *  time; a subsequent trigger while running coalesces into a single pending
     *  follow-up slot. */
    schedule(job: BackgroundSummaryJob): boolean {
        if (this.closed) return false;
        const sid = job.session.id;
        const existing = this.active.get(sid);
        if (existing) {
            existing.queued = job;
            return false;
        }
        const controller = new AbortController();
        const entry: InFlightEntry = {
            controller,
            promise: this.runLoop(sid, job, controller),
        };
        this.active.set(sid, entry);
        return true;
    }

    private async runLoop(sid: string, initial: BackgroundSummaryJob, controller: AbortController): Promise<void> {
        let current: BackgroundSummaryJob | undefined = initial;
        try {
            while (current && !this.closed && !controller.signal.aborted) {
                const job = current;
                current = undefined;
                try {
                    const snapshot = await withSessionLock(job.session, () => job.prepare());
                    if (snapshot === null || this.closed || controller.signal.aborted) break;
                    const output = await job.execute(snapshot.work, controller.signal);
                    if (this.closed || controller.signal.aborted) break;
                    await withSessionLock(job.session, () => {
                        if (job.session.revisionEpoch !== snapshot.revision) {
                            loggerLog("debug", `[${sid}] [summarization-coordinator] dropped stale background ${job.reason} commit (revision moved ${snapshot.revision ?? "none"} -> ${job.session.revisionEpoch ?? "none"})`);
                            return;
                        }
                        job.commit(output);
                    });
                } catch (err) {
                    if (!controller.signal.aborted) {
                        loggerLog("warn", `[${sid}] [summarization-coordinator] background ${job.reason} failed: ${String(err)}`);
                    }
                }
                const entry = this.active.get(sid);
                if (entry?.queued) {
                    current = entry.queued;
                    entry.queued = undefined;
                }
            }
        } finally {
            this.active.delete(sid);
        }
    }

    inFlightCount(): number {
        return this.active.size;
    }

    async drain(): Promise<void> {
        await Promise.allSettled([...this.active.values()].map((e) => e.promise));
    }

    shutdown(): void {
        this.closed = true;
        for (const entry of this.active.values()) {
            entry.queued = undefined;
            entry.controller.abort();
        }
        this.active.clear();
    }
}

export const defaultSummarizationCoordinator = new SummarizationCoordinator();
