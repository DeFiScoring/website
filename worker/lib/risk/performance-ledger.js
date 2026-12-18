// worker/lib/risk/performance-ledger.js
// ----------------------------------------------------------------------------
// Risk R8 (#767): an event ledger for portfolio cash flows, net return and the
// same-basket hold benchmark. Values are kept in native and reporting units,
// inside a versioned ownership boundary. Each kind of flow is a separate line:
// contributions, withdrawals, internal transfers, rebase or share conversion,
// interest, fees, reward claims, realized receipts, price effects and FX
// effects. Realized performance is never inferred from a quoted APY.
// Contract: docs/data-contracts/risk-performance-ledger.md. Exact (Q).
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const PERFORMANCE_LEDGER_VERSION = "performance-ledger/1";
const q = Q.of, ZERO = q(0), ONE = q(1);

/**
 * Time-weighted and investor results from sub-period valuations.
 * periods: [{ start_value, end_value, flow_after }] where flow_after is the
 * external contribution (+) or withdrawal (−) at the end of that sub-period.
 */
export function returns({ opening, periods }) {
  let twr = ONE, value = q(opening), contributed = q(opening);
  const withheld = [];
  if (value.isZero()) withheld.push("zero_starting_capital");
  for (const p of periods) {
    if (p.end_value == null) { withheld.push("missing_flow_mark"); break; }
    const start = value;
    if (start.isZero()) { withheld.push("zero_starting_capital"); break; }
    twr = twr.mul(q(p.end_value).div(start));
    value = q(p.end_value).add(p.flow_after ?? "0");
    contributed = contributed.add(p.flow_after ?? "0");
  }
  if (withheld.length) return { withheld: [...new Set(withheld)] };
  return { closing: value.toString(), strategy_return: twr.sub(ONE).toString(), investor_pnl: value.sub(contributed).toString(), contributed: contributed.toString() };
}

/** Growth factor of a path where a flow lands just before the next return. */
export function pathFromReturns(opening, steps) {
  // steps: [{ r: "0.2" } | { flow: "900" }]
  const periods = [];
  let v = q(opening), cur = null;
  for (const s of steps) {
    if (s.r != null) { const end = v.mul(ONE.add(s.r)); periods.push({ start_value: v.toString(), end_value: end.toString(), flow_after: "0" }); v = end; }
    else if (s.flow != null) { periods[periods.length - 1].flow_after = q(periods[periods.length - 1].flow_after).add(s.flow).toString(); v = v.add(s.flow); }
  }
  return { opening: q(opening).toString(), periods };
}

/**
 * Money-weighted rate per period (IRR over equally spaced flows), only when it
 * is uniquely defined. With exactly one sign change in the cash-flow series,
 * Descartes' rule guarantees a single positive root of the growth factor.
 * flows: investor view, [-100, -900, +918] at t = 0, 1, 2.
 */
export function moneyWeighted(flows, { tolerance = "1/1000000000" } = {}) {
  const f = flows.map(q).filter((x, i, a) => !(x.isZero() && i === a.length - 1));
  let changes = 0, last = 0;
  for (const x of f) { const s = x.cmp(0); if (s && last && s !== last) changes++; if (s) last = s; }
  if (changes !== 1) return { withheld: ["money_weighted_not_unique"], sign_changes: changes };
  const npv = (g) => f.reduce((acc, x, i) => acc.add(x.div(powQ(g, i))), ZERO); // g = 1 + r
  let lo = q("1/1000"), hi = q(1000), flo = npv(lo);
  for (let i = 0; i < 200 && hi.sub(lo).cmp(tolerance) > 0; i++) {
    const mid = lo.add(hi).div(2);
    const fm = npv(mid);
    if (fm.cmp(0) === 0) { lo = hi = mid; break; }
    if ((fm.cmp(0) > 0) === (flo.cmp(0) > 0)) { lo = mid; flo = fm; } else hi = mid;
    // keep denominators small
    lo = q(lo.toFixed(15)); hi = q(hi.toFixed(15));
  }
  return { rate_per_period: lo.add(hi).div(2).sub(ONE).toFixed(9), unique: true };
}
const powQ = (g, n) => { let r = ONE; for (let i = 0; i < n; i++) r = r.mul(g); return r; };

/**
 * Reward accounting from a cumulative accrual counter.
 * Income is the increase in the counter. A claim or collection converts the
 * receivable to cash and is never new income.
 */
