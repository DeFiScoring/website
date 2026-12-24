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

export const EXIT_DEPTH_VERSION = "exit-depth/3";
const q = Q.of, ZERO = q(0), ONE = q(1);

/** A non-negative exact amount, or null when it is negative or unreadable. */
const amountOf = (v) => { try { const x = q(v); return x.cmp(0) >= 0 ? x : null; } catch { return null; } };
const need = (v, name) => { const x = amountOf(v); if (!x) throw new TypeError(`${name} must be a decimal of zero or more`); return x; };
const hoursOf = (v, name) => { if (!Number.isFinite(v) || v < 0) throw new TypeError(`${name} must be hours of zero or more`); return v; };

/**
 * One entry per id, in first-seen order. A repeat of the same amount is the
 * same claim; a different amount for one id is a conflict, and neither is used.
 */
function uniqueClaims(claims) {
  const byId = new Map();
  for (const c of claims) {
    const amount = amountOf(c.amount), prior = byId.get(c.id);
    if (!prior) byId.set(c.id, { id: c.id, amount, problem: amount ? null : "invalid_amount" });
    else if (!prior.problem && (!amount || prior.amount.cmp(amount) !== 0)) prior.problem = "conflicting_claim";
  }
  return [...byId.values()];
}

/**
 * Largest input whose average execution price stays within `max_slippage`
 * of mid on a constant-product pool with fee f. With x the input reserve and
 * a = 1 − f, the average price relative to mid is x·a / (x + in·a) ≥ 1 − s,
 * so in ≤ x·(a − (1 − s)) / (a·(1 − s)). The result is 0 when the fee alone
 * exceeds the slippage. The limit must be below 1: at 1 any price is
 * accepted, so there is no largest size.
 */
export function executableSize(pool, max_slippage) {
  const fee = need(pool.fee ?? "0", "fee"), slip = need(max_slippage, "max_slippage"), x = need(pool.x, "pool.x");
  if (fee.cmp(1) > 0 || slip.cmp(1) >= 0) throw new RangeError("fee must be at most 1 and max_slippage below 1");
  const a = ONE.sub(fee), s1 = ONE.sub(slip);
  const num = x.mul(a.sub(s1));
  return num.cmp(0) <= 0 ? ZERO : num.div(a.mul(s1));
}

/** Execute a sale and report average price vs mid. A zero sale has no average price. */
export function trade(pool, amount) {
  if (need(amount, "amount").isZero()) return { proceeds: ZERO, avg_vs_mid: null, pool };
  const mid = q(pool.y).div(pool.x);
  const r = swapExactIn(pool, amount);
  return { proceeds: r.out, avg_vs_mid: r.out.div(q(amount)).div(mid), pool: r.pool };
}

/**
 * Claims sharing one executable capacity, consumed in order. The sum never
 * exceeds the capacity, and the remainder of each claim stays unresolved.
 * claims: [{ id, amount }] in the order given. A claim that is negative,
 * unreadable or listed with two amounts takes nothing and its open amount is null.
 */
export function shareCapacity(capacity, claims) {
  let left = need(capacity, "capacity");
  const out = uniqueClaims(claims).map((c) => {
    if (c.problem) return { id: c.id, requested: null, filled: "0", unresolved: null, state: c.problem };
    const take = left.min(c.amount); left = left.sub(take);
    return { id: c.id, requested: c.amount.toString(), filled: take.toString(), unresolved: c.amount.sub(take).toString() };
  });
  return { capacity: q(capacity).toString(), filled_total: q(capacity).sub(left).toString(), remaining: left.toString(), claims: out };
}

