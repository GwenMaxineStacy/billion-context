import fs, { lstatSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export function claimOwnerAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    try { process.kill(pid, 0); return true; }
    catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class FileClaimBusy extends Error {}

// Publish before scanning. Each contender removes only its
// own unique name, including when two writers share a PID. Keep the claims
// flat so an idle directory contains no claim files.
export function claimFileMutation(file: string, label = "file"): { target: string; release: () => void } {
    // Resolve the parent exactly once. A dangling final symlink must not
    // create a second spelling of a file under a different claim.
    const resolved = join(realpathSync.native(dirname(file)), basename(file));
    const target = lstatSync(resolved, { throwIfNoEntry: false }) ? realpathSync.native(resolved) : resolved;
    return claimMutationAt(target, label);
}

// Use the directory entry itself for publication and removal. Following a
// final symlink here would guard a different file from the one we unlink.
function claimMutationAt(target: string, label: string): { target: string; release: () => void } {
    const dir = dirname(target);
    const base = basename(target);
    const prefix = "." + (process.platform === "win32" ? base.toLowerCase() : base) + ".claim-";
    const name = prefix + process.pid + "-" + randomUUID();
    const path = join(dir, name);
    writeFileSync(path, "", { flag: "wx" });
    const release = () => {
        // This UUID belongs only to us. A transient sharing violation must
        // not leave a live PID guarding every subsequent mutation.
        for (let attempt = 0; attempt < 3; attempt++) {
            try { fs.unlinkSync(path); return; }
            catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
            }
        }
        // Even if the OS still denies deletion, this UUID is never reused.
        try { fs.writeFileSync(path + ".retired", "", { flag: "wx" }); } catch { /* directory unavailable */ }
    };
    try {
        for (const other of readdirSync(dir)) {
            if (other === name || !other.startsWith(prefix)) continue;
            const match = /^(\d+)-[a-f0-9-]{36}$/.exec(other.slice(prefix.length));
            if (!match) continue;
            const pid = Number(match[1]);
            const peer = join(dir, other);
            if (claimOwnerAlive(pid) && !fs.existsSync(peer + ".retired")) {
                throw new FileClaimBusy(`${label} busy (pid ${pid})`);
            }
            try {
                unlinkSync(peer);
                unlinkSync(peer + ".retired");
            } catch { /* concurrent reaper or still locked; keep retirement proof until removed */ }
        }
        return { target, release };
    } catch (error) {
        release();
        throw error;
    }
}

/** Both the stale check and the unlink must refer to the same publication.
 * Hermes participates in the same .claim-<pid>-<uuid> protocol. */
export function removeFileIfUnchanged(file: string, raw: string, removable?: (raw: string) => boolean): boolean {
    let guard;
    try { guard = claimMutationAt(file, "removal"); }
    catch (error) {
        if (error instanceof FileClaimBusy) return false;
        throw error;
    }
    try {
        if (fs.readFileSync(file, "utf8") !== raw || (removable && !removable(raw))) return false;
        fs.unlinkSync(file);
        try { fs.unlinkSync(releasePath(file, raw)); } catch { /* normally absent */ }
        return true;
    } finally { guard.release(); }
}

// Shared with Hermes. Hash the exact publication (including its unique token)
// so a delayed release can never authorize removal of a successor.
function releasePath(file: string, raw: string): string {
    return file + ".released-" + createHash("sha256").update(raw).digest("hex");
}

export function publicationReleased(file: string, raw: string): boolean {
    return fs.existsSync(releasePath(file, raw));
}

export function releasePublication(file: string, owns: (raw: string) => boolean): void {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const raw = fs.readFileSync(file, "utf8");
            if (!owns(raw)) return;
            try {
                if (removeFileIfUnchanged(file, raw)) return;
            } catch { /* leave proof for the next claimant */ }
            if (attempt === 0) continue;
            fs.writeFileSync(releasePath(file, raw), "", { flag: "wx", mode: 0o600 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        }
    }
}

/** Finish short writes in bytes, including splits inside a UTF-8 character.
 * The caller owns the descriptor, durability and publication of the file. */
export function writeAllSync(fd: number, input: string | Buffer): void {
    const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
    for (let offset = 0; offset < bytes.length;) {
        const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (n <= 0) throw new Error("File write made no progress");
        offset += n;
    }
}

/** Stage and flush before exposing the name. All publishers take the same
 * short mutation claim, including those that can link, so a linkless volume
 * can use same-directory rename without racing another participating writer. */
export function publishExclusiveSync(file: string, content: string, mode: number): boolean {
    const present = () => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (present()) return false;
    const tmp = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(tmp, "wx", mode);
    try {
        try {
            writeAllSync(fd, content);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        const guard = claimMutationAt(file, "publication");
        try {
            if (present()) return false;
            try {
                fs.linkSync(tmp, file);
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (code === "EEXIST") return false;
                if (!code || !["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV", "EINVAL"].includes(code)) throw err;
                if (present()) return false;
                fs.renameSync(tmp, file);
            }
            return true;
        } finally { guard.release(); }
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* never remove the published name */ }
    }
}
