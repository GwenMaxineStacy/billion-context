/**
 * #4762: event-loop watchdog for STANDALONE proxy processes (`bili start` and
 * everything else that goes through startServer — lane-spawned children, the
 * claude-native session proxy, …).
 *
 * Failure being guarded: a synchronous computation (observed once: a
 * ~357K-token fold-reconcile re-anchor region on a 48 MiB session) wedges the
 * single-threaded event loop while the process still HOLDS its listen socket.
 * HTTP stops answering, but the open socket makes every spawner respawn die
 * with EADDRINUSE — the zombie squats the port until someone kills it by hand
 * (the #4762 incident: 7 respawn failures over 10 minutes on Windows).
 *
 * The bare Windows CLI sends heartbeats to its owning process. The owner
 * waits for child exit before restarting and enforces a separate ready deadline.
 * Other managed launches use a worker thread with its own event loop, so it keeps running while
 * the main thread spins. The main thread posts a heartbeat every 5 s; the
 * worker measures the gap and, after SOFT_WARN_MS of continuous silence, logs
 * a warning; after HARD_TIMEOUT_MS it writes a forensic line and kills the
 * WHOLE process so the spawner respawns onto the freed port. The kill is a
 * SIGKILL to its own pid, NOT process.exit(): inside a worker thread
 * process.exit() ends only the worker, so the wedged proxy used to survive its
 * own watchdog and run on unwatched. SIGKILL needs nothing from the blocked
 * main thread (a JS SIGTERM listener would never run); on Windows
 * process.kill maps to TerminateProcess. Legit work never blocks the loop for
 * five straight minutes — compression runs in sync slices that complete in
 * seconds to minutes and yield between requests — so the hard threshold is
 * deadlock detection, not load detection.
 *
 * Scope discipline: plugin-injection mode (dist/agent/*) never calls
 * startServer, so a wedged HOST process is never at risk of being killed by
 * this guardrail. Thresholds are deliberately hardcoded — a new config/env
 * surface for an internal safety timer is not worth the owner-gated cost.
 *
 * Degradation: if the worker cannot be spawned (restricted environments), the
 * proxy continues UNWATCHED with a single warning — availability over
 * guardrail, same posture as every other best-effort facility here.
 *
 * Forensic-line routing: the worker appends to bili.log when a file leg is
 * configured; its STDERR leg ships only when stderr is a TTY (a human terminal
 * drains by design) or when there is no file leg at all (stderr is then the
 * sole record). Rationale: Node writes to a PIPE are blocking, and a full,
 * undrained pipe never emits an error event (#5012 class) — a worker that
 * wrote its FATAL line into exactly that dead pipe would wedge ITSELF instead
 * of tripping the exit. try/catch cannot rescue a synchronous blocking write,
 * so the condition has to be structural, not defensive.
 */
import { Worker, type WorkerOptions } from "node:worker_threads";

export const WATCHDOG_HEARTBEAT_MS = 5_000;
const WATCHDOG_CHECK_INTERVAL_MS = 5_000;
export const WATCHDOG_SOFT_WARN_MS = 30_000;
export const WATCHDOG_HARD_TIMEOUT_MS = 5 * 60_000;

// One JS thread executes exactly one synchronous stack at a time. All
// watchdogs on this thread see the same innermost operation, including one
// that began AFTER the last heartbeat. Never publish payloads or identifiers.
// The low byte selects the operation. The other bits hold monotonic ms.
const SYNC_PHASES = ["unknown", "http-json", "ws-json", "image-index", "responses-project", "fold-reconcile", "process-turn",
    "storage-record", "storage-plan", "storage-write", "storage-verify", "ws-continuation"] as const;
let syncPhase: BigInt64Array | undefined;

export function inSyncPhase<T>(name: typeof SYNC_PHASES[number], run: () => T): T {
    if (!syncPhase) return run();
    const value = (process.hrtime.bigint() / 1_000_000n) * 256n + BigInt(SYNC_PHASES.indexOf(name));
    const previous = Atomics.exchange(syncPhase, 0, value);
    try {
        return run();
    } finally {
        // A thrown error, nested invocation, or returned promise never
        // attributes a later request to this operation.
        Atomics.store(syncPhase, 0, previous);
    }
}

type WatchdogVerdict = "ok" | "warn" | "trip";

/** Pure gap→verdict mapping — the worker's tick logic, unit-testable without
 *  spawning anything. `warned` prevents re-warning on every tick. */
export function watchdogVerdict(gapMs: number, warned: boolean, softWarnMs: number, hardTimeoutMs: number): WatchdogVerdict {
    if (gapMs >= hardTimeoutMs) return "trip";
    if (gapMs >= softWarnMs && !warned) return "warn";
    return "ok";
}

