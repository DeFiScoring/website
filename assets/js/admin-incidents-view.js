/* DeFiScoring – Admin: read-only incident and rollback history view (#244 section 3)
 *
 * Pure renderers over the GET /api/admin/incidents body
 * (worker/handlers/admin/incidents-read.js, contract 1.0.0). No control is
 * rendered: the console is read-only by owner decision (#244).
 *
 * Rules (asserted in test/admin-incidents-view.mjs):
 *   - Events are listed in the order the body gives, which is stored order.
 *   - An incident whose rows refer to a missing row reads "Record incomplete"
 *     and names what is missing. It is never hidden.
 *   - An open incident has no closed time; it reads "Open", never a time.
 *   - A post-incident note or release record that is not stored reads
 *     "Not recorded".
 *   - Actor ids and roles are shown as recorded; a missing one reads
 *     "Not recorded".
 *   - A failed read keeps no server text.
 */

import { escapeHtml, redact, recorded, when, pill, table, renderReadGate, NOT_RECORDED } from "./admin-universe-view.js";

const e = escapeHtml;

const TYPE_LABEL = {
  "endpoint.quarantine": "Node quarantined", "endpoint.guard_quarantine": "Node quarantined by guard", "endpoint.roll_back": "Node allocation rolled back",
  "endpoint.verification_failed": "Node verification failed", "endpoint.retire": "Node retired", "endpoint.register": "Node registered",
  "endpoint.start_verification": "Node verification started", "endpoint.verification_passed": "Node verification passed",
  "endpoint.approve_canary": "Node canary approved", "endpoint.increase": "Node allocation increased",
  "model.promotion": "Model promoted", "model.rollback": "Model rolled back", "model.rolled_back": "Model version withdrawn",
  "model.active": "Model version active", "model.retired": "Model version retired", "model.guardrail_halt": "Model canary halted by guardrail",
  "snapshot.restated": "Snapshot restated",
};
export function typeLabel(t) {
  if (TYPE_LABEL[t]) return TYPE_LABEL[t];
  if (typeof t === "string" && t.startsWith("audit.")) return `Audit: ${t.slice(6)}`;
  return "Other event";
}

function target(t) {
  if (!t) return NOT_RECORDED;
  if (t.kind === "model_version") return `Model version ${t.id}`;
  if (t.kind === "snapshot") return `Snapshot ${t.id} (replaces ${t.supersedes})`;
  if (t.kind === "endpoint_allocation") return `Endpoint ${t.id} to ${t.to_bps} bps`;
  return NOT_RECORDED;
}

export function renderIncidentList(incidents) {
  if (!incidents.length) return `<p data-state="no_incidents">No incident is recorded.</p>`;
  return table("ds-incidents__list", "Incidents", [
    { key: "scope", label: "Scope", rowHeader: true, cell: (i) => e(i.scope) },
    { key: "opened_by", label: "Opened by", cell: (i) => e(typeLabel(i.trigger)) },
    { key: "opened", label: "Opened", cell: (i) => e(when(i.opened_at)) },
    { key: "closed", label: "Closed", cell: (i) => i.status === "closed" ? e(when(i.closed_at)) : pill("warn", "Open") },
    { key: "rollback_target", label: "Rollback target", cell: (i) => e(target(i.rollback_target)) },
    { key: "note", label: "Post-incident note", attrs: { "data-col": "note" }, cell: (i) => e(recorded(i.note_ref)) },
    { key: "release_record", label: "Release record", attrs: { "data-col": "release_record" }, cell: (i) => e(recorded(i.release_record)) },
    { key: "record", label: "Record", cell: (i) => i.record === "complete" ? "Complete" : `${pill("bad", "Record incomplete")}<ul>${(i.missing || []).map((m) => `<li>Missing: ${e(m)}</li>`).join("")}</ul>` },
  ], incidents, (i) => ({ "data-incident": i.id, "data-status": i.status === "closed" ? "closed" : "open", "data-record": i.record === "complete" ? "complete" : "incomplete" }));
}

export function renderTimeline(events) {
  if (!events.length) return `<p data-state="empty">No history is recorded.</p>`;
  const seq = new Map(events.map((t, n) => [t, n]));
  return table("ds-incidents__timeline", "History", [
    { key: "time", label: "Time", cell: (t) => e(when(t.at_iso)) },
    { key: "event", label: "Event", rowHeader: true, cell: (t) => e(typeLabel(t.type)) },
    { key: "scope", label: "Scope", cell: (t) => e(t.scope) },
    { key: "target", label: "Target", cell: (t) => e(recorded(t.target)) },
    { key: "actor", label: "Actor", cell: (t) => `${e(recorded(t.actor_id))}${t.actor_role ? `<br><small>${e(t.actor_role)}</small>` : ""}` },
    { key: "reason", label: "Reason", cell: (t) => e(recorded(t.reason)) },
    { key: "source", label: "Stored in", cell: (t) => `${e(t.source)}${t.missing?.length ? `<br>${pill("bad", "Missing: " + t.missing.join("; "))}` : ""}` },
  ], events, (t) => ({ "data-event": t.id, "data-seq": seq.get(t), ...(t.missing?.length ? { "data-record": "incomplete" } : {}) }));
}

export function renderIncidents(body, { httpStatus = 200 } = {}) {
  if (httpStatus >= 400 || !body || body.success !== true) return renderReadGate(httpStatus >= 400 ? httpStatus : 503, { what: "The incident history" });
  const p = redact(body);
  const missing = (p.sources?.missing || []).length ? `<p data-sources="missing">Not joined, because there is no store yet: ${e(p.sources.missing.join(", "))}.</p>` : "";
  const cut = p.sources?.audit_rows_from ? `<p data-sources="truncated">Audit entries before ${e(when(p.sources.audit_rows_from))} are not included. They are in the Audit Log.</p>` : "";
  return `<div class="ds-admin-read ds-incidents" data-screen="incidents"><p class="ds-admin-read__note" role="note">Read-only. Rebuilt from stored rows only.</p>${missing}${cut}`
    + `<section data-section="incidents"><h2>Incidents</h2>${renderIncidentList(p.incidents || [])}</section>`
    + `<section data-section="timeline"><h2>History</h2>${renderTimeline(p.timeline || [])}</section></div>`;
}
