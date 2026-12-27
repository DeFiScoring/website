// assets/js/pro/compare.js
// ----------------------------------------------------------------------------
// Two-period comparison of explicitly pinned revisions (#782). Changes are
// attributed to market (price), holdings (quantity / membership), evidence
// coverage and model revisions. A trend percentage is shown only when both
// periods measure the same thing: same denominator set, same model, same
// currency, every row assessed on both sides. Otherwise it is suppressed with the
// reasons, never silently computed.
//
//   comparePeriods(a, b, { maxLagHours }) → { pinned, cutoffs_comparable, attribution[], totals, trend, unresolved[], exclusions }
//   cutoffComparability(older, newer)    → reasons the two cutoffs are not comparable ([] if they are)
// ----------------------------------------------------------------------------

import { dec } from "./canon.js";

export const COMPARISON_SCHEMA = "report-comparison/1";

/**
 * Why two cutoffs cannot be compared as periods, if they cannot. Cutoffs are
 * instants (never compared as text); each side's sources must be sealed at its
 * own cutoff, nothing may be observed after it, and each side must have been
 * observed within maxLagHours of its cutoff, so one period is not a stale read.
 */
export function cutoffComparability(older, newer, { maxLagHours = 24 } = {}) {
  const reasons = [];
  const t = (x) => Date.parse(x);
  const [ca, cb] = [t(older.cutoff), t(newer.cutoff)];
  if (!Number.isFinite(ca) || !Number.isFinite(cb)) return ["cutoff_unreadable"];
  if (ca === cb) reasons.push("same_cutoff");
  for (const r of [older, newer]) {
    const c = t(r.cutoff);
    if (r.sources?.cutoff && t(r.sources.cutoff) !== c) reasons.push("source_cutoff_mismatch");
    if ((r.positions || []).some((p) => p.observed_at && t(p.observed_at) > c) || t(r.observed_at) > c) reasons.push("observed_after_cutoff");
    if (Number.isFinite(t(r.observed_at)) && c - t(r.observed_at) > maxLagHours * 3600e3) reasons.push("stale_at_cutoff");
  }
  return [...new Set(reasons)];
}

export function comparePeriods(a, b, opts = {}) {
  if (!a?.digest || !b?.digest) throw new TypeError("both revisions must be pinned by digest");
  const [older, newer] = Date.parse(a.cutoff) <= Date.parse(b.cutoff) ? [a, b] : [b, a];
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
  const cutoffReasons = cutoffComparability(older, newer, opts);
  suppress.push(...cutoffReasons);
  if (membershipChanged) suppress.push("membership_changed");
  const assessedA = older.positions.filter((p) => p.status === "assessed").map((p) => p.id).sort().join();
  const assessedB = newer.positions.filter((p) => p.status === "assessed").map((p) => p.id).sort().join();
  if (assessedA !== assessedB) suppress.push("different_denominators");
  if (modelChanged) suppress.push("model_changed");
  if (older.currency !== newer.currency) suppress.push("currency_changed");
  if (!older.coverage.complete || !newer.coverage.complete) suppress.push("incomplete_coverage");
  if (unresolved.length) suppress.push("unresolved_differences");

  // Debt is reported beside holdings, never added to them: a larger loan is not growth.
  const sumOf = (r, debt) => dec.sum(r.positions.filter((p) => p.status === "assessed" && (p.kind === "debt") === debt).map((p) => p.value));
  const totA = sumOf(older, false), totB = sumOf(newer, false);
  const trend = suppress.length || dec.isZero(totA)
    ? { shown: false, reasons: suppress.length ? suppress : ["zero_base"] }
    : { shown: true, basis: "holdings_and_collateral", pct: dec.round(dec.mul(dec.div(dec.sub(totB, totA), totA, 10), "100"), 2) };

  return {
    schema: COMPARISON_SCHEMA,
    pinned: { from: { digest: older.digest, cutoff: older.cutoff, observed_at: older.observed_at }, to: { digest: newer.digest, cutoff: newer.cutoff, observed_at: newer.observed_at } },
    cutoffs_comparable: cutoffReasons.length === 0,
    totals: { from: { assessed_value: totA, debt_value: sumOf(older, true), coverage: older.coverage.label, currency: older.currency }, to: { assessed_value: totB, debt_value: sumOf(newer, true), coverage: newer.coverage.label, currency: newer.currency } },
    attribution, unresolved, trend,
    exclusions: { from: older.exclusions, to: newer.exclusions },
  };
}
