// The bare Windows CLI owns only the children it creates. A drained generation
// can request a sibling for a verified upgrade, never another supervisor.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { WATCHDOG_HARD_TIMEOUT_MS, WATCHDOG_HEARTBEAT_MS, WATCHDOG_SOFT_WARN_MS, watchdogVerdict, type UpgradeCommand } from "./event-loop-watchdog.js";
import { TWIN_ADOPT_EXIT_CODE, UPGRADE_REPLACEMENT_ENV } from "./listen-policy.js";

export const SUPERVISED_CHILD = "--bili-watchdog-child";

// loadOptions currently throws plain Errors. Only its explicit validation
// failures are terminal. An arbitrary pre-listen exception is recoverable.
export function isConfigurationError(error: unknown): boolean {
    return error instanceof Error && (error.message.startsWith("[acp-config] ")
        || error.message === "providersPath must be a string"
        || /^Invalid port .+; must be 1-65535$/.test(error.message));
}

export function isStandaloneStart(args: string[], env: NodeJS.ProcessEnv): boolean {
    return (args.length === 0 || (args.length === 1 && args[0] === "start"))
        && !env.BILI_PARENT_PID && !env.BILI_LAUNCH_TOKEN && env[UPGRADE_REPLACEMENT_ENV] !== "1";
}

const defaults = {
    softMs: WATCHDOG_SOFT_WARN_MS, hardMs: WATCHDOG_HARD_TIMEOUT_MS,
    checkMs: WATCHDOG_HEARTBEAT_MS, retryMs: 1_000, stableMs: 60_000,
};
type Phase = "starting" | "ready" | "rebinding" | "stopping" | "config-error" | "bind-error" | "retiring";

class Generation {
    readonly child: ChildProcess;
    readonly closed: Promise<number>;
    phase: Phase = "starting";
    stable = false;
    private since = performance.now();
    private lastBeat = this.since;
    private warned = false;
    private killing = false;
    private version = "";
    private rssMiB?: number;

    constructor(entry: string, args: string[], upgrade: boolean, private readonly timing: typeof defaults,
        private readonly write: (message: string, file?: string) => void,
        control: (from: Generation, type: UpgradeCommand | "stopping") => void) {
        const child = this.child = spawn(process.execPath, [...process.execArgv, entry, SUPERVISED_CHILD, ...args], {
            stdio: ["inherit", "inherit", "inherit", "ipc"],
            windowsHide: true,
            env: { ...process.env, BILI_STRICT_PORT: "1", ...(upgrade ? { [UPGRADE_REPLACEMENT_ENV]: "1" } : {}) },
        });
        child.on("message", m => {
            if (!m || typeof m !== "object" || !("type" in m)) return;
            if (m.type === "stopping") {
                this.transition("stopping");
                control(this, "stopping");
                return;
            }
            if (this.killing || this.terminal) return;
            switch (m.type) {
                case "ready":
                    this.transition("ready");
                    break;
                case "rebinding":
                    if (this.phase === "ready") this.transition("rebinding");
                    break;
                case "bind-error":
                case "config-error":
                    this.transition(m.type);
                    break;
                case "beat":
                    this.lastBeat = performance.now();
                    if ("logFile" in m && typeof m.logFile === "string") this.write("", m.logFile);
                    if ("version" in m && typeof m.version === "string") this.version = m.version;
                    if ("rssMiB" in m && typeof m.rssMiB === "number") this.rssMiB = m.rssMiB;
                    if (this.phase === "ready") {
                        this.warned = false;
                        if (this.lastBeat - this.since >= timing.stableMs) this.stable = true;
                    }
                    break;
                case "upgrade-probe":
                    this.send({ type: "upgrade-result", command: m.type, ok: this.phase === "ready" });
                    break;
                case "upgrade-spawn":
                case "upgrade-status":
                case "upgrade-cancel":
                case "upgrade-commit":
                    control(this, m.type);
            }
        });
        this.closed = new Promise(resolve => {
            const poll = setInterval(() => this.check(), timing.checkMs);
            child.on("error", err => {
                this.log("child error " + err.message);
                if (child.pid === undefined) {
                    clearInterval(poll);
                    resolve(1);
                }
            });
            // close also waits for queued IPC, including a final stop/error.
            child.once("close", (code, signal) => {
                clearInterval(poll);
                this.log("exited code=" + code + " signal=" + signal);
                resolve(code ?? 1);
            });
        });
    }

    private get terminal(): boolean {
        return this.phase !== "starting" && this.phase !== "ready" && this.phase !== "rebinding";
    }

    get live(): boolean {
        return this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null && !this.killing;
    }

    result(code: number): number | undefined {
        if (this.phase === "stopping") return 0;
        if (this.phase === "config-error" || this.phase === "bind-error") return code || 1;
        if (!this.killing && (code === 0 || code === 2 || code === TWIN_ADOPT_EXIT_CODE)) return code;
        return undefined;
    }

    private log(message: string): void {
        this.write("proxy=" + (this.child.pid ?? "?") + " phase=" + this.phase + " " + message);
    }

    transition(phase: Phase): void {
        if (this.phase === phase || this.terminal) return;
        this.phase = phase;
        this.since = this.lastBeat = performance.now();
        this.warned = false;
        this.log(phase);
    }

