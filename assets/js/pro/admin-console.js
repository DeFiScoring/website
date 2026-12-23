// assets/js/pro/admin-console.js
// ----------------------------------------------------------------------------
// Restricted source operations (#818). Role-specific model, usage and support
// administration (#819) is in admin-roles.js. Fixture-backed contracts only:
// production controls stay off (`controls_live: false`) and no control here
// reaches a real network, credential or deployment.
//
//   sourceCatalog(admission)              rows for every candidate and test mode; agrees with the admission file
//   requestControl(state, req)            freeze | replay | checksum_review | staged_recovery, policy-checked
// ----------------------------------------------------------------------------

import { isAfter } from "./admin-roles.js";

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
  // A duplicate is the same request from the same person. The same id with
  // another actor, reviewer or range is refused and recorded, never answered
  // with the first request's approval.
  const same = JSON.stringify([req.actor.id, req.actor.role, req.reviewer?.id || null, req.blocks ?? null, !!req.from_mobile]);
  const seen = state.requests.get(key);
  if (seen && seen.same === same) return { ...seen.result, duplicate: true };
  const done = (r) => { if (!seen) state.requests.set(key, { same, result: r }); state.audit.push({ at: req.now, actor: req.actor.id, action: req.action, network: req.network, result: r.status, reviewer: req.reviewer?.id || null }); return r; };
  if (seen) return done({ status: "denied", reason: "request_id_reused" });
  const net = state.admission.networks.find((n) => n.network === req.network);
  if (!net) return done({ status: "denied", reason: "unknown_network" });
  if (!(CONTROL_ROLES[req.action] || []).includes(req.actor.role)) return done({ status: "denied", reason: "role_not_permitted" });
  if (req.action === "acknowledge") return done({ status: "acknowledged" });
  if (HIGH_IMPACT.includes(req.action)) {
    if (req.from_mobile) return done({ status: "denied", reason: "high_impact_requires_reviewed_desktop_flow" });
    // Compared as instants; an unreadable time is not an elevation.
    if (!isAfter(req.actor.elevated_until, req.now)) return done({ status: "denied", reason: "elevation_expired" });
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
  // Closable: something was affected, each generation has a replacement that
  // differs from the original, and both people are on record.
  const replaced = (a) => !!a.replacement && a.replacement !== a.original;
  return {
    id: incident.id, kind: incident.kind, network: incident.network, opened_at: incident.opened_at, closed_at: incident.closed_at || null,
    affected_reports: incident.affected.map((a) => ({ generation: a.generation, original_sha256: a.original, replacement_sha256: a.replacement || null, status: replaced(a) ? "replaced" : "pending" })),
    audit_refs: { operator: incident.operator_ref, reviewer: incident.reviewer_ref },
    closable: incident.affected.length > 0 && incident.affected.every(replaced) && !!incident.operator_ref && !!incident.reviewer_ref && incident.operator_ref !== incident.reviewer_ref,
  };
}
