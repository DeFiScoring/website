// worker/lib/incidents.js
// ----------------------------------------------------------------------------
// Reviewer incidents (#232): grouping, change attribution, evidence diff and
// the disposition state machine. Pure: no D1, KV, fetch or clock. Contract:
// docs/data-contracts/incidents.md.
//
//   groupIncidents(events, { window_ms })      → incidents[]
//   attribute(before, after, evaluate, opts)    → attribution (never guesses)
//   evidenceDiff(before, after)                 → { added, removed, aged_out, changed, disagreeing }
//   applyAction(incident, action, ctx)          → { ok, incident, audit } | { ok: false, http, error }
//     action types: acknowledge, disposition, reopen, assign, attach_report
//
// The authorization model belongs to #117 / #239. Here the session check fails
// closed: no session, a revoked or expired session, or a role other than
// reviewer is refused before anything else is looked at.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";

export const INCIDENTS_CONTRACT_VERSION = "1.0.0";

export const STATUS = Object.freeze({
  OPEN: "open", ACKNOWLEDGED: "acknowledged", DISPOSITIONED: "dispositioned", REOPENED: "reopened",
});

// Provisional: the causes in the #225 reviewer frames, plus the two outcomes
// that are not causes. #225 owns the final list.
export const DISPOSITION_CODES = Object.freeze([
  "market_movement", "model_revision", "evidence_loss", "data_error", "false_positive", "unresolved", "escalated",
]);

const COVERAGE_TYPES = new Set(["coverage_lost", "coverage_restored"]);
// Events that say nothing about the rating.
const NOT_A_RATING = new Set([...COVERAGE_TYPES, "override_expired"]);
const SEVERITY_RANK = { info: 1, warning: 2, critical: 3 };

/* ---------- grouping ---------- */

/**
 * events: [{ id, type, subject, at, severity?, rule_id?, before_snapshot_id?, after_snapshot_id? }]
 * Events with the same id are one event. Events on one subject join the open
 * group while each arrives within `window_ms` of the group's latest event.
 */
