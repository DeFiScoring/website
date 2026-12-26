/**
 * worker/lib/reviewer-api.js — HTTP-shaped handlers for reviewer records over
 * a ReviewerStore (worker/lib/reviewer-store.js). Each handler returns
 * { status, body }, so a route can return it as JSON unchanged. No route is
 * wired here: routes in worker/index.js go through session 03 (#200).
 *
 * Contract: docs/data-contracts/reviewer-api.md.
 *
 *   readReport          permitted read of a stored report (#234)
 *   verifyReportPublic  hash check, no content (#234)
 *   regenerateReport    regenerate-and-compare from stored identifiers (#234)
 *   incidentAction      scoped acknowledge / disposition / reopen / assign (#232)
 *   readIncident        one incident for the detail page (#232)
 *   assignIncident      set or clear the assignee under an assign policy (#232/#225)
 *   attachReport        attach a stored, hash-verified report to an incident (#232/#234)
 *   incidentReports     the incident's attached reports, each re-verified (#232/#234)
 *   replayAttribution   re-run attribution from stored snapshots (#232)
 *   itemAction          review-queue claim / release / resolve / dismiss (#235)
 *   recordHistory       append-only history and chain status (#232–#235)
 *   listIncidentQueue   filtered, sorted, paged incident queue (#232)
 *   bulkAcknowledge     acknowledge several incidents, one result each (#232)
 *   listReviewItems     filtered, sorted, paged review queue (#235)
 *   submitItem          the one producer contract into the store (#235)
 *
 * Common rules:
 *   - A session is checked first; an invalid one is 401 and returns nothing.
 *   - A record the caller may not read is 404, the same answer as a missing
 *     one, so existence is not disclosed.
 *   - Every state change and every refused change is appended to the history
 *     before the handler answers. If the append fails, the change is refused.
 *   - State is committed with compare-and-set. If another writer won between
 *     load and commit, a `not_applied` entry references the orphaned audit
 *     entry, and the answer is 409 stale_version.
 */

import { verifyStored, verifyRegeneration, reportStatus, publicVerify, canonicalJson, missingStoredInputs } from "./report-record.js";
import { applyAction, attribute } from "./incidents.js";
import { transition, createItem } from "./review-queue.js";
import { parseIncidentQuery, listIncidents, parseItemQuery, listItems, mayListItems } from "./reviewer-list.js";

export const REVIEWER_API_VERSION = "1.0.0";

const res = (status, body) => ({ status, body });
const err = (status, error, extra = {}) => res(status, { error, ...extra });

function sessionError(s, now) {
  if (!s || !s.user_id) return err(401, "not_authenticated");
  if (s.revoked || !(s.expires_at > now)) return err(401, "session_invalid");
  return null;
}
const isReviewer = (s) => s.role === "reviewer";
/** scope: { all: true } | { subjects: [id…] }. No scope means nothing. */
export function inScope(session, subjectId) {
  const sc = session?.scope;
  return !!sc && (sc.all === true || (Array.isArray(sc.subjects) && sc.subjects.includes(subjectId)));
}

/* ---------- #234 reports ---------- */

/**
 * Owner (requested_by) or an in-scope reviewer may read. Others get 404.
 * The stored copy is re-hashed on every read; a mismatch is 500 with no
 * content, and is recorded.
 */
export async function readReport(store, { report_id, session, now, retained, changes }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const record = await store.getReport(report_id);
  if (record?.deleted_at) {
    // Deleted (#234): the owner is told so; anyone else gets the usual 404.
    return record.requested_by === session.user_id
      ? err(410, "deleted", { report_id, deleted_at: record.deleted_at }) : err(404, "not_found");
  }
  const allowed = record && (record.requested_by === session.user_id ||
    (isReviewer(session) && inScope(session, record.subject.id)));
  if (!allowed) return err(404, "not_found");
  const v = verifyStored(record);
  if (!v.matches) {
    store.append({ report_id, action: "integrity_failure", actor: session.user_id, at: now,
      stored_hash: v.stored_hash, computed_hash: v.computed_hash });
    return err(500, "integrity_check_failed", { report_id });
  }
  store.append({ report_id, action: "read", actor: session.user_id, role: session.role ?? null, at: now });
  return res(200, {
    report: record,
    verification: { content_hash: record.content_hash, matches: true },
    status: reportStatus(record, { retained, changes }),
  });
}