// Retries may repeat the same quote observation, but capacity is keyed by id.
// Disagreement in amount or state is unresolved; never choose an observation
// by input order or add a second copy of the capacity.
function uniqueQuotes(quotes) {
  const byId = new Map();
  for (const quote of quotes) {
    const size = amountOf(quote.size);
    const candidate = { ...quote, size: size ? size.toString() : "0", state: size ? quote.state ?? "quoted" : "invalid_quote" };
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
  const wanted = need(amount, "amount");
  const depth = executableSize(pool, max_slippage).sub(need(depth_used, "depth_used")).max(0);
  const executable = depth.min(wanted);
  let rest = wanted.sub(executable), conditional = ZERO;
  const quoteRows = [];
  for (const qt of uniqueQuotes(quotes)) {
    if (rest.isZero()) break;
    if (["disputed", "conflicting_quote", "invalid_quote"].includes(qt.state)) { quoteRows.push({ id: qt.id, used: "0", state: qt.state }); continue; }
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
  return uniqueClaims(exits).map((e) => {
    if (e.problem) return { id: e.id, amount: null, executable: "0", conditional: "0", unresolved: null, state: e.problem };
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
 * A confirmation after the deadline is `confirmed_late`: nothing was usable in
 * time. `unresolved_at_deadline` is what the exit still owes at the deadline.
 */
export function completionAt({ amount, start_hours = 0, base_hours, deadline_hours, ops = {} }) {
  const wanted = need(amount, "amount");
  const eta = hoursOf(start_hours, "start_hours") + hoursOf(base_hours, "base_hours")
    + hoursOf(ops.keeper_outage_hours ?? 0, "keeper_outage_hours") + hoursOf(ops.liveness_delay_hours ?? 0, "liveness_delay_hours");
  hoursOf(deadline_hours, "deadline_hours");
  const reasons = [];
  if (ops.keeper_outage_hours) reasons.push("keeper_outage");
  if (ops.liveness_delay_hours) reasons.push("liveness_delay");
  const convertible = ops.conversion_cap == null ? wanted : wanted.min(need(ops.conversion_cap, "conversion_cap"));
  if (convertible.cmp(wanted) < 0) reasons.push("conversion_cap");
  const nothing = { usable_by_deadline: "0", unresolved_at_deadline: wanted.toString() };
  if (ops.oracle_stale) return { state: "blocked", reasons: [...reasons, "oracle_stale"], ...nothing, missed_deadline: true };
  if (ops.paused) return { state: "blocked", reasons: [...reasons, "protocol_paused"], ...nothing, missed_deadline: true };
  if (ops.quote_disputed) return { state: "unconfirmed", reasons: [...reasons, "quote_disputed"], ...nothing, missed_deadline: true };
  const at = ops.confirmed_at == null ? null : hoursOf(ops.confirmed_at, "confirmed_at");
  if (at != null && at < start_hours) return { state: "unconfirmed", eta_hours: eta, reasons: [...reasons, "confirmation_before_start"], ...nothing, missed_deadline: eta > deadline_hours };
  if (at == null) return { state: "unconfirmed", eta_hours: eta, reasons, ...nothing, missed_deadline: eta > deadline_hours };
  if (at > deadline_hours) return { state: "confirmed_late", eta_hours: eta, confirmed_at_hours: at, reasons, ...nothing, missed_deadline: true };
  return { state: "confirmed", eta_hours: eta, reasons, usable_by_deadline: convertible.toString(),
    unresolved_at_deadline: wanted.sub(convertible).toString(), missed_deadline: false };
}

/** L2 sequencer / forced inclusion: conditional research only. */
export function l2Timing({ lower_hours = null, upper_hours = null, source = null }) {
  const bounded = [lower_hours, upper_hours].every((h) => Number.isFinite(h) && h >= 0) && lower_hours <= upper_hours;
  if (!bounded || !source) return { state: "unavailable", enrollment: "none", inferred_remote_receipt: false };
  return { state: "conditional_research", lower_hours, upper_hours, source, enrollment: "none", inferred_remote_receipt: false };
}

/**
 * Usable cash by horizon, with and without optional liquidity (quotes,
 * facilities). The "with optional" figures label the conditional part
 * separately; it never becomes confirmed cash.
 * legs: [{ id?, kind: "confirmed"|"executable"|"conditional", amount, available_hours }]
 * A leg with no known time is usable at no horizon and is listed in `untimed`.
 * A leg id listed twice counts once, and not at all when the listings differ.
 */
export function usableByHorizon(legs, horizons) {
  const byId = new Map(), conflicts = new Set();
  legs.forEach((l, i) => {
    if (!["confirmed", "executable", "conditional"].includes(l.kind)) throw new TypeError(`unknown leg kind: ${l.kind}`);
    const leg = { id: l.id ?? null, kind: l.kind, amount: need(l.amount, "amount"), hours: l.available_hours };
    const key = l.id ?? `#${i}`, prior = byId.get(key);
    if (!prior) byId.set(key, leg);
    else if (prior.kind !== leg.kind || prior.hours !== leg.hours || prior.amount.cmp(leg.amount) !== 0) conflicts.add(key);
  });
  const used = [...byId].filter(([key]) => !conflicts.has(key)).map(([, l]) => l);
  const timed = used.filter((l) => Number.isFinite(l.hours));
  const untimed = used.filter((l) => !Number.isFinite(l.hours)).reduce((a, l) => a.add(l.amount), ZERO);
  return horizons.map((h) => {
    const sum = (k) => timed.filter((l) => k.includes(l.kind) && l.hours <= h).reduce((a, l) => a.add(l.amount), ZERO);
    const base = sum(["confirmed", "executable"]), conditional = sum(["conditional"]);
    return { horizon_hours: h, without_optional: base.toString(), with_optional: base.add(conditional).toString(), conditional_part: conditional.toString(),
      ...(untimed.isZero() ? {} : { untimed: untimed.toString() }), ...(conflicts.size ? { conflicting_legs: [...conflicts].sort() } : {}) };
  });
}

export const ASSUMPTIONS_GRID_FIELDS = Object.freeze(["pool_fee", "max_slippage", "reserve_x", "reserve_y", "quote_sizes", "keeper_outage_hours",
  "liveness_delay_hours", "oracle_stale", "paused", "conversion_cap", "deadline_hours", "l2_bounds"]);

/**
 * The assumptions grid: one exit, one row per combination of assumptions, and
 * usable cash at each horizon with and without optional liquidity.
 * base: { amount, pool, quotes, base_hours, quote_hours, ops? }
 * axes: { max_slippage: [], pool_fee: [], keeper_outage_hours: [], liveness_delay_hours: [], oracle_stale: [], paused: [], conversion_cap: [] };
 * an axis left out keeps the base value. `quote_hours` null means the quote's
 * timing has no evidence, so it is usable at no horizon.
 * Everything in a row is an assumption: no row is a confirmed settlement.
 */
export function assumptionsGrid(base, axes, horizons) {
  const defaults = { max_slippage: base.max_slippage, pool_fee: base.pool.fee ?? "0", keeper_outage_hours: 0, liveness_delay_hours: 0,
    oracle_stale: false, paused: false, conversion_cap: null, ...base.ops };
  const names = Object.keys(defaults);
  const unknown = Object.keys(axes).filter((k) => !names.includes(k));
  if (unknown.length) throw new TypeError(`not a grid axis: ${unknown.join(", ")}`);
  const combos = names.reduce((rows, k) => rows.flatMap((r) => (axes[k] ?? [defaults[k]]).map((v) => ({ ...r, [k]: v }))), [{}]);
  return {
    version: EXIT_DEPTH_VERSION,
    fixed: { amount: q(base.amount).toString(), reserve_x: q(base.pool.x).toString(), reserve_y: q(base.pool.y).toString(), base_hours: base.base_hours, quote_hours: base.quote_hours ?? null },
    missing_evidence: ["market depth history", "real quotes and their timing", "L2 forced-inclusion bounds"],
    rows: combos.map((a) => {
      const b = exitBuckets({ amount: base.amount, pool: { ...base.pool, fee: a.pool_fee }, max_slippage: a.max_slippage, quotes: base.quotes ?? [] });
      const blocked = a.oracle_stale || a.paused;
      const delay = a.keeper_outage_hours + a.liveness_delay_hours;
      const executable = a.conversion_cap == null ? q(b.executable) : q(b.executable).min(need(a.conversion_cap, "conversion_cap"));
      const legs = blocked ? [] : [
        { id: "pool", kind: "executable", amount: executable.toString(), available_hours: base.base_hours + delay },
        { id: "quotes", kind: "conditional", amount: b.conditional, available_hours: base.quote_hours == null ? null : base.quote_hours + delay }];
      const out = q(b.unresolved).add(q(b.executable).sub(executable)).add(blocked ? executable.add(b.conditional) : ZERO);
      return { assumptions: a, executable: blocked ? "0" : executable.toString(), conditional: blocked ? "0" : b.conditional, unresolved: out.toString(),
        usable: usableByHorizon(legs, horizons) };
    }),
  };
}
