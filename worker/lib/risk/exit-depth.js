// worker/lib/risk/exit-depth.js
// ----------------------------------------------------------------------------
// Assurance X5 (#825): bounds on exit depth, operational delays and liquidity
// claims that overlap.
//
// The fixtures use executable sizes with pool fees, consume inventory and
// share capacity across claims, including two exits at the same time. Three
// quantities are kept apart: observable pool depth, conditional solver
// quotes and confirmed settlement. Sequencer and forced-inclusion timing on
// an L2 is conditional research only: it is given lower and upper bounds, or
// marked unavailable.
// Contract: docs/data-contracts/risk-exit-depth.md. Exact (Q), fixtures only.
// ----------------------------------------------------------------------------

import { Q, swapExactIn } from "./liquidation-journal.js";

export const EXIT_DEPTH_VERSION = "exit-depth/2";
const q = Q.of, ZERO = q(0), ONE = q(1);

/**
 * Largest input whose average execution price stays within `max_slippage`
 * of mid on a constant-product pool with fee f. With x the input reserve and
 * a = 1 − f, the average price relative to mid is x·a / (x + in·a) ≥ 1 − s,
 * so in ≤ x·(a − (1 − s)) / (a·(1 − s)). The result is 0 when the fee alone
 * exceeds the slippage.
 */
export function executableSize(pool, max_slippage) {
  const a = ONE.sub(pool.fee ?? "0"), s1 = ONE.sub(max_slippage), x = q(pool.x);
  const num = x.mul(a.sub(s1));
  return num.cmp(0) <= 0 ? ZERO : num.div(a.mul(s1));
}

/** Execute a sale and report average price vs mid. */
export function trade(pool, amount) {
  const mid = q(pool.y).div(pool.x);
  const r = swapExactIn(pool, amount);
  return { proceeds: r.out, avg_vs_mid: r.out.div(q(amount)).div(mid), pool: r.pool };
}

/**
 * Claims sharing one executable capacity, consumed in order. The sum never
 * exceeds the capacity, and the remainder of each claim stays unresolved.
 * claims: [{ id, amount }] in the order given.
 */
export function shareCapacity(capacity, claims) {
  let left = q(capacity);
  const out = claims.map((c) => {
    const take = left.min(c.amount); left = left.sub(take);
    return { id: c.id, requested: q(c.amount).toString(), filled: take.toString(), unresolved: q(c.amount).sub(take).toString() };
  });
  return { capacity: q(capacity).toString(), filled_total: q(capacity).sub(left).toString(), remaining: left.toString(), claims: out };
}

// Retries may repeat the same quote observation, but capacity is keyed by id.
// Disagreement in amount or state is unresolved; never choose an observation
// by input order or add a second copy of the capacity.
function uniqueQuotes(quotes) {
  const byId = new Map();
  for (const quote of quotes) {
    const candidate = { ...quote, size: q(quote.size).toString(), state: quote.state ?? "quoted" };
    const prior = byId.get(candidate.id);
    if (!prior) byId.set(candidate.id, candidate);
    else if (prior.state === "conflicting_quote" || prior.size !== candidate.size || prior.state !== candidate.state)
      byId.set(candidate.id, { id: candidate.id, size: "0", state: "conflicting_quote" });
  }
  return [...byId.values()];
}

/**
 * Classify one exit of `amount` units into three buckets:
 *  - executable: within observable pool depth at the slippage limit;
 *  - conditional: covered by solver quotes or a redemption queue that are
 *    not yet confirmed;
 *  - unresolved: no route.
 * Units: underlying token units (the DS-18 fixture uses whole units).
 */
export function exitBuckets({ amount, pool, max_slippage, quotes = [], depth_used = "0" }) {
  const depth = executableSize(pool, max_slippage).sub(depth_used).max(0);
  const executable = depth.min(amount);
  let rest = q(amount).sub(executable), conditional = ZERO;
  const quoteRows = [];
  for (const qt of uniqueQuotes(quotes)) {
    if (rest.isZero()) break;
    if (qt.state === "disputed" || qt.state === "conflicting_quote") { quoteRows.push({ id: qt.id, used: "0", state: qt.state }); continue; }
    const take = rest.min(qt.size); conditional = conditional.add(take); rest = rest.sub(take);
    quoteRows.push({ id: qt.id, used: take.toString(), state: qt.state ?? "quoted", confirmed: false });
  }
  return { units: "underlying token units", amount: q(amount).toString(), executable: executable.toString(), conditional: conditional.toString(),
    unresolved: rest.toString(), quotes: quoteRows, depth_after: depth.sub(executable).toString() };
}

