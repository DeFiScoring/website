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

export const PERFORMANCE_LEDGER_VERSION = "performance-ledger/3";
const q = Q.of, ZERO = q(0), ONE = q(1);
// Searched growth factors per period: a loss of all but a millionth, to a million times.
const GROWTH_MIN = q("1/1000000"), GROWTH_MAX = q("1000000");

/**
 * Time-weighted and investor results from sub-period valuations.
 * periods: [{ start_value, end_value, flow_after }] where flow_after is the
 * external contribution (+) or withdrawal (−) at the end of that sub-period.
 * A flow left out means there was none; `null` means it is not known, which
 * withholds the result. A stated start_value must equal the value the last
 * sub-period closed at: a difference is money that moved and was not recorded.
 */
export function returns({ opening, periods }) {
  let twr = ONE, value = q(opening), contributed = q(opening);
  const withheld = [];
  // A ratio over a negative value has no meaning as a return.
  if (value.cmp(0) < 0) withheld.push("negative_value");
  if (value.isZero()) withheld.push("zero_starting_capital");
  for (const p of periods) {
    if (p.end_value == null || p.flow_after === null) { withheld.push("missing_flow_mark"); break; }
    const start = value;
    if (p.start_value != null && q(p.start_value).cmp(start) !== 0) { withheld.push("unrecorded_flow"); break; }
    if (start.isZero()) { withheld.push("zero_starting_capital"); break; }
    if (q(p.end_value).cmp(0) < 0 || q(p.end_value).add(p.flow_after ?? "0").cmp(0) < 0) { withheld.push("negative_value"); break; }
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
    else throw new TypeError("each step needs a return or a flow");
  }
  return { opening: q(opening).toString(), periods };
}

/**
 * Money-weighted rate per period (IRR over equally spaced flows), only when it
 * is uniquely defined. With exactly one sign change in the cash-flow series,
 * Descartes' rule guarantees a single positive root of the growth factor.
 * flows: investor view, [-100, -900, +918] at t = 0, 1, 2.
 */
export function moneyWeighted(flows, { tolerance = "1/1000000000000" } = {}) {
  const f = flows.map(q);
  while (f.length && f[f.length - 1].isZero()) f.pop();
  let changes = 0, last = 0;
  for (const x of f) { const s = x.cmp(0); if (s && last && s !== last) changes++; if (s) last = s; }
  if (changes !== 1) return { withheld: ["money_weighted_not_unique"], sign_changes: changes };
  // Horner form of Σ flow_i × g^(n−i), g = 1 + r: the same root as the present
  // value, without dividing by g.
  const value = (g) => f.reduce((acc, x) => acc.mul(g).add(x), ZERO);
  let lo = GROWTH_MIN, hi = GROWTH_MAX;
  const sLo = value(lo).cmp(0), sHi = value(hi).cmp(0);
  // The root exists but lies outside the searched range: a bound is not a rate.
  if (sLo && sLo === sHi) return { withheld: ["money_weighted_out_of_range"], sign_changes: changes };
  if (!sLo) hi = lo;
  else if (!sHi) lo = hi;
  for (let i = 0; i < 200 && hi.sub(lo).cmp(tolerance) > 0; i++) {
    const mid = q(lo.add(hi).div(2).toFixed(15)); // keep denominators small
    const s = value(mid).cmp(0);
    if (s === 0) { lo = hi = mid; break; }
    if (s === sLo) lo = mid; else hi = mid;
  }
  return { rate_per_period: lo.add(hi).div(2).sub(ONE).toFixed(9), unique: true };
}

/**
 * Reward accounting from a cumulative accrual counter.
 * Income is the increase in the counter. A claim or collection converts the
 * receivable to cash and is never new income.
 */
export function rewardStep({ cumulative_before, cumulative_after, claimed_before, collected = "0" }) {
  const income = q(cumulative_after).sub(cumulative_before);
  // A cumulative counter only rises. A fall is a reset or a bad read, not a loss.
  if (income.cmp(0) < 0) return { withheld: ["counter_decreased"] };
  if (q(collected).cmp(0) < 0) return { withheld: ["invalid_collection"] };
  const receivableBefore = q(cumulative_after).sub(claimed_before);
  const receivableAfter = receivableBefore.sub(collected);
  if (receivableAfter.cmp(0) < 0) return { withheld: ["collection_exceeds_receivable"] };
  return { income: income.toString(), receivable: receivableAfter.toString(), cash_in: q(collected).toString(), new_income_from_collection: "0" };
}

