import type { Session } from "./session.js";
import { peekRegistryCostRow, scanRegistryCostRow, type CostRow, type CostsShape } from "./registry.js";
import { billingOverrides, onBillingOverridesChange, parseBillingSettings, setBillingOverrides, type BillingPrice } from "./billing-settings.js";
export { billingOverrides, parseBillingSettings, setBillingOverrides, type BillingPrice };

/**
 * #4899: per-model billing prices ($ per million tokens).
 *
 * Two faces share this module:
 *  - SPEND accounting: every upstream usage report settles a running USD
 *    ledger on `session.stats.costUsd` (input / cacheRead / cacheWrite /
 *    output), billed at the price resolved by the producing request.
 *  - SAVINGS estimate: the web panel prices fold economics with the same
 *    `{w,r,q}` profile the cache report already uses
 *    (`metadata.cachePriceProfile`) — see `savedUsdFromFolds`.
 *
 * Resolution priority: user overrides (`billing.prices` in the config file)
 * win over the models.dev registry snapshot. Overrides resolve through the
 * SAME name matching as the registry (roots/variants/case-fold/host
 * provider namespace), so `"anthropic/claude-sonnet-4-5"`, a bare
 * `"claude-sonnet-4-5"`, and case drift all hit.
 *
 * Billing fallbacks are deliberately CONSERVATIVE and differ from the
 * economics-profile fallbacks (kernel ratios r=0.1w, q=4w): a spend
 * estimate must never invent a discount — absent cacheRead/cacheWrite/output
 * bill at the input rate, and a row without a usable input price yields no
 * price at all (the session shows tokens only, never fake dollars).
 */

interface ResolvedBillingPrice {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    source: "config" | "registry";
}

export type RequestBilling = {
    readonly model: string | undefined;
    readonly price: Readonly<ResolvedBillingPrice> | undefined;
};