interface EventLoopWatchdogHandle {
    /** Stop heartbeating and terminate the worker. Idempotent. */
    stop(): void;
}

interface ArmEventLoopWatchdogOptions {
    /** File the worker appends forensic lines to (the configured bili.log).
     *  undefined/null = stderr only. */
    logFile?: string | null;
    version?: string;
    heartbeatMs?: number;
    softWarnMs?: number;
    hardTimeoutMs?: number;
    checkIntervalMs?: number;
    /** "exit" (production): the worker SIGKILLs its own process itself,
     *  required because a wedged main thread can never receive a message
     *  asking it to die (and process.exit() in a worker ends only the worker).
     *  "report": the worker posts {type:"trip"} and stays alive — test
     *  seam so the suite process is not killed. */
    fatalMode?: "exit" | "report";
    /** Test seam: swap the Worker constructor. */
    spawnWorker?: (code: string, opts: WorkerOptions) => Worker;
    /** Called (report mode) when the worker trips. */
    onTrip?: (gapMs: number) => void;
    /** Report-mode test seam. The worker has armed its timer. */
    onReady?: () => void;
    /** Called once when the worker fails to spawn or dies early. */
    onSpawnFailure?: (err: unknown) => void;
    /** Test seam: pin the TTY verdict so both directions of the stderr gate
     *  run deterministically regardless of the runner's terminal. */
    stderrTty?: boolean;
}

interface WatchdogInitMsg {
    type: "init";
    slot: typeof syncPhase;
    names: typeof SYNC_PHASES;
    logFile: string | null;
    version: string;
    softWarnMs: number;
    hardTimeoutMs: number;
    checkIntervalMs: number;
    fatalMode: "exit" | "report" | "observe";
    stderrTty: boolean;
}
interface WatchdogBeatMsg {
    type: "beat";
}
type WatchdogToWorker = WatchdogInitMsg | WatchdogBeatMsg;
interface WatchdogTripMsg {
    type: "trip";
    gapMs: number;
}

// The worker runs as inline code (eval): dist/index.js is a SINGLE bundled
// file, so the worker cannot reference a sibling module path. Its only import
// is a GUARDED require of node:worker_threads — the parentPort global does not
// exist in eval workers (ReferenceError, verified on Node 22), so the port
// must be fetched from the module itself.
const WORKER_CODE = [
    "let parentPort = null;",
    "try { parentPort = require(\"worker_threads\").parentPort; } catch (e) {}",
    "let logFile = null;",
    "let version = \"\";",
    "let softWarnMs = 0;",
    "let hardTimeoutMs = 0;",
    "let fatalMode = \"exit\";",
    "let slot, names;",
    "function diagnostic() {",
    "  try {",
    "    const packed = slot ? Atomics.load(slot, 0) : 0n;",
    "    const name = names[Number(packed & 255n)] ?? \"unknown\";",
    "    const elapsed = packed ? \" phaseMs=\" + (process.hrtime.bigint() / 1000000n - (packed >> 8n)) : \"\";",
    "    return \" pid=\" + process.pid + \" sync=\" + name + elapsed + \" rssMiB=\" + Math.round(process.memoryUsage.rss() / 1048576);",
    "  } catch { return \"\"; }",
    "}",
    "let lastBeat = performance.now();",
    "let warned = false;",
    "let tripped = false;",
    "let timer = null;",
    "let emitStderr = false;",
    "",
    "function verdict(gap) {",
    "  if (gap >= hardTimeoutMs) return \"trip\";",
    "  if (gap >= softWarnMs && !warned) return \"warn\";",
    "  return \"ok\";",
    "}",
    "",
    "function fmt(ms) {",
    "  return ms >= 1000 ? Math.round(ms / 1000) + \"s\" : ms + \"ms\";",
    "}",
    "",
    "function line(level, msg) {",
    "  const row = new Date().toISOString() + \" [\" + level + \"][v=\" + version + \"] \" + msg + \"\\n\";",
    "  try { if (logFile !== null) require(\"fs\").appendFileSync(logFile, row); } catch (e) {}",
    "  if (emitStderr) { try { process.stderr.write(row); } catch (e) {} }",
    "}",
    "",
    "function killWholeProcess() {",
    "  try { process.kill(process.pid, \"SIGKILL\"); } catch (e) {}",
    "  process.exit(1);",
    "}",
    "",
    "function tick() {",
    "  const gap = Math.floor(performance.now() - lastBeat);",
    "  const v = verdict(gap);",
    "  if (fatalMode === \"observe\") {",
    "    if (v === \"warn\" || (v === \"trip\" && !tripped)) {",
    "      warned = true;",
    "      tripped = v === \"trip\";",
    "      line(\"warn\", \"[event-loop-watchdog] supervised stall \" + fmt(gap) + diagnostic());",
    "    }",
    "    return;",
    "  }",
    "  if (v === \"warn\") {",
    "    warned = true;",
    "    line(\"warn\", \"[event-loop-watchdog] main event loop silent for \" + fmt(gap) + \" (soft threshold \" + fmt(softWarnMs) + \") — self-exit after \" + fmt(hardTimeoutMs) + \" of continuous block (#4762)\" + diagnostic());",
    "  } else if (v === \"trip\" && !tripped) {",
    "    tripped = true;",
    "    line(\"error\", \"[event-loop-watchdog] FATAL: main event loop silent for \" + fmt(gap) + \" (hard threshold \" + fmt(hardTimeoutMs) + \") — exiting so the spawner can respawn onto the freed port (#4762)\" + diagnostic());",
    "    try { parentPort.postMessage({ type: \"trip\", gapMs: gap }); } catch (e) {}",
    "    if (fatalMode === \"exit\") killWholeProcess();",
    "  }",
    "}",
    "",
    "if (parentPort !== null) parentPort.on(\"message\", (m) => {",
    "  if (!m || typeof m !== \"object\") return;",
    "  if (m.type === \"init\") {",
    "    logFile = typeof m.logFile === \"string\" ? m.logFile : null;",
    "    emitStderr = (logFile === null) || m.stderrTty === true;",
    "    slot = m.slot; names = m.names;",
    "    version = String(m.version ?? \"\");",
    "    softWarnMs = Number(m.softWarnMs) || 0;",
    "    hardTimeoutMs = Number(m.hardTimeoutMs) || 0;",
    "    fatalMode = m.fatalMode;",
    "    lastBeat = performance.now();",
    "    warned = false;",
    "    tripped = false;",
    "    if (timer === null) timer = setInterval(tick, Math.max(10, Number(m.checkIntervalMs) || 5000));",
    "    if (fatalMode === \"report\") parentPort.postMessage({ type: \"ready\" });",
    "  } else if (m.type === \"beat\") {",
    "    lastBeat = performance.now();",
    "    warned = false;",
    "    tripped = false;",
    "  }",
    "});",
].join("\n");