/** Net return after explicit charges, each kept as its own line. */
export function netReturn({ capital, gross_gain, charges }) {
  if (q(capital).isZero()) return { withheld: ["zero_starting_capital"] };
  if (q(capital).cmp(0) < 0) return { withheld: ["negative_value"] };
  // Charges are positive magnitudes, as in rollForward().
  if (charges.some((c) => c.amount == null)) return { withheld: ["missing_charge_amount"] };
  if (charges.some((c) => q(c.amount).cmp(0) < 0)) return { withheld: ["sign_convention"] };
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

const OUTFLOW = ["cost", "fee", "withdrawal", "trading_cost", "management_fee"];
/** Every kind a ledger line may have. Outflows and contributions are positive magnitudes; the rest are signed. */
export const LINE_KINDS = new Set([...OUTFLOW, "contribution", "internal_transfer", "income", "interest",
  "rebase", "share_conversion", "reward", "receipt", "price_effect", "fx_effect"]);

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
  let internal = ZERO;
  const seen = new Set();
  for (const l of lines) {
    // A line with an id counts once; a repeat means the ledger was joined twice.
    if (l.id != null) { if (seen.has(l.id)) { blocked.push("duplicate_line"); continue; } seen.add(l.id); }
    // An unknown kind would be added as income, so a misspelt fee would raise the result.
    if (!LINE_KINDS.has(l.kind)) { blocked.push("unknown_line_kind"); continue; }
    if (l.amount == null) { blocked.push("missing_flow_mark"); continue; }
    if (l.owner_resolved === false) { blocked.push("unresolved_ownership"); continue; }
    let amt = q(l.amount);
    if (l.ccy && l.ccy !== reporting_ccy) {
      if (fx[l.ccy] == null) { blocked.push("missing_fx"); continue; }
      if (q(fx[l.ccy]).cmp(0) <= 0) { blocked.push("invalid_fx"); continue; }
      amt = amt.mul(fx[l.ccy]);
    }
    // Internal transfers must net to zero within the boundary; an unmatched leg
    // blocks the comparison instead of vanishing (#767).
    if (l.kind === "internal_transfer") { internal = internal.add(amt); continue; }
    // One sign convention: outflow kinds are stated as positive magnitudes. A
    // negative outflow (the signed convention of returns()) blocks rather than
    // being turned into an inflow.
    if ((OUTFLOW.includes(l.kind) || l.kind === "contribution") && amt.cmp(0) < 0) { blocked.push("sign_convention"); continue; }
    const sign = OUTFLOW.includes(l.kind) ? -1 : 1;
    computed = sign > 0 ? computed.add(amt) : computed.sub(amt);
    byKind[l.kind] = (byKind[l.kind] ?? ZERO).add(amt);
  }
  if (!internal.isZero()) blocked.push("unmatched_internal_transfer");
  const closing = computed;
  const diff = observed_closing != null ? q(observed_closing).sub(closing) : null;
  if (!diff) blocked.push("closing_not_observed");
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
  if (!Object.keys(basket).length) return { withheld: ["empty_basket"] };
  for (const [asset, units] of Object.entries(basket)) {
    if (prices_close[asset] == null) return { withheld: ["missing_benchmark_price:" + asset] };
    if (q(prices_close[asset]).cmp(0) < 0) return { withheld: ["invalid_benchmark_price:" + asset] };
    v = v.add(q(units).mul(prices_close[asset]));
  }
  return { value: v.toString() };
}

/**
 * Flow-matched benchmark (#767): the same-basket benchmark receives the
 * portfolio's external flows at the same marks, so its time-weighted return
 * and money result share the portfolio's cash-flow timing.
 * opening: value at marks[0]; basket: { asset: weight } (weights sum to 1);
 * marks: [{ asset: price }] valuation points; flows_after[j]: flow at mark j,
 * invested in the basket at that mark's prices.
 */
