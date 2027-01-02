// What a call costs before it is made, and how much of a limit is used (#1883).
// Both use the price code of the ledger (#1882), so a shown price and a charged
// price cannot differ. Amounts are credits. What a credit costs is not decided.
import { MAX_CREDITS, quote } from "../../../worker/lib/history/tariff.js";

/** Cost of `calls` answers of one method, or null when the method has no price. It is the most they can cost: a refusal is free. */
export function previewCost(tariff, method, calls) {
  const q = quote(tariff, method);
  if (!q || !Number.isSafeInteger(calls) || calls < 1 || calls * q.max_credits > MAX_CREDITS) return null;
  return { method, calls, units_each: q.units, credits_each: q.max_credits, credits: calls * q.max_credits, tariff_version: q.tariff_version, cache_hits: q.cache_hits, repeats: q.repeats };
}

/** Shares in percent, ascending, each once. The customer chooses them; none is preset. */
export const alertsOk = (list) => Array.isArray(list) && list.length <= 5 && list.every((v, i) => Number.isSafeInteger(v) && v >= 1 && v <= 100 && (i === 0 || v > list[i - 1]));

/**
 * One scope of ledger.spending(). state: "no_limit_set" (reads are refused),
 * "stopped" (the cheapest priced read does not fit any more), "alert" or "ok".
 * crossed: the alert shares that are reached.
 */
export function limitView({ credits, cap }, { alerts, tariff }) {
  if (cap === null) return { used: credits, cap, left: null, percent: null, crossed: [], state: "no_limit_set" };
  const left = cap - credits;
  const crossed = alerts.filter((a) => cap > 0 && credits * 100 >= a * cap);
  return { used: credits, cap, left: Math.max(0, left), percent: cap > 0 ? Math.floor((credits * 100) / cap) : 100, crossed, state: !enoughLeft(left, tariff) ? "stopped" : crossed.length ? "alert" : "ok" };
}

/** Whether the credits left pay for the cheapest read. Without them every read is refused, whatever the limits say. */
export function enoughLeft(available, tariff) {
  const prices = Object.keys(tariff?.methods ?? {}).map((m) => quote(tariff, m).max_credits);
  return prices.length > 0 && available >= Math.min(...prices);
}

/** Alerts to send now. Each share is sent once per month and limit; `sent` is the set of what went out. */
export function newAlerts({ period, scope, view }, sent) {
  return view.crossed.map((percent) => ({ id: `${period}/${scope}/${view.cap}/${percent}`, period, scope, percent })).filter((a) => !sent.has(a.id));
}
