// worker/lib/pro/policy-holdings.js
// ----------------------------------------------------------------------------
// From one stored look-through run (#230) to the holdings a policy limit is
// tested on (#827). Pure: the caller has read the run as the portfolio's owner
// (D1PortfolioStore.pinnedLookthroughRun), and nothing here grants access.
// No route calls it yet. Contract: docs/data-contracts/risk-mandate.md.
//
//   policyHoldings({ run, result, graph, input_positions }, group_by)
//     → { ok, at, positions, basis: { lookthrough_id, price_snapshot_id, as_of }, unknown }
//
// One row for each look-through leg, so a wrapped or bridged holding counts
// once, under what it stands for. The same run always gives the same rows and
// therefore the same positions digest: a stored decision can be rebuilt from
// the run's id. The basis goes with the evidence ids of an exception.
//
// Unknown stays unknown:
//   - A holding that was not read, has no price, or has an old price has no
//     value. The limit is then indeterminate, never clear.
//   - What cannot be looked through keeps its value and is not assessed.
//   - An issuer, custodian or bridge that is not recorded is left out of the
//     row's groups, so the limit engine tests both ends of the range.
//   - A holding behind two bridges depends on both. One row names one group, so
//     it names none, and the engine treats it as not attributed.
//   - Oracles and markets are not recorded in a run, so those limits are refused.
// ----------------------------------------------------------------------------

import { NOT_BRIDGED } from "../risk/mandate.js";

const SUPPORTED = Object.freeze(["asset", "issuer", "custodian", "bridge"]);

const groupOf = {
  asset: (leg) => leg.underlying_id,
  issuer: (leg, graph) => graph[leg.underlying_id]?.issuer_id,
  custodian: (leg, graph) => graph[leg.underlying_id]?.custodian_id,
  // A bridged step whose bridge is not recorded is unknown, not "no bridge".
  bridge: (leg) => {
    const steps = (leg.lineage ?? []).filter((e) => e.relation === "bridged_from").length, named = [...new Set(leg.bridges)];
    return !steps && !named.length ? NOT_BRIDGED : named.length === 1 && steps <= leg.bridges.length ? named[0] : null;
  },
};

export function policyHoldings(found, group_by) {
  if (!SUPPORTED.includes(group_by)) return { ok: false, reason: "group_not_recorded_in_run", supported: SUPPORTED };
  if (!found?.run || !found.result) return { ok: false, reason: "no_stored_run" };
  const { run, result, graph = {}, input_positions = [] } = found, unknown = [];
  // A leg that cannot be looked through no longer says its price was old, so the row it came from does.
  const old = new Set(input_positions.filter((p) => p.stale).map((p) => p.position_id));
  const positions = result.legs.map((leg) => {
    const position_id = `${leg.position_id}|${leg.path.join(">")}`, opaque = leg.status === "opaque";
    const stale = leg.status === "stale" || old.has(leg.position_id), value = leg.value == null || stale ? null : leg.value;
    if (value == null) unknown.push({ position_id, reason: stale ? "stale" : leg.status });
    const group = opaque ? null : groupOf[group_by](leg, graph);
    return { position_id, value, assessed: !opaque, groups: group ? { [group_by]: group } : {} };
  });
  return { ok: true, at: run.as_of, positions, unknown,
    basis: { lookthrough_id: result.lookthrough_id, price_snapshot_id: result.inputs.price_snapshot_id, as_of: run.as_of } };
}
