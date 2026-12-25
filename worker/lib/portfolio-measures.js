/* Portfolio measures beyond concentration (#522), research slice. Pure; exact
 * decimals (worker/lib/decimal.js); no I/O, no route.
 *
 *  - scenarioContributions: a peg-loss run's value change split per affected
 *    leg. The parts sum to the run's figure exactly, for value, low and high.
 *  - marginalConcentration: the HHI with and without one position. This is a
 *    marginal figure, labelled non-additive: marginal figures of different
 *    positions do not sum to the index.
 *  - exitCapacity: per valued leg, the periods needed to exit at a stated
 *    depth per period and participation share. A leg with no depth evidence
 *    is `not_assessed` and is excluded from the assessed share, never given
 *    a zero or infinite time. Legs in one underlying share its depth:
 *    `by_underlying` pools them, and is the figure to use for the portfolio.
 *
 *  - exitLadder: exit capacity per size of a ladder (#177's, passed in).
 *  - grossNetExposure: gross, debt, net, leverage and reuse chains; net
 *    reconciles exactly to the look-through total or the figure is withheld.
 *  - ADDITIVITY, reconciliationGate, TAIL_MEASURES (decision table only).
 *
 * Nothing here is a forecast, a probability or an expected loss. Figures are
 * scenario arithmetic on stated inputs. Tail measures (VaR, ES) have entry
 * conditions only (docs/models/research/portfolio-measures.md).
 */
import * as D from "./decimal.js";
import { concentration } from "./lookthrough.js";

export const MEASURES_VERSION = "portfolio-measures@0.3.0-research";
const SHARE_SCALE = 12;

/** Per-leg contributions of a peg_loss run. Other templates: not_available. */
export function scenarioContributions(run) {
  const template = run?.template?.id ?? null;
  if (template !== "peg_loss") {
    return { status: "not_available", reason: "contributions are defined for peg_loss only in this slice", template_id: template };
  }
  // The run states its resolved discount (value, low, high) among its assumptions.
  const d = run.assumptions.find((a) => a.key === "discount");
  const total = run.results.find((r) => r.metric === "value_change");
  if (!d || !total || total.value == null) return { status: "not_available", reason: "run has no value_change" };
  // The larger discount gives the lower change (as in scenarios.js).
  const part = (value, x) => D.neg(D.mul(value, x));
  const contributions = run.affected.map((l) => ({
    position_id: l.position_id, path: [...l.path], value: l.value,
    ...(l.shocked_value != null ? { shocked_value: l.shocked_value } : {}),
    value_change: part(l.shocked_value ?? l.value, d.value), low: part(l.shocked_value ?? l.value, d.high), high: part(l.shocked_value ?? l.value, d.low),
  }));
  const sums = {
    value: D.sum(contributions.map((c) => c.value_change)),
    low: D.sum(contributions.map((c) => c.low)),
    high: D.sum(contributions.map((c) => c.high)),
  };
  const reconciles = D.cmp(sums.value, total.value) === 0 && D.cmp(sums.low, total.low) === 0 && D.cmp(sums.high, total.high) === 0;
  return {
    status: reconciles ? "computed" : "does_not_reconcile",
    unit: "USD", additive: true, contributions, sums,
    run_value_change: { value: total.value, low: total.low, high: total.high },
    excluded: run.excluded.map((e) => ({ ...e })),
  };
}

/**
 * HHI by `by` with and without one position's legs. Marginal and
 * non-additive: the label says so and no sum across positions is offered.
 */
