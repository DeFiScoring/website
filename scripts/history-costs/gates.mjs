// Test gates, rollout stages and stop conditions for the Chain History API (#1884).
// The limits are proposals from the issue. Fixture evidence never passes a gate
// that needs a running service, and a missing figure is "not_measured".

export const GATES = Object.freeze([
  { id: "soak_hours", at_least: 24 }, { id: "burst_over_forecast", at_least: 2 },
  { id: "p95_cached_lookup_ms", at_most: 300 }, { id: "p95_historical_lookup_ms", at_most: 2000 }, { id: "p95_indexed_page_ms", at_most: 3000 },
  { id: "cross_tenant_results", at_most: 0 }, { id: "incorrect_canonical_results", at_most: 0 }, { id: "accounting_variance", at_most: 0 }, { id: "coverage_gaps_in_range", at_most: 0 },
  { id: "rollback_rehearsed", yes: true }, { id: "key_revocation_rehearsed", yes: true }, { id: "source_loss_rehearsed", yes: true }, { id: "restore_rehearsed", yes: true }, { id: "load_isolation_rehearsed", yes: true },
].map(Object.freeze));
export const STAGES = Object.freeze(["fixture_baseline", "test_service", "internal_shadow", "invited_capped_pilot", "one_percent", "ten_percent", "expansion"]);
export const STOP_SIGNALS = Object.freeze(["wrong_hash", "billing_drift", "rights_expired", "authority_stale"]);
export const ROW_FIELDS = Object.freeze(["owner_role", "alert_destination_ref", "support_hours", "accepted_margin_ref", "recovery_limits", "previous_eligible_release"]);

const MIN_SAMPLES = 1000;
/** One gate: passed, failed, not_measured or fixture_only. evidence = { kind, results: { [gate]: { value, samples } } }. */
export function gateResult(gate, evidence) {
  const r = evidence?.results && Object.hasOwn(evidence.results, gate.id) ? evidence.results[gate.id] : null;
  const readable = gate.yes ? typeof r?.value === "boolean" : typeof r?.value === "number" && Number.isFinite(r.value) && r.value >= 0;
  if (!readable) return "not_measured";
  if (evidence.kind !== "test_service") return "fixture_only";
  if ((gate.at_most !== undefined) && !(Number.isSafeInteger(r.samples) && r.samples >= MIN_SAMPLES)) return "too_few_samples";
  return (gate.yes ? r.value === true : gate.at_least !== undefined ? r.value >= gate.at_least : r.value <= gate.at_most) ? "passed" : "failed";
}
export const gateReport = (evidence) => Object.fromEntries(GATES.map((g) => [g.id, gateResult(g, evidence)]));

/** May one chain and method move to `to`? One step at a time, each with its own approval; from the shadow stage on with every gate passed. */
export function stageDecision(row, to) {
  const from = STAGES.indexOf(row?.stage), want = STAGES.indexOf(to), no = (reason, detail) => ({ allowed: false, reason, ...(detail ? { detail } : {}) });
  if (from < 0 || want < 0) return no("stage_unknown");
  if (want !== from + 1) return no("one_step_at_a_time");
  const a = row.approvals && Object.hasOwn(row.approvals, to) ? row.approvals[to] : null;
  if (!a || !/^role:[a-z][a-z-]*$/.test(a.by || "") || !/^\d{4}-\d{2}-\d{2}$/.test(a.on || "") || !a.reference) return no("not_approved");
  if (want >= STAGES.indexOf("internal_shadow")) {
    const open = Object.entries(gateReport(row.evidence)).filter(([, v]) => v !== "passed").map(([k]) => k);
    if (open.length) return no("gates_open", open);
  }
  if (want >= STAGES.indexOf("invited_capped_pilot")) {
    const blank = ROW_FIELDS.filter((f) => row[f] == null || row[f] === "");
    if (blank.length) return no("fields_missing", blank);
  }
  return { allowed: true, reason: null };
}

/** Why one chain must be switched off now ([] = may stay on). A signal that is missing counts as bad. */
export const stopReasons = (signals) => STOP_SIGNALS.filter((s) => !(signals && Object.hasOwn(signals, s) && signals[s] === false));
