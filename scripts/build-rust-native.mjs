#!/usr/bin/env node
// Build the optional Rust N-API native core (`crates/bili-core` + `crates/bili-napi`)
// and copy the release `.node` artifact to `native/bili-core.<platform>.node`.
// Automatically locates MSVC BuildTools + Windows SDK on win32 when `link.exe`
// is not already on PATH.

import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();

function detectWin32MsvcEnv() {
    const env = { ...process.env };
    if (process.platform !== "win32") return env;
    const vsRoots = [
        "C:\\Program Files (x86)\\Microsoft Visual Studio\\18\\BuildTools\\VC\\Tools\\MSVC",
        "C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Tools\\MSVC",
        "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Tools\\MSVC",
    ];
    let msvcDir = null;
    for (const r of vsRoots) {
        if (!existsSync(r)) continue;
        const versions = readdirSync(r).sort().reverse();
        if (versions.length > 0) {
            msvcDir = path.join(r, versions[0]);
            break;
        }
    }
    const sdkRoot = "C:\\Program Files (x86)\\Windows Kits\\10\\Lib";
    let sdkDir = null;
    if (existsSync(sdkRoot)) {
        const versions = readdirSync(sdkRoot).filter((v) => v.startsWith("10.0.")).sort().reverse();
        for (const v of versions) {
            const cand = path.join(sdkRoot, v);
            if (existsSync(path.join(cand, "ucrt", "x64")) && existsSync(path.join(cand, "um", "x64"))) {
                sdkDir = cand;
                break;
            }
        }
    }
    if (msvcDir && sdkDir) {
        // Spreading process.env loses Windows' case-insensitive lookup. A
        // second PATH key can hide the entire inherited Path, including cargo.
        const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH") ?? "PATH";
        env[pathKey] = `${path.join(msvcDir, "bin", "Hostx64", "x64")};${env[pathKey] ?? ""}`;
        env.LIB = `${path.join(msvcDir, "lib", "x64")};${path.join(sdkDir, "ucrt", "x64")};${path.join(sdkDir, "um", "x64")}`;
    }
    return env;
}

const env = detectWin32MsvcEnv();
const build = spawnSync("cargo", ["build", "--release", "-p", "bili-napi"], {
    cwd: root,
    env,
    stdio: "inherit",
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const outDir = path.join(root, "native");
mkdirSync(outDir, { recursive: true });

let srcFile;
let destName;
if (process.platform === "win32") {
    srcFile = path.join(root, "target", "release", "bili_napi.dll");
    destName = `bili-core.win32-${process.arch}-msvc.node`;
} else if (process.platform === "darwin") {
    srcFile = path.join(root, "target", "release", "libbili_napi.dylib");
    destName = `bili-core.darwin-${process.arch}.node`;
} else {
    srcFile = path.join(root, "target", "release", "libbili_napi.so");
    destName = `bili-core.${process.platform}-${process.arch}-gnu.node`;
}

const destFile = path.join(outDir, destName);
copyFileSync(srcFile, destFile);
console.log(`Built native core -> ${destFile}`);
