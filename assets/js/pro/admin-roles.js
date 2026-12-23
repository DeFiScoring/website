// assets/js/pro/admin-roles.js
// ----------------------------------------------------------------------------
// Role-specific model, usage and support administration (#819). Pure
// functions over synthetic records: nothing here reads or changes an account,
// a model, a bill or a policy. Source operations (#818) are in admin-console.js.
//
// Destination ids and names follow the coverage register
// (docs/design/issue-713/coverage-map.md): U027–U033 are the tabs of /admin/,
// U186–U194 are the governance views. Access follows the M25Admin frame, and
// where worker/lib/permissions.js allows a role less, the smaller access wins.
// The server decides; this only shows what it would answer.
//
//   destinationAccess(id, session, { now, grants })     permitted | denied | reauth | not_found
//   destinationView(id, session, data, { now, load })   the same, plus rows, empty, unavailable, loading
//   requestGrant(req) / grantActive(grant, …)           a second person, a case, 30 minutes at most
//   supportCase(case_, { now, role, actor })            masked scope for the assigned person, until a time
//   releaseStep(state, event)                           propose → approve | deny → promote → roll back, with a history
//   usageReport(record, level, { now })                 priced and unquoted lines, budget and projection
//   expiryProjection(subscriptions, { now, days })
//   draftPolicy(state, req, { enabled })                off unless enabled; never applied from here
// ----------------------------------------------------------------------------

const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const ms = (t) => (typeof t === "string" ? Date.parse(t) : NaN);
/** a is a valid time later than b. Dates are compared, not text, so an offset or a missing time cannot pass. */
export const isAfter = (a, b) => Number.isFinite(ms(a)) && Number.isFinite(ms(b)) && ms(a) > ms(b);

/** `matrix` is the role in worker/lib/permissions.js; finance has none yet (a decision for #239). */
export const STAFF_ROLES = Object.freeze({
  support: { label: "Support", matrix: "support" },
  finance: { label: "Financial admin", matrix: null },
  research: { label: "Risk research", matrix: "analyst" },
  publisher: { label: "Publisher", matrix: "model_publisher" },
  auditor: { label: "Auditor", matrix: "auditor" },
  operator: { label: "Operator", matrix: "infra_operator" },
  owner: { label: "Super Admin", matrix: "owner" },
});
export const ACCESS_LABEL = Object.freeze({ full: "Full", read: "Read-only", masked: "Masked", act: "Read and act", quantities: "Quantities, no cost" });

const col = (key, label, extra = {}) => ({ key, label, ...extra });
const REF = { sensitive: true };
const D = (id, slug, label, permission, access, columns, empty) =>
  Object.freeze({ id, slug, label, area: Number(id.slice(1)) < 100 ? "Administration" : "Governance", permission, access: Object.freeze(access), columns: Object.freeze(columns), empty });

