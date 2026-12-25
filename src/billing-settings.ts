/**
 * Zero-dependency billing settings parser & override store so config.ts does
 * not pull in registry.ts / fetch-util.ts through billing.ts.
 */

export interface BillingPrice {
    /** $ per 1M input tokens. Required — a price anchored on nothing bills nothing honestly. */
    input: number;
    /** $ per 1M output tokens. Defaults to the input rate when absent. */
    output?: number;
    /** $ per 1M cache-READ tokens. Defaults to the input rate when absent. */
    cacheRead?: number;
    /** $ per 1M cache-WRITE tokens. Defaults to the input rate when absent. */
    cacheWrite?: number;
}

interface BillingSettings {
    prices: Record<string, BillingPrice>;
}

function posNum(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function nonNegNum(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const REJECT = Symbol("reject");
function nonNegNumStrict(v: unknown): number | undefined | typeof REJECT {
    if (v === undefined) return undefined;
    return nonNegNum(v) !== undefined ? (v as number) : REJECT;
}

export function parseBillingSettings(value: unknown): BillingSettings | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) return undefined;
    const root = value as Record<string, unknown>;
    for (const k of Object.keys(root)) if (k !== "prices") return undefined;
    if (root["prices"] === undefined) {
        return { prices: {} };
    }
    if (root["prices"] === null || typeof root["prices"] !== "object" || Array.isArray(root["prices"])) return undefined;
    const prices: Record<string, BillingPrice> = {};
    for (const [key, entry] of Object.entries(root["prices"] as Record<string, unknown>)) {
        if (!key || key.length > 256) return undefined;
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
        const o = entry as Record<string, unknown>;
        for (const k of Object.keys(o)) {
            if (k !== "input" && k !== "output" && k !== "cacheRead" && k !== "cacheWrite") return undefined;
        }
        const input = posNum(o.input);
        if (input === undefined) return undefined;
        const p: BillingPrice = { input };
        const out = nonNegNumStrict(o.output);
        if (out === REJECT) return undefined;
        if (out !== undefined) p.output = out;
        const cacheRead = nonNegNumStrict(o.cacheRead);
        if (cacheRead === REJECT) return undefined;
        if (cacheRead !== undefined) p.cacheRead = cacheRead;
        const cacheWrite = nonNegNumStrict(o.cacheWrite);
        if (cacheWrite === REJECT) return undefined;
        if (cacheWrite !== undefined) p.cacheWrite = cacheWrite;
        prices[key] = p;
    }
    return { prices };
}

let overridePrices: Record<string, BillingPrice> = {};
let overrideListeners: Array<(prices: Record<string, BillingPrice>) => void> = [];

export function onBillingOverridesChange(fn: (prices: Record<string, BillingPrice>) => void): void {
    overrideListeners.push(fn);
}

export function setBillingOverrides(prices: Record<string, BillingPrice> | undefined): void {
    overridePrices = prices ?? {};
    for (const fn of overrideListeners) fn(overridePrices);
}

export function billingOverrides(): Record<string, BillingPrice> {
    return overridePrices;
}
