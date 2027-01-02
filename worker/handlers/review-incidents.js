/**
 * worker/handlers/review-incidents.js — staff routes for reviewer incidents
 * (#232), over worker/lib/reviewer-api.js and migration 0073.
 *
 *   GET  /api/v1/review/incidents?status=&severity=&subject_type=&class=&attribution=&assignee=&min_age_ms=&sort=&limit=&cursor=
 *   POST /api/v1/review/incidents/acknowledge                { targets: [{ id, if_match }] }
 *   GET  /api/v1/review/incidents/{id}
 *   POST /api/v1/review/incidents/{id}/actions               { type: acknowledge|disposition|reopen|assign, ... }  If-Match: version
 *   POST /api/v1/review/incidents/{id}/attribution/replay
 *   GET  /api/v1/review/incidents/{id}/reports               attached reports, each checked again, and whether one can be made
 *   POST /api/v1/review/incidents/{id}/reports               { request_key }  If-Match: version
 *   GET  /api/v1/review/history?ref=incident:{id}
 *
 * Dispatched by handleV1 only when REVIEW_INCIDENTS_ENABLED is "true". A
 * reviewer is an account that authorize() allows `disposition.record`, on the
 * subjects its assignment covers. No role is new. That permission is not in
 * force in the "legacy" and "dual" modes, so there everyone gets a refusal.
 *
 * A report made from an incident is stored by #234 (report_records), so making
 * one also needs REPORT_RECORDS_ENABLED and REPORT_RETENTION_DAYS.
 *
 * Contract: docs/data-contracts/incidents.md, "Routes".
 */

import { requirePrincipal } from "../lib/admin.js";
import { authorize } from "../lib/permissions.js";
import { redactText, REASON_MAX } from "../lib/audit.js";
import { incidentAction, attachReport, incidentReports, readIncident, replayAttribution, recordHistory, listIncidentQueue, bulkAcknowledge } from "../lib/reviewer-api.js";
import { D1IncidentStore } from "../lib/review-incidents-d1.js";
import { ReviewHistory } from "../lib/review-queue-d1.js";
import { evaluatorFor, scanReviewIncidents as scan } from "../lib/review-incident-scan.js";
import { SNAPSHOT_EVALUATORS } from "../lib/risk-cohort.js";
import { holderAccess } from "../lib/holder-access.js";
import { incidentReportSource } from "../lib/incident-report.js";
import { buildReportRecord, canonicalJson } from "../lib/report-record.js";
import { regenerateSnapshot } from "../lib/report-regenerate.js";
import { D1ReportRecords, digest } from "../lib/report-records-d1.js";
import { retentionDays } from "../lib/report-retention.js";
import { json, readBody, ifMatch, refuseWithoutRole } from "./review-queue.js";

export const REVIEW_INCIDENT_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/review/incidents", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/acknowledge", issue: 232 },
  { method: "GET", path: "/api/v1/review/incidents/{id}", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/{id}/actions", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/{id}/attribution/replay", issue: 232 },
  { method: "GET", path: "/api/v1/review/incidents/{id}/reports", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/{id}/reports", issue: 232 },
  { method: "GET", path: "/api/v1/review/history", issue: 232 },
]);

export const PERMISSION = "disposition.record";
export const enabled = (env) => env?.REVIEW_INCIDENTS_ENABLED === "true";

const ID = /^inc_[0-9a-f]{24}$/;
const TYPES = new Set(["acknowledge", "disposition", "reopen", "assign"]);
const LATEST_FOLLOW_UP_MS = 366 * 86400_000;
const send = (r) => json(r.body, r.status);

/** The daily job, a no-op until the variable is set. */
export const scanReviewIncidents = (env, opts = {}) => scan(env, { evaluators: SNAPSHOT_EVALUATORS, ...opts });

