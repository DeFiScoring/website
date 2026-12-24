/* DeFiScoring – Admin: read-only incident and rollback history (#244 section 3)
 *
 *   GET /api/admin/incidents     audit.read     one timeline over stored rows, grouped into incidents
 *
 * Read-only by owner decision (#244). SELECTs only; any other method is
 * refused with 405 before anything is read.
 *
 * Everything here is reconstructed from stored rows alone; nothing is kept
 * in memory between requests and nothing is written:
 *   admin_audit_log        every audited admin action (actor id and role, reason, time)
 *   endpoint_transitions   node workflow: quarantine, guard quarantine, roll back, ...
 *   model_transitions      model lifecycle edges
 *   model_promotions       promotions with their changelog
 *   model_rollbacks        withdrawn and restored versions
 *   model_guardrail_events canary halts
 *   rank_snapshots         restated snapshots (a snapshot restore)
 * Release records (#107) have no store yet. The response names them in
 * sources.missing and every incident says it could not be joined to one.
 *
 * Grouping uses lib/incidents.js groupIncidents() over a scope key per event
 * (chain for node events, family/class for models, cohort for snapshots,
 * target for other audit rows). The window is a display grouping only, not a
 * policy value. An incident is a group that holds at least one trigger event;
 * it is closed when a restoring event follows the trigger, and open otherwise.
 * A row that refers to a row which is not there marks the incident
 * incomplete and names the missing row; it is never hidden.
 *
 * Contract: docs/data-contracts/admin-incidents-view.md. Route requested through #200.
 */

import { groupIncidents } from "../../lib/incidents.js";
import { readOnlyGate } from "./universe-read.js";

export const ADMIN_INCIDENTS_CONTRACT = "1.0.0";
export const READ_ACTION = "audit.read";
export const GROUP_WINDOW_MS = 24 * 60 * 60 * 1000;
// An audit row and the transition it records are written in one batch; this is slack for clocks, not a policy.
const AUDIT_MATCH_MS = 60 * 1000;
// The audit log only grows; the other tables hold a row per operator decision. Older rows stay in /api/admin/audit.
export const AUDIT_ROWS_MAX = 2000;

const TRIGGERS = new Set(["endpoint.quarantine", "endpoint.guard_quarantine", "endpoint.verification_failed", "endpoint.roll_back",
  "model.rolled_back", "model.guardrail_halt", "snapshot.restated"]);
