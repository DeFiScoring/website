// assets/js/pro/admin-console.js
// ----------------------------------------------------------------------------
// Restricted source operations (#818) and role-specific model, usage and
// support administration (#819). Fixture-backed contracts only: production
// controls stay off (`controls_live: false`) and no control here reaches a
// real network, credential or deployment.
//
//   sourceCatalog(admission)              rows for every candidate and test mode; agrees with the admission file
//   requestControl(state, req)            freeze | replay | checksum_review | staged_recovery, policy-checked
//   promoteModel(model, actor, { now })   preparer ≠ promoter; expired validation / override refused
//   usageView(records, role)              finance sees synthetic usage and unknown fees, never book details
//   supportView(case_, { now })           masked scope, time-limited access
//   ADMIN_DESTINATIONS                    U027–U033, U186–U194 with permitted roles
//   destinationAccess(id, session)        permitted | denied | reauth
// ----------------------------------------------------------------------------

export const CONTROLS_LIVE = false;
export const NETWORK_KINDS = Object.freeze(["cloudflare_managed_rpc", "blocked_candidate", "simulated_node", "test_chain"]);

export function sourceCatalog(admission) {
  return admission.networks.map((n) => ({
    network: n.network, kind: n.kind, decision: n.decision, reason: n.reason,
    publication: n.decision === "admitted" ? n.publication_state || "shadow" : "not_published",
    lag_blocks: n.kind === "blocked_candidate" ? null : n.lag_blocks ?? null,
    gaps: n.gaps ?? [], queue_age_s: n.queue_age_s ?? null, dead_letters: n.dead_letters ?? 0, replay: n.replay || "idle",
    enable_allowed: n.decision === "admitted" && CONTROLS_LIVE,
  }));
}

export const HIGH_IMPACT = Object.freeze(["freeze", "replay", "staged_recovery"]);
const CONTROL_ROLES = Object.freeze({ freeze: ["operator"], replay: ["operator"], checksum_review: ["reviewer"], staged_recovery: ["operator"], acknowledge: ["operator", "reviewer", "ops_viewer"] });
export const MAX_REPLAY_BLOCKS = 10000;

/**
 * state = { admission, requests: Map(key → result), audit: [] }
 * req = { id, action, network, actor: { id, role, elevated_until }, reviewer?, blocks?, now, from_mobile? }
 */
export function requestControl(state, req) {
  const key = `${req.action}|${req.network}|${req.id}`;
  if (state.requests.has(key)) return { ...state.requests.get(key), duplicate: true };
  const done = (r) => { state.requests.set(key, r); state.audit.push({ at: req.now, actor: req.actor.id, action: req.action, network: req.network, result: r.status, reviewer: req.reviewer?.id || null }); return r; };
  const net = state.admission.networks.find((n) => n.network === req.network);
  if (!net) return done({ status: "denied", reason: "unknown_network" });
  if (!(CONTROL_ROLES[req.action] || []).includes(req.actor.role)) return done({ status: "denied", reason: "role_not_permitted" });
  if (req.action === "acknowledge") return done({ status: "acknowledged" });
  if (HIGH_IMPACT.includes(req.action)) {
    if (req.from_mobile) return done({ status: "denied", reason: "high_impact_requires_reviewed_desktop_flow" });
    if (!(req.actor.elevated_until > req.now)) return done({ status: "denied", reason: "elevation_expired" });
    if (!req.reviewer || req.reviewer.id === req.actor.id || req.reviewer.role !== "reviewer") return done({ status: "denied", reason: "independent_review_required" });
  }
  if (req.action === "replay") {
    if (net.decision !== "admitted" && !["simulated_node", "test_chain"].includes(net.kind)) return done({ status: "denied", reason: "network_not_admitted" });
    if (!Number.isInteger(req.blocks) || req.blocks <= 0 || req.blocks > MAX_REPLAY_BLOCKS) return done({ status: "denied", reason: "replay_unbounded" });
  }
  if (req.action === "enable") return done({ status: "denied", reason: "policy" });
  return done({ status: CONTROLS_LIVE ? "accepted" : "accepted_fixture_only", live: CONTROLS_LIVE });
}