export async function handleReviewIncidents(request, env, opts = {}) {
  const url = new URL(request.url);
  const m = /^\/api\/v1\/review\/(?:(history)|incidents(?:\/(acknowledge)|\/([^/]+)(?:\/(actions|attribution\/replay|reports))?)?)\/?$/.exec(url.pathname);
  if (!m) return null;
  const [, history, bulk, id, sub] = m;
  const reports = sub === "reports", allow = reports ? "GET, POST" : bulk || sub ? "POST" : "GET", method = request.method;
  if (!allow.split(", ").includes(method)) return json({ error: "method_not_allowed" }, 405, { allow });
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;

  const now = (opts.now || Date.now)(), evaluators = opts.evaluators || SNAPSHOT_EVALUATORS;
  const may = (resource) => authorize(auth.principal, PERMISSION, resource, { mode: auth.mode, now });
  // A grant limited to some subjects still makes a reviewer: which subjects is asked for each one.
  const whole = may({}), reviewer = whole.allow || whole.reason === "scope_mismatch";
  const store = new D1IncidentStore(env.HEALTH_DB, { role: auth.user.role ?? null });
  const session = (incidents) => ({
    user_id: auth.user.id, role: reviewer ? "reviewer" : null, expires_at: auth.session.expires_at,
    scope: { subjects: incidents.filter((i) => i && may({ subject_id: i.subject, subject_type: i.subject_type }).allow).map((i) => i.subject) },
  });
  const done = async (r) => { await store.flush(); return send(r); };

  try {
    if (method === "POST") {
      const replay = sub === "attribution/replay";
      const { body, refused } = replay ? { body: {} } : await readBody(request, { max: bulk ? 16 * 1024 : undefined });
      if (refused) return refused;
      if (!reviewer) return await refuseWithoutRole(new ReviewHistory(env.HEALTH_DB), auth.user.id, bulk || (replay ? "replay" : reports ? "attach_report" : body.type), now);
      if (bulk) return await done(await bulkAcknowledge(store, { targets: body.targets, now, session: session(await store.scanIncidents()) }));
      const incident = ID.test(id) ? await store.getIncident(id) : null;
      if (!incident) return json({ error: "not_found" }, 404);
      if (replay) {
        const s = incident.snapshots;
        return await done(await replayAttribution(store, { incident_id: id, now, session: session([incident]),
          evaluate: await evaluatorFor(env.HEALTH_DB, evaluators, [s?.before?.model_version, s?.after?.model_version]) }));
      }
      const version = ifMatch(request);
      if (version == null) return json({ error: "if_match_required" }, 428);
      if (reports) return await done(await makeReport(env, store, { incident, body, version, session: session([incident]), evaluators, now }));
      const action = actionOf(body, now, auth.user.id);
      if (action.error) return json({ error: action.error, ...(action.max ? { max: action.max } : {}) }, 422);
      const held = action.type === "assign" && incident.assignee && incident.assignee !== auth.user.id;
      const assignee_lapsed = held && await holderAccess(env.HEALTH_DB, { mode: auth.mode, now })(incident.assignee, PERMISSION, { subject_id: incident.subject, subject_type: incident.subject_type });
      return await done(await incidentAction(store, { incident_id: id, action, assignee_lapsed, now, if_match: version, session: session([incident]) }));
    }
    if (!reviewer) return json({ error: "forbidden" }, 403);
    if (history) {
      const ref = url.searchParams.get("ref") || "", about = ref.startsWith("incident:") ? ref.slice(9) : "";
      const incident = ID.test(about) ? await store.getIncident(about) : null;
      if (!incident || !session([incident]).scope.subjects.length) return json({ error: "not_found" }, 404);
      return send(await recordHistory(store, { ref, now, session: session([incident]) }));
    }
    if (!id) return send(await listIncidentQueue(store, { params: url.searchParams, now, session: session(await store.scanIncidents()) }));
    const incident = ID.test(id) ? await store.getIncident(id) : null;
    if (reports) {
      const r = await incidentReports(store, { incident_id: id, now, session: session([incident]) });
      if (r.status === 200) {
        r.body.reports = r.body.reports.map((x) => ({ ...x, yours: x.attached_by === auth.user.id }));
        r.body.can_make = blocked(env, incident) ?? "yes";
      }
      return send(r);
    }
    return send(await readIncident(store, { incident_id: id, now, session: session([incident]) }));
  } catch (e) {
    console.warn("[review-incidents] failed:", String(e?.message || e).slice(0, 200));
    return json({ error: "store_unavailable" }, 503);   // also before migration 0073
  }
}

/** Why no report can be made now, or null. */
function blocked(env, incident) {
  if (env.REPORT_RECORDS_ENABLED !== "true") return "reports_off";
  if (!retentionDays(env)) return "retention_not_set";
  return incident.events.some((e) => e.after_snapshot_id) ? null : "no_snapshots";
}

/**
 * Makes the report, stores it for the caller and attaches it. The incident is
 * then one version further. A request sent again with its key gets the report
 * it made before, attached if that did not happen yet.
 */