export const ADMIN_DESTINATIONS = Object.freeze([
  D("U027", "users", "Users", "users.read", { support: "masked", finance: "masked", auditor: "masked" },
    [col("name", "Account"), col("ref", "Reference", REF), col("status", "Status"), col("plan", "Plan"), col("contact", "Contact", REF)], "No accounts match."),
  D("U028", "subscriptions", "Subscriptions", "subscriptions.read", { finance: "full", auditor: "read" },
    [col("name", "Subscription"), col("status", "Status"), col("price", "Price"), col("invoice", "Invoice", REF), col("invoice_status", "Invoice status"), col("ends", "Renews or ends")], "No subscriptions match."),
  D("U029", "alerts", "Alerts", "alerts.read", { support: "read", research: "read", auditor: "read" },
    [col("name", "Case"), col("status", "Status"), col("detail", "What is known")], "No open alert cases. This does not say that any book is safe."),
  D("U030", "leads", "Chatbot leads", "leads.read", { support: "masked" },
    [col("name", "Lead"), col("status", "Consent"), col("contact", "Contact", REF), col("detail", "Purpose")], "No consented leads. Conversations without consent are not stored as leads."),
  D("U031", "retention", "Retention", "retention.run", { operator: "read" },
    [col("name", "Record type"), col("rule", "Kept for"), col("status", "Last run")], "No retention runs are recorded."),
  D("U032", "health", "Health", "health.read", { research: "read", auditor: "read", operator: "read", owner: "read" },
    [col("name", "Check"), col("status", "State"), col("checked", "Last check")], "No checks have reported. Health is unknown, not good."),
  D("U033", "audit", "Audit log", "audit.read", { auditor: "read", operator: "read", owner: "read" },
    [col("time", "Time"), col("actor", "Actor role"), col("action", "Action"), col("status", "Outcome")], "No audit entries in this range."),
  D("U186", "registry", "Model registry", "model.read", { research: "read", publisher: "read", auditor: "read" },
    [col("name", "Version"), col("status", "State"), col("build", "Build"), col("sources", "Sources"), col("parameters", "Parameters"), col("registered", "Registered by"), col("replaces", "Replaces")], "No model versions are registered."),
  D("U187", "backtests", "Backtests", "model.read", { research: "read", publisher: "read", auditor: "read" },
    [col("name", "Backtest"), col("model", "Version"), col("cohort", "Cohort"), col("detail", "Result")], "No backtests are recorded. That is not a pass."),
  D("U188", "cohorts", "Validation cohorts", "model.read", { research: "read", publisher: "read", auditor: "read" },
    [col("name", "Cohort"), col("model", "Version"), col("computed", "Computed"), col("abstained", "Abstained"), col("detail", "Coverage limit")], "No validation cohorts are recorded. Coverage is unknown."),
  D("U189", "exceptions", "Model exceptions", "model.read", { research: "read", publisher: "read", auditor: "read" },
    [col("name", "Exception"), col("model", "Version"), col("detail", "Reason"), col("ends", "Expires"), col("status", "State")], "No exceptions or overrides are open."),
  D("U190", "release", "Release approval", "model.read", { publisher: "act", research: "read", auditor: "read" }, [], "No release is waiting."),
  D("U191", "rollback", "Rollback", "model.read", { publisher: "act", research: "read", auditor: "read" }, [], "No earlier version is available to restore."),
  D("U192", "usage", "Credit usage and cost controls", null, { finance: "full", research: "quantities", auditor: "read" }, [], "No usage is recorded for this period. That is not the same as zero cost."),
  D("U193", "roles", "Admin roles", "roles.read", { auditor: "read", owner: "read" },
    [col("name", "Role"), col("detail", "May"), col("status", "Holders")], "No role assignments are recorded."),
  D("U194", "access-audit", "Access audit", "audit.read", { auditor: "read", operator: "read", owner: "read" },
    [col("time", "Time"), col("actor", "Role"), col("action", "Access"), col("status", "Outcome")], "No grants or refusals in this range."),
]);
export const destinationById = (id) => ADMIN_DESTINATIONS.find((d) => d.id === id) || null;

/* ---------------- grants and support cases ---------------- */

export const MAX_GRANT_MINUTES = 30;
/** Views a role may ask to read for one case. Anything else cannot be granted here. */
export const GRANTABLE = Object.freeze({ support: Object.freeze(["U028"]) });

export function requestGrant({ requester, role, view, ticket, approver, minutes = MAX_GRANT_MINUTES, now } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (!requester || !Number.isFinite(ms(now))) return no("request_incomplete");
  if (!(own(GRANTABLE, role) || []).includes(view)) return no("view_not_grantable");
  if (typeof ticket !== "string" || !/^[A-Z]{2,5}-\d{1,8}$/.test(ticket)) return no("case_required");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_GRANT_MINUTES) return no("too_long");
  if (!approver) return no("second_person_required");
  if (approver === requester) return no("self_approval");
  return { ok: true, grant: Object.freeze({ requester, role, view, ticket, approver, approved_at: now, expires_at: new Date(ms(now) + minutes * 60e3).toISOString() }) };
}
export function grantActive(grant, { actor, role, view, now }) {
  return !!grant && !!actor && grant.requester === actor && grant.role === role && grant.view === view && !grant.revoked_at
    && !isAfter(grant.approved_at, now) && isAfter(grant.expires_at, now);
}

