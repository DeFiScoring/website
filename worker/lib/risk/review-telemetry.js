// worker/lib/risk/review-telemetry.js
// ----------------------------------------------------------------------------
// Validation S2 (#802): count completed and retrievable risk reviews without
// logging client holdings.
//
// The event contract carries opaque ids only: workspace, review, decision,
// manifest and scope hashes. It never carries customer names, addresses,
// balances, contact details, report text or free-form notes. The projection
// is a pure fold, so rebuilding it from the same events gives identical
// counts in any order.
//
// A review is completed once: a valid scoped disposition with a permitted,
// retrievable evidence manifest. Duplicates, report retries, bare
// acknowledgements, blank exports and dashboard visits never add to the
// count. A correction links revisions and keeps the original decision id. A
// withdrawn decision stays in history and is never counted as a new valid
// decision.
//
// The D1 projection table is proposed in the contract doc; migrations go
// through S03 (#200).
// Contract: docs/data-contracts/risk-review-telemetry.md.
// ----------------------------------------------------------------------------

export const REVIEW_TELEMETRY_VERSION = "review-telemetry/1";
export const EVENT_TYPES = Object.freeze(["scope_selected", "change_observed", "evidence_attached", "disposition", "export", "retrieval_verified", "acknowledged", "dashboard_visit", "withdrawn", "correction"]);
const ALLOWED = new Set(["event_id", "type", "workspace", "review", "decision", "revises", "manifest", "manifest_permitted", "manifest_items", "scope_hash", "at", "disposition", "tenant"]);
const OPAQUE = /^[a-z]{2,6}_[A-Za-z0-9]{4,40}$/;
const ADDRESS = /0x[0-9a-fA-F]{40}/;

/** Validate one telemetry event: allow-listed fields, opaque ids, no address-like or free text. */
export function validateEvent(e) {
  const extra = Object.keys(e).filter((k) => !ALLOWED.has(k));
  if (extra.length) return { ok: false, error: "field_not_allowed", fields: extra };
  if (!EVENT_TYPES.includes(e.type)) return { ok: false, error: "unknown_type" };
  for (const k of ["workspace", "review", "decision", "manifest", "revises", "tenant"]) if (e[k] != null && !OPAQUE.test(e[k])) return { ok: false, error: "not_opaque", field: k };
  if (ADDRESS.test(JSON.stringify(e))) return { ok: false, error: "address_like_value" };
  if (e.disposition != null && !["no_change", "action_taken", "escalated", "deferred"].includes(e.disposition)) return { ok: false, error: "free_text_disposition" };
  return { ok: true };
}

/** ISO week key (UTC) for workspace-week aggregation. */
export function weekOf(iso) {
  const d = new Date(Date.parse(iso)); d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const w1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const n = 1 + Math.round(((d - w1) / 864e5 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(n).padStart(2, "0")}`;
}

/**
 * Fold events into a projection. Events are deduplicated by event_id and
 * processed in a canonical order (at, then event_id), so the input order
 * does not matter.
 */
export function project(events, { tenant } = {}) {
  const seen = new Set();
  const evs = events.filter((e) => (!tenant || e.tenant === tenant) && !seen.has(e.event_id) && seen.add(e.event_id))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.event_id < b.event_id ? -1 : 1));
  const decisions = new Map(); // decision id → state
  const retrieved = new Set();
  for (const e of evs) {
    if (e.type === "disposition") {
      const valid = !!(e.scope_hash && e.manifest && e.manifest_permitted && (e.manifest_items ?? 0) > 0 && e.disposition);
      if (!decisions.has(e.decision)) decisions.set(e.decision, { decision: e.decision, workspace: e.workspace, review: e.review, at: e.at, valid, manifest: e.manifest, withdrawn: false, revisions: [] });
    } else if (e.type === "correction") {
      const d = decisions.get(e.revises);
      if (d) d.revisions.push({ decision: e.decision, at: e.at }); // original id kept; not a new decision
    } else if (e.type === "withdrawn") {
      const d = decisions.get(e.decision); if (d) d.withdrawn = true;
    } else if (e.type === "retrieval_verified") {
      retrieved.add(e.manifest);
    }
  }
  const all = [...decisions.values()];
  return {
    decisions: all,
    completed: all.filter((d) => d.valid && !d.withdrawn),
    retrievable: all.filter((d) => d.valid && !d.withdrawn && retrieved.has(d.manifest)),
    withdrawn: all.filter((d) => d.withdrawn),
    invalid: all.filter((d) => !d.valid),
  };
}

/**
 * Completed and retrievable reviews per eligible workspace-week. Division
 * by zero is suppressed, and weeks without observation are disclosed.
 * eligible: [{ workspace, week, observed: bool }]
 */
export function workspaceWeeks(projection, eligible) {
  return eligible.map((w) => {
    if (!w.observed) return { ...w, state: "unobserved", completed: null, retrievable: null };
    const c = projection.completed.filter((d) => d.workspace === w.workspace && weekOf(d.at) === w.week).length;
    const r = projection.retrievable.filter((d) => d.workspace === w.workspace && weekOf(d.at) === w.week).length;
    return { ...w, state: c ? "completed" : "none", completed: c, retrievable: r, retrievable_rate: c ? r / c : null };
  });
}

/** Retention: drop events older than the window; pseudonymous ids are deletable per workspace. */
export function applyRetention(events, { now, days, deleted_workspaces = [] }) {
  const cut = Date.parse(now) - days * 864e5;
  return events.filter((e) => Date.parse(e.at) >= cut && !deleted_workspaces.includes(e.workspace));
}

/* ---------- experiment register EXP01–EXP24 ---------- */

export const EXP_STATUSES = Object.freeze(["not_started", "blocked", "running", "completed"]);
export function seedExperiments() {
  return Array.from({ length: 24 }, (_, i) => ({
    id: `EXP${String(i + 1).padStart(2, "0")}`, proposed_owner: "owner to assign", prerequisite: null, execution: "not_started",
    outcome: null, evidence_ref: null, date: null, decision: null, gaps: ["definition and prerequisite to be supplied by the owner"], next_decision: null,
  }));
}
/** Completion needs an outcome and evidence; a blocked experiment needs an owner and a next decision. Execution ≠ success. */
export function updateExperiment(x, upd) {
  const n = { ...x, ...upd };
  if (n.execution === "completed" && (!n.outcome || !n.evidence_ref)) return { ok: false, error: "completion_requires_outcome_and_evidence" };
  if (n.execution === "blocked" && (!n.proposed_owner || n.proposed_owner === "owner to assign" || !n.next_decision)) return { ok: false, error: "blocked_requires_owner_and_next_decision" };
  if (!EXP_STATUSES.includes(n.execution)) return { ok: false, error: "unknown_execution_state" };
  return { ok: true, experiment: n };
}

/** Readiness trace for one review: proof level per transition. A demo alone never establishes readiness. */
export const PROOF_LEVELS = Object.freeze(["none", "contract", "implementation", "integration_test", "preview", "deployed"]);
export function readinessTrace(transitions) {
  return transitions.map((t) => ({ ...t, ready: ["integration_test", "preview", "deployed"].includes(t.proof) && t.proof !== "demo" }));
}