/** Public: { id, hash } → known or not. No content, same shape for unknown id and wrong hash. */
export function verifyReportPublic(store, { id, hash }) {
  const r = publicVerify((x) => store.lookupReportHash(x), id, hash);
  return r.ok ? res(200, { known: r.known, created_at: r.created_at }) : err(r.http, r.error);
}

/**
 * Reviewer only. regenerate(inputs) → snapshot rebuilt from the stored
 * identifiers (injected; the tests use a fixture renderer).
 */
export async function regenerateReport(store, { report_id, session, now, regenerate, retained }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const record = await store.getReport(report_id);
  if (!record || record.deleted_at || !isReviewer(session) || !inScope(session, record.subject.id)) return err(404, "not_found");
  // Incomplete stored inputs are refused by name (#234): a partial set would
  // either crash the renderer or rebuild a different report under this id.
  const missing = missingStoredInputs(record);
  if (missing.length) {
    store.append({ report_id, action: "regenerate", actor: session.user_id, at: now, refused: "inputs_incomplete", missing });
    return err(409, "inputs_incomplete", { missing });
  }
  const st = reportStatus(record, { retained });
  if (!st.can_regenerate) return err(409, "inputs_not_retained", { reason: st.regenerate_disabled_reason });
  let regenerated;
  try {
    regenerated = await regenerate(structuredClone(record.inputs), record.type);
  } catch (e) {
    store.append({ report_id, action: "regenerate", actor: session.user_id, at: now, refused: "regeneration_failed" });
    return err(422, "regeneration_failed", { detail: String(e?.message || e).slice(0, 200) });
  }
  if (!regenerated || typeof regenerated !== "object") {
    store.append({ report_id, action: "regenerate", actor: session.user_id, at: now, refused: "regeneration_failed" });
    return err(422, "regeneration_failed", { detail: "renderer returned no snapshot" });
  }
  const v = verifyRegeneration(record, regenerated);
  store.append({ report_id, action: "regenerate", actor: session.user_id, at: now,
    matches: v.matches, regenerated_hash: v.regenerated_hash, differences: v.differences.length });
  return res(200, v);
}

/* ---------- #232 incidents ---------- */

export async function incidentAction(store, { incident_id, action, session, if_match, now, assign_policy, isAssignable, assignee_lapsed }) {
  const incident = await store.getIncident(incident_id);
  const refuse = (r) => {
    try { store.append({ incident_id, action: action?.type ?? null, actor: session?.user_id ?? null, at: now, refused: r.body.error }); }
    catch { /* a refusal stays a refusal */ }
    return r;
  };
  const bad = sessionError(session, now);
  if (bad) return refuse(bad);
  if (!incident || !isReviewer(session)) return refuse(err(404, "not_found"));
  if (!inScope(session, incident.subject)) return refuse(err(403, "out_of_scope", { subject: incident.subject }));

  const out = applyAction(incident, action, { session, now, if_match, assign_policy, isAssignable, assignee_lapsed, writeAudit: (e) => store.append(e) });
  if (!out.ok) {
    const { ok, http, error, ...extra } = out;
    return http === 500 ? err(500, error) : refuse(err(http, error, extra));
  }
  if (!(await store.casIncident(incident_id, incident.version, out.incident))) {
    const cur = await store.getIncident(incident_id);
    store.append({ incident_id, action: "not_applied", actor: session.user_id, at: now,
      reason: "concurrent_update", superseded_entry: { action: out.audit.action, after_version: out.audit.after.version } });
    return err(409, "stale_version", { current_version: cur.version, status: cur.status });
  }
  return res(200, { incident: out.incident, audit: out.audit });
}

/**
 * GET /api/v1/review/incidents/{id} → { incident }
 * In-scope reviewer only; anyone else gets 404, the same as a missing id.
 * The stored incident as is (status, version, assignee, attribution,
 * snapshots, history, dispositions, attached reports); the page sends the
 * version back as If-Match.
 */