export function rewardStep({ cumulative_before, cumulative_after, claimed_before, collected = "0" }) {
  const income = q(cumulative_after).sub(cumulative_before);
  const receivableBefore = q(cumulative_after).sub(claimed_before);
  const receivableAfter = receivableBefore.sub(collected);
  if (receivableAfter.cmp(0) < 0) return { withheld: ["collection_exceeds_receivable"] };
  return { income: income.toString(), receivable: receivableAfter.toString(), cash_in: q(collected).toString(), new_income_from_collection: "0" };
}

/** Net return after explicit charges, each kept as its own line. */
export function netReturn({ capital, gross_gain, charges }) {
  if (q(capital).isZero()) return { withheld: ["zero_starting_capital"] };
  const total = charges.reduce((a, c) => a.add(c.amount), ZERO);
  const net = q(gross_gain).sub(total);
  return { gross: q(gross_gain).toString(), charges: charges.map((c) => ({ kind: c.kind, amount: q(c.amount).toString() })),
    net: net.toString(), net_return: net.div(capital).toString() };
}

/**
 * A wrapper (share) position against the equivalent direct position.
 * Splits the change into share growth (at the opening price) and price effect
 * (on the closing underlying).
 */
export function wrapperAttribution({ shares, rate_open, rate_close, price_open, price_close }) {
  const u0 = q(shares).mul(rate_open), u1 = q(shares).mul(rate_close);
  const open = u0.mul(price_open), close = u1.mul(price_close);
  const share_growth = u1.sub(u0).mul(price_open);
  const price_effect = u1.mul(q(price_close).sub(price_open));
  const direct = { underlying: u1.toString(), value: u1.mul(price_close).toString() };
  return { open: open.toString(), close: close.toString(), share_growth: share_growth.toString(), price_effect: price_effect.toString(),
    reconciles: open.add(share_growth).add(price_effect).cmp(close) === 0 && direct.value === close.toString(), direct };
}

/**
 * Roll-forward of one boundary: opening + capital + income − costs = closing.
 * Blocks the comparison (with reasons) on a mismatch, a missing flow mark, an
 * unresolved owner, zero starting capital or a missing FX rate.
 */
export function rollForward({ boundary_version, opening, lines, observed_closing, reporting_ccy, fx = {}, versions = {} }) {
  const blocked = [];
  if (!boundary_version) blocked.push("ownership_boundary_unversioned");
  if (q(opening).isZero()) blocked.push("zero_starting_capital");
  let computed = q(opening);
  const byKind = {};
  for (const l of lines) {
    if (l.amount == null) { blocked.push("missing_flow_mark"); continue; }
    if (l.owner_resolved === false) { blocked.push("unresolved_ownership"); continue; }
    let amt = q(l.amount);
    if (l.ccy && l.ccy !== reporting_ccy) {
      if (fx[l.ccy] == null) { blocked.push("missing_fx"); continue; }
      amt = amt.mul(fx[l.ccy]);
    }
    if (l.kind === "internal_transfer") continue; // matched internal transfers net to zero; costs are their own line
    const sign = ["cost", "fee", "withdrawal", "trading_cost", "management_fee"].includes(l.kind) ? -1 : 1;
    computed = sign > 0 ? computed.add(amt) : computed.sub(amt);
    byKind[l.kind] = (byKind[l.kind] ?? ZERO).add(amt);
  }
  const closing = computed;
  const diff = observed_closing != null ? q(observed_closing).sub(closing) : null;
  if (diff && !diff.isZero()) blocked.push("closing_mismatch");
  const required = ["source", "charges", "benchmark", "policy"];
  const missingVersions = required.filter((k) => !versions[k]);
  if (missingVersions.length) blocked.push("versions_missing");
  return {
    version: PERFORMANCE_LEDGER_VERSION, boundary_version: boundary_version ?? null, reporting_ccy,
    computed_closing: closing.toString(), observed_closing: observed_closing ?? null, difference: diff ? diff.toString() : null,
    lines_by_kind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.toString()])),
    comparison: blocked.length ? { state: "blocked", reasons: [...new Set(blocked)] } : { state: "comparable" },
    versions: Object.freeze({ ...versions }),
  };
}

/** Same-basket hold benchmark: the opening basket held unchanged, valued at closing prices. */
export function holdBenchmark({ basket, prices_close }) {
  let v = ZERO;
  for (const [asset, units] of Object.entries(basket)) {
    if (prices_close[asset] == null) return { withheld: ["missing_benchmark_price:" + asset] };
    v = v.add(q(units).mul(prices_close[asset]));
  }
  return { value: v.toString() };
}

/** Quoted APY is a quote, not performance; it is recorded and never converted. */
export function realizedFromQuote() { return { withheld: ["quoted_apy_is_not_realized_performance"] }; }
