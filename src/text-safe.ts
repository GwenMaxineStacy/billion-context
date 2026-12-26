// Code-unit-safe text truncation. Raw String.prototype.slice cuts on UTF-16
// code units, so a cut landing between the two halves of a surrogate pair
// leaves a lone half; JSON.stringify turns that into an unpaired escape and
// strict upstream JSON parsers reject the ENTIRE request body for it
// (#816/#828, #1615: third site of this family — every recurrence came from
// new code slicing model-visible text by hand instead of reusing the shared
// clamp). Head/tail excerpts of model-visible text must go through these.

/** Prefix of at most n code units, never ending on a lone high surrogate. */
export function safePrefix(text: string, n: number): string {
    let cut = Math.min(n, text.length);
    if (cut > 0 && cut < text.length) {
        const c = text.charCodeAt(cut - 1);
        if (c >= 0xd800 && c <= 0xdbff) cut -= 1;
    }
    return text.slice(0, cut);
}

/** Suffix of at most n code units, never starting on a lone low surrogate. */
export function safeSuffix(text: string, n: number): string {
    const cut0 = Math.max(0, text.length - n);
    let cut = cut0;
    if (cut > 0 && cut < text.length) {
        const c = text.charCodeAt(cut);
        if (c >= 0xdc00 && c <= 0xdfff) cut += 1;
    }
    return text.slice(cut);
}

/** Belt-and-braces: replace any lone surrogate (whatever its source — slicing
 *  elsewhere, hand-built strings, upstream payload) with U+FFFD so it can
 *  never reach JSON.stringify as an unpaired escape. */
export function scrubLoneSurrogates(text: string): string {
    return text
        .replace(/[\ud800-\udbff](?![\udc00-\udfff])/g, "\ufffd")
        .replace(/(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

/** Variant for input that is PROVABLY the output of JSON.stringify: the
 *  well-formed stringify spec (ES2019, Node \u226512) renders every lone
 *  surrogate half as `\\uXXXX` escape text, so the serialized string cannot
 *  carry a real lone-half code unit and the character-level pass above scans
 *  the full body twice by construction without ever replacing anything.
 *  Serialized-body call sites use this escape-only form — keep the full
 *  OnWire scrub for strings of unproven provenance. */
export function scrubLoneSurrogateEscapesOnJson(text: string | Buffer): string | Buffer {
    return scrubSerializedEscapes(text);
}

/** Escape-text counterpart for ALREADY-SERIALIZED JSON bodies. JSON.stringify
 *  renders a lone half as the six-character escape `\uXXXX`, so by the time a
 *  body is on the wire the half is ASCII escape text and scrubLoneSurrogates
 *  above sees no code unit to fix. This walks backslash runs — an escape only
 *  starts on an ODD-length run, so doubled `\\uXXXX` (literal prose, e.g. a
 *  model quoting an encoded glyph out of tool output) stays untouched — keeps a
 *  well-formed high+low pair intact, and rewrites an unpaired half to the
 *  U+FFFD escape. Strict upstream parsers reject the ENTIRE body for one
 *  unpaired escape (#1615 family: an ACP-status report re-decoded into a real
 *  half, which then re-serialized unpaired on every later request). */
function scrubSerializedEscapes(value: string | Buffer): string | Buffer {
    let i = value.indexOf("\\u");
    if (i < 0) return value;
    // A literal "\\u" may end a longer backslash run. Search the runs,
    // copy only on an actual repair and keep unchanged spans intact.
    const codeAt = typeof value === "string"
        ? (index: number) => value.charCodeAt(index)
        : (index: number) => value[index];
    const escapeAt = (index: number): number => {
        if (codeAt(index) !== 0x5c || codeAt(index + 1) !== 0x75 || index + 6 > value.length) return -1;
        let point = 0;
        for (let k = index + 2; k < index + 6; k++) {
            const c = codeAt(k);
            const lower = c | 0x20;
            const digit = c >= 48 && c <= 57 ? c - 48 : lower >= 97 && lower <= 102 ? lower - 87 : -1;
            if (digit < 0) return -1;
            point = point * 16 + digit;
        }
        return point;
    };
    let out: Buffer | undefined;
    const spans: string[] = [];
    let start = 0;
    while (i !== -1) {
        let run = i;
        while (run > 0 && codeAt(run - 1) === 0x5c) run--;
        const cp = (i - run) % 2 === 0 ? escapeAt(i) : -1;
        if (cp < 0xd800 || cp > 0xdfff) {
            i = value.indexOf("\\u", i + 2);
            continue;
        }
        const next = cp < 0xdc00 ? escapeAt(i + 6) : -1;
        if (next >= 0xdc00 && next <= 0xdfff) {
            i = value.indexOf("\\u", i + 12);
            continue;
        }
        if (typeof value === "string") {
            spans.push(value.slice(start, i), "\\ufffd");
            start = i + 6;
        } else {
            out ??= Buffer.from(value);
            out.write("\\ufffd", i, 6, "ascii");
        }
        i = value.indexOf("\\u", i + 6);
    }
    if (typeof value !== "string") return out ?? value;
    if (start === 0) return value;
    spans.push(value.slice(start));
    return spans.join("");
}

export function scrubLoneSurrogateEscapes(text: string): string {
    return scrubSerializedEscapes(text) as string;
}

/** For processed JSON only. UTF-8 buffers cannot contain raw UTF-16 halves,
 * but serialized JSON escapes are ASCII and may occur at any byte offset. */
export function scrubLoneSurrogatesOnWire(text: string): string;
export function scrubLoneSurrogatesOnWire(text: Buffer): Buffer;
export function scrubLoneSurrogatesOnWire(text: string | Buffer): string | Buffer;
export function scrubLoneSurrogatesOnWire(text: string | Buffer): string | Buffer {
    return scrubSerializedEscapes(typeof text === "string" ? scrubLoneSurrogates(text) : text);
}

/** One bounded display line out of text this process did not write (remote
 *  feed documents: an advisory `reason`, a release-note `summary`). Those
 *  strings are printed inside line-oriented surfaces the MODEL reads
 *  (acp_status sections) and inside single log lines, so a line break in the
 *  source would start a new, unattributed line there and an unbounded length
 *  would land in the context window as-is. Every run of whitespace and
 *  C0/C1 control characters (CR/LF/TAB, NEL, U+2028/U+2029 included) becomes
 *  one space; anything past `cap` code units is cut on a code-point boundary
 *  and marked with an ellipsis. Text already inside both bounds is returned
 *  unchanged apart from the outer trim callers did before. */
export function boundedLine(text: string, cap: number): string {
    const flat = text.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();
    if (flat.length <= cap) return flat;
    return `${safePrefix(flat, cap - 1).trimEnd()}\u2026`;
}
