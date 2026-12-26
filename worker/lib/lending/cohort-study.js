// Preregistered outcome cohort study, reduced synthetic slice (C10 #794, pilot #712).
//
// An empirical claim needs a denominator a second reader can rebuild,
// including positions that disappeared or never showed a liquidation. This
// module:
//
//   preregister  seals target, cutoff, allowed data, feasibility, label
//                maturity and failure thresholds; a run refuses any other digest
//   classify     one outcome per position from events at or before the
//                cutoff: economic_distress, rescued, repaid, migrated,
//                liquidated (with residual_debt), censored or unresolved.
//                Disappearance is never read as default and an unresolved
//                case is never a success.
//   look-ahead   events after the cutoff, and data that became available
//                after it, are excluded; label revisions are kept as both the
//                historical choice (as known at the cutoff) and the restated one
//   manifest     population, exclusions, timestamp bounds, coverage, gaps,
//                label revisions, reviewer disagreements and partition digests
//   friction     failed calls, incomplete windows, missing outcomes, rights,
//                costs and unresolved bias, attached to every verdict
//   verdict      "blocked_empirical" whenever history is incomplete, coverage
//                is below the preregistered floor or censoring exceeds it
//
// A real run is blocked until a source and a budget are cleared by the owner.
import { digest, freeze } from "./fixed.js";

export const OUTCOMES = Object.freeze(["economic_distress", "rescued", "repaid", "migrated", "liquidated", "censored", "unresolved"]);
export const SUCCESS = Object.freeze(["rescued", "repaid"]);
export const DAY = 86_400;

export function preregister(p) {
  for (const k of ["deployment", "target_days", "cutoff", "allowed_data", "label_maturity_days", "failure_thresholds", "registered_at"]) {
    if (p?.[k] == null) throw new TypeError(`preregistration needs ${k}`);
  }
  if (p.registered_at >= p.cutoff + p.label_maturity_days * DAY) throw new Error("registered_after_labels_matured");
  const sealed = freeze(structuredClone(p));
  return { prereg: sealed, prereg_digest: digest(sealed) };
}

/** A real run needs both clearances; the reduced synthetic slice needs neither. */
export function realRunGate({ source_cleared = false, budget_cleared = false } = {}) {
  const missing = [!source_cleared && "source_clearance", !budget_cleared && "budget_clearance"].filter(Boolean);
  return missing.length ? { allowed: false, verdict: "blocked", missing } : { allowed: true };
}

/** Label as known at `asOf` (historical) or the latest revision (restated). */
export function labelAt(revisions = [], asOf, mode) {
  const rs = [...revisions].sort((a, b) => a.rev - b.rev);
  const pool = mode === "historical" ? rs.filter((r) => r.at <= asOf) : rs;
  if (!pool.length) return null;
  const top = pool.at(-1).rev, at = pool.filter((r) => r.rev === top);
  // Reviewers who disagree on the latest revision leave the label disputed.
  return new Set(at.map((r) => r.label)).size > 1 ? { rev: top, label: "disputed" } : at[0];
}

// A residual is in token base units. Missing or invalid input carries no
// number; only safe, non-negative integers can establish an observed zero.
function residualDebt(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value).toString();
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

/** What is still owed after the last liquidation. Two last ones that disagree leave it unknown. */
function residualAfter(liqs) {
  const end = liqs.at(-1).t, left = new Set(liqs.filter((l) => l.t === end).map((l) => residualDebt(l.residual_debt)));
  return left.size === 1 ? [...left][0] : null;
}

/** A time in seconds. Anything else is unknown: null would compare as 0, and undefined as neither early nor late. */
const isTime = (t) => typeof t === "number" && Number.isFinite(t);