function posNum(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function nonNegNum(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

let overrideCostRows: CostsShape | null = null;
onBillingOverridesChange((prices) => {
    overrideCostRows = overrideCosts(prices);
});

function overrideCosts(prices: Record<string, BillingPrice> = billingOverrides()): CostsShape | null {
    const keys = Object.keys(prices);
    if (keys.length === 0) return null;
    const costs: CostsShape = {};
    for (const k of keys) {
        const v = prices[k];
        if (v === undefined) continue;
        costs[k] = { input: v.input, output: v.output, cache_read: v.cacheRead, cache_write: v.cacheWrite };
    }
    return costs;
}

export function resolveBillingPrice(model: string | undefined, host?: string): ResolvedBillingPrice | undefined {
    if (!model) return undefined;
    if (overrideCostRows !== null) {
        const hit = scanRegistryCostRow(overrideCostRows, model, host, { conflictHint: "billing.prices" });
        if (hit) return finalize(hit.row, "config");
    }
    const row = peekRegistryCostRow(model, host);
    return row !== undefined ? finalize(row, "registry") : undefined;
}

function finalize(row: CostRow, source: "config" | "registry"): ResolvedBillingPrice {
    const input = row.input;
    return {
        input,
        output: row.output ?? input,
        cacheRead: row.cache_read ?? input,
        cacheWrite: row.cache_write ?? input,
        source,
    };
}

/** The session stamp is for display. A missing price in the request snapshot
 *  means tokens only, even when a model-less turn keeps the display stamp. */
export function stampBillingPrice(session: Session, model: string | undefined, host?: string): RequestBilling {
    if (!model) return { model: undefined, price: undefined };
    const price = resolveBillingPrice(model, host);
    if (price !== undefined) {
        session.metadata.billingPrice = { ...price, model };
    } else {
        delete session.metadata.billingPrice;
    }
    return { model, price };
}

/** Metadata is persisted user-editable JSON — re-validate on read (same
 *  discipline as stampedPriceProfile): only finite non-negative numbers
 *  survive; a corrupt stamp disables billing for the session instead of
 *  poisoning the ledger. */
export function stampedBillingPrice(session: Session): ResolvedBillingPrice | undefined {
    const v = session.metadata?.billingPrice;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const o = v as Record<string, unknown>;
    const input = posNum(o.input);
    if (input === undefined) return undefined;
    const out: ResolvedBillingPrice = { input, source: o.source === "config" ? "config" : "registry", output: nonNegNum(o.output) ?? input, cacheRead: nonNegNum(o.cacheRead) ?? input, cacheWrite: nonNegNum(o.cacheWrite) ?? input };
    return out;
}

/** #5303: validate the persisted USD spend ledger blob (`stats.costUsd`).
 *  stats are user-editable JSON — only finite non-negative fields survive;
 *  a partially-valid blob zero-fills missing lanes (the writer always emits
 *  all four, init 0), an all-invalid one reads as "no ledger" instead of
 *  poisoning the ledger. Shared by the restore path (persist.buildSession)
 *  and the panel (sessions-data): one definition of what a ledger means. */
export function validCostUsd(v: unknown): { input: number; cacheRead: number; cacheWrite: number; output: number } | undefined {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const o = v as Record<string, unknown>;
    const input = nonNegNum(o.input), cacheRead = nonNegNum(o.cacheRead), cacheWrite = nonNegNum(o.cacheWrite), output = nonNegNum(o.output);
    if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) return undefined;
    return { input: input ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0, output: output ?? 0 };
}

/** Bill one settled usage report's input side: fresh input at the input
 *  rate, cache reads at cacheRead, cache writes (anthropic-style creation)
 *  at cacheWrite. `total` is the normalized prompt total (split semantics:
 *  fresh + read + creation; inclusive semantics: cached folded in). */
export function billInputUsage(session: Session, s: { total: number; cached: number | null; creation?: number }, billing?: RequestBilling): void {
    const price = billing === undefined ? stampedBillingPrice(session) : billing.price;
    if (price === undefined || !(s.total > 0)) return;
    const st = session.stats.costUsd ?? (session.stats.costUsd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    const cached = Math.max(0, s.cached ?? 0);
    const creation = Math.max(0, s.creation ?? 0);
    const fresh = Math.max(0, s.total - cached - creation);
    st.input += (fresh * price.input) / 1e6;
    st.cacheRead += (Math.min(cached, Math.max(0, s.total)) * price.cacheRead) / 1e6;
    st.cacheWrite += (creation * price.cacheWrite) / 1e6;
}

/** Bill output tokens — called exactly where stats.outputTokens accumulates. */
export function billOutputUsage(session: Session, out: number, billing?: RequestBilling): void {
    if (!(out > 0)) return;
    const price = billing === undefined ? stampedBillingPrice(session) : billing.price;
    if (price === undefined) return;
    const st = session.stats.costUsd ?? (session.stats.costUsd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    st.output += (out * price.output) / 1e6;
}

/** Money mirror of the fold economics (#4899): the same `{w,r,q}` profile the
 *  cache report prices with, applied to the same per-fold decomposition the
 *  panel already shows in tokens (netSaved = Σ[(S−σ)·ra − T − σ]).
 *  per-fold $ = (S−σ)·ra·r − [(w−r)·T + q·σ − r·S] — avoided turns priced at
 *  the cache-read rate, the fold re-upload at the write premium, the summary
 *  at the output rate (kernel/cache-report.ts computeFoldEconomics). Can go
 *  negative for folds that have not paid back yet — honest, like the token
 *  display. Returns undefined when no profile is stamped: never priced on
 *  fabricated defaults. */
export function savedUsdFromFolds(
    folds: Array<{ S?: number; sigma?: number; T?: number; requestsAfter?: number }>,
    profile: { w?: number; r?: number; q?: number } | undefined,
): number | undefined {
    if (!profile || typeof profile !== "object") return undefined;
    const w = typeof profile.w === "number" && Number.isFinite(profile.w) && profile.w >= 0 ? profile.w : undefined;
    const r = typeof profile.r === "number" && Number.isFinite(profile.r) && profile.r >= 0 ? profile.r : undefined;
    const q = typeof profile.q === "number" && Number.isFinite(profile.q) && profile.q >= 0 ? profile.q : undefined;
    if (w === undefined || r === undefined || q === undefined) return undefined;
    let total = 0;
    let seen = false;
    for (const f of folds) {
        const S = f.S ?? 0, sig = f.sigma ?? 0, T = f.T ?? 0, ra = f.requestsAfter ?? 0;
        seen = true;
        const perTurn = (S - sig) * ra * r;
        const oneTime = (w - r) * T + q * sig - r * S;
        total += (perTurn - oneTime) / 1e6;
    }
    return seen ? total : undefined;
}
