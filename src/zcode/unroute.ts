import fs from "node:fs";
import path from "node:path";
import { resolveZcodeDataDir, unrouteZcodeText, zcodeStoreCandidates } from "./json-edit.js";

export function defaultZcodeLog(msg: string): void {
    process.stderr.write(`[bili-zcode] ${msg}\n`);
}

export function removeZcodeSnapshots(file: string): void {
    try {
        fs.rmSync(`${file}.bili-bak`, { force: true });
    } catch {}
    try {
        fs.rmSync(`${file}.bili-last`, { force: true });
    } catch {}
}

export function unrouteZcode(opts: { env?: NodeJS.ProcessEnv; dataDir?: string; log?: (msg: string) => void }): void {
    const env = opts.env ?? process.env;
    const log = opts.log ?? defaultZcodeLog;
    const dataDir = opts.dataDir ?? resolveZcodeDataDir(env);
    try {
        for (const kind of ["legacy", "new"] as const) {
            for (const file of zcodeStoreCandidates(dataDir, kind, env)) {
                try {
                    const text = fs.readFileSync(file, "utf8");
                    if (text.includes("/bili/")) {
                        fs.writeFileSync(file, unrouteZcodeText(text, kind).text);
                        log(`reverted ${path.basename(file)} to pre-native routing`);
                    }
                } catch {}
                removeZcodeSnapshots(file);
            }
        }
    } catch (err) {
        log(`unroute failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}

interface RestoreZcodeBackupResult {
    readonly restored: boolean;
}

export function restoreZcodeBackup(opts: { env?: NodeJS.ProcessEnv; dataDir?: string; log?: (msg: string) => void }): RestoreZcodeBackupResult {
    const env = opts.env ?? process.env;
    const log = opts.log ?? defaultZcodeLog;
    const dataDir = opts.dataDir ?? resolveZcodeDataDir(env);
    let restoredAny = false;
    for (const kind of ["legacy", "new"] as const) {
        for (const file of zcodeStoreCandidates(dataDir, kind, env)) {
            try {
                const bak = fs.readFileSync(`${file}.bili-bak`, "utf8");
                fs.writeFileSync(file, bak);
                removeZcodeSnapshots(file);
                log(`restored ${path.basename(file)} from the pre-install snapshot`);
                restoredAny = true;
            } catch {}
        }
    }
    if (!restoredAny) unrouteZcode(opts);
    return { restored: restoredAny };
}
