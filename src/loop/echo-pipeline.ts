import { log as loggerLog } from "../logger.js";
import {
    composeStreamFilters,
    createBiliArtifactFilter,
    createIdentityStreamFilter,
    createMarkerLineFilter,
    createTagEchoFilter,
    type TagEchoFilter,
} from "./tag-echo-filter.js";

interface CanonicalEchoFilterOptions {
    /** When true (e.g. signed thinking or OpenAI reasoning channels), return an
     *  identity filter so bytes pass through untouched (#1960/KDD#10/#2229). */
    bypass?: boolean;
    /** Optional log prefix such as `[sessionId] `. */
    logPrefix?: string;
    /** Optional context label appended to warning lines (e.g. `plugin passthrough`). */
    contextLabel?: string;
    /** Server-side provenance flag for whole-field absorb emission stripping (m00885). */
    absorbInstructed?: boolean;
    /** Shipped request text so user-requested verbatim echoes survive (m00885). */
    requestText?: string;
    /** Optional extra callback invoked whenever a render tag is stripped. */
    onTagDrop?: (snippet: string, duringDrain?: boolean) => void;
    /** Optional extra callback invoked when residue-shaped bytes are released (#2190). */
    onResidueWarn?: (snippet: string) => void;
    /** Optional extra callback invoked whenever a forged [ACP] marker line is stripped. */
    onMarkerDrop?: (snippet: string) => void;
    /** Optional extra callback invoked whenever a bili internal artifact is stripped. */
    onBiliDrop?: (snippet: string) => void;
    /** Optional verdict callback (#6034 option E). */
    onTagDropVerdict?: (leavesInterior: boolean) => void;
    /** When false, skip the default loggerLog("warn", ...) emission (caller logs). */
    logWarnings?: boolean;
}

function previewSnippet(snippet: string): string {
    return snippet.slice(0, 80).replace(/\n/g, " ");
}

/** Single canonical 3-stage streaming echo filter pipeline shared by every loop
 *  adapter and plugin passthrough pipe:
 *    1. `createTagEchoFilter` (render tags, wrapped turns, tool-typed echoes)
 *    2. `createMarkerLineFilter` (forged `[ACP]` confirmation markers)
 *    3. `createBiliArtifactFilter` (internal chain/handoff artifacts)
 *
 *  Centralizing composition prevents per-lane drift where one protocol drops
 *  one stage or omits a verdict hook. */
export function createCanonicalEchoFilter(opts: CanonicalEchoFilterOptions = {}): TagEchoFilter {
    if (opts.bypass === true) return createIdentityStreamFilter();
    const prefix = opts.logPrefix ?? "";
    const ctx = opts.contextLabel ? ` (${opts.contextLabel})` : "";
    const emitLog = opts.logWarnings !== false;

    const handleTagDrop = (snippet: string, duringDrain?: boolean): void => {
        if (emitLog) {
            const what = duringDrain === true
                ? "held head dropped during drain"
                : `stripped model-emitted render tag${ctx}`;
            loggerLog("warn", `${prefix}[tag-echo] ${what}: ${previewSnippet(snippet)}`);
        }
        opts.onTagDrop?.(snippet, duringDrain);
    };

    const handleResidueWarn = (snippet: string): void => {
        if (emitLog) {
            loggerLog("warn", `${prefix}[tag-echo] filter released echo-residue-shaped bytes (#2190): ${previewSnippet(snippet)}`);
        }
        opts.onResidueWarn?.(snippet);
    };

    const handleMarkerDrop = (snippet: string): void => {
        if (emitLog) {
            loggerLog("warn", `${prefix}[marker-echo] stripped model-emitted ACP confirmation marker${ctx}: ${previewSnippet(snippet)}`);
        }
        opts.onMarkerDrop?.(snippet);
    };

    const handleBiliDrop = (snippet: string): void => {
        if (emitLog) {
            loggerLog("warn", `${prefix}[bili-artifact] stripped model-emitted internal artifact${ctx}: ${previewSnippet(snippet)}`);
        }
        opts.onBiliDrop?.(snippet);
    };

    return composeStreamFilters(
        composeStreamFilters(
            createTagEchoFilter(
                handleTagDrop,
                handleResidueWarn,
                opts.absorbInstructed,
                opts.requestText,
                opts.onTagDropVerdict,
            ),
            createMarkerLineFilter(handleMarkerDrop),
        ),
        createBiliArtifactFilter(handleBiliDrop),
    );
}