async function makeReport(env, store, { incident, body, version, session, evaluators, now }) {
  const key = body.request_key, records = new D1ReportRecords(env.HEALTH_DB);
  const no = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(key)) return no(400, "invalid_request", { field: "request_key" });
  const extra = Object.keys(body).find((k) => k !== "request_key");
  if (extra) return no(400, "unknown_field", { field: extra });       // a page never supplies a figure
  const attach = (report_id, at) => attachReport(store, { incident_id: incident.id, report_id, session, if_match: version, now: at });
  // Outside the reviewer's subjects: refused and recorded before anything is read for a report.
  if (!session.scope.subjects.length) return attach(null, now);
  const why = blocked(env, incident);
  if (why) return no(why === "no_snapshots" ? 422 : 503, why);

  const answer = (report, made, incidentNow) => ({ status: made ? 201 : 200, body: { incident: incidentNow,
    report: { id: report.id, content_hash: report.content_hash, created_at: report.created_at, expires_at: report.expires_at } } });
  let report = await records.byKey(session.user_id, key);
  if (report?.deleted_at) return no(410, "deleted", { report_id: report.id });
  if (report && Date.parse(report.expires_at) <= now) return no(410, "expired", { report_id: report.id });
  if (report && report.inputs.incident_id !== incident.id) return no(409, "request_key_reused");
  if (report && incident.reports.some((r) => r.report_id === report.id)) return answer(report, false, incident);
  if (version !== incident.version) {
    store.append({ incident_id: incident.id, action: "attach_report", actor: session.user_id, at: now, refused: "stale_version" });
    return no(409, "stale_version", { current_version: incident.version, status: incident.status });
  }

  const made = !report;
  if (made) {
    // The report covers what came before its own time, so it is later than everything it is made from.
    const at = Math.max(now, ...incident.history.map((e) => e.at + 1)), created_at = new Date(at).toISOString();
    const src = await incidentReportSource(env.HEALTH_DB, evaluators, { incident_id: incident.id, created_at });
    if (!src) return no(409, "input_missing", { input: "incident_id" });
    const built = regenerateSnapshot({ type: "incident", inputs: src.inputs, created_at }, src);
    if (!built.ok) return no(409, built.error, { input: built.input ?? null });
    // A report never says something else than the page it was made from.
    if (canonicalJson(src.attribution) !== canonicalJson(incident.attribution ?? null)) return no(409, "attribution_not_reproduced");
    const rec = buildReportRecord({ type: "incident", subject: { type: incident.subject_type, id: incident.subject }, inputs: src.inputs, requested_by: session.user_id, created_at, snapshot: built.snapshot });
    if (!rec.ok) return no(rec.http, rec.error, rec.missing ? { missing: rec.missing } : {});
    const out = await records.create(rec.record, { request_key: key, request_digest: digest({ type: "incident", incident_id: incident.id }), expires_at: new Date(at + retentionDays(env) * 86400_000).toISOString() });
    if (!out.ok) return no(out.error === "report_too_large" ? 413 : 409, out.error);
    report = out.record;
  }
  const r = await attach(report.id, Math.max(now, Date.parse(report.created_at)));
  return r.status === 200 ? answer(report, made, r.body.incident) : { ...r, body: { ...r.body, report_id: report.id } };
}

/**
 * What handlers/report-records.js needs for a stored incident report: null
 * unless the caller is a reviewer for that subject now. Owning the report is not
 * enough, because it is an internal record.
 */
export async function incidentReportAccess(request, env, opts = {}) {
  if (!enabled(env)) return null;
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return null;
  const now = (opts.now || Date.now)();
  return {
    may: (subject) => !!subject && authorize(auth.principal, PERMISSION, { subject_id: subject.id, subject_type: subject.type }, { mode: auth.mode, now }).allow,
    open: (record) => incidentReportSource(env.HEALTH_DB, opts.evaluators || SNAPSHOT_EVALUATORS, { incident_id: record.inputs.incident_id, created_at: record.created_at }),
  };
}

/** The fields an action may carry, checked and redacted; anything else is dropped. */
function actionOf(body, now, me) {
  if (body.reason != null && (typeof body.reason !== "string" || body.reason.length > REASON_MAX)) return { error: "invalid_reason", max: REASON_MAX };
  const at = body.follow_up_at ?? null;
  if (at !== null && !(Number.isSafeInteger(at) && at > now - 86400_000 && at < now + LATEST_FOLLOW_UP_MS)) return { error: "invalid_follow_up_at" };
  const type = TYPES.has(body.type) ? body.type : null;
  return {
    type, reason: body.reason == null ? undefined : redactText(body.reason),
    ...(type === "disposition" ? { code: body.code, follow_up_at: at } : {}),
    ...(type === "assign" ? { assignee: body.assignee === "me" ? me : body.assignee } : {}),
  };
}