// Only index.ts can opt in, after validating the private argv marker and IPC.
let supervised = false;
let stopping = false;

export function isSupervisedStandalone(): boolean {
    return supervised;
}

export function supervisorStopping(): boolean {
    return stopping;
}

export function installSupervisorChannel(): void {
    if (supervised || !process.send) return;
    supervised = true;
    const stop = () => {
        if (stopping) return;
        stopping = true;
        if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
    };
    process.on("message", message => {
        if (message && typeof message === "object" && "type" in message && message.type === "stop") stop();
    });
    process.once("disconnect", stop);
    // Keep the supervised CLI reachable even between close and re-listen.
    process.channel?.ref();
    if (!process.connected) stop();
}

export function notifySupervisor(type: "ready" | "rebinding" | "stopping" | "config-error" | "bind-error"): Promise<void> {
    if (!supervised) return Promise.resolve();
    if (stopping && type !== "stopping") return Promise.resolve();
    if (type === "stopping" || type === "config-error" || type === "bind-error") stopping = true;
    if (!process.connected) return Promise.resolve();
    return new Promise(resolve => {
        try { process.send!({ type }, () => resolve()); }
        catch { resolve(); } // channel closed concurrently
    });
}

export type UpgradeCommand = "upgrade-probe" | "upgrade-spawn" | "upgrade-status" | "upgrade-cancel" | "upgrade-commit";
type UpgradeReply = { ok: boolean; pid?: number; ready?: boolean };

// The owner always chooses the entry, arguments and process handle. No PID
// or executable supplied by an IPC peer is used to create or kill a child.
export function requestSupervisorUpgrade(command: UpgradeCommand): Promise<UpgradeReply> {
    if (!supervised || stopping || !process.connected) return Promise.resolve({ ok: false });
    return new Promise(resolve => {
        // Only the read-only probe may time out locally. A late response
        // to a transfer cannot safely be interpreted as a failed commit.
        const probe = command === "upgrade-probe" ? setTimeout(() => fail(), 2000) : undefined;
        const finish = (result: UpgradeReply) => {
            clearTimeout(probe);
            process.removeListener("message", receive);
            process.removeListener("disconnect", fail);
            resolve(result);
        };
        const fail = () => finish({ ok: false });
        const receive = (message: unknown) => {
            if (!message || typeof message !== "object" || !("type" in message)) return;
            if (message.type === "stop") return fail();
            if (message.type !== "upgrade-result" || !("command" in message) || message.command !== command) return;
            finish({
                ok: "ok" in message && message.ok === true,
                pid: "pid" in message && typeof message.pid === "number" ? message.pid : undefined,
                ready: "ready" in message && message.ready === true,
            });
        };
        process.on("message", receive);
        process.once("disconnect", fail);
        try { process.send!({ type: command }, err => { if (err) fail(); }); }
        catch { fail(); }
    });
}