/** Last four characters of a reference, with its prefix. Short values are hidden completely. */
export function maskRef(value) {
  const s = value == null ? "" : String(value);
  if (!s) return "Not recorded";
  if (s.length < 12) return "••••";
  return `${/^(0x|[a-z]{2,5}_)/i.exec(s)?.[0] ?? ""}••••${s.slice(-4)}`;
}
/** Free text written by people can hold an address, a name service name or an email. */
export function redactText(text) {
  return String(text ?? "")
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, "[email removed]")
    .replace(/\b0x[0-9a-f]{6,}/gi, "[address removed]")
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.eth\b/gi, "[name removed]");
}

export function supportCase(c, { now, role, actor } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (role !== "support") return no("role_not_permitted");
  if (!c || !actor || c.assigned_to !== actor) return no("not_assigned");
  if (c.closed_at) return no("case_closed");
  if (!isAfter(c.access_until, now)) return no("case_access_expired");
  return { ok: true, case_id: c.id, scope: (Array.isArray(c.scope) ? c.scope : []).map(maskRef), subject: redactText(c.subject), access_until: c.access_until };
}

/* ---------------- access and views ---------------- */

/** session = { id, role, authenticated_until } */
export function destinationAccess(id, session, { now, grants = [] } = {}) {
  const d = destinationById(id);
  if (!d) return { state: "not_found" };
  if (!session || !isAfter(session.authenticated_until, now)) return { state: "reauth" };
  const level = own(d.access, session.role);
  if (level) return { state: "permitted", level };
  const grant = grants.find((g) => grantActive(g, { actor: session.id, role: session.role, view: id, now }));
  if (grant) return { state: "permitted", level: "read", granted_until: grant.expires_at };
  return { state: "denied", grantable: (own(GRANTABLE, session.role) || []).includes(id), allowed_roles: Object.keys(d.access).map((r) => STAFF_ROLES[r].label) };
}

/**
 * data = { as_of, coverage, rows } | null. Only the listed columns leave this
 * function, so a field such as a book id on a source row is never shown.
 * load = ok | loading | unavailable (from the caller's request).
 */
export function destinationView(id, session, data, { now, grants, load = "ok" } = {}) {
  const a = destinationAccess(id, session, { now, grants });
  if (a.state !== "permitted") return a;
  const d = destinationById(id);
  if (load === "loading") return { ...a, state: "loading" };
  if (load !== "ok" || !data || !Array.isArray(data.rows)) return { ...a, state: "unavailable" };
  const base = { ...a, as_of: data.as_of ?? null, coverage: data.coverage ?? null };
  if (!data.rows.length) return { ...base, state: "empty", message: d.empty };
  const cell = (r, c) => {
    const v = own(r, c.key);
    if (c.sensitive && a.level !== "full") return maskRef(v);
    return v == null || v === "" ? "Not recorded" : redactText(v);
  };
  return { ...base, state: "ready", columns: d.columns.map(({ key, label }) => ({ key, label })), rows: data.rows.map((r) => d.columns.map((c) => cell(r, c))) };
}

/* ---------------- model release (U190, U191) ---------------- */

export function createRelease({ active, previous = null, candidates }) {
  return { active, previous, candidates: Object.fromEntries(candidates.map((c) => [c.id, { ...c, stage: c.stage || "registered" }])), rollback: null, audit: [] };
}

/** Reasons the evidence behind a candidate does not allow a release at `now`. */
export function releaseBlockers(c, now) {
  const b = [];
  if (!c.registered_by) b.push("preparer_unknown");
  if (c.blocked_by) b.push("blocked_by_exception");
  if (!c.validation) b.push("validation_missing");
  else if (!isAfter(c.validation.expires_at, now)) b.push("validation_expired");
  if (c.override && !isAfter(c.override.expires_at, now)) b.push("override_expired");
  return b;
}

/**
 * One step of a release. event = { action, actor: { id, role }, candidate?, reason?, now }
 *   propose | approve | deny | promote | rollback_propose | rollback_confirm
 * Returns { state, ok, reason }. The input state is not changed. Every
 * attempt, refused ones included, adds one audit entry.
 */