/** Incident record: affected report generations with original and replacement checksums. */
export function incidentClosure(incident) {
  return {
    id: incident.id, kind: incident.kind, network: incident.network, opened_at: incident.opened_at, closed_at: incident.closed_at || null,
    affected_reports: incident.affected.map((a) => ({ generation: a.generation, original_sha256: a.original, replacement_sha256: a.replacement || null, status: a.replacement ? "replaced" : "pending" })),
    audit_refs: { operator: incident.operator_ref, reviewer: incident.reviewer_ref },
    closable: incident.affected.every((a) => a.replacement) && !!incident.reviewer_ref,
  };
}

export function promoteModel(model, actor, { now }) {
  const audit = { at: now, actor: actor.id, model: `${model.id}@${model.version}` };
  if (actor.role !== "research_lead") return { ok: false, reason: "role_not_permitted", audit };
  if (model.prepared_by === actor.id) return { ok: false, reason: "self_promotion", audit };
  if (!model.validation || !(model.validation.expires_at > now)) return { ok: false, reason: "validation_expired", audit };
  if (model.override && !(model.override.expires_at > now)) return { ok: false, reason: "override_expired", audit };
  if (model.release_denied) return { ok: false, reason: "release_denied", audit };
  return { ok: true, state: "promoted", rollback_to: model.previous || null, audit };
}
export function rollbackModel(model, actor, { now }) {
  if (!model.previous) return { ok: false, reason: "no_previous_version" };
  if (actor.role !== "research_lead") return { ok: false, reason: "role_not_permitted" };
  return { ok: true, state: "rolled_back", active: model.previous, audit: { at: now, actor: actor.id, from: model.version, to: model.previous } };
}

export function usageView(records, role) {
  if (role !== "finance" && role !== "admin") return { ok: false, reason: "role_not_permitted" };
  return {
    ok: true, synthetic: true,
    rows: records.map((r) => ({ account: r.account_ref, period: r.period, issued_reports: r.issued_reports, ai_tokens: r.ai_tokens,
      fee: r.fee == null ? { state: "unknown" } : { state: "known", amount: r.fee }, expiry_projection: r.expires_at || null })),
  };
}

export function supportView(c, { now, role }) {
  if (role !== "support") return { ok: false, reason: "role_not_permitted" };
  if (!(c.access_until > now)) return { ok: false, reason: "case_access_expired" };
  const mask = (s) => (s && s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-2)}` : "•••");
  return { ok: true, case_id: c.id, scope: c.scope.map(mask), subject: c.subject, access_until: c.access_until };
}

const D = (id, label, path, roles) => ({ id, label, path, roles });
export const ADMIN_DESTINATIONS = Object.freeze([
  D("U027", "Source catalog", "/admin/#sources", ["operator", "reviewer", "ops_viewer"]),
  D("U028", "Publication state", "/admin/#publication", ["operator", "reviewer"]),
  D("U029", "Queues and dead letters", "/admin/#queues", ["operator"]),
  D("U030", "Replay requests", "/admin/#replay", ["operator", "reviewer"]),
  D("U031", "Checksum review", "/admin/#checksums", ["reviewer"]),
  D("U032", "Staged recovery", "/admin/#recovery", ["operator", "reviewer"]),
  D("U033", "Incident history", "/admin/#incidents", ["operator", "reviewer", "ops_viewer"]),
  D("U186", "Model cards", "/admin/#models", ["research_lead", "research"]),
  D("U187", "Validation cohorts", "/admin/#validation", ["research_lead", "research"]),
  D("U188", "Coverage limits and exceptions", "/admin/#coverage", ["research_lead", "research"]),
  D("U189", "Approval and rollback", "/admin/#approval", ["research_lead"]),
  D("U190", "Lineage", "/admin/#lineage", ["research_lead", "research"]),
  D("U191", "Usage and expiry", "/admin/#usage", ["finance", "admin"]),
  D("U192", "Policy editor (disabled)", "/admin/#policy", ["admin"]),
  D("U193", "Support cases", "/admin/#support", ["support"]),
  D("U194", "Service health and audit", "/admin/#audit", ["admin", "operator"]),
]);

export function destinationAccess(id, session, { now }) {
  const d = ADMIN_DESTINATIONS.find((x) => x.id === id);
  if (!d) return { state: "not_found" };
  if (!session) return { state: "reauth" };
  if (!d.roles.includes(session.role)) return { state: "denied" };
  if (!(session.authenticated_until > now)) return { state: "reauth" };
  return { state: "permitted", path: d.path, empty_state: "Nothing to show yet for this view." };
}