export function groupIncidents(events, { window_ms = 30 * 60_000 } = {}) {
  const unique = new Map();
  for (const e of events) if (!unique.has(e.id)) unique.set(e.id, e);
  const bySubject = new Map();
  for (const e of [...unique.values()].sort((a, b) => a.at - b.at || cmp(a.id, b.id))) {
    if (!bySubject.has(e.subject)) bySubject.set(e.subject, []);
    bySubject.get(e.subject).push(e);
  }
  const incidents = [];
  for (const [subject, list] of [...bySubject.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    let group = [];
    const flush = () => { if (group.length) incidents.push(makeIncident(subject, group)); group = []; };
    for (const e of list) {
      if (group.length && e.at - group[group.length - 1].at > window_ms) flush();
      group.push(e);
    }
    flush();
  }
  return incidents;
}

function makeIncident(subject, events) {
  const coverageOnly = events.every((e) => COVERAGE_TYPES.has(e.type));
  const asserted = events.some((e) => !NOT_A_RATING.has(e.type));
  const severity = events.map((e) => e.severity || "info")
    .sort((a, b) => (SEVERITY_RANK[b] || 0) - (SEVERITY_RANK[a] || 0))[0];
  return Object.freeze({
    id: "inc_" + hex(sha256(utf8(`${subject}\u0000${events[0].id}`))).slice(0, 24),
    subject,
    kind: coverageOnly ? "coverage" : asserted ? "rating" : "override",
    // A coverage incident says data went missing; it never claims the rating moved.
    rating_change_asserted: asserted,
    severity,
    opened_at: events[0].at,
    last_event_at: events[events.length - 1].at,
    event_ids: Object.freeze(events.map((e) => e.id)),
    status: STATUS.OPEN,
    version: 1,
    history: Object.freeze([]),
    dispositions: Object.freeze([]),
  });
}

/* ---------- attribution ---------- */

/**
 * snapshot: { snapshot_id, model_version, rating, dimensions {name: number},
 *             lineage: { inputs: { key: { value, status } } } | null }
 * evaluate(model_version, inputs) → { rating, dimensions } — the recorded
 * model re-run on recorded inputs (pure, supplied by the caller).
 *
 * Sequential decomposition, stated in `method`:
 *   R0 = before                                   (recorded)
 *   A  = evaluate(after.model, before.inputs)     model_delta    = A − R0
 *   B  = evaluate(after.model, before.inputs with the after coverage)
 *                                                 coverage_delta = B − A
 *   R1 = after                                    input_delta    = R1 − B
 * The three components sum exactly to R1 − R0 at the rating's precision.
 * Missing lineage, or lineage that does not reproduce the recorded rating,
 * gives status "unavailable" with a reason and no numbers.
 */
export function attribute(before, after, evaluate, { precision = 0 } = {}) {
  const base = { before: brief(before), after: brief(after), method: "sequential: model, then coverage, then inputs" };
  const unavailable = (reason) => ({ ...base, status: "unavailable", reason,
    total_delta: null, model_delta: null, coverage_delta: null, input_delta: null, by_dimension: [] });

  if (!before?.lineage?.inputs) return unavailable("before snapshot has no recorded lineage");
  if (!after?.lineage?.inputs) return unavailable("after snapshot has no recorded lineage");

  const q = (x) => Math.round(x * 10 ** precision);           // integer at precision
  const out = (n) => n / 10 ** precision;
  const bIn = values(before.lineage.inputs);
  const aIn = values(after.lineage.inputs);
  const covered = {};
  for (const k of Object.keys(aIn)) covered[k] = k in bIn ? bIn[k] : aIn[k];   // after's coverage, before's values
  let e0, e1, A, B;
  try {
    e0 = evaluate(before.model_version, bIn);
    e1 = evaluate(after.model_version, aIn);
    // Either may have no rating on inputs it was never published with.
    A = evaluate(after.model_version, bIn);
    B = evaluate(after.model_version, covered);
  } catch (err) {
    return unavailable(`recorded model could not be re-run: ${err.message}`);
  }
  if (q(e0.rating) !== q(before.rating)) return unavailable("before lineage does not reproduce the recorded rating");
  if (q(e1.rating) !== q(after.rating)) return unavailable("after lineage does not reproduce the recorded rating");

  const R0 = q(before.rating), R1 = q(after.rating), qa = q(A.rating), qb = q(B.rating);
  const dims = [...new Set([...Object.keys(before.dimensions || {}), ...Object.keys(after.dimensions || {})])].sort();
  const by_dimension = dims.map((d) => {
    const v = [before.dimensions?.[d], A.dimensions?.[d], B.dimensions?.[d], after.dimensions?.[d]];
    if (v.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
      return { dimension: d, status: "unavailable", reason: "dimension missing in one snapshot or re-run" };
    }
    const [d0, da, db, d1] = v.map(q);
    return { dimension: d, status: "complete", total_delta: out(d1 - d0), model_delta: out(da - d0),
      coverage_delta: out(db - da), input_delta: out(d1 - db) };
  });
  const partial = by_dimension.some((d) => d.status !== "complete");
  return {
    ...base,
    status: partial ? "partial" : "complete",
    reason: partial ? "some dimensions could not be decomposed" : null,
    precision,
    total_delta: out(R1 - R0), model_delta: out(qa - R0), coverage_delta: out(qb - qa), input_delta: out(R1 - qb),
    coverage_changes: {
      lost: Object.keys(bIn).filter((k) => !(k in aIn)).sort(),
      gained: Object.keys(aIn).filter((k) => !(k in bIn)).sort(),
    },
    by_dimension,
  };
}

// Inputs that count as observed for a re-run. Anything else is a coverage gap.
const USABLE = new Set(["observed", "observed_zero", "partial"]);
function values(inputs) {
  const o = {};
  for (const k of Object.keys(inputs).sort()) if (USABLE.has(inputs[k]?.status)) o[k] = inputs[k].value;
  return o;
}
function brief(s) {
  return s ? { snapshot_id: s.snapshot_id ?? null, model_version: s.model_version ?? null, rating: s.rating ?? null } : null;
}

/* ---------- evidence diff ---------- */

/** evidence: [{ id, source, as_of, status, value }] */
export function evidenceDiff(before = [], after = []) {
  const b = new Map(before.map((e) => [e.id, e]));
  const a = new Map(after.map((e) => [e.id, e]));
  const ids = (m, f) => [...m.values()].filter(f).map((e) => e.id).sort();
  return {
    added: ids(a, (e) => !b.has(e.id)),
    removed: ids(b, (e) => !a.has(e.id)),
    aged_out: ids(a, (e) => b.has(e.id) && e.status === "stale" && b.get(e.id).status !== "stale"),
    changed: ids(a, (e) => b.has(e.id) && JSON.stringify(e.value) !== JSON.stringify(b.get(e.id).value)),
    disagreeing: ids(a, (e) => e.status === "conflicting"),
  };
}

/* ---------- disposition state machine ---------- */

// `to: null` keeps the status: assignment and report attachment change the
// incident (and its version) without moving it through the queue.
const TRANSITIONS = {
  acknowledge: { from: [STATUS.OPEN, STATUS.REOPENED], to: STATUS.ACKNOWLEDGED },
  disposition: { from: [STATUS.OPEN, STATUS.ACKNOWLEDGED, STATUS.REOPENED], to: STATUS.DISPOSITIONED },
  reopen: { from: [STATUS.DISPOSITIONED], to: STATUS.REOPENED },
  // A dispositioned incident is finished work: reopen it before assigning it.
  assign: { from: [STATUS.OPEN, STATUS.ACKNOWLEDGED, STATUS.REOPENED], to: null },
  // A report can be attached at any point, including after the disposition it supports.
  attach_report: { from: Object.values(STATUS), to: null },
};

/**
 * Who may set or clear `assignee` (#232/#225 leave this open; it is an owner
 * decision). The default is the least-privilege option.
 *
 *   self_only     a reviewer may assign an unassigned incident to themselves
 *                 and clear their own assignment. Nobody assigns anyone else,
 *                 and nobody takes over or clears another reviewer's incident
 *                 while that reviewer may still act on it.
 *   any_reviewer  a reviewer may assign any eligible reviewer, take over, or
 *                 clear. Eligibility is injected (ctx.isAssignable); without
 *                 it every named assignee is refused (fail closed).
 */
export const ASSIGN_POLICIES = Object.freeze(["self_only", "any_reviewer"]);
export const DEFAULT_ASSIGN_POLICY = "self_only";
const USER_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const REPORT_ID = /^rpt_[0-9a-hjkmnp-tv-z]{26}$/;
const CONTENT_HASH = /^sha256:[0-9a-f]{64}$/;

const fail = (http, error, extra = {}) => ({ ok: false, http, error, ...extra });

/**
 * action: { type: "acknowledge"|"disposition"|"reopen", code?, reason?, follow_up_at?, links? }
 *       | { type: "assign", assignee: user_id | null, reason? }
 *       | { type: "attach_report", report: { id, content_hash, incident_id } }
 * ctx:    { session { user_id, role, revoked?, expires_at }, now, if_match, writeAudit(record),
 *           assign_policy?, isAssignable?(user_id, incident) → bool,
 *           assignee_lapsed? }   true when the assignee may no longer act (holder-access.js)
 *
 * Order: session (401/403, fail closed) → action (400) → version (409
 * stale_version) → transition (409 invalid_transition) → validation (422) →
 * audit write → new state. The store commits the result with a
 * compare-and-set on `audit.before.version` (the If-Match). The audit
 * record is written before the new state is returned; if the write throws,
 * the action fails and the caller keeps the old incident.
 */
export function applyAction(incident, action, ctx) {
  const s = ctx?.session;
  if (!s || !s.user_id) return fail(401, "not_authenticated");
  if (s.revoked || !(s.expires_at > ctx.now)) return fail(401, "session_invalid");
  if (s.role !== "reviewer") return fail(403, "forbidden");

  const t = TRANSITIONS[action?.type];
  if (!t) return fail(400, "unknown_action");
  if (ctx.if_match !== incident.version) return fail(409, "stale_version", { current_version: incident.version, status: incident.status });
  if (!t.from.includes(incident.status)) return fail(409, "invalid_transition", { status: incident.status });

  const reason = typeof action.reason === "string" ? action.reason.trim() : "";
  if (action.type === "disposition") {
    if (!DISPOSITION_CODES.includes(action.code)) return fail(422, "code_required", { codes: DISPOSITION_CODES });
    if (!reason) return fail(422, "reason_required");
    if (action.follow_up_at != null && !Number.isFinite(action.follow_up_at)) return fail(422, "invalid_follow_up_at");
  }
  if (action.type === "reopen" && !reason) return fail(422, "reason_required");
  if (action.type === "assign") {
    const bad = checkAssign(incident, action, s, ctx);
    if (bad) return bad;
    return commit(incident, action, s, ctx, incident.status, reason, {
      before: { assignee: incident.assignee ?? null }, after: { assignee: action.assignee },
      extra: incident.assignee && incident.assignee !== s.user_id && ctx.assignee_lapsed === true ? { takeover: "holder_without_access" } : {},
      patch: { assignee: action.assignee },
    });
  }
  if (action.type === "attach_report") {
    const r = action.report;
    if (!r || !REPORT_ID.test(String(r.id)) || !CONTENT_HASH.test(String(r.content_hash))) return fail(422, "report_required");
    // The report must name this incident in its own hashed inputs: that is
    // the link from the report back to the incident, and it cannot be edited.
    if (r.incident_id !== incident.id) return fail(422, "report_not_for_incident");
    const attached = incident.reports || [];
    if (attached.some((x) => x.report_id === r.id)) return fail(409, "already_attached", { report_id: r.id });
    const link = Object.freeze({ report_id: r.id, content_hash: r.content_hash, attached_at: ctx.now, attached_by: s.user_id });
    return commit(incident, action, s, ctx, incident.status, reason, {
      extra: { report_id: r.id, content_hash: r.content_hash },
      patch: { reports: Object.freeze([...attached, link]) },
    });
  }
  return commit(incident, action, s, ctx, t.to, reason, {});
}

function checkAssign(incident, action, s, ctx) {
  const policy = ctx.assign_policy ?? DEFAULT_ASSIGN_POLICY;
  if (!ASSIGN_POLICIES.includes(policy)) return fail(500, "assign_policy_invalid");
  const to = action.assignee;
  if (to !== null && !(typeof to === "string" && USER_ID.test(to))) return fail(422, "assignee_invalid");
  const current = incident.assignee ?? null;
  if (to === current) return fail(422, "no_change", { assignee: current });
  if (policy === "self_only") {
    // Only your own name, and only on an incident nobody else holds.
    if (current !== null && current !== s.user_id && ctx.assignee_lapsed !== true) return fail(409, "assigned_to_other", { assignee: current });
    if (to !== null && to !== s.user_id) return fail(403, "assign_not_permitted", { policy });
    return null;
  }
  if (to !== null && to !== s.user_id && !(typeof ctx.isAssignable === "function" && ctx.isAssignable(to, incident) === true)) {
    return fail(422, "assignee_not_eligible");
  }
  return null;
}

/**
 * Write the audit entry first, then return the next incident. Entries for the
 * original three actions keep their original shape; assign and attach add
 * their own fields only.
 */
function commit(incident, action, s, ctx, to, reason, { before = {}, after = {}, extra = {}, patch = {} }) {
  const entry = Object.freeze({
    incident_id: incident.id,
    action: action.type,
    actor: s.user_id, role: s.role, at: ctx.now,
    before: Object.freeze({ status: incident.status, version: incident.version, ...before }),
    after: Object.freeze({ status: to, version: incident.version + 1, ...after }),
    reason: reason || null,
    code: action.type === "disposition" ? action.code : null,
    follow_up_at: action.follow_up_at ?? null,
    links: Object.freeze([...(action.links || [])]),
    ...extra,
  });
  try {
    ctx.writeAudit(entry);
  } catch {
    return fail(500, "audit_write_failed");
  }
  const next = Object.freeze({
    ...incident,
    ...patch,
    status: to,
    version: incident.version + 1,
    history: Object.freeze([...incident.history, entry]),
    dispositions: action.type === "disposition"
      ? Object.freeze([...incident.dispositions, entry]) : incident.dispositions,
  });
  return { ok: true, incident: next, audit: entry };
}

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function utf8(s) { return new TextEncoder().encode(s); }
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