export function marginalConcentration(lookthroughResult, by, positionId, graph = {}) {
  const without = {
    ...lookthroughResult,
    legs: lookthroughResult.legs.filter((l) => l.position_id !== positionId),
  };
  // Same denominator rule as lookThrough(): every leg with a value, opaque included.
  const kept = without.legs.filter((l) => l.value != null);
  without.totals = { ...lookthroughResult.totals, valued: D.sum(kept.map((l) => l.value)),
    opaque: D.sum(kept.filter((l) => l.status === "opaque").map((l) => l.value)) };
  const before = concentration(lookthroughResult, by, graph).index;
  const after = concentration(without, by, graph).index;
  if (!before || !after) return { status: "not_defined", reason: "no index (bridge dimension, or a zero valued total)", by, position_id: positionId };
  return {
    status: "computed", by, position_id: positionId, index: "HHI",
    with_position: before.value, without_position: after.value,
    marginal: D.sub(before.value, after.value),
    additivity: "non_additive: marginal figures of different positions do not sum to the index",
  };
}

const ceilDiv = (a, b) => {
  // ceil(a / b) for positive decimals, exactly: q = floor at scale 0, bump if a remainder exists.
  const q = D.round(D.div(a, b, 24), 0);
  const prod = D.mul(q, b);
  return D.cmp(prod, a) >= 0 ? (D.cmp(D.sub(prod, b), a) >= 0 ? D.sub(q, "1") : q) : D.add(q, "1");
};

const isShare = (x) => D.isDecimal(x) && D.cmp(x, "0") > 0 && D.cmp(x, "1") <= 0;
const isPositive = (x) => D.isDecimal(x) && D.cmp(x, "0") > 0;
/** Legs that can be sold: valued, not opaque, above zero (a net-negative lending leg is a debt). */
const sellable = (legs) => legs.filter((l) => l.value != null && l.status !== "opaque" && isPositive(l.value));
/** Values by underlying, in id order: the legs that draw on one depth. */
function pools(rows) {
  const m = new Map();
  for (const r of rows) m.set(r.underlying_id, [...(m.get(r.underlying_id) ?? []), r]);
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([underlying_id, rs]) => ({ underlying_id, position_ids: rs.map((r) => r.position_id).sort(), value: D.sum(rs.map((r) => r.value)) }));
}

/**
 * Exit capacity. depth: { [underlying_id]: { usd_per_period, period, source, as_of } }.
 * participation: share of depth the holder can take per period (a stated
 * assumption, e.g. "0.1"). Returns per-leg periods (each leg sold alone), the
 * pooled periods per underlying, and the share assessed.
 */
export function exitCapacity(legs, depth, { participation }) {
  if (!isShare(participation)) return { status: "invalid_request", reason: "participation must be in (0, 1]" };
  const valued = sellable(legs);
  const rows = valued.map((l) => {
    const ev = depth[l.underlying_id];
    if (!ev || !isPositive(ev.usd_per_period)) {
      return { position_id: l.position_id, underlying_id: l.underlying_id, value: l.value, status: "not_assessed", reason: ev ? "depth_not_positive" : "no_depth_evidence" };
    }
    const capacity = D.mul(ev.usd_per_period, participation);
    return {
      position_id: l.position_id, underlying_id: l.underlying_id, value: l.value, status: "assessed",
      capacity_per_period: capacity, periods_to_exit: ceilDiv(l.value, capacity), period: ev.period,
      depth_source: ev.source, depth_as_of: ev.as_of,
    };
  });
  const total = D.sum(valued.map((l) => l.value));
  const held = rows.filter((r) => r.status === "assessed");
  const assessed = D.sum(held.map((r) => r.value));
  return {
    status: !rows.length ? "not_assessed" : rows.some((r) => r.status === "not_assessed") ? "partial" : "computed",
    assumptions: [{ key: "participation", value: participation, source: "request" }],
    rows: rows.sort((a, b) => (a.position_id < b.position_id ? -1 : a.position_id > b.position_id ? 1 : 0)),
    by_underlying: pools(held).map((p) => {
      const { capacity_per_period, period } = held.find((r) => r.underlying_id === p.underlying_id);
      return { ...p, capacity_per_period, periods_to_exit: ceilDiv(p.value, capacity_per_period), period };
    }),
    assessed_share: D.isZero(total) ? null : D.div(assessed, total, SHARE_SCALE),
    not_assessed: rows.filter((r) => r.status === "not_assessed").length,
  };
}

/* ---------- exit capacity on a size ladder (#522 item 1) ---------- */