/** Two or more exits at once: they share pool depth and quote capacity in the given order. */
export function competingExits({ exits, pool, max_slippage, quotes }) {
  let depthUsed = ZERO;
  const unique = uniqueQuotes(quotes);
  const quoteLeft = new Map(unique.map((x) => [x.id, q(x.size)]));
  return exits.map((e) => {
    const qs = unique.map((x) => ({ ...x, size: quoteLeft.get(x.id).toString() }));
    const b = exitBuckets({ amount: e.amount, pool, max_slippage, quotes: qs, depth_used: depthUsed.toString() });
    depthUsed = depthUsed.add(b.executable);
    for (const r of b.quotes) if (quoteLeft.has(r.id)) quoteLeft.set(r.id, quoteLeft.get(r.id).sub(r.used));
    return { id: e.id, ...b };
  });
}

/**
 * Operational conditions that delay or block completion. Uncertain
 * completion stays unconfirmed. Returns the completion state at a deadline.
 * ops: { keeper_outage_hours?, liveness_delay_hours?, oracle_stale?, paused?, conversion_cap?, quote_disputed?, confirmed_at? }
 */
export function completionAt({ amount, start_hours = 0, base_hours, deadline_hours, ops = {} }) {
  const reasons = [];
  let hours = base_hours + (ops.keeper_outage_hours ?? 0) + (ops.liveness_delay_hours ?? 0);
  if (ops.keeper_outage_hours) reasons.push("keeper_outage");
  if (ops.liveness_delay_hours) reasons.push("liveness_delay");
  let convertible = q(amount);
  if (ops.conversion_cap != null) { convertible = convertible.min(ops.conversion_cap); if (convertible.cmp(amount) < 0) reasons.push("conversion_cap"); }
  if (ops.oracle_stale) { reasons.push("oracle_stale"); return { state: "blocked", reasons, usable_by_deadline: "0", missed_deadline: true }; }
  if (ops.paused) { reasons.push("protocol_paused"); return { state: "blocked", reasons, usable_by_deadline: "0", missed_deadline: true }; }
  if (ops.quote_disputed) { reasons.push("quote_disputed"); return { state: "unconfirmed", reasons, usable_by_deadline: "0", missed_deadline: true }; }
  const eta = start_hours + hours;
  const confirmed = ops.confirmed_at != null && ops.confirmed_at <= deadline_hours;
  if (!confirmed) return { state: "unconfirmed", eta_hours: eta, reasons, usable_by_deadline: "0", missed_deadline: eta > deadline_hours };
  return { state: "confirmed", eta_hours: eta, reasons, usable_by_deadline: convertible.toString(), missed_deadline: false };
}

/** L2 sequencer / forced inclusion: conditional research only. */
export function l2Timing({ lower_hours = null, upper_hours = null, source = null }) {
  if (lower_hours == null || upper_hours == null || !source) return { state: "unavailable", enrollment: "none", inferred_remote_receipt: false };
  return { state: "conditional_research", lower_hours, upper_hours, source, enrollment: "none", inferred_remote_receipt: false };
}

/**
 * Usable cash by horizon, with and without optional liquidity (quotes,
 * facilities). The "with optional" figures label the conditional part
 * separately; it never becomes confirmed cash.
 * legs: [{ kind: "confirmed"|"executable"|"conditional", amount, available_hours }]
 */
export function usableByHorizon(legs, horizons) {
  return horizons.map((h) => {
    const sum = (k) => legs.filter((l) => k.includes(l.kind) && l.available_hours <= h).reduce((a, l) => a.add(l.amount), ZERO);
    const base = sum(["confirmed", "executable"]);
    return { horizon_hours: h, without_optional: base.toString(), with_optional: base.add(sum(["conditional"])).toString(), conditional_part: sum(["conditional"]).toString() };
  });
}

export const ASSUMPTIONS_GRID_FIELDS = Object.freeze(["pool_fee", "max_slippage", "reserve_x", "reserve_y", "quote_sizes", "keeper_outage_hours",
  "liveness_delay_hours", "oracle_stale", "paused", "conversion_cap", "deadline_hours", "l2_bounds"]);
