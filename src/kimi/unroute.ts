import fs from "node:fs";
import path from "node:path";
import { resolveKimiHome } from "../client-config.js";
import { stripKimiManagedBlock, unrouteKimiConfig } from "./toml-edit.js";
import { removeRouteSnapshots, routeUnchanged } from "../route-snapshot.js";

export function defaultKimiLog(msg: string): void {
    process.stderr.write(`[bili-kimi] ${msg}\n`);
}

type KimiOptions = { env?: NodeJS.ProcessEnv; kimiHome?: string; log?: (msg: string) => void };

export function unrouteKimi(opts: KimiOptions): void {
    restoreKimiBackup(opts);
}

export function restoreKimiBackup(opts: KimiOptions): { restored: boolean } {
    const log = opts.log ?? defaultKimiLog;
    const home = opts.kimiHome ?? resolveKimiHome(opts.env ?? process.env);
    const file = path.join(home, "config.toml");
    if (!fs.existsSync(file)) return { restored: false };
    try {
        const current = fs.readFileSync(file, "utf8");
        const bak = file + ".bili-bak";
        const restored = fs.existsSync(bak) && routeUnchanged(file, current);
        if (restored) {
            fs.copyFileSync(bak, file);
            log("restored config.toml from snapshot");
        } else if (stripKimiManagedBlock(current).hadBlock) {
            fs.writeFileSync(file, unrouteKimiConfig(current));
            log("reverted config.toml to pre-native routing");
        }
        removeRouteSnapshots(file);
        return { restored };
    } catch (err) {
        log(`unroute failed: ${err instanceof Error ? err.message : String(err)}`);
        return { restored: false };
    }
}