/**
 * Per look-through leg and per ladder size: the share of the leg exitable in
 * one period, and the periods needed, under a stated participation share.
 *
 * ladder: the trade sizes (USD decimal strings) of the published ladder
 *   (#177; passed in until #177 publishes it).
 * depth: { [underlying_id]: { period, source, as_of, rungs: { [size]: usd_per_period } } }
 *   — depth per period available at that size's impact bound.
 * A leg, or a size, without depth evidence is `not_assessed`: never zero, never infinite.
 */
export function exitLadder(legs, depth, { ladder, participation }) {
  if (!Array.isArray(ladder) || !ladder.length || !ladder.every((s) => D.isDecimal(s) && D.cmp(s, "0") > 0)) {
    return { status: "invalid_request", reason: "ladder must be a non-empty list of positive decimal sizes" };
  }
  if (!isShare(participation)) return { status: "invalid_request", reason: "participation must be in (0, 1]" };
  const sizes = [...ladder].sort((a, b) => D.cmp(a, b));
  const valued = sellable(legs);
  const total = D.sum(valued.map((l) => l.value));
  const rows = valued.map((l) => {
    const ev = depth[l.underlying_id];
    const rungs = sizes.map((size) => {
      const d = ev?.rungs?.[size];
      if (d == null || !D.isDecimal(d) || D.cmp(d, "0") <= 0) {
        return { size, status: "not_assessed", reason: ev ? "no_depth_at_size" : "no_depth_evidence" };
      }
      const capacity = D.mul(d, participation);
      const one = D.cmp(capacity, l.value) >= 0 ? "1" : D.div(capacity, l.value, SHARE_SCALE);
      return { size, status: "assessed", capacity_per_period: capacity, share_exitable_one_period: one, periods_to_exit: ceilDiv(l.value, capacity) };
    });
    return {
      position_id: l.position_id, underlying_id: l.underlying_id, value: l.value,
      status: rungs.every((r) => r.status === "assessed") ? "assessed" : rungs.some((r) => r.status === "assessed") ? "partial" : "not_assessed",
      period: ev?.period ?? null, depth_source: ev?.source ?? null, depth_as_of: ev?.as_of ?? null, rungs,
    };
  }).sort((a, b) => (a.position_id < b.position_id ? -1 : a.position_id > b.position_id ? 1 : 0));
  // Per size: the assessed share of value, and the value exitable in one period.
  // Legs in one underlying share its depth, so the minimum is taken on the pool.
  const by_size = sizes.map((size) => {
    const here = rows.map((r) => ({ r, g: r.rungs.find((x) => x.size === size) })).filter((x) => x.g.status === "assessed");
    const assessed = D.sum(here.map((x) => x.r.value));
    const exitable = D.sum(pools(here.map((x) => x.r)).map((p) =>
      D.min(p.value, here.find((x) => x.r.underlying_id === p.underlying_id).g.capacity_per_period)));
    return {
      size, assessed_value: assessed, assessed_share: D.isZero(total) ? null : D.div(assessed, total, SHARE_SCALE),
      exitable_one_period: exitable,
      exitable_share_of_assessed: D.isZero(assessed) ? null : D.div(exitable, assessed, SHARE_SCALE),
      not_assessed: rows.length - here.length,
    };
  });
  return {
    status: !rows.length ? "not_assessed" : rows.every((r) => r.status === "assessed") ? "computed" : "partial",
    unit: "periods", additive: false,
    assumptions: [{ key: "participation", value: participation, source: "request" }, { key: "ladder", value: sizes, source: "request (until #177)" }],
    rows, by_size, valued_total: total,
  };
}

/* ---------- gross, net and levered exposure (#522 item 2) ---------- */