    send(message: object): void {
        if (!this.child.connected) return;
        try { this.child.send(message, () => {}); } catch { /* close settles the generation */ }
    }

    stop(): void {
        if (this.phase === "stopping") return;
        this.transition("stopping");
        this.send({ type: "stop" });
    }

    terminate(): void {
        if (!this.live) return;
        try { this.killing = this.child.kill("SIGKILL"); }
        catch (error) { this.log("kill failed " + String(error)); }
    }

    private check(): void {
        if (!this.live) return;
        const now = performance.now();
        const silence = Math.floor(now - this.lastBeat);
        // A responsive event loop cannot renew the deadline for starting,
        // re-binding, or draining. Only a new state gets a fresh budget.
        const elapsed = this.phase === "ready" ? silence : Math.floor(now - this.since);
        const { softMs, hardMs } = this.timing;
        const verdict = watchdogVerdict(elapsed, this.warned, softMs, hardMs);
        if (verdict === "ok") return;
        this.warned = true;
        this.log((verdict === "warn" ? "warning" : "FATAL") + " elapsed=" + elapsed + "ms heartbeat silent " + silence
            + "ms threshold=" + (verdict === "warn" ? softMs : hardMs) + "ms v=" + this.version + " rssMiB=" + (this.rssMiB ?? "?"));
        if (verdict === "trip") this.terminate();
    }
}

export async function superviseStandalone(entry: string, args: string[], timing = defaults): Promise<number> {
    const shutdown = new AbortController();
    let current: Generation | undefined;
    let candidate: Generation | undefined;
    let retiring: Generation | undefined;
    let handoff: (() => void) | undefined;
    let failures = 0;
    let logFile: string | undefined;
    const log = (message: string, file?: string) => {
        if (file) logFile = file;
        if (!message) return;
        const line = new Date().toISOString() + " [event-loop-watchdog] owner=" + process.pid + " " + message + "\n";
        if (logFile) appendFile(logFile, line, () => {});
        if (process.stderr.isTTY) process.stderr.write(line);
    };
    const owned = () => [current, candidate, retiring];
    const stop = () => {
        if (shutdown.signal.aborted) return;
        shutdown.abort();
        for (const generation of owned()) generation?.stop();
    };
    const launch = (upgrade: boolean) => new Generation(entry, args, upgrade, timing, log, control);
    async function discard(): Promise<void> {
        const failed = candidate;
        if (!failed) return;
        if (!shutdown.signal.aborted) failed.terminate();
        await failed.closed;
        if (candidate === failed) candidate = undefined;
    }
    function control(from: Generation, type: UpgradeCommand | "stopping"): void {
        if (type === "stopping") {
            if (from === current || from === candidate) stop();
            return;
        }
        const reply = (ok: boolean, child?: Generation) => from.send({
            type: "upgrade-result", command: type, ok, pid: child?.child.pid, ready: child?.phase === "ready",
        });
        if (shutdown.signal.aborted || from !== current || from.phase !== "rebinding" || !from.live) return reply(false);
        switch (type) {
            case "upgrade-spawn":
                if (candidate || retiring) return reply(false);
                try { candidate = launch(true); }
                catch (error) { log("upgrade spawn failed " + String(error)); return reply(false); }
                return reply(true, candidate);
            case "upgrade-status":
                return reply(!!candidate?.live, candidate);
            case "upgrade-cancel":
                void discard().then(() => reply(true));
                return;
            case "upgrade-commit":
                if (!candidate?.live || candidate.phase !== "ready") return reply(false);
                // Switch ownership before acknowledging. The old child's exit,
                // even a crash during its final flush, cannot trigger a third fork.
                retiring = from;
                retiring.transition("retiring");
                void from.closed.then(() => { if (retiring === from) retiring = undefined; });
                current = candidate;
                candidate = undefined;
                handoff?.();
                return reply(true, current);
        }
    }

    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    if (process.platform === "win32") signals.push("SIGBREAK");
    for (const signal of signals) process.on(signal, stop);
    try {
        while (!shutdown.signal.aborted) {
            let code = 1;
            try { current ??= launch(false); }
            catch (error) { log("spawn failed " + String(error)); }
            if (current) {
                const generation: Generation = current;
                // Follow the replacement immediately. A stalled final flush
                // still has its own deadline, but cannot delay crash recovery.
                const committed = new Promise<void>(resolve => { handoff = resolve; });
                const outcome = await Promise.race([generation.closed, committed]);
                handoff = undefined;
                if (generation.stable) failures = 0;
                if (outcome === undefined) continue;
                code = outcome;
                // A crash between drain and commit must not leave a second
                // writer alive when the next generation starts.
                await discard();
                current = undefined;
                const result = generation.result(code);
                if (result !== undefined) return shutdown.signal.aborted ? 0 : result;
            }
            if (shutdown.signal.aborted) break;
            const wait = Math.min(30_000, timing.retryMs * 2 ** Math.min(failures++, 5));
            log("exited code=" + code + " restart in " + wait + "ms");
            try { await delay(wait, undefined, { signal: shutdown.signal }); }
            catch (error) { if (!shutdown.signal.aborted) throw error; }
        }
        return 0;
    } finally {
        stop();
        await Promise.all(owned().map(generation => generation?.closed));
        for (const signal of signals) process.removeListener(signal, stop);
    }
}
