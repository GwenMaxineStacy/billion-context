import fs from "node:fs";
import path from "node:path";
import { resolveKimiHome } from "../client-config.js";
import { unrouteKimiConfig } from "./toml-edit.js";

export function defaultKimiLog(msg: string): void {
    process.stderr.write(`[bili-kimi] ${msg}\n`);
}

export function unrouteKimi(opts: { env?: NodeJS.ProcessEnv; kimiHome?: string; log?: (msg: string) => void }): void {
    const env = opts.env ?? process.env;
    const log = opts.log ?? defaultKimiLog;
    const home = opts.kimiHome ?? resolveKimiHome(env);
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    try {
        let text: string;
        try {
            text = fs.readFileSync(cfgPath, "utf8");
        } catch {
            return;
        }
        if (text.includes("# bili begin")) {
            fs.writeFileSync(cfgPath, unrouteKimiConfig(text));
            log("reverted config.toml to pre-native routing");
        }
        try {
            fs.rmSync(bakPath, { force: true });
        } catch {}
    } catch (err) {
        log(`unroute failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

interface RestoreKimiBackupResult {
    readonly restored: boolean;
}

export function restoreKimiBackup(opts: { env?: NodeJS.ProcessEnv; kimiHome?: string; log?: (msg: string) => void }): RestoreKimiBackupResult {
    const env = opts.env ?? process.env;
    const log = opts.log ?? defaultKimiLog;
    const home = opts.kimiHome ?? resolveKimiHome(env);
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    try {
        const bak = fs.readFileSync(bakPath, "utf8");
        fs.writeFileSync(cfgPath, bak);
        fs.rmSync(bakPath, { force: true });
        log("restored config.toml from the pre-install snapshot");
        return { restored: true };
    } catch {
        unrouteKimi(opts);
        return { restored: false };
    }
}
