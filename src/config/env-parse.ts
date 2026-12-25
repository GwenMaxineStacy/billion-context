/**
 * Canonical environment-variable parsing & tiered knob resolution leaf
 * (`src/config/env-parse.ts`).
 *
 * Eliminates ad-hoc boolean quirks (such as `BILI_NO_CACHE_CONTROL="0"`
 * previously evaluating truthy via `envRaw.length > 0`) by providing ONE
 * strict, consistent parser across all config/knob sites.
 */

const TRUTHY_TOKENS = new Set(["1", "true", "yes", "on"]);
const FALSY_TOKENS = new Set(["0", "false", "no", "off"]);

/** Parse a boolean env string:
 *  - `"1" | "true" | "yes" | "on"` (case-insensitive, trimmed) -> `true`
 *  - `"0" | "false" | "no" | "off"` (case-insensitive, trimmed) -> `false`
 *  - `undefined`, `""`, or unrecognized token -> `undefined` (caller decides
 *    whether to fall through to file/default). */
export function parseEnvBool(raw: string | undefined): boolean | undefined {
    if (raw === undefined) return undefined;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "") return undefined;
    if (TRUTHY_TOKENS.has(normalized)) return true;
    if (FALSY_TOKENS.has(normalized)) return false;
    return undefined;
}

/** Resolve a boolean knob with strict `env > config file > default` precedence.
 *  - Explicit falsy env (`"0"`, `"false"`, `"no"`, `"off"`) returns `false`
 *    even when the config file sets `true`.
 *  - Explicit truthy env (`"1"`, `"true"`, `"yes"`, `"on"`) returns `true`.
 *  - Empty / unset / unparseable env falls through to the file boolean, then
 *    `defaultValue`. */
export function resolveBoolKnob(
    envRaw: string | undefined,
    fileValue: unknown,
    defaultValue: boolean,
): boolean {
    const parsed = parseEnvBool(envRaw);
    if (parsed !== undefined) return parsed;
    if (typeof fileValue === "boolean") return fileValue;
    return defaultValue;
}

/** Resolve a bounded integer knob (`env > file > default`). */
export function resolveIntKnob(
    envRaw: string | undefined,
    fileValue: unknown,
    defaultValue: number,
    bounds?: { min?: number; max?: number },
): number {
    let v = NaN;
    if (envRaw !== undefined && envRaw.trim() !== "") {
        v = Number.parseInt(envRaw.trim(), 10);
    } else if (typeof fileValue === "number" && Number.isFinite(fileValue)) {
        v = Math.trunc(fileValue);
    }
    if (!Number.isFinite(v)) return defaultValue;
    if (bounds?.min !== undefined && v < bounds.min) return defaultValue;
    if (bounds?.max !== undefined && v > bounds.max) return defaultValue;
    return v;
}