/** One position's outcome from the events visible at the cutoff. */
export function classify(pos, { cutoff, label_maturity_days }) {
  const ev = (pos.events ?? []).filter((e) => e.t <= cutoff && (e.available_at ?? e.t) <= cutoff).sort((a, b) => a.t - b.t);
  // An event without a time cannot be placed before or after the cutoff. It is
  // not dropped: that would hide a liquidation. Only a dated one is certain.
  const undated = (pos.events ?? []).filter((e) => !isTime(e.t));
  if (undated.length) {
    const seen = ev.find((e) => e.kind === "liquidation" && isTime(e.t));
    if (!seen) return { outcome: "unresolved", reason: "event_time_unknown" };
    if (undated.some((e) => e.kind === "liquidation")) return { outcome: "liquidated", at: seen.t, residual_debt: null };
  }
  const has = (k) => ev.find((e) => e.kind === k);
  const liqs = ev.filter((e) => e.kind === "liquidation");
  if (liqs.length) return { outcome: "liquidated", at: liqs[0].t, residual_debt: residualAfter(liqs) };
  // Distress is over only when something ends it afterwards. A rescue before
  // the last distress did not rescue the position from it, and a top-up keeps
  // the position open, so leaving after a top-up is judged by where it went.
  const last = (k) => ev.findLast((e) => e.kind === k);
  const distress = last("distress"), after = (e) => e && (!distress || e.t > distress.t);
  const repay = ev.find((e) => e.kind === "repay_full" && after(e)), topup = ev.find((e) => e.kind === "top_up" && after(e));
  const left = ev.find((e) => (e.kind === "migration" || e.kind === "disappeared") && after(e));
  const rescue = distress && (repay ?? (left ? null : topup));
  if (rescue) return { outcome: "rescued", at: rescue.t };
  const mig = has("migration");
  if (mig) return mig.destination ? { outcome: "migrated", at: mig.t, destination: mig.destination } : { outcome: "unresolved", at: mig.t, reason: "migration_destination_unknown" };
  if (repay) return { outcome: "repaid", at: repay.t };
  const gone = has("disappeared");
  if (gone) return { outcome: "unresolved", at: gone.t, reason: "disappeared_without_outcome" };
  // Not knowing how long a position was watched is not having watched it long enough.
  if (!Number.isFinite(pos.observed_until)) return { outcome: "censored", reason: "observation_end_unknown", observed_until: null };
  const observedUntil = Math.min(pos.observed_until, cutoff);
  if (observedUntil < pos.opened_at + label_maturity_days * DAY) return { outcome: "censored", reason: "label_not_mature", observed_until: observedUntil };
  if (distress) return { outcome: "economic_distress", at: distress.t };
  return { outcome: "unresolved", reason: "no_terminal_event" };
}

/**
 * Run the study over a slice. Returns the manifest, the friction log and the
 * verdict. `history` lists the covered windows ([from, to] in seconds).
 */
