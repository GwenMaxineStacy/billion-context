import { constants } from "node:buffer";
import { createHash } from "node:crypto";
import { StreamSpanScanner } from "./server/body-stream.js";

// The receive limit can exceed V8's single-string ceiling. Reuse the
// incremental lane's JSON grammar. An individual item still has to fit.
export function parseResponsesBuffer(data: Buffer, limit = constants.MAX_STRING_LENGTH): unknown {
    if (data.length <= limit) return JSON.parse(data.toString("utf8"));
    const scanner = new StreamSpanScanner("input");
    scanner.feed(data);
    scanner.finish();
    const result = scanner.result();
    if (!result) throw new SyntaxError("Invalid Responses history");
    const decode = ({ start, end }: { start: number; end: number }) =>
        JSON.parse(data.toString("utf8", start, end));
    return Object.fromEntries(Array.from(result.fieldSpans, ([key, span]) =>
        [key, key === "input" ? result.messageSpans.map(decode) : decode(span)]));
}

// Inputs are JSON values from the wire. Keep delimiters and property order
// identical to JSON.stringify, without constructing one string for all items.
function* inputParts(items: unknown[]): Generator<string> {
    yield "[";
    for (let i = 0; i < items.length; i++) {
        if (i) yield ",";
        yield JSON.stringify(items[i]) ?? "null";
    }
    yield "]";
}

export function responsesKey(input: unknown): string {
    if (!Array.isArray(input)) return JSON.stringify(input ?? null);
    const hash = createHash("sha256");
    for (const part of inputParts(input)) hash.update(part);
    return "responses:" + hash.digest("hex");
}

export function encodeResponses(body: Record<string, unknown>, budget: number): Buffer | null {
    const chunks: Buffer[] = [];
    let size = 0;
    const append = (s: string) => {
        size += Buffer.byteLength(s);
        if (size > budget) return false;
        chunks.push(Buffer.from(s));
        return true;
    };
    if (!append("{")) return null;
    let comma = "";
    for (const [key, value] of Object.entries(body)) {
        if (value === undefined) continue;
        if (!append(comma + JSON.stringify(key) + ":")) return null;
        comma = ",";
        if (key === "input" && Array.isArray(value)) {
            for (const s of inputParts(value)) if (!append(s)) return null;
        } else if (!append(JSON.stringify(value))) return null;
    }
    return append("}") ? Buffer.concat(chunks, size) : null;
}

export class ResponsesOutputTooLarge extends Error {}

export function outboundResponsesText(body: unknown): string {
    try {
        return JSON.stringify(body);
    } catch (error) {
        if (!(error instanceof RangeError) || error.message !== "Invalid string length") throw error;
        throw new ResponsesOutputTooLarge("Responses payload still exceeds the transport string limit after image processing and history compression");
    }
}