/**
 * Contract choice (#230 gross/net question): a look-through leg's `value` is
 * NET (for a lending position, collateral − debt) and look-through totals stay
 * net and additive. Gross and debt come only from the leg's `lending` fields
 * { collateral_value, debt_value, reuse_of?, reused_value? }. No look-through
 * contract change.
 *
 * gross = Σ unlevered leg values + Σ collateral; debt = Σ debt; net = gross − debt,
 * which must equal the look-through valued total exactly or the figure is withheld.
 * reuse_of names the lending position whose borrowed proceeds are posted here;
 * reused_value is how much of this collateral they are; over every position that
 * names one source, the sum is ≤ that source's debt.
 */
export function grossNetExposure(legs, { valued_total } = {}) {
  const valued = legs.filter((l) => l.value != null);
  const problems = [];
  let gross = "0", debt = "0";
  const lendingById = new Map(valued.filter((l) => l.lending).map((l) => [l.position_id, l]));
  for (const l of valued) {
    if (!l.lending) { gross = D.add(gross, l.value); continue; }
    const { collateral_value: c, debt_value: d } = l.lending;
    if (!D.isDecimal(c) || !D.isDecimal(d)) { problems.push({ position_id: l.position_id, code: "lending_fields_missing" }); continue; }
    if (D.cmp(D.sub(c, d), l.value) !== 0) problems.push({ position_id: l.position_id, code: "net_not_collateral_minus_debt", value: l.value, collateral: c, debt: d });
    gross = D.add(gross, c); debt = D.add(debt, d);
  }
  // Reuse chains.
  const reuse = [];
  for (const l of lendingById.values()) {
    const src = l.lending.reuse_of;
    if (src == null) continue;
    const from = lendingById.get(src);
    const rv = l.lending.reused_value;
    if (!from) { problems.push({ position_id: l.position_id, code: "reuse_of_unknown_position", reuse_of: src }); continue; }
    if (!D.isDecimal(rv) || D.cmp(rv, "0") <= 0 || D.cmp(rv, from.lending.debt_value) > 0 || D.cmp(rv, l.lending.collateral_value) > 0) {
      problems.push({ position_id: l.position_id, code: "reused_value_out_of_bounds" }); continue;
    }
    // Walk back to the chain's start; a loop is reported, not followed forever.
    const chain = [l.position_id];
    let cur = from, loop = false;
    while (cur) {
      if (chain.includes(cur.position_id)) { loop = true; break; }
      chain.unshift(cur.position_id);
      cur = cur.lending.reuse_of ? lendingById.get(cur.lending.reuse_of) : null;
    }
    if (loop) { problems.push({ position_id: l.position_id, code: "reuse_cycle" }); continue; }
    reuse.push({ position_id: l.position_id, reuse_of: src, reused_value: rv, chain, depth: chain.length - 1 });
  }
  // One borrowing can be posted in several places, but not for more than was borrowed.
  for (const src of [...new Set(reuse.map((r) => r.reuse_of))].sort()) {
    const users = reuse.filter((r) => r.reuse_of === src), posted = D.sum(users.map((r) => r.reused_value));
    if (D.cmp(posted, lendingById.get(src).lending.debt_value) > 0) {
      problems.push({ position_id: src, code: "reused_more_than_borrowed", reused_by: users.map((r) => r.position_id).sort(), reused_value: posted });
    }
  }
  reuse.sort((a, b) => (a.position_id < b.position_id ? -1 : 1));
  const net = D.sub(gross, debt);
  const total = valued_total ?? D.sum(valued.map((l) => l.value));
  const reconciles = D.cmp(net, total) === 0;
  const withheld = problems.length > 0 || !reconciles;
  return {
    status: withheld ? "withheld" : "computed",
    unit: "USD",
    gross: withheld ? null : gross, debt: withheld ? null : debt, net: withheld ? null : net,
    leverage: withheld || D.cmp(net, "0") <= 0 ? null : D.div(gross, net, 6),
    leverage_note: "gross ÷ net; not defined when net ≤ 0",
    reused_collateral: withheld ? null : D.sum(reuse.map((r) => r.reused_value)),
    reuse_chains: reuse,
    reconciliation: { lookthrough_valued_total: total, net_computed: net, reconciles },
    additivity: { gross: "additive over legs, but reused collateral is counted at each step (stated in reused_collateral)", net: "additive", debt: "additive", leverage: "non_additive: a ratio" },
    problems,
  };
}

