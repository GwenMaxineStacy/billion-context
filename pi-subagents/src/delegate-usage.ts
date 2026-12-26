import type { Usage } from "./delegate-events.js";

/** Cumulative delegate usage across the session (separate display mode). */
let delegateUsageTotal: Usage | undefined;

export function addDelegateUsage(u: Usage): void {
  delegateUsageTotal = delegateUsageTotal
    ? accumulateUsage(delegateUsageTotal, u)
    : u;
}

export function getDelegateUsage(): Usage | undefined {
  return delegateUsageTotal;
}

export function resetDelegateUsage(): void {
  delegateUsageTotal = undefined;
}

export function accumulateUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0),
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}
