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
 *    a zero or infinite time.
 *
 * Nothing here is a forecast, a probability or an expected loss. Figures are
 * scenario arithmetic on stated inputs. Tail measures (VaR, ES) have entry
 * conditions only (docs/models/research/portfolio-measures.md).
 */
import * as D from "./decimal.js";
import { concentration } from "./lookthrough.js";

export const MEASURES_VERSION = "portfolio-measures@0.1.0-research";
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
    value_change: part(l.value, d.value), low: part(l.value, d.high), high: part(l.value, d.low),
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

/**
 * Exit capacity. depth: { [underlying_id]: { usd_per_period, period, source, as_of } }.
 * participation: share of depth the holder can take per period (a stated
 * assumption, e.g. "0.1"). Returns per-leg periods and the share assessed.
 */
export function exitCapacity(legs, depth, { participation }) {
  if (participation == null || D.cmp(participation, "0") <= 0 || D.cmp(participation, "1") > 0) {
    return { status: "invalid_request", reason: "participation must be in (0, 1]" };
  }
  const valued = legs.filter((l) => l.value != null && l.status !== "opaque");
  const rows = valued.map((l) => {
    const ev = depth[l.underlying_id];
    if (!ev || ev.usd_per_period == null || D.cmp(ev.usd_per_period, "0") <= 0) {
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
  const assessed = D.sum(rows.filter((r) => r.status === "assessed").map((r) => r.value));
  return {
    status: rows.some((r) => r.status === "not_assessed") ? "partial" : "computed",
    assumptions: [{ key: "participation", value: participation, source: "request" }],
    rows: rows.sort((a, b) => (a.position_id < b.position_id ? -1 : a.position_id > b.position_id ? 1 : 0)),
    assessed_share: D.isZero(total) ? null : D.div(assessed, total, SHARE_SCALE),
    not_assessed: rows.filter((r) => r.status === "not_assessed").length,
  };
}
