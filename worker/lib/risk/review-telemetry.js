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
// D1 storage: migration 0055 (review_events, review_decisions) and the store
// in worker/lib/risk/review-telemetry-d1.js, which persists validated events
// and rebuilds the projection with project() below. The writer is
// review-telemetry-writer.js, off by default.
// Contract: docs/data-contracts/risk-review-telemetry.md.
// ----------------------------------------------------------------------------

export const REVIEW_TELEMETRY_VERSION = "review-telemetry/1";
export const EVENT_TYPES = Object.freeze(["scope_selected", "change_observed", "evidence_attached", "disposition", "export", "retrieval_verified", "acknowledged", "dashboard_visit", "withdrawn", "correction"]);
const ALLOWED = new Set(["event_id", "type", "workspace", "review", "decision", "revises", "manifest", "manifest_permitted", "manifest_items", "scope_hash", "at", "disposition", "tenant"]);
const OPAQUE = /^[a-z]{2,6}_[A-Za-z0-9]{4,40}$/;
const ADDRESS = /0x[0-9a-fA-F]{40}/;
// Other holding identifiers (#802 residual): ENS names, Bitcoin and
// base58 (Solana-style) addresses.
const OTHER_ADDRESS = [/\b[a-z0-9-]+\.eth\b/i, /\b(bc1|tb1)[02-9ac-hj-np-z]{11,71}\b/i, /\b[13][1-9A-HJ-NP-Za-km-z]{25,34}\b/, /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/];
const SCOPE_HASH = /^(sha256:[0-9a-f]{64}|[a-z]{2,6}_[A-Za-z0-9]{1,40})$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/** Validate one telemetry event: allow-listed fields, opaque ids, no address-like or free text. */
export function validateEvent(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return { ok: false, error: "bad_event" };
  const extra = Object.keys(e).filter((k) => !ALLOWED.has(k));
  if (extra.length) return { ok: false, error: "field_not_allowed", fields: extra };
  if (!EVENT_TYPES.includes(e.type)) return { ok: false, error: "unknown_type" };
  for (const k of ["workspace", "review", "decision", "manifest", "revises", "tenant"]) if (e[k] != null && (typeof e[k] !== "string" || !OPAQUE.test(e[k]))) return { ok: false, error: "not_opaque", field: k };
  if (ADDRESS.test(JSON.stringify(e))) return { ok: false, error: "address_like_value" };
  for (const [k, v] of Object.entries(e)) if (typeof v === "string" && OTHER_ADDRESS.some((re) => re.test(v))) return { ok: false, error: "address_like_value", field: k };
  if (typeof e.event_id !== "string" || !EVENT_ID.test(e.event_id)) return { ok: false, error: "bad_event_id" };
  if (typeof e.at !== "string" || !ISO.test(e.at) || Number.isNaN(Date.parse(e.at))) return { ok: false, error: "bad_at" };
  if (e.scope_hash != null && !SCOPE_HASH.test(e.scope_hash)) return { ok: false, error: "scope_hash_not_opaque" };
  if (e.manifest_items != null && !(Number.isInteger(e.manifest_items) && e.manifest_items >= 0 && e.manifest_items <= 10000)) return { ok: false, error: "manifest_items_not_a_count" };
  if (e.manifest_permitted != null && typeof e.manifest_permitted !== "boolean") return { ok: false, error: "manifest_permitted_not_boolean" };
  if (e.disposition != null && !["no_change", "action_taken", "escalated", "deferred"].includes(e.disposition)) return { ok: false, error: "free_text_disposition" };
  if (!e.tenant || !e.workspace || !e.review) return { ok: false, error: "scope_required" };
  if (["disposition", "correction", "withdrawn"].includes(e.type) && !e.decision) return { ok: false, error: "decision_required" };
  if (e.type === "correction" && !e.revises) return { ok: false, error: "revision_link_required" };
  if (e.type === "retrieval_verified" && !e.manifest) return { ok: false, error: "manifest_required" };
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
  const identity = (e, id) => JSON.stringify([e.tenant, id]);
  const retrievalKey = (e) => JSON.stringify([e.tenant, e.workspace, e.review, e.manifest]);
  // Only contract-valid events are folded (#802 residual); the rest are counted, never stored.
  const rejected = events.filter((e) => !validateEvent(e).ok).length;
  const evs = events.filter((e) => validateEvent(e).ok && (!tenant || e.tenant === tenant) && !seen.has(identity(e, e.event_id)) && seen.add(identity(e, e.event_id)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.event_id < b.event_id ? -1 : 1));
  const decisions = new Map(); // decision id → state
  const retrieved = new Map();
  const decisionRetrievalKeys = new Map();
  for (const e of evs) {
    if (e.type === "disposition") {
      const valid = !!(e.scope_hash && e.manifest && e.manifest_permitted && (e.manifest_items ?? 0) > 0 && e.disposition);
      const key = identity(e, e.decision);
      if (!decisions.has(key)) {
        const d = { decision: e.decision, workspace: e.workspace, review: e.review, at: e.at, valid, manifest: e.manifest, withdrawn: false, revisions: [] };
        decisions.set(key, d);
        decisionRetrievalKeys.set(d, retrievalKey(e));
      }
    } else if (e.type === "correction") {
      const d = decisions.get(identity(e, e.revises));
      if (d && d.workspace === e.workspace && d.review === e.review) d.revisions.push({ decision: e.decision, at: e.at }); // original id kept; not a new decision
    } else if (e.type === "withdrawn") {
      const d = decisions.get(identity(e, e.decision)); if (d && d.workspace === e.workspace && d.review === e.review) d.withdrawn = true;
    } else if (e.type === "retrieval_verified") {
      retrieved.set(retrievalKey(e), Date.parse(e.at));
    }
  }
  const all = [...decisions.values()];
  return {
    decisions: all,
    completed: all.filter((d) => d.valid && !d.withdrawn),
    retrievable: all.filter((d) => d.valid && !d.withdrawn && retrieved.has(decisionRetrievalKeys.get(d)) && retrieved.get(decisionRetrievalKeys.get(d)) >= Date.parse(d.at)),
    withdrawn: all.filter((d) => d.withdrawn),
    invalid: all.filter((d) => !d.valid),
    rejected_events: rejected,
  };
}