export function runStudy({ prereg, prereg_digest }, slice, { expected_digest } = {}) {
  if (digest(prereg) !== prereg_digest || (expected_digest != null && expected_digest !== prereg_digest)) throw new Error("preregistration_mismatch");
  const { cutoff, allowed_data, failure_thresholds: ft, target_days } = prereg;
  const windowFrom = cutoff - target_days * DAY;
  const exclusions = [];
  const population = [];
  // One position is one member of the denominator. A repeated record counts
  // once; two records of one id that differ leave nothing to choose between.
  const forms = new Map();
  for (const p of slice.positions) forms.set(p.id, (forms.get(p.id) ?? new Set()).add(digest(p)));
  const taken = new Set();
  for (const pos of slice.positions) {
    if (forms.get(pos.id).size > 1) { exclusions.push({ id: pos.id, reason: "conflicting_duplicate" }); continue; }
    if (taken.has(pos.id)) { exclusions.push({ id: pos.id, reason: "duplicate_position" }); continue; }
    taken.add(pos.id);
    if (pos.deployment !== prereg.deployment) { exclusions.push({ id: pos.id, reason: "other_deployment" }); continue; }
    if (!isTime(pos.opened_at)) { exclusions.push({ id: pos.id, reason: "opening_time_unknown" }); continue; }
    if (pos.opened_at < windowFrom || pos.opened_at > cutoff) { exclusions.push({ id: pos.id, reason: "opened_outside_window" }); continue; }
    if (!allowed_data.includes(pos.source)) { exclusions.push({ id: pos.id, reason: "source_not_preregistered" }); continue; }
    if (pos.rights !== "permitted") { exclusions.push({ id: pos.id, reason: "rights_not_permitted" }); continue; }
    if ((pos.available_at ?? pos.opened_at) > cutoff) { exclusions.push({ id: pos.id, reason: "look_ahead" }); continue; }
    population.push(pos);
  }
  const lookAheadEvents = population.reduce((n, p) => n + (p.events ?? []).filter((e) => e.t > cutoff || (e.available_at ?? e.t) > cutoff).length, 0);
  const rows = population.map((p) => {
    const c = classify(p, prereg);
    const hist = labelAt(p.label_revisions, cutoff, "historical"), rest = labelAt(p.label_revisions, cutoff, "restated");
    return { id: p.id, ...c, label_historical: hist?.label ?? null, label_restated: rest?.label ?? null, partition: p.partition };
  });
  const counts = Object.fromEntries(OUTCOMES.map((o) => [o, rows.filter((r) => r.outcome === o).length]));
  const disagreements = population.flatMap((p) => {
    const byRev = {};
    for (const r of p.label_revisions ?? []) (byRev[r.rev] ??= []).push(r);
    return Object.values(byRev).filter((rs) => new Set(rs.map((r) => r.label)).size > 1).map((rs) => ({ id: p.id, rev: rs[0].rev, labels: rs.map((r) => `${r.reviewer}:${r.label}`).sort() }));
  });
  const gaps = historyGaps(slice.history ?? [], windowFrom, cutoff);
  const partitions = {};
  for (const r of rows) (partitions[r.partition] ??= []).push(r);
  const partitionDigests = Object.fromEntries(Object.entries(partitions).sort().map(([k, v]) => [k, digest(v.sort((a, b) => (a.id < b.id ? -1 : 1)))]));
  const ts = population.map((p) => p.opened_at);
  const coverage = population.length ? population.filter((p) => !gaps.some((g) => p.opened_at >= g.from && p.opened_at <= g.to)).length / population.length : 0;
  const manifest = {
    prereg_digest, deployment: prereg.deployment, cutoff, window: { from: windowFrom, to: cutoff },
    population: population.length, counts, exclusions: exclusions.sort((a, b) => (a.id < b.id ? -1 : 1)),
    look_ahead_events_excluded: lookAheadEvents,
    timestamp_bounds: { min_opened_at: ts.length ? Math.min(...ts) : null, max_opened_at: ts.length ? Math.max(...ts) : null },
    coverage: +coverage.toFixed(4), gaps, label_revisions: population.reduce((n, p) => n + (p.label_revisions ?? []).length, 0),
    restated_differs: rows.filter((r) => r.label_historical !== r.label_restated).map((r) => r.id),
    reviewer_disagreements: disagreements, partitions: partitionDigests,
  };
  manifest.digest = digest(manifest);
  const friction = {
    failed_calls: slice.friction?.failed_calls ?? [],
    incomplete_windows: gaps,
    missing_outcomes: rows.filter((r) => r.outcome === "unresolved" || r.outcome === "censored").map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason })),
    missing_residual_debt: rows.filter((r) => r.outcome === "liquidated" && r.residual_debt === null)
      .map((r) => r.id).sort(),
    rights: exclusions.filter((e) => e.reason === "rights_not_permitted"),
    costs: slice.friction?.costs ?? { status: "not_measured" },
    unresolved_bias: slice.friction?.unresolved_bias ?? [],
  };
  const censoredShare = population.length ? counts.censored / population.length : 1;
  const blockers = [];
  if (gaps.length) blockers.push("incomplete_history");
  if (coverage < ft.min_coverage) blockers.push("coverage_below_floor");
  if (censoredShare > ft.max_censored_share) blockers.push("censoring_above_ceiling");
  if (population.length < ft.min_population) blockers.push("population_below_floor");
  const verdict = blockers.length
    ? { verdict: "blocked_empirical", blockers, statement: "No empirical claim: the preregistered conditions are not met." }
    : { verdict: "reportable_synthetic", statement: "Synthetic slice only. Disappearance is not default; unresolved is not success." };
  return { manifest, rows, friction, verdict, masked_loss: maskedLossLimits(rows) };
}

