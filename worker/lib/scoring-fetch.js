// Outbound HTTP budget for one scheduled score tick, and with `timeoutMs` a time
// limit for each request, which the alert scan uses (handlers/cron.js).
// Interactive requests have no scope and use fetch unchanged, even when a cron
// scan overlaps them.
import { AsyncLocalStorage } from "node:async_hooks";

const scoringBudget = new AsyncLocalStorage();

export function withScoringBudget(budget, scan) {
  return scoringBudget.run(budget, scan);
}

export function scoringBudgetExhausted() {
  return scoringBudget.getStore()?.exhausted === true;
}

/** How many requests the scan may still make. Without a budget there is no limit here. */
export function scoringBudgetLeft() {
  const budget = scoringBudget.getStore();
  return budget ? Math.max(0, budget.limit - budget.used) : Infinity;
}

export async function scoringFetch(url, init) {
  const budget = scoringBudget.getStore();
  if (budget) {
    if (budget.used >= budget.limit) {
      budget.exhausted = true;
      throw new Error("subrequest_budget_exhausted");
    }
    budget.used++;
    if (budget.timeoutMs) return fetch(url, { ...init, signal: init?.signal || AbortSignal.timeout(budget.timeoutMs) });
  }
  return fetch(url, init);
}

/** scoringFetch for a caller with an allowance of its own: `take` runs before each request and throws to refuse it. `via` is the fetch it was handed. */
export function meteredFetch(take, via = scoringFetch) {
  return (...args) => { take(); return via(...args); };
}