/** Why a started review was not completed. Anything else, or nothing, is "unknown". */
export const UNFINISHED = Object.freeze(["failed", "partial", "unsupported", "stale", "unknown"]);

/**
 * Reviews started in each week, from the events alone: [{ workspace, week, review, state }].
 * A review with evidence and no valid decision is "partial". One with a scope only is
 * "unknown". A withdrawn one keeps its own state and is not a failure.
 */
export function startedReviews(events, { tenant } = {}) {
  const p = project(events, { tenant });
  const id = (x) => JSON.stringify([x.workspace, x.review]);
  const completed = new Set(p.completed.map(id)), withdrawn = new Set(events.filter((e) => e.type === "withdrawn" && validateEvent(e).ok && (!tenant || e.tenant === tenant)).map(id));
  const first = new Map(), evidence = new Set();
  for (const e of events) {
    if (!validateEvent(e).ok || (tenant && e.tenant !== tenant) || !["scope_selected", "change_observed", "evidence_attached", "disposition"].includes(e.type)) continue;
    const k = id(e), old = first.get(k);
    if (!old || Date.parse(e.at) < Date.parse(old.at)) first.set(k, { workspace: e.workspace, review: e.review, at: e.at });
    if (e.type === "evidence_attached" || e.type === "disposition") evidence.add(k);
  }
  return [...first].map(([k, r]) => ({ workspace: r.workspace, week: weekOf(r.at), review: r.review,
    state: completed.has(k) ? "completed" : withdrawn.has(k) ? "withdrawn" : evidence.has(k) ? "partial" : "unknown" }));
}

/**
 * Completed and retrievable reviews per eligible workspace-week. Division
 * by zero is suppressed, and weeks without observation are disclosed.
 * eligible: [{ workspace, week, observed: bool, reports?: [{ review, state }] }]
 *
 * `started` (see startedReviews) adds the reviews that were started that week and
 * not completed. `reports` names the state of a report behind such a review, which
 * the events do not carry: failed, unsupported or stale. Without `started`,
 * `unfinished` is null: not measured, which is different from none.
 */
export function workspaceWeeks(projection, eligible, started = null) {
  return eligible.map(({ reports = [], ...w }) => {
    if (!w.observed) return { ...w, state: "unobserved", completed: null, retrievable: null, unfinished: null, completed_rate: null };
    const mine = (d) => d.workspace === w.workspace;
    const c = projection.completed.filter((d) => mine(d) && weekOf(d.at) === w.week).length;
    const r = projection.retrievable.filter((d) => mine(d) && weekOf(d.at) === w.week).length;
    let unfinished = null, completed_rate = null;
    if (started) {
      const report = new Map(reports.map((x) => [x.review, UNFINISHED.includes(x.state) ? x.state : "unknown"]));
      const open = new Map(started.filter((x) => mine(x) && x.week === w.week).map((x) => [x.review, x.state]));
      // A report that failed before the review recorded anything still counts as started.
      for (const review of report.keys()) if (!open.has(review) && !started.some((x) => mine(x) && x.review === review)) open.set(review, "unknown");
      unfinished = Object.fromEntries(UNFINISHED.map((s) => [s, 0]));
      let done = 0;
      for (const [review, state] of open) {
        if (state === "completed") done++;
        else if (state !== "withdrawn") unfinished[report.get(review) ?? state]++;
      }
      const all = done + Object.values(unfinished).reduce((a, b) => a + b, 0);
      completed_rate = all ? done / all : null;
    }
    const any = unfinished && Object.values(unfinished).some(Boolean);
    return { ...w, state: c ? "completed" : any ? "unfinished" : "none", completed: c, retrievable: r, retrievable_rate: c ? r / c : null, unfinished, completed_rate };
  });
}