/**
 * Masked-loss limits (#794). A loss is visible here only as a liquidation
 * (with its residual debt). Every other path can hide a loss, and the slice
 * holds nothing that would size it, so the study reports bounds on the
 * number of loss-bearing positions and never a loss amount:
 *   lower bound  liquidated positions (the only observed losses)
 *   upper bound  liquidated plus every position on a masking path
 * Each masking path names the evidence that would resolve it. Until that
 * evidence exists the masked-loss estimate is `not_estimable`.
 */
export const MASKING_PATHS = Object.freeze({
  rescued: { hides: "a top-up or repayment after distress: any loss was absorbed by the borrower off this ledger", resolves_with: "the funding source and value of the rescue" },
  migrated: { hides: "the position moved to another venue: a loss realised there is outside this deployment", resolves_with: "the destination position's outcome" },
  economic_distress: { hides: "distress with no terminal event by the cutoff", resolves_with: "a matured label after the cutoff" },
  unresolved: { hides: "disappeared, unknown destination or no terminal event: the outcome cannot be observed", resolves_with: "an outcome record for the position" },
  censored: { hides: "the label had not matured by the cutoff", resolves_with: "observation through label maturity" },
});
export function maskedLossLimits(rows) {
  const liquidated = rows.filter((r) => r.outcome === "liquidated");
  const residuals = liquidated.map((r) => residualDebt(r.residual_debt));
  const knownPositive = residuals.filter((r) => r != null && r !== "0").length;
  const knownZero = residuals.filter((r) => r === "0").length;
  const unknown = residuals.length - knownPositive - knownZero;
  const by_path = Object.fromEntries(Object.keys(MASKING_PATHS).map((k) => {
    const ids = rows.filter((r) => r.outcome === k).map((r) => r.id).sort();
    return [k, { count: ids.length, ids, ...MASKING_PATHS[k] }];
  }));
  const masked = Object.values(by_path).reduce((n, p) => n + p.count, 0);
  return {
    visible: {
      liquidated: liquidated.length,
      with_residual_debt: knownPositive,
      with_zero_residual_debt: knownZero,
      unknown_residual_debt: unknown,
    },
    residual_debt_positions: { lower: knownPositive, upper: knownPositive + unknown },
    loss_positions: { lower: liquidated.length, upper: liquidated.length + masked },
    by_path,
    amount: null,
    estimate: masked || unknown ? "not_estimable" : "bounded_by_observation",
    limits: [
      "Liquidation is the visible outcome used in these position-count bounds. It does not quantify loss.",
      "No loss amount is inferred from a masking path, and disappearance is never read as default.",
      "The bounds count positions, not value; a masked-loss rate needs the evidence named for each path.",
    ],
  };
}

function historyGaps(windows, from, to) {
  const ws = windows
    .filter(([a, b]) => Number.isSafeInteger(a) && Number.isSafeInteger(b) && a <= b && b >= from && a <= to)
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
    .sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let next = from;
  for (const [a, b] of ws) { if (a > next) gaps.push({ from: next, to: a - 1 }); next = Math.max(next, b + 1); }
  if (next <= to) gaps.push({ from: next, to });
  return gaps;
}

/** A second reader rebuilds the manifest from the same inputs and compares digests. */
export function reproduce(sealed, slice, manifest) {
  const again = runStudy(sealed, slice).manifest;
  const diffs = ["population", "counts", "exclusions", "timestamp_bounds", "partitions", "digest"].filter((k) => JSON.stringify(again[k]) !== JSON.stringify(manifest[k]));
  return { reproduced: diffs.length === 0, diffs };
}
