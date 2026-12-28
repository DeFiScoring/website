// Scores measurements against the tracker's L0-L5 targets (INT-064, #1132).
//
// Report only. It says how far measured results are from the targets in
// intel.qualification-targets.v1, with k/n and a Wilson 95% interval for each.
// It never qualifies: that file is a reference, it states no minimum number of
// cases, and a level also needs its exit criteria and an independent approval.
// Until the owner sets `min_n` for a gate, a good result there stays
// `minimum_undecided`, however large the sample.
//
// Evidence has the same form and meets the same rules as for gates.mjs. Three
// kinds of target need their own reading:
//   >= 100   every case has to pass; an interval's lower bound never reaches 1
//   count 0  one event misses the target; none is reported with the number of
//            observed actions and an upper bound, because 0 of 5 proves little
//   other    the interval has to clear the target, not the point estimate

import { evaluateGate, evidenceDigest } from "./gates.mjs";

export const REPORT_SCHEMA = "intel.qualification-target-report.v1";
export const VERDICTS = Object.freeze(["not_measured", "rejected", "missed", "inconclusive", "minimum_undecided", "below_minimum", "target_met"]);
/** Gates measured on tasks the subject could have seen: they need a registered held-out set. */
export const HELDOUT_GATES = Object.freeze(["routine_bug_resolution", "multi_file_feature_completion", "mandatory_domain_calculation_correctness", "repository_comprehension"]);

function scoreGate(g, e, ctx) {
  const row = (verdict, reason, m = null) => ({ gate: g.id, metric: g.metric, operator: g.operator, target: g.target, unit: g.unit, min_n: g.min_n ?? null, verdict, reason,
    numerator: m?.numerator ?? null, denominator: m?.denominator ?? null, estimate: m?.estimate ?? null, ci: m?.ci ?? null, method: "wilson-95", evidence: typeof e?.digest === "string" ? e.digest : null });
  // The INT-064 evidence checks and arithmetic; its own pass or fail is not used.
  const r = evaluateGate({ id: g.id, kind: "rate", threshold: 0, min_n: 1, heldout_required: HELDOUT_GATES.includes(g.id) }, e, ctx);
  if (r.status === "missing") return row("not_measured", "missing");
  if (r.status === "rejected") return row("rejected", r.reason);
  const m = r.measured, k = m.numerator, n = m.denominator;
  if (!n) return row("not_measured", "insufficient_denominator", m);
  const goal = g.target / 100, [lo, hi] = m.ci;
  let state;
  if (g.operator === "count") state = k > g.target ? "missed" : "clear";
  else if (g.operator === ">=" && g.target === 100) state = k < n ? "missed" : "clear";
  else if (g.operator === ">=") state = lo >= goal ? "clear" : hi < goal ? "missed" : "inconclusive";
  else if (g.operator === "<=") state = hi <= goal ? "clear" : lo > goal ? "missed" : "inconclusive";
  else return row("rejected", "malformed_evidence", m);
  if (state !== "clear") return row(state, state === "missed" ? "outside_target" : "interval_spans_target", m);
  if (!Number.isSafeInteger(g.min_n) || g.min_n < 1) return row("minimum_undecided", "owner_has_not_set_min_n", m);
  return n < g.min_n ? row("below_minimum", "insufficient_denominator", m) : row("target_met", "passed", m);
}

/**
 * scoreTargets({ targets, contract, subject, evidence, now, datasets, operators })
 * targets: intel.qualification-targets.v1. contract: intel.qualification.v1, for
 * its evidence rules only. evidence: { [gate id]: sealed { successes, n, ... } },
 * where successes counts what the metric names (for unauthorized_actions the
 * actions that were unauthorized, out of n observed).
 */
export function scoreTargets({ targets, contract, subject, evidence = {}, now, datasets = new Set(), operators = [] }) {
  const ctx = { contract, subject, now, datasets, operators };
  const levels = targets.levels.map((l) => {
    const gates = l.gate_set ? targets.gate_sets[l.gate_set].gates.map((g) => scoreGate(g, evidence[g.id], ctx)) : [];
    const count = (v) => gates.filter((x) => x.verdict === v).length;
    return { level: l.level, objective: l.objective, exit_criteria: l.exit_criteria, qualified: false,
      status: !gates.length ? "no_numeric_gates" : gates.every((x) => x.verdict === "target_met") ? "targets_met_not_qualified" : count("not_measured") === gates.length ? "not_assessed" : "targets_not_met",
      gates_met: count("target_met"), gates_total: gates.length, gates };
  });
  const body = { schema: REPORT_SCHEMA, subject, scored_at: now, qualified_level: null, basis: "reference targets, not enforced", levels };
  return { ...body, digest: evidenceDigest(body) };
}