/* ---------- additivity rules (#522 item 4) ---------- */

export const ADDITIVITY = Object.freeze({
  lookthrough_value: { additive: true, rule: "legs sum exactly to the valued total (conservation)" },
  concentration_share: { additive: true, rule: "row shares of one dimension sum to 1 over the full denominator, opaque row included" },
  concentration_index: { additive: false, rule: "HHI: parts shown only as marginal change (with and without a position)" },
  scenario_contribution: { additive: true, rule: "per-leg value change sums exactly to the run's value_change (peg_loss)" },
  exit_periods: { additive: false, rule: "per leg sold alone, or per underlying pool; the portfolio figure is the assessed share per ladder size, not a sum of periods" },
  exit_exitable_value: { additive: true, rule: "over underlyings, not legs: Σ min(pooled value, capacity) at one ladder size, because legs in one underlying share its depth" },
  gross_exposure: { additive: true, rule: "sum over legs; reused collateral is counted at each step and stated" },
  net_exposure: { additive: true, rule: "equals the look-through valued total exactly" },
  leverage: { additive: false, rule: "ratio gross ÷ net" },
  tail_measure: { additive: false, rule: "not built; parts would be marginal only" },
});
export function additivityOf(figure) { return ADDITIVITY[figure] ?? null; }

/* ---------- tail measures: decision table only (#522 item 5) ---------- */

export const TAIL_MEASURES = Object.freeze([
  { measure: "portfolio_var", status: "deferred", checks: ["T1", "T2", "T3", "T4", "T5", "T6"], note: "a constant-correlation figure is not a substitute" },
  { measure: "portfolio_expected_shortfall", status: "deferred", checks: ["T1", "T2", "T3", "T4", "T5", "T6"], note: "a constant-correlation figure is not a substitute" },
  { measure: "factor_exposures", status: "deferred", checks: ["T1", "T5"], note: "no validated dependence model" },
]);

/* ---------- reconciliation gate (#522 item 6) ---------- */

/**
 * A figure passes only if it reconciles to the look-through legs, and it
 * always carries the opaque, unpriced and unknown coverage. Passing figures
 * get a metric id proposed to #227; withheld ones get none.
 *
 * figure: { figure_id, status, reconciles: boolean, value? }
 * lt: lookThrough() result (legs and totals).
 */
export function reconciliationGate(figure, lt) {
  const t = lt.totals || {};
  const valued = t.valued ?? "0";
  const coverage = {
    valued, opaque: t.opaque ?? "0",
    opaque_share: D.isZero(valued) ? null : D.div(t.opaque ?? "0", valued, SHARE_SCALE),
    unpriced: t.unpriced_count ?? 0, unknown: t.unknown_count ?? 0, unavailable: t.unavailable_count ?? 0,
  };
  const legSum = D.sum((lt.legs || []).filter((l) => l.value != null).map((l) => l.value));
  const conserved = D.cmp(legSum, valued) === 0;
  const rule = additivityOf(figure.figure_id);
  let status, reason = null;
  if (!rule) { status = "withheld"; reason = "no additivity rule recorded for this figure"; }
  else if (!conserved) { status = "withheld"; reason = "look-through legs do not sum to the valued total"; }
  else if (!figure.reconciles || ["withheld", "does_not_reconcile", "invalid_request"].includes(figure.status)) { status = "withheld"; reason = "the figure does not reconcile to the look-through legs"; }
  else if (figure.status === "not_assessed") { status = "not_assessed"; }
  else if (figure.status === "partial" || coverage.unpriced || coverage.unknown || coverage.unavailable || !D.isZero(coverage.opaque)) { status = "partial"; }
  else status = "computed";
  return {
    figure_id: figure.figure_id, status, reason, coverage, additivity: rule,
    proposed_metric_id: status === "computed" || status === "partial" ? `portfolio.measure.${figure.figure_id}` : null,
  };
}