export function armEventLoopWatchdog(opts: ArmEventLoopWatchdogOptions = {}): EventLoopWatchdogHandle | undefined {
    const heartbeatMs = opts.heartbeatMs ?? WATCHDOG_HEARTBEAT_MS;
    if (supervised) {
        const beat = () => {
            if (!process.connected) return;
            try {
                process.send?.({ type: "beat", logFile: opts.logFile, version: opts.version,
                    rssMiB: Math.round(process.memoryUsage.rss() / 1048576) }, () => {});
            } catch { /* disconnect drives shutdown */ }
        };
        // A process boundary gives the owner restart authority, but also
        // hides which JS operation blocked. Only the colocated worker can
        // sample the current stack marker while the IPC producer is stuck.
        const observer = armLoopMonitor(opts, "observe");
        beat();
        const timer = setInterval(beat, heartbeatMs);
        timer.unref();
        return { stop() { clearInterval(timer); observer?.stop(); } };
    }
    return armLoopMonitor(opts, opts.fatalMode ?? "exit");
}

function armLoopMonitor(opts: ArmEventLoopWatchdogOptions, fatalMode: WatchdogInitMsg["fatalMode"]): EventLoopWatchdogHandle | undefined {
    const heartbeatMs = opts.heartbeatMs ?? WATCHDOG_HEARTBEAT_MS;
    const softWarnMs = opts.softWarnMs ?? WATCHDOG_SOFT_WARN_MS;
    const hardTimeoutMs = opts.hardTimeoutMs ?? WATCHDOG_HARD_TIMEOUT_MS;
    const checkIntervalMs = opts.checkIntervalMs ?? WATCHDOG_CHECK_INTERVAL_MS;

    // Diagnostics are optional, even where Worker is supported.
    try { syncPhase ??= new BigInt64Array(new SharedArrayBuffer(8)); } catch { /* continue without a phase */ }
    let worker: Worker;
    try {
        const spawn = opts.spawnWorker ?? ((code: string, o: WorkerOptions) => new Worker(code, { ...o, eval: true }));
        worker = spawn(WORKER_CODE, {});
    } catch (err) {
        opts.onSpawnFailure?.(err);
        return undefined;
    }

    let stopped = false;
    const beatTimer = setInterval(() => {
        if (stopped) return;
        try {
            worker.postMessage({ type: "beat" } satisfies WatchdogToWorker);
        } catch {
            // worker already gone — nothing left to heartbeat to.
        }
    }, heartbeatMs);
    // #4762 review follow-up: unref like the worker below — a ref'd heartbeat
    // keeps every startServer caller (incl. all 362 test files that drive it)
    // alive forever after their last real handle closed. Retention-only change:
    // while the loop runs, beats still fire, so wedge detection is untouched.
    beatTimer.unref();

    worker.on("message", (msg: unknown) => {
        const m = msg as Partial<WatchdogTripMsg> | { type: "ready" };
        if (m?.type === "ready") { opts.onReady?.(); return; }
        if (m && m.type === "trip" && typeof m.gapMs === "number") opts.onTrip?.(m.gapMs);
    });
    // An unhandled 'error' on a Worker THROWS — swallow it: a dead watchdog
    // worker degrades to "unwatched", never crashes the proxy.
    worker.on("error", (err) => {
        if (!stopped) opts.onSpawnFailure?.(err);
    });
    worker.on("exit", (code) => {
        if (!stopped && code !== 0 && code !== null) opts.onSpawnFailure?.(new Error(`watchdog worker exited with code ${code}`));
    });

    try {
        worker.postMessage({
            type: "init",
            slot: syncPhase,
            names: SYNC_PHASES,
            logFile: opts.logFile ?? null,
            version: opts.version ?? "",
            softWarnMs,
            hardTimeoutMs,
            checkIntervalMs,
            fatalMode,
            stderrTty: opts.stderrTty ?? process.stderr.isTTY === true,
        } satisfies WatchdogInitMsg);
    } catch (err) {
        clearInterval(beatTimer);
        void worker.terminate().catch(() => {});
        opts.onSpawnFailure?.(err);
        return undefined;
    }

    // #4762 review: the safety net must not hold the process hostage — an
    // un-unref'd worker would delay a clean natural exit of a SHUTTING-DOWN
    // proxy (exit paths here end in process.exit, but availability over
    // guardrail says the watchdog degrades away rather than lingers).
    worker.unref?.();

    return {
        stop(): void {
            if (stopped) return;
            stopped = true;
            clearInterval(beatTimer);
            void worker.terminate().catch(() => {});
        },
    };
}