export function releaseStep(state, event) {
  const { action, actor, candidate: cid, now } = event;
  const why = redactText(event.reason).trim();
  const c = own(state.candidates, cid);
  const r = state.rollback;
  const end = (reason, patch = {}, target = cid ?? state.active) => ({
    ok: !reason, reason: reason || null,
    state: { ...state, ...(reason ? {} : patch),
      audit: [...state.audit, Object.freeze({ seq: state.audit.length + 1, at: now, actor: actor?.id ?? null, role: actor?.role ?? null, action, target, result: reason ? "refused" : "done", reason: reason || why || null })] },
  });
  const put = (p, more = {}) => ({ candidates: { ...state.candidates, [cid]: { ...c, ...p } }, ...more });

  if (!Number.isFinite(ms(now))) return end("time_unknown");
  if (!actor?.id || actor.role !== "publisher") return end("role_not_permitted");
  if (action === "rollback_propose") {
    if (!state.previous) return end("no_previous_version", {}, state.active);
    if (!why) return end("reason_required", {}, state.active);
    if (r) return end("rollback_already_proposed", {}, state.active);
    return end(null, { rollback: { from: state.active, to: state.previous, by: actor.id } }, `${state.active} → ${state.previous}`);
  }
  if (action === "rollback_confirm") {
    if (!r) return end("nothing_to_confirm", {}, state.active);
    if (r.by === actor.id) return end("self_approval", {}, `${r.from} → ${r.to}`);
    const from = own(state.candidates, r.from);
    return end(null, { active: r.to, previous: null, rollback: null, candidates: from ? { ...state.candidates, [r.from]: { ...from, stage: "rolled_back" } } : state.candidates }, `${r.from} → ${r.to}`);
  }
  if (!["propose", "approve", "deny", "promote"].includes(action)) return end("unknown_action");
  if (!c) return end("unknown_version");
  const stageFor = { propose: ["registered"], approve: ["proposed"], deny: ["proposed", "approved"], promote: ["approved"] };
  const wrongStage = c.stage === "denied" ? "release_denied" : c.stage === "rolled_back" ? "version_rolled_back" : { propose: "already_proposed", approve: "not_waiting_for_approval", deny: "not_waiting_for_approval", promote: "second_approval_required" }[action];
  if (!stageFor[action].includes(c.stage)) return end(wrongStage);
  if (action === "deny") return why ? end(null, put({ stage: "denied", denied_by: actor.id, denied_reason: why })) : end("reason_required");
  // The person who prepared or proposed a version takes no later step on it.
  if (action !== "propose" && [c.registered_by, c.proposed_by].includes(actor.id)) return end("self_promotion");
  const [blocked] = releaseBlockers(c, now); // checked again at each step: evidence can expire while a release waits
  if (blocked) return end(blocked);
  if (action === "propose") return end(null, put({ stage: "proposed", proposed_by: actor.id, base: state.active }));
  if (c.base !== state.active) return end("active_version_changed");
  if (r) return end("rollback_waiting");
  if (action === "approve") return end(null, put({ stage: "approved", approved_by: actor.id }));
  return end(null, put({ stage: "active", promoted_at: now }, { active: cid, previous: state.active }));
}

/* ---------------- usage and cost (U192) ---------------- */

const int = (n) => Number.isSafeInteger(n) && n >= 0;
export const usd = (nano) => { const c = (BigInt(nano) + 5_000_000n) / 10_000_000n; return `USD ${c / 100n}.${String(c % 100n).padStart(2, "0")}`; };

/**
 * record = { as_of, period_start, period_end, budget_nano|null, lines: [{ name, quantity, unit, per, price_nano|null }] }
 * A line without a quoted price has an unknown cost, never 0, and makes every
 * total a lower bound. level "quantities" hides cost instead of showing zero.
 */
