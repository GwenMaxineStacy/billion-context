import fs from "node:fs";
import path from "node:path";
import { resolveCodexHome } from "./client-config.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HEAD_BYTES = 512 * 1024;
const MAX_ROLLOUT_FILES = 4000;
const MAX_DIRS = 400;

function isCodexSessionUuid(id: string): boolean {
    return UUID_RE.test(id);
}

/** The rollout UUID backing a Codex request session id. `codexTurnIdentity`
 *  can partition subagent traffic into `${threadId}|subagent:...` or fall back
 *  to a bare session id, whereas rollout filenames always carry the thread UUID. */
export function codexRolloutSessionUuid(
    headers: Record<string, string | string[] | undefined>,
    sessionId: string,
): string | undefined {
    const first = (v: string | string[] | undefined): string | undefined => {
        const raw = Array.isArray(v) ? v[0] : v;
        return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
    };
    const candidates = [
        first(headers["thread-id"]),
        sessionId.split("|")[0],
        first(headers["session-id"]) ?? first(headers["session_id"]),
    ];
    for (const candidate of candidates) {
        if (candidate && isCodexSessionUuid(candidate)) return candidate;
    }
    return undefined;
}

function walkRollouts(root: string, sessionId: string, out: string[], budget: { files: number; dirs: number }): void {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
        return;
    }
    // Scan newest date-partitioned subdirectories (YYYY/MM/DD) first so recent
    // rollouts are found before hitting MAX_DIRS / MAX_ROLLOUT_FILES on old trees.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (++budget.dirs > MAX_DIRS) return;
            walkRollouts(path.join(root, entry.name), sessionId, out, budget);
            continue;
        }
        if (!entry.isFile()) continue;
        if (++budget.files > MAX_ROLLOUT_FILES) return;
        const name = entry.name.toLowerCase();
        if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
        if (!name.endsWith(`-${sessionId.toLowerCase()}.jsonl`)) continue;
        out.push(path.join(root, entry.name));
    }
}

function findRollouts(sessionId: string, codexHome: string): string[] {
    const found: string[] = [];
    const roots: string[] = [];
    const sessions = path.join(codexHome, "sessions");
    try {
        const real = fs.realpathSync(sessions);
        if (fs.statSync(real).isDirectory()) roots.push(real);
    } catch {
        return found;
    }
    const budget = { files: 0, dirs: 0 };
    for (const root of roots) walkRollouts(root, sessionId, found, budget);
    return found;
}

function readForkedFrom(file: string, selfId: string): string | undefined {
    let head: string;
    let complete: boolean;
    try {
        const fd = fs.openSync(file, "r");
        try {
            const buf = Buffer.alloc(MAX_HEAD_BYTES);
            const n = fs.readSync(fd, buf, 0, MAX_HEAD_BYTES, 0);
            head = buf.subarray(0, n).toString("utf8");
            complete = n < MAX_HEAD_BYTES;
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return undefined;
    }
    const lines = head.split("\n");
    if (!complete || !head.endsWith("\n")) lines.pop();
    for (const line of lines) {
        if (!line.includes("forked_from_id")) continue;
        let obj: unknown;
        try {
            obj = JSON.parse(line);
        } catch {
            continue;
        }
        const rec = obj as { type?: unknown; payload?: { forked_from_id?: unknown } } | null;
        if (rec === null || typeof rec !== "object") continue;
        const payload = rec.payload;
        if (payload === null || typeof payload !== "object") continue;
        const parent = payload.forked_from_id;
        if (typeof parent === "string" && isCodexSessionUuid(parent) && parent.toLowerCase() !== selfId.toLowerCase()) return parent;
    }
    return undefined;
}

type RolloutParentLookup =
    | { kind: "parent"; parentId: string; rollout: string }
    | { kind: "none"; reason: "invalid-id" | "no-rollout" | "no-fork-marker" | "ambiguous" };

function codexRolloutParent(
    sessionId: string,
    codexHome: string = resolveCodexHome(process.env),
): RolloutParentLookup {
    if (!isCodexSessionUuid(sessionId)) return { kind: "none", reason: "invalid-id" };
    const files = findRollouts(sessionId, codexHome);
    if (files.length === 0) return { kind: "none", reason: "no-rollout" };
    const parents = new Map<string, string>();
    for (const file of files) {
        const parent = readForkedFrom(file, sessionId);
        if (parent && !parents.has(parent)) parents.set(parent, file);
    }
    if (parents.size === 0) return { kind: "none", reason: "no-fork-marker" };
    if (parents.size > 1) return { kind: "none", reason: "ambiguous" };
    const [[parentId, rollout]] = [...parents.entries()];
    return { kind: "parent", parentId, rollout };
}

export function resolveCodexRolloutLineage(
    sessionId: string,
    isKnown: (id: string) => boolean,
    opts?: { codexHome?: string; maxDepth?: number; resolveKnownId?: (parentUuid: string) => string | undefined },
): { parentId: string; hops: number } | { parentId: undefined; reason: string } {
    const codexHome = opts?.codexHome ?? resolveCodexHome(process.env);
    const maxDepth = opts?.maxDepth ?? 8;
    const resolveKnown = opts?.resolveKnownId ?? ((parentUuid: string) => (isKnown(parentUuid) ? parentUuid : undefined));
    const seen = new Set<string>([sessionId.toLowerCase()]);
    let current = sessionId;
    for (let hop = 1; hop <= maxDepth; hop++) {
        const step = codexRolloutParent(current, codexHome);
        if (step.kind === "none") return { parentId: undefined, reason: hop === 1 ? step.reason : `ancestor ${current}: ${step.reason}` };
        const key = step.parentId.toLowerCase();
        if (seen.has(key)) return { parentId: undefined, reason: "cycle" };
        seen.add(key);
        const knownId = resolveKnown(step.parentId);
        if (knownId !== undefined) return { parentId: knownId, hops: hop };
        current = step.parentId;
    }
    return { parentId: undefined, reason: "depth-cap" };
}
