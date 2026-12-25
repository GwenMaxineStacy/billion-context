/**
 * Typed Web UI Config Draft & Freshness Helpers (`src/web/ui/draft-config.ts`).
 *
 * Extracted from the 6,200-line `src/web/client.ts` template literal so the
 * browser/server shared JSONC parser, admin-relay detector, and blog-cache
 * freshness predicate live in real, type-checked modular TypeScript and are
 * inlined cleanly into the browser bundle via `.toString()` with zero drift.
 */

export function stripJsoncComments(text: string): string {
    let out = "";
    let i = 0;
    let inString = false;
    while (i < text.length) {
        const c = text.charAt(i);
        const d = i + 1 < text.length ? text.charAt(i + 1) : "";
        if (inString) {
            out += c;
            if (c === "\\") {
                if (d !== "") {
                    out += d;
                    i += 2;
                    continue;
                }
            } else if (c === '"') inString = false;
            i += 1;
            continue;
        }
        if (c === '"') {
            inString = true;
            out += c;
            i += 1;
            continue;
        }
        // Comments become spaces (not deleted) so JSON.parse error offsets stay honest.
        if (c === "/" && d === "/") {
            while (i < text.length && text.charAt(i) !== "\n") {
                out += " ";
                i += 1;
            }
            continue;
        }
        if (c === "/" && d === "*") {
            while (i < text.length && !(text.charAt(i) === "*" && text.charAt(i + 1) === "/")) {
                out += text.charAt(i) === "\n" ? "\n" : " ";
                i += 1;
            }
            out += "  "; // the closing */ — kept as spaces so offsets stay honest
            i += 2;
            continue;
        }
        out += c;
        i += 1;
    }
    return out;
}

export function stripJsoncTrailingCommas(text: string): string {
    let out = "";
    let i = 0;
    let inString = false;
    while (i < text.length) {
        const c = text.charAt(i);
        if (inString) {
            out += c;
            if (c === "\\") {
                const d = i + 1 < text.length ? text.charAt(i + 1) : "";
                if (d !== "") {
                    out += d;
                    i += 2;
                    continue;
                }
            } else if (c === '"') inString = false;
            i += 1;
            continue;
        }
        if (c === '"') {
            inString = true;
            out += c;
            i += 1;
            continue;
        }
        if (c === ",") {
            let j = i + 1;
            while (j < text.length && " \t\r\n".includes(text.charAt(j))) j += 1;
            if (j < text.length && (text.charAt(j) === "}" || text.charAt(j) === "]")) {
                i += 1;
                continue;
            }
        }
        out += c;
        i += 1;
    }
    return out;
}

export function parseConfigDraft(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        // fall through to the tolerant path
    }
    return JSON.parse(stripJsoncTrailingCommas(stripJsoncComments(text)));
}

export function adminRelayActiveInDraft(text: string): boolean {
    let draft: unknown;
    try {
        draft = parseConfigDraft(text);
    } catch {
        return false;
    }
    if (draft === null || typeof draft !== "object" || Array.isArray(draft)) return false;
    const sec = (draft as Record<string, unknown>).security;
    if (sec === null || sec === undefined || typeof sec !== "object" || Array.isArray(sec)) return false;
    return (sec as Record<string, unknown>).adminRelay === true;
}

export function blogCacheStale(cachedAt: number, now: number): boolean {
    return now - cachedAt >= 60 * 60 * 1000;
}