export async function readIncident(store, { incident_id, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const incident = await store.getIncident(incident_id);
  if (!incident || !isReviewer(session) || !inScope(session, incident.subject)) return err(404, "not_found");
  return res(200, { incident: { ...incident, assignee: incident.assignee ?? null, reports: incident.reports ?? [] } });
}

/**
 * POST /api/v1/review/incidents/{id}/assign  { assignee: user_id | null, reason? }  If-Match: version
 *
 * Reviewer only, in scope, compare-and-set on the version, audited before the
 * answer like every other incident action. `assign_policy` is the open owner
 * decision (incidents.js ASSIGN_POLICIES); it defaults to `self_only`.
 * Under `any_reviewer`, `isAssignable(user_id, incident)` must confirm that the
 * named user is a reviewer whose scope covers the subject; without it, naming
 * anyone else is refused.
 */
export async function assignIncident(store, { incident_id, assignee, reason, session, if_match, now, assign_policy, isAssignable }) {
  return incidentAction(store, {
    incident_id, session, if_match, now, assign_policy, isAssignable,
    action: { type: "assign", assignee, reason },
  });
}

/**
 * POST /api/v1/review/incidents/{id}/reports  { report_id }  If-Match: version
 *
 * Attaches a stored report to an incident. The link runs both ways:
 *   - incident → report: `incident.reports[] { report_id, content_hash, attached_at, attached_by }`;
 *   - report → incident: the report's own hashed `inputs.incident_id` (an
 *     `incident` report built for this incident), plus an `attach_to_incident`
 *     entry in the report's history.
 * The caller must be an in-scope reviewer for the incident and allowed to read
 * the report (its owner, or a reviewer in scope for its subject). The stored
 * report is re-hashed first; a report that fails its hash is never attached.
 * A deleted report, or one the caller may not read, is `404 report_not_found`.
 */
export async function attachReport(store, { incident_id, report_id, session, if_match, now }) {
  const incident = await store.getIncident(incident_id);
  const refuse = (r) => {
    try { store.append({ incident_id, action: "attach_report", actor: session?.user_id ?? null, at: now, report_id: report_id ?? null, refused: r.body.error }); }
    catch { /* a refusal stays a refusal */ }
    return r;
  };
  const bad = sessionError(session, now);
  if (bad) return refuse(bad);
  if (!incident || !isReviewer(session)) return refuse(err(404, "not_found"));
  if (!inScope(session, incident.subject)) return refuse(err(403, "out_of_scope", { subject: incident.subject }));
  const record = typeof report_id === "string" ? await store.getReport(report_id) : null;
  const readable = record && !record.deleted_at &&
    (record.requested_by === session.user_id || inScope(session, record.subject?.id));
  if (!readable) return refuse(err(404, "report_not_found"));
  const v = verifyStored(record);
  if (!v.matches) {
    try { store.append({ report_id, action: "integrity_failure", actor: session.user_id, at: now,
      stored_hash: v.stored_hash, computed_hash: v.computed_hash }); } catch { /* still refused */ }
    return refuse(err(500, "integrity_check_failed", { report_id }));
  }
  // The report side of the link is written first; if the incident change is
  // then refused, a `not_applied` entry follows it.
  try {
    store.append({ ref: `report:${report_id}`, report_id, action: "attach_to_incident", incident_id, actor: session.user_id, at: now, content_hash: record.content_hash });
  } catch { return err(500, "audit_write_failed"); }
  const r = await incidentAction(store, {
    incident_id, session, if_match, now,
    action: { type: "attach_report", report: { id: record.id, content_hash: record.content_hash, incident_id: record.inputs?.incident_id ?? null } },
  });
  if (r.status !== 200) {
    try { store.append({ ref: `report:${report_id}`, report_id, action: "not_applied", actor: session.user_id, at: now, reason: r.body.error,
      superseded_entry: { action: "attach_to_incident", incident_id } }); } catch { /* the attach was refused anyway */ }
  }
  return r;
}

/**
 * GET /api/v1/review/incidents/{id}/reports
 * In-scope reviewer only. Each attachment is checked again on every read:
 *   verified       the stored report still hashes to the attached hash and names this incident
 *   hash_mismatch  the stored report no longer matches (its own hash or the attached one)
 *   deleted        the owner deleted it (#234 tombstone); the id is kept, nothing else
 *   missing        no record with this id
 */
export async function incidentReports(store, { incident_id, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const incident = await store.getIncident(incident_id);
  if (!incident || !isReviewer(session) || !inScope(session, incident.subject)) return err(404, "not_found");
  const reports = [];
  for (const link of incident.reports || []) {
    const rec = await store.getReport(link.report_id);
    let status;
    if (!rec) status = "missing";
    else if (rec.deleted_at) status = "deleted";
    else if (rec.expires_at && Date.parse(rec.expires_at) <= now) status = "expired"; // before the daily purge has run
    else if (!verifyStored(rec).matches || rec.content_hash !== link.content_hash || rec.inputs?.incident_id !== incident_id) status = "hash_mismatch";
    else status = "verified";
    reports.push({ report_id: link.report_id, attached_hash: link.content_hash, attached_at: link.attached_at,
      attached_by: link.attached_by, status, created_at: status === "verified" ? rec.created_at : null });
  }
  return res(200, { incident_id, reports });
}

/**
 * Re-run attribution from the incident's stored before/after snapshots and
 * compare with the stored attribution. Reviewer only.
 */
export async function replayAttribution(store, { incident_id, session, now, evaluate }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const incident = await store.getIncident(incident_id);
  if (!incident || !isReviewer(session) || !inScope(session, incident.subject)) return err(404, "not_found");
  if (!incident.snapshots?.before || !incident.snapshots?.after) {
    return res(200, { matches: null, status: "unavailable", reason: "incident has no stored snapshots" });
  }
  const precision = incident.attribution?.precision ?? 0;
  const replayed = attribute(incident.snapshots.before, incident.snapshots.after, evaluate, { precision });
  const matches = incident.attribution ? canonicalJson(replayed) === canonicalJson(incident.attribution) : null;
  store.append({ incident_id, action: "replay_attribution", actor: session.user_id, at: now, matches });
  return res(200, { matches, stored: incident.attribution ?? null, replayed });
}

/* ---------- #235 review queue ---------- */

export async function itemAction(store, { item_id, action, actor, session, if_match, now, authorize }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  const item = await store.getItem(item_id);
  if (!item) return err(404, "not_found");
  const out = transition(item, action, {
    actor: actor ?? { user_id: session.user_id, role: session.role }, now, if_match, authorize,
    writeAudit: (e) => store.append(e),
  });
  if (!out.ok) {
    const { ok, http, error, ...extra } = out;
    return err(http, error, extra);
  }
  if (!(await store.casItem(item_id, item.version, out.item))) {
    const cur = await store.getItem(item_id);
    store.append({ item_id, action: "not_applied", actor: session.user_id, at: now,
      reason: "concurrent_update", superseded_entry: { action: out.audit.action, after_version: out.audit.after.version } });
    return err(409, "stale_version", { current_version: cur.version, state: cur.state, holder: cur.holder });
  }
  return res(200, { item: out.item, audit: out.audit });
}

/* ---------- history ---------- */

/** ref: "incident:<id>" | "item:<id>" | "report:<id>". Reviewer only. */
export async function recordHistory(store, { ref, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  if (!isReviewer(session)) return err(404, "not_found");
  const entries = await store.history(ref);
  const chain = await store.verifyChain();
  return res(200, { ref, entries, chain });
}

/* ---------- list queries (#232, #235) ---------- */

/**
 * GET /api/v1/review/incidents?status=&severity=&subject_type=&class=&attribution=&assignee=&min_age_ms=&sort=&limit=&cursor=
 * Reviewer only; non-reviewers get 403 with no rows. Only in-scope incidents
 * are listed or counted. A bad parameter is 400 naming the field.
 */
export async function listIncidentQueue(store, { params, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  if (!isReviewer(session)) return err(403, "forbidden");
  const q = parseIncidentQuery(params);
  if (!q.ok) return err(400, q.error, { field: q.field });
  const out = listIncidents(await store.scanIncidents(), q.query, { session, now, inScope });
  return res(200, { incidents: out.rows, next_cursor: out.next_cursor, matched: out.matched });
}

export const BULK_MAX = 50;

/**
 * POST /api/v1/review/incidents/acknowledge  { targets: [{ id, if_match }] }
 * Each target goes through incidentAction on its own, so each has its own
 * version check, scope check and audit entry. Not all-or-nothing: the answer
 * lists every target with its own status. Duplicate ids are refused (400)
 * before anything is applied.
 */
export async function bulkAcknowledge(store, { targets, session, now }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  if (!isReviewer(session)) return err(403, "forbidden");
  if (!Array.isArray(targets) || targets.length === 0) return err(422, "targets_required");
  if (targets.length > BULK_MAX) return err(422, "too_many_targets", { max: BULK_MAX });
  const ids = targets.map((t) => t?.id);
  if (ids.some((id) => typeof id !== "string" || !id)) return err(422, "target_id_required");
  if (new Set(ids).size !== ids.length) return err(400, "duplicate_target");
  const results = [];
  for (const t of targets) {
    const r = await incidentAction(store, { incident_id: t.id, action: { type: "acknowledge" }, session, if_match: t.if_match, now });
    results.push({ id: t.id, status: r.status, ...(r.status === 200
      ? { version: r.body.incident.version, incident_status: r.body.incident.status }
      : { error: r.body.error }) });
  }
  const applied = results.filter((r) => r.status === 200).length;
  return res(applied === results.length ? 200 : 207, { applied, refused: results.length - applied, results });
}

/**
 * GET /api/v1/review/items?type=&state=&subject_id=&holder=&overdue=&sort=age|due&limit=&cursor=
 * Any role that may act on at least one item type sees the whole queue;
 * items it cannot act on are shown with the reason. Other roles get 403.
 */
export async function listReviewItems(store, { params, session, now, authorize, registry, evidenceLookup }) {
  const bad = sessionError(session, now);
  if (bad) return bad;
  if (!mayListItems(session.role, authorize)) return err(403, "forbidden");
  const q = parseItemQuery(params);
  if (!q.ok) return err(400, q.error, { field: q.field });
  const out = listItems(await store.scanItems(), q.query, { role: session.role, user_id: session.user_id, authorize, now, registry, evidenceLookup });
  return res(200, { items: out.rows, next_cursor: out.next_cursor, matched: out.matched });
}

/**
 * The one producer contract (#235): a subsystem submits a create request; a
 * cause with an open or claimed item returns that item (200, created false).
 * Producers are internal callers, not sessions; `source` names them. If the
 * insert loses a race to another producer, the winner's item is returned.
 */
export async function submitItem(store, { request, now }) {
  let made;
  try { made = createItem(await store.scanItems(), request, now); }
  catch (e) { return err(422, "invalid_request", { detail: String(e?.message || e) }); }
  if (!made.created) return res(200, { item: made.item, created: false });
  // Audit first: if the append fails, nothing is inserted.
  try {
    store.append({ item_id: made.item.id, action: "create", actor: `producer:${made.item.source}`, at: now,
      cause_key: made.item.cause_key, after: { state: made.item.state, version: made.item.version } });
  } catch { return err(500, "audit_write_failed"); }
  const ins = await store.insertItem(made.item);
  if (ins.ok) return res(201, { item: made.item, created: true });
  try {
    store.append({ item_id: made.item.id, action: "not_applied", actor: `producer:${made.item.source}`, at: now,
      reason: ins.error, superseded_entry: { action: "create" } });
  } catch { /* the insert was already refused */ }
  if (ins.error !== "duplicate_cause") return err(409, ins.error);
  const winner = (await store.scanItems())
    .find((i) => i.cause_key === made.item.cause_key && (i.state === "open" || i.state === "claimed"));
  return res(200, { item: winner, created: false });
}
