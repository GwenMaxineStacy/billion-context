import fs from "node:fs";
import path from "node:path";
import { removeRouteSnapshots, routeUnchanged } from "../route-snapshot.js";
export { removeRouteSnapshots as removeZcodeSnapshots } from "../route-snapshot.js";
import { resolveZcodeDataDir, unrouteZcodeText, zcodeStoreCandidates } from "./json-edit.js";

export function defaultZcodeLog(msg: string): void {
    process.stderr.write(`[bili-zcode] ${msg}\n`);
}

type ZcodeOptions = { env?: NodeJS.ProcessEnv; dataDir?: string; log?: (msg: string) => void };

export function unrouteZcode(opts: ZcodeOptions): void {
    restoreZcodeBackup(opts);
}

export function restoreZcodeBackup(opts: ZcodeOptions): { restored: boolean } {
    const env = opts.env ?? process.env;
    const log = opts.log ?? defaultZcodeLog;
    const dataDir = opts.dataDir ?? resolveZcodeDataDir(env);
    let restored = false;
    for (const kind of ["legacy", "new"] as const) {
        for (const file of zcodeStoreCandidates(dataDir, kind, env)) {
            if (!fs.existsSync(file)) continue;
            try {
                const current = fs.readFileSync(file, "utf8");
                const bak = file + ".bili-bak";
                const fromBackup = fs.existsSync(bak) && routeUnchanged(file, current);
                // Old snapshots can contain the previous session's proxy and stamp.
                const source = fromBackup ? fs.readFileSync(bak, "utf8") : current;
                const direct = source.includes("/bili/") ? unrouteZcodeText(source, kind).text : source;
                if (direct !== current) {
                    fs.writeFileSync(file, direct);
                    log(fromBackup ? `restored ${path.basename(file)} from snapshot` : `reverted ${path.basename(file)} to pre-native routing`);
                }
                restored ||= fromBackup;
                removeRouteSnapshots(file);
            } catch (err) {
                log(`unroute failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
    return { restored };
}
