#!/usr/bin/env node
// Entry point: runs the CLI dispatcher (src/cli.ts).
// Both `bili` and `bili-proxy` bin aliases point here, and `node dist/index.js`
// still works. The package root is also importable (exports["."] resolves to
// this file), and npm host apps import it to reach the CLI surface — opencode's
// plugin loader did exactly that, and the unguarded main() then dispatched a
// CLI against the HOST's argv: a plain TUI import defaulted to "start" and
// fought over port 8787, an `opencode run x` import hit unknown-command and
// process.exit(2)'d the host. Only dispatch when this file is the invoked
// script (same posture as the guard in claude-native-bootstrap.ts).
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installSupervisorChannel, isSupervisedStandalone, notifySupervisor } from "./event-loop-watchdog.js";
import { SUPERVISED_CHILD, isConfigurationError, isStandaloneStart, superviseStandalone } from "./standalone-watchdog.js";
import { startupFailureHints, warnIfLowIntegrityRuntime } from "./integrity-label.ts";

function invokedAsScript(): boolean {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    let self: string;
    let invoked: string;
    try {
        // realpath on BOTH sides: bin symlinks (nvm), cwd-relative invocation,
        // and --preserve-symlinks module URLs all converge to the same file.
        self = realpathSync(fileURLToPath(import.meta.url));
        invoked = realpathSync(argv1);
    } catch {
        return false;
    }
    if (process.platform === "win32") return self.toLowerCase() === invoked.toLowerCase();
    return self === invoked;
}

async function runCli(): Promise<void> {
    if (process.argv[2] === SUPERVISED_CHILD && process.send) {
        process.argv.splice(2, 1);
        installSupervisorChannel();
    } else if (process.platform === "win32" && !process.send && isStandaloneStart(process.argv.slice(2), process.env)) {
        process.exitCode = await superviseStandalone(process.argv[1]!, process.argv.slice(2));
        return;
    }
    // Keep CLI initialization inside the watched process. A native failure
    // during module loading must not bring down the owner as well.
    const { main } = await import("./cli.js");
    // #5154: probe the runtime's NTFS integrity label once, before any
    // startup write can die on it — fire-and-forget, never gates startup.
    warnIfLowIntegrityRuntime();
    await main();
}

if (invokedAsScript()) {
    runCli().catch(async (err) => {
        const configuration = isSupervisedStandalone() && isConfigurationError(err);
        if (configuration) await notifySupervisor("config-error");
        console.error("bili: failed to start:", err);
        const hints = startupFailureHints(err);
        if (hints !== undefined) console.error(hints);
        // Older owners recognize status 2 but ignore the config-error event.
        process.exit(configuration ? 2 : 1);
    });
}