/** Retention: drop events older than the window; pseudonymous ids are deletable per workspace. */
export function applyRetention(events, { now, days, deleted_workspaces = [] }) {
  const cut = Date.parse(now) - days * 864e5;
  return events.filter((e) => Date.parse(e.at) >= cut && !deleted_workspaces.includes(e.workspace));
}

/* ---------- experiment register EXP01–EXP24 ---------- */

export const EXP_STATUSES = Object.freeze(["not_started", "blocked", "running", "completed"]);
// Proposed roles and dependency references from the 2026-12-14 product
// experiment register. This is a plan, not an assignment or evidence of a pass.
const EXP_PLAN = [
  ['Product lead and engineer', 'G01–G04, G07, G08, G10', 'Review transition evidence'],
  ['Product researcher', 'EXP01; P02/WF15; P07', 'Score meaning and direction'],
  ['Product researcher', 'M02, M03, M07, M08', 'Buyer discovery and authorization'],
  ['Product designer', 'EXP01, EXP02; G02, G03', 'Formative sample review'],
  ['Product engineer', 'EXP01; WF06; G04', 'Import identity and duplicates'],
  ['Product researcher', 'EXP05; P02; FX06', 'Coverage comprehension'],
  ['Researcher and data engineer', 'EXP01; WF04, WF05, WF09; P05', 'Observation and delivery time'],
  ['Risk engineer', 'EXP01, EXP03; WF01–WF03', 'Deployment and parameter identity'],
  ['Product engineer', 'EXP02, EXP08; P08; FX07', 'Missing evidence and recovery'],
  ['Monitoring engineer', 'EXP01, EXP07, EXP09; G10', 'Alert interruption and recovery'],
  ['Research lead', 'EXP05–EXP10; G08', 'Independent handoff'],
  ['Product engineer', 'EXP01, EXP13; G07; FX10, FX11', 'Historical report reconstruction'],
  ['Data owner and legal reviewer', 'R01–R04; proposed coverage', 'Source rights and output channels'],
  ['Product researcher', 'EXP04, EXP12; P06', 'Privacy explanation'],
  ['Accessibility specialist', 'EXP04–EXP12; WF12–WF14', 'Accessible tasks'],
  ['Product researcher', 'EXP02–EXP15', 'Paired correct unaided review'],
  ['Monitoring analyst', 'EXP10, EXP13; G06', 'Alert usefulness and missed events'],
  ['Commercial lead', 'EXP03, EXP13, EXP16; P03, P09', 'Dated priced offers'],
  ['Product lead', 'EXP16–EXP18', 'Four eligible pilot weeks'],
  ['Operations lead', 'EXP13, EXP18, EXP19; G06', 'Measured recurring costs'],
  ['Commercial lead', 'EXP19, EXP20', 'Paid continuation'],
  ['Research lead', 'EXP16; G09; M01–M10', 'Comparable review questions'],
  ['Product and API lead', 'EXP13, EXP19, EXP20; M03, M07', 'Integration need and distribution'],
  ['Product and risk lead', 'EXP19–EXP21; G05; FX12', 'One bounded expansion'],
];
export function seedExperiments() {
  return EXP_PLAN.map(([proposed_owner, prerequisite, topic], i) => ({
    id: `EXP${String(i + 1).padStart(2, "0")}`, proposed_owner, prerequisite, execution: "not_started",
    outcome: null, evidence_ref: null, date: null, decision: null,
    gaps: [topic + ": study outcome not collected"], next_decision: "Confirm owner, prerequisites and study authorization",
  }));
}
/** Completion needs an outcome and evidence; a blocked experiment needs an owner and a next decision. Execution ≠ success. */
export function updateExperiment(x, upd) {
  const n = { ...x, ...upd };
  if (n.execution === "completed" && (!n.outcome || !n.evidence_ref || typeof n.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(n.date) || !Number.isFinite(Date.parse(n.date)) || new Date(n.date).toISOString().slice(0, 10) !== n.date || !n.decision)) return { ok: false, error: "completion_requires_outcome_and_evidence" };
  if (n.execution === "blocked" && (!upd.proposed_owner || upd.proposed_owner === "owner to assign" || !upd.next_decision)) return { ok: false, error: "blocked_requires_owner_and_next_decision" };
  if (!EXP_STATUSES.includes(n.execution)) return { ok: false, error: "unknown_execution_state" };
  return { ok: true, experiment: n };
}

/** Readiness trace for one review: proof level per transition. A demo alone never establishes readiness. */
export const PROOF_LEVELS = Object.freeze(["none", "contract", "implementation", "integration_test", "preview", "deployed"]);
export function readinessTrace(transitions) {
  return transitions.map((t) => ({ ...t, ready: ["integration_test", "preview", "deployed"].includes(t.proof) && t.proof !== "demo" }));
}