const RESTORES = new Set(["endpoint.roll_back", "model.rollback", "snapshot.restated"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
const all = async (db, sql) => (await db.prepare(sql).all()).results || [];
const ms = (t) => (typeof t === "number" ? t : Date.parse(t));
const parse = (s) => { if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };

export async function incidentsReadModel(db, { window_ms = GROUP_WINDOW_MS, audit_max = AUDIT_ROWS_MAX } = {}) {
  const endpoints = new Map((await all(db, "SELECT id, chain_id, provider_id FROM provider_endpoints")).map((r) => [r.id, r]));
  const versions = new Map((await all(db, "SELECT version_id, family_id, class_label FROM model_versions")).map((r) => [r.version_id, r]));
  const audit = await all(db, "SELECT id, actor_id, actor_role, action, target_type, target_id, before_json, after_json, reason, outcome, created_at FROM admin_audit_log ORDER BY created_at DESC, id DESC LIMIT " + (audit_max + 1));
  const truncated = audit.length > audit_max;
  if (truncated) audit.length = audit_max;
  audit.reverse();
  // A step older than the rows read cannot be said to lack its audit row.
  const auditFrom = truncated ? audit[0].created_at + AUDIT_MATCH_MS : -Infinity;
  const eps = await all(db, "SELECT id, endpoint_id, from_state, to_state, from_bps, to_bps, actor_id, kind, reason, evidence_ref, created_at FROM endpoint_transitions ORDER BY created_at, id");
  const mts = await all(db, "SELECT transition_id, version_id, from_state, to_state, actor_role, reason, at FROM model_transitions ORDER BY transition_id");
  const promos = await all(db, "SELECT promotion_id, version_id, previous_version_id, changelog_json, actor_role, at FROM model_promotions ORDER BY promotion_id");
  const rbs = await all(db, "SELECT rollback_id, withdrawn_version_id, restored_version_id, actor_role, reason, at FROM model_rollbacks ORDER BY rollback_id");
  const halts = await all(db, "SELECT event_id, version_id, stage, metric, observed, limit_value, at FROM model_guardrail_events ORDER BY event_id");
  const restated = await all(db, "SELECT snapshot_id, cohort_id, supersedes, restatement_note, created_at, published_at FROM rank_snapshots WHERE supersedes IS NOT NULL ORDER BY created_at, snapshot_id");

  const chainScope = (endpointId) => { const e = endpoints.get(endpointId); return e ? `chain:${e.chain_id}` : `endpoint:${endpointId}`; };
  const modelScope = (vid) => { const v = versions.get(vid); return v ? `model:${v.family_id}/${v.class_label}` : `model:${vid}`; };
  const events = [];
  const add = (e) => events.push({ ...e, at_iso: new Date(e.at).toISOString() });

  for (const a of audit) {
    const scope = a.action === "node.transition" && a.target_id ? chainScope(a.target_id) : `audit:${a.target_type || "none"}:${a.target_id || "none"}`;
    const after = parse(a.after_json);
    add({ id: `audit:${a.id}`, source: "admin_audit_log", type: `audit.${a.action}`, scope, at: a.created_at,
      actor_id: a.actor_id, actor_role: a.actor_role ?? null, reason: a.reason ?? null, target: a.target_id ?? null,
      detail: { outcome: a.outcome ?? null, kind: after && after.kind ? after.kind : null } });
  }
  for (const t of eps) {
    add({ id: `endpoint_transition:${t.id}`, source: "endpoint_transitions", type: `endpoint.${t.kind}`, scope: chainScope(t.endpoint_id), at: t.created_at,
      actor_id: t.actor_id, actor_role: null, reason: t.reason, target: t.endpoint_id,
      detail: { from: t.from_state, to: t.to_state, from_bps: t.from_bps, to_bps: t.to_bps, evidence_ref: t.evidence_ref } });
  }
  for (const t of mts) {
    if (!["rolled_back", "active", "retired"].includes(t.to_state)) continue;
    add({ id: `model_transition:${t.transition_id}`, source: "model_transitions", type: `model.${t.to_state}`, scope: modelScope(t.version_id), at: ms(t.at),
      actor_id: null, actor_role: t.actor_role, reason: t.reason, target: t.version_id, detail: { from: t.from_state, to: t.to_state } });
  }
  for (const p of promos) {
    const c = parse(p.changelog_json) || {};
    add({ id: `model_promotion:${p.promotion_id}`, source: "model_promotions", type: "model.promotion", scope: modelScope(p.version_id), at: ms(p.at),
      actor_id: null, actor_role: p.actor_role, reason: c.why ?? null, target: p.version_id, detail: { previous_version_id: p.previous_version_id, what: c.what ?? null } });
  }
  for (const r of rbs) {
    add({ id: `model_rollback:${r.rollback_id}`, source: "model_rollbacks", type: "model.rollback", scope: modelScope(r.withdrawn_version_id), at: ms(r.at),
      actor_id: null, actor_role: r.actor_role, reason: r.reason, target: r.withdrawn_version_id, detail: { restored_version_id: r.restored_version_id } });
  }
  for (const g of halts) {
    add({ id: `model_guardrail:${g.event_id}`, source: "model_guardrail_events", type: "model.guardrail_halt", scope: modelScope(g.version_id), at: ms(g.at),
      actor_id: null, actor_role: null, reason: null, target: g.version_id, detail: { metric: g.metric, observed: g.observed, limit: g.limit_value, stage: g.stage } });
  }
  for (const s of restated) {
    add({ id: `snapshot:${s.snapshot_id}`, source: "rank_snapshots", type: "snapshot.restated", scope: `cohort:${s.cohort_id}`, at: ms(s.published_at || s.created_at),
      actor_id: null, actor_role: null, reason: s.restatement_note, target: s.snapshot_id, detail: { supersedes: s.supersedes } });
  }
  events.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byId = new Map(events.map((e) => [e.id, e]));

  // ---- references that do not resolve ------------------------------------------
  const gaps = new Map(); // event id -> [missing]
  const gap = (id, what) => { if (!gaps.has(id)) gaps.set(id, []); gaps.get(id).push(what); };
  const nodeAudits = audit.filter((a) => a.action === "node.transition");
  for (const t of eps) {
    if (t.created_at < auditFrom) continue;
    if (String(t.actor_id).startsWith("system:")) continue; // automatic guard transitions are recorded in endpoint_transitions only
    const kind = t.kind;
    const hit = nodeAudits.some((a) => a.target_id === t.endpoint_id && Math.abs(a.created_at - t.created_at) <= AUDIT_MATCH_MS
      && (parse(a.after_json)?.kind ?? kind) === kind);
    if (!hit) gap(`endpoint_transition:${t.id}`, `audit row for endpoint transition ${t.id}`);
  }
  for (const a of nodeAudits) {
    if (!endpoints.has(a.target_id)) { gap(`audit:${a.id}`, `endpoint ${a.target_id}`); continue; }
    const hit = eps.some((t) => t.endpoint_id === a.target_id && Math.abs(a.created_at - t.created_at) <= AUDIT_MATCH_MS);
    if (!hit) gap(`audit:${a.id}`, `endpoint transition for audit row ${a.id}`);
  }
  for (const t of mts) {
    if (t.to_state !== "rolled_back" || /^halted by guardrail/.test(t.reason || "")) continue;
    if (!rbs.some((r) => r.withdrawn_version_id === t.version_id)) gap(`model_transition:${t.transition_id}`, `rollback record for ${t.version_id}`);
  }
  for (const r of rbs) {
    if (!versions.has(r.restored_version_id)) gap(`model_rollback:${r.rollback_id}`, `model version ${r.restored_version_id}`);
  }

  // ---- incidents ---------------------------------------------------------------
  const groups = groupIncidents(events.map((e) => ({ id: e.id, type: e.type, subject: e.scope, at: e.at })), { window_ms });
  const incidents = [];
  for (const g of groups) {
    const evs = g.event_ids.map((id) => byId.get(id));
    const firstTrigger = evs.findIndex((e) => TRIGGERS.has(e.type));
    if (firstTrigger < 0) continue;
    // Rows written in one batch share a time; a restore at the trigger's own time counts.
    const restore = evs.find((e) => RESTORES.has(e.type) && e.at >= evs[firstTrigger].at) || null;
    const missing = evs.flatMap((e) => gaps.get(e.id) || []);
    incidents.push({
      id: g.id,
      scope: g.subject,
      opened_at: evs[firstTrigger].at_iso,
      closed_at: restore ? restore.at_iso : null,
      status: restore ? "closed" : "open",
      trigger: evs[firstTrigger].type,
      rollback_target: restore ? rollbackTarget(restore) : null,
      note_ref: null,
      record: missing.length ? "incomplete" : "complete",
      missing,
      release_record: null,
      event_ids: g.event_ids.slice(),
    });
  }
  incidents.sort((a, b) => (a.opened_at < b.opened_at ? -1 : a.opened_at > b.opened_at ? 1 : 0));
  const inIncident = new Set(incidents.flatMap((i) => i.event_ids));
  return {
    status: events.length ? "populated" : "empty",
    sources: { read: ["admin_audit_log", "endpoint_transitions", "model_transitions", "model_promotions", "model_rollbacks", "model_guardrail_events", "rank_snapshots"], missing: ["release_records (#107)"], audit_rows_from: truncated ? new Date(audit[0].created_at).toISOString() : null },
    group_window_ms: window_ms,
    incidents,
    timeline: events.map(({ at, ...e }) => ({ ...e, incident_id: inIncident.has(e.id) ? incidents.find((i) => i.event_ids.includes(e.id)).id : null, missing: gaps.get(e.id) || [] })),
  };
}

function rollbackTarget(e) {
  if (e.type === "model.rollback") return { kind: "model_version", id: e.detail.restored_version_id };
  if (e.type === "snapshot.restated") return { kind: "snapshot", id: e.target, supersedes: e.detail.supersedes };
  if (e.type === "endpoint.roll_back") return { kind: "endpoint_allocation", id: e.target, to_bps: e.detail.to_bps };
  return null;
}

export async function handleAdminIncidentsRead(request, env) {
  const gate = await readOnlyGate(request, env, READ_ACTION);
  if (gate) return gate;
  try {
    return json({ success: true, contract_version: ADMIN_INCIDENTS_CONTRACT, read_only: true, ...(await incidentsReadModel(env.HEALTH_DB)) });
  } catch {
    return json({ success: false, error: "unavailable" }, 503);
  }
}
