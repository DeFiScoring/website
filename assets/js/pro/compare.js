// assets/js/pro/compare.js
// ----------------------------------------------------------------------------
// Two-period comparison of explicitly pinned revisions (#782). Changes are
// attributed to market (price), holdings (quantity / membership), evidence
// coverage and model revisions. A trend percentage is shown only when both
// periods measure the same thing: same denominator set, same model, same
// currency, every row assessed on both sides. Otherwise it is suppressed with the
// reasons, never silently computed.
//
//   comparePeriods(a, b) → { pinned, attribution[], totals, trend, unresolved[], exclusions }
// ----------------------------------------------------------------------------

import { dec } from "./canon.js";

export const COMPARISON_SCHEMA = "report-comparison/1";

export function comparePeriods(a, b) {
  if (!a?.digest || !b?.digest) throw new TypeError("both revisions must be pinned by digest");
  const [older, newer] = a.cutoff <= b.cutoff ? [a, b] : [b, a];
  const byId = (r) => new Map(r.positions.map((p) => [p.id, p]));
  const A = byId(older), B = byId(newer);
  const ids = [...new Set([...A.keys(), ...B.keys()])].sort();
  const attribution = [];
  const unresolved = [];
  for (const id of ids) {
    const p = A.get(id), q = B.get(id);
    if (!p) { attribution.push({ id, cause: q.status === "assessed" ? "holdings_added" : "new_unsupported_holding", status: q.status, reason: q.reason }); if (q.status !== "assessed") unresolved.push({ id, reason: q.reason || q.status }); continue; }
    if (!q) { attribution.push({ id, cause: "holdings_removed" }); continue; }
    if (p.status !== "assessed" || q.status !== "assessed") {
      if (p.status !== q.status) attribution.push({ id, cause: "coverage_changed", from: p.status, to: q.status });
      unresolved.push({ id, reason: q.status !== "assessed" ? (q.reason || q.status) : (p.reason || p.status) });
      continue;
    }
    const entry = { id, from: p.value, to: q.value, delta: dec.sub(q.value, p.value), causes: [] };
    if (p.quantity != null && q.quantity != null && p.quantity !== q.quantity) entry.causes.push("holdings");
    if (p.price != null && q.price != null && p.price !== q.price) entry.causes.push("market");
    if (!entry.causes.length && entry.delta !== "0") entry.causes.push("revised_value");
    if (entry.causes.length) attribution.push({ ...entry, cause: entry.causes.join("+") });
  }
  const modelChanged = older.model.id !== newer.model.id || older.model.version !== newer.model.version;
  if (modelChanged) attribution.push({ id: "*", cause: "model_revision", from: `${older.model.id}@${older.model.version}`, to: `${newer.model.id}@${newer.model.version}` });

  // Different book membership (#844): the change is who is in the book, not
  // performance. Attributed and suppressed; never shown as a return.
  const membershipChanged = !!(older.sources && newer.sources) &&
    (older.sources.membership_version !== newer.sources.membership_version || older.sources.snapshot_hash !== newer.sources.snapshot_hash);
  if (membershipChanged) attribution.push({ id: "*", cause: "membership_revision", from: older.sources.membership_version, to: newer.sources.membership_version });

  const suppress = [];
  if (membershipChanged) suppress.push("membership_changed");
  const assessedA = older.positions.filter((p) => p.status === "assessed").map((p) => p.id).sort().join();
  const assessedB = newer.positions.filter((p) => p.status === "assessed").map((p) => p.id).sort().join();
  if (assessedA !== assessedB) suppress.push("different_denominators");
  if (modelChanged) suppress.push("model_changed");
  if (older.currency !== newer.currency) suppress.push("currency_changed");
  if (!older.coverage.complete || !newer.coverage.complete) suppress.push("incomplete_coverage");
  if (unresolved.length) suppress.push("unresolved_differences");

  const totA = dec.sum(older.positions.filter((p) => p.status === "assessed").map((p) => p.value));
  const totB = dec.sum(newer.positions.filter((p) => p.status === "assessed").map((p) => p.value));
  const trend = suppress.length || dec.isZero(totA)
    ? { shown: false, reasons: suppress.length ? suppress : ["zero_base"] }
    : { shown: true, pct: dec.round(dec.mul(dec.div(dec.sub(totB, totA), totA, 10), "100"), 2) };

  return {
    schema: COMPARISON_SCHEMA,
    pinned: { from: { digest: older.digest, cutoff: older.cutoff }, to: { digest: newer.digest, cutoff: newer.cutoff } },
    totals: { from: { assessed_value: totA, coverage: older.coverage.label }, to: { assessed_value: totB, coverage: newer.coverage.label } },
    attribution, unresolved, trend,
    exclusions: { from: older.exclusions, to: newer.exclusions },
  };
}
