/* DeFiScoring – Admin: read-only model validation and promotion view (#244 section 2)
 *
 * Pure renderers over the GET /api/admin/models body
 * (worker/handlers/admin/models-read.js, contract 1.0.0). No control, form
 * or handler is rendered: the console is read-only by owner decision (#244).
 * Promotion and rollback stay library operations (worker/lib/model-change.js).
 *
 * Rules (asserted in test/admin-models-view.mjs):
 *   - Gate results come from the stored gate check; a failing gate names each
 *     missing or failing artifact. A legacy version reads "Outside the gate".
 *   - A validation report reference that is pending or absent reads
 *     "Not recorded", never a pass.
 *   - "Promotion would be refused" lists the refusals promote() would raise,
 *     by code, for a version in canary.
 *   - The proposer and the reviewer are shown as roles. A review by the
 *     proposer's own role is flagged.
 *   - The timeline shows promotions and rollbacks with actor role, reason and
 *     time, in stored order.
 *   - A failed read keeps no server text.
 */

import { escapeHtml, redact, recorded, when, pill, table, renderReadGate, NOT_RECORDED, UNKNOWN } from "./admin-universe-view.js";

const e = escapeHtml;

export const STATE_LABEL = Object.freeze({
  draft: "Draft", in_review: "In review", rejected: "Rejected", shadow: "Shadow", canary: "Canary",
  halted_by_guardrail: "Halted by guardrail", promoted: "Promoted", active: "Active", rolled_back: "Rolled back", retired: "Retired",
});
export const BLOCKER_LABEL = Object.freeze({
  evidence_not_fully_read: "The evidence is longer than this view reads",
  halted_by_guardrail: "A guardrail halted the canary",
  gate_not_passed: "Gate results are missing or failing",
  review_required: "No approved review against the active version",
  review_base_changed: "The approved review was against a different active version",
  card_changed_after_review: "The model card changed after the review",
});

function gateCell(v) {
  const g = v.gate || {};
  if (!g.applies) return pill("off", "Outside the gate (legacy registration)");
  if (g.passing) return pill("ok", "All gate artifacts present and signed off");
  return `${pill("bad", "Gate not passed")}<ul>${(g.missing || []).map((m) => `<li>${e(m)}</li>`).join("")}</ul>`;
}
function validationCell(v) {
  const x = v.validation || {};
  const report = x.report_ref ? `Report ${e(x.report_ref)}` : `Validation report: ${NOT_RECORDED}`;
  return `${report}<br><small>Shadow runs: ${e(String(x.shadow_runs ?? UNKNOWN))}${x.completed_at ? `, last ${e(when(x.completed_at))}` : ""}</small>`;
}
function reviewCell(v) {
  const r = v.review;
  const who = `Proposed by ${e(recorded(v.proposer_role))}`;
  if (!r) return `${who}<br>Review: ${NOT_RECORDED}`;
  const self = v.two_person === false ? ` ${pill("bad", "Reviewed by the proposer's role")}` : "";
  return `${who}<br>${e(r.decision === "approved" ? "Approved" : r.decision === "rejected" ? "Rejected" : UNKNOWN)} by ${e(recorded(r.reviewer_role))} at ${e(when(r.at))}${self}`;
}
function promotionCell(v) {
  if (v.promotion_blockers == null) return v.promotion ? `Promoted ${e(when(v.promotion.at))} by ${e(recorded(v.promotion.actor_role))}` : "Not the next step";
  if (!v.promotion_blockers.length) return "Nothing on record would refuse promotion";
  return `Promotion would be refused:<ul>${v.promotion_blockers.map((b) => `<li data-blocker="${e(b.code)}">${e(BLOCKER_LABEL[b.code] || "Other")}</li>`).join("")}</ul>`;
}

