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