export function flowMatchedBenchmark({ opening, basket, marks, flows_after = [] }) {
  const w = Object.entries(basket);
  if (w.reduce((a, [, x]) => a.add(x), ZERO).cmp(ONE) !== 0) return { withheld: ["basket_weights_not_one"] };
  for (const [j, m] of marks.entries()) for (const [asset] of w) {
    if (m?.[asset] == null) return { withheld: ["missing_benchmark_price:" + asset + "@" + j] };
    if (q(m[asset]).cmp(0) <= 0) return { withheld: ["invalid_benchmark_price:" + asset + "@" + j] };
  }
  if (flows_after.some((f) => f === null)) return { withheld: ["missing_flow_mark"] };
  const valueAt = (units, m) => w.reduce((a, [asset]) => a.add(units[asset].mul(m[asset])), ZERO);
  const buy = (units, amount, m) => { for (const [asset, wt] of w) units[asset] = units[asset].add(q(amount).mul(wt).div(m[asset])); };
  const units = Object.fromEntries(w.map(([a]) => [a, ZERO]));
  buy(units, opening, marks[0]);
  const periods = [];
  let flow0 = q(flows_after[0] ?? "0");
  if (!flow0.isZero()) buy(units, flow0, marks[0]);
  // A withdrawal is sold at the basket weights. After prices have moved that can
  // be more of one asset than is held, and a hold benchmark never sells short.
  const short = () => w.some(([asset]) => units[asset].cmp(0) < 0);
  let contributedExtra = flow0;
  for (let j = 1; j < marks.length; j++) {
    const start = valueAt(units, marks[j - 1]), end = valueAt(units, marks[j]);
    const f = q(flows_after[j] ?? "0");
    if (!f.isZero()) buy(units, f, marks[j]);
    if (short()) return { withheld: ["benchmark_would_be_short"] };
    periods.push({ start_value: start.toString(), end_value: end.toString(), flow_after: f.toString() });
  }
  const opening0 = q(opening).add(contributedExtra);
  const r = returns({ opening: opening0.toString(), periods });
  return { ...r, periods, flow_schedule: flowSchedule({ opening: opening0.toString(), periods }), lead_flow: flow0.toString() };
}

/** External flows of a path keyed by the mark they land on (period i ends at mark i+1). */
function flowSchedule({ periods }) {
  return periods.map((p, i) => [i + 1, q(p.flow_after ?? "0")]).filter(([, f]) => !f.isZero()).map(([at, f]) => ({ at, amount: f.toString() }));
}

/**
 * Portfolio against benchmark on one cash-flow timing (#767). Both must have
 * the same number of sub-periods and the same external flows at the same
 * marks; otherwise the comparison is withheld (flow_timing_mismatch).
 */
export function comparePerformance(path, bench) {
  if (!bench || bench.withheld) return { state: "withheld", reasons: ["benchmark_unavailable", ...(bench?.withheld ?? [])] };
  const port = returns(path);
  if (port.withheld) return { state: "withheld", reasons: port.withheld };
  const a = JSON.stringify(flowSchedule(path)), b = JSON.stringify(bench.flow_schedule);
  if (path.periods.length !== bench.periods.length || a !== b || !q(bench.lead_flow ?? "0").isZero())
    return { state: "withheld", reasons: ["flow_timing_mismatch"], portfolio_flows: JSON.parse(a), benchmark_flows: JSON.parse(b) };
  return { state: "comparable", flow_schedule: JSON.parse(a),
    excess_time_weighted: q(port.strategy_return).sub(bench.strategy_return).toString(),
    excess_pnl: q(port.investor_pnl).sub(bench.investor_pnl).toString(),
    portfolio: port, benchmark: { closing: bench.closing, strategy_return: bench.strategy_return, investor_pnl: bench.investor_pnl } };
}

/** Quoted APY is a quote, not performance; it is recorded and never converted. */
export function realizedFromQuote() { return { withheld: ["quoted_apy_is_not_realized_performance"] }; }