export function renderVersions(versions) {
  if (!versions.length) return `<p data-state="empty">No model versions are registered.</p>`;
  return table("ds-models__versions", "Model versions", [
    { key: "version", label: "Version", rowHeader: true, cell: (v) => e(v.version_id) },
    { key: "class", label: "Class", cell: (v) => e(recorded(v.class_label)) },
    { key: "state", label: "State", cell: (v) => e(STATE_LABEL[v.candidate_state] || UNKNOWN) },
    { key: "gate", label: "Gate results", attrs: { "data-col": "gate" }, cell: gateCell },
    { key: "validation", label: "Validation", attrs: { "data-col": "validation" }, cell: validationCell },
    { key: "review", label: "Proposal and review", attrs: { "data-col": "review" }, cell: reviewCell },
    { key: "canary", label: "Canary", attrs: { "data-col": "canary" }, cell: (v) => `${v.canary?.plan_recorded ? "Plan recorded" : `Plan: ${NOT_RECORDED}`}${v.canary?.guardrail_halts ? `<br>${e(String(v.canary.guardrail_halts))} guardrail halt(s)` : ""}` },
    { key: "promotion", label: "Promotion", attrs: { "data-col": "promotion" }, cell: promotionCell },
  ], versions, (v) => ({ "data-version": v.version_id, "data-state": STATE_LABEL[v.candidate_state] ? v.candidate_state : "unknown" }));
}

const KIND_LABEL = { review: "Review", transition: "Transition", promotion: "Promotion", rollback: "Rollback", guardrail_halt: "Guardrail halt" };

export function renderModelTimeline(events) {
  if (!events.length) return `<p data-state="empty">No model history is recorded.</p>`;
  const what = (t) => {
    if (t.kind === "transition") return `${STATE_LABEL[t.from] || t.from} → ${STATE_LABEL[t.to] || t.to}`;
    if (t.kind === "promotion") return `Promoted${t.previous_version_id ? `, replacing ${t.previous_version_id}` : ""}${t.what ? `: ${t.what}` : ""}`;
    if (t.kind === "rollback") return `Withdrawn; restored ${recorded(t.restored_version_id)}`;
    if (t.kind === "review") return `${t.decision === "approved" ? "Approved" : "Rejected"} against ${recorded(t.previous_version_id)}`;
    if (t.kind === "guardrail_halt") return `${recorded(t.metric)} ${t.observed} over limit ${t.limit}`;
    return "";
  };
  return table("ds-models__timeline", "Promotion and rollback history", [
    { key: "time", label: "Time", cell: (t) => e(when(t.at)) },
    { key: "event", label: "Event", cell: (t) => e(KIND_LABEL[t.kind] || UNKNOWN) },
    { key: "version", label: "Version", rowHeader: true, cell: (t) => e(t.version_id) },
    { key: "what", label: "What", cell: (t) => e(what(t)) },
    { key: "actor_role", label: "Actor role", cell: (t) => e(recorded(t.actor_role)) },
    { key: "reason", label: "Reason", cell: (t) => e(recorded(t.reason)) },
  ], events, (t) => ({ "data-kind": KIND_LABEL[t.kind] ? t.kind : "unknown" }));
}

export function renderModels(body, { httpStatus = 200 } = {}) {
  if (httpStatus >= 400 || !body || body.success !== true) return renderReadGate(httpStatus >= 400 ? httpStatus : 503, { what: "The model view" });
  const p = redact(body);
  return `<div class="ds-admin-read ds-models" data-screen="models"><p class="ds-admin-read__note" role="note">Read-only. Proposing, approving, promoting and rolling back are not done from this console.</p>`
    + (p.truncated?.length ? `<p class="ds-admin-read__note" role="note" data-truncated>Only the newest records are shown. Older ones exist in: ${e(p.truncated.join(", "))}.</p>` : "")
    + `<section data-section="versions"><h2>Model versions</h2>${renderVersions(p.versions || [])}</section>`
    + `<section data-section="timeline"><h2>Promotion and rollback history</h2>${renderModelTimeline(p.timeline || [])}</section></div>`;
}