export function usageReport(record, level) {
  if (!["full", "read", "quantities"].includes(level)) return { state: "denied" };
  if (!record || !Array.isArray(record.lines)) return { state: "unavailable" };
  const hidden = level === "quantities";
  let priced = 0n, unknown = 0;
  const lines = record.lines.map((l) => {
    const usable = int(l.quantity) && int(l.price_nano) && int(l.per) && l.per > 0;
    const cost = usable ? (BigInt(l.quantity) * BigInt(l.price_nano) * 2n + BigInt(l.per)) / (2n * BigInt(l.per)) : null;
    if (cost === null) unknown++; else priced += cost;
    return { name: l.name, quantity: int(l.quantity) ? l.quantity : null, unit: l.unit, cost: hidden ? { state: "hidden" } : cost === null ? { state: "unknown" } : { state: "known", nano: String(cost) } };
  });
  const base = { state: lines.length ? "ready" : "empty", as_of: record.as_of ?? null, lines };
  if (hidden) return { ...base, total: { state: "hidden" }, budget: { state: "hidden" }, projection: { state: "hidden" } };
  const total = { state: !lines.length ? "unknown" : unknown ? "at_least" : "known", nano: String(priced), unpriced_lines: unknown };
  const limit = int(record.budget_nano) ? BigInt(record.budget_nano) : null;
  const budget = limit === null ? { state: "not_set" }
    : priced >= limit ? { state: "exhausted", limit_nano: String(limit) }
      : total.state !== "known" ? { state: "uncertain", limit_nano: String(limit) }
        : { state: "available", limit_nano: String(limit), remaining_nano: String(limit - priced) };
  return { ...base, total, budget, projection: project(record, budget, priced) };
}
/** Straight line from the period so far. Given only when the total and the limit are both known. */
function project(record, budget, priced) {
  if (budget.state === "exhausted") return { state: "reached" };
  if (budget.state !== "available") return { state: "unknown", reason: budget.state === "not_set" ? "no_limit" : "unpriced_lines" };
  const start = ms(record.period_start), at = ms(record.as_of), end = ms(record.period_end);
  if (!(at > start) || !(end > start)) return { state: "unknown", reason: "period_unknown" };
  if (priced === 0n) return { state: "within_period" };
  const reach = start + (at - start) * (Number(budget.limit_nano) / Number(priced));
  return reach >= end ? { state: "within_period" } : { state: "reaches_limit", on: new Date(reach).toISOString().slice(0, 10) };
}

export function expiryProjection(subscriptions = [], { now, days = 30 } = {}) {
  return subscriptions.map((s) => {
    const left = (ms(s.ends_at) - ms(now)) / 86_400_000;
    const state = !Number.isFinite(left) ? "unknown" : left <= 0 ? "ended" : left <= days ? "ending" : "later";
    return { ref: maskRef(s.ref), plan: s.plan, state, days_left: state === "ending" ? Math.ceil(left) : null };
  });
}

/* ---------------- cost-control policy (disabled) ---------------- */

export const POLICY_EDITOR_ENABLED = false;
export const POLICY_FIELDS = Object.freeze(["daily_alert_usd", "monthly_limit_usd"]);
/** Drafting and approving record an intent. `applied` stays false: applying is not available here. */
export function draftPolicy(state, { actor, field, value, now }, { enabled = POLICY_EDITOR_ENABLED } = {}) {
  const no = (reason) => ({ ok: false, reason, state });
  if (enabled !== true) return no("editor_disabled");
  if (!actor?.id || actor.role !== "finance") return no("role_not_permitted");
  if (!POLICY_FIELDS.includes(field) || !int(value) || value === 0) return no("value_invalid");
  if (state.draft) return no("draft_waiting");
  return { ok: true, state: { ...state, draft: { field, value, by: actor.id, at: now, approved_by: null, applied: false } } };
}
export function approvePolicy(state, { actor }, { enabled = POLICY_EDITOR_ENABLED } = {}) {
  const no = (reason) => ({ ok: false, reason, state });
  if (enabled !== true) return no("editor_disabled");
  if (!actor?.id || actor.role !== "finance") return no("role_not_permitted");
  if (!state.draft || state.draft.approved_by) return no("nothing_to_approve");
  if (state.draft.by === actor.id) return no("self_approval");
  return { ok: true, state: { ...state, draft: { ...state.draft, approved_by: actor.id } } };
}
