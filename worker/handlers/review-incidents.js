/**
 * worker/handlers/review-incidents.js — staff routes for reviewer incidents
 * (#232), over worker/lib/reviewer-api.js and migration 0073.
 *
 *   GET  /api/v1/review/incidents?status=&severity=&subject_type=&class=&attribution=&assignee=&min_age_ms=&sort=&limit=&cursor=
 *   POST /api/v1/review/incidents/acknowledge                { targets: [{ id, if_match }] }
 *   GET  /api/v1/review/incidents/{id}
 *   POST /api/v1/review/incidents/{id}/actions               { type: acknowledge|disposition|reopen|assign, ... }  If-Match: version
 *   POST /api/v1/review/incidents/{id}/attribution/replay
 *   GET  /api/v1/review/history?ref=incident:{id}
 *
 * Dispatched by handleV1 only when REVIEW_INCIDENTS_ENABLED is "true". A
 * reviewer is an account that authorize() allows `disposition.record`, on the
 * subjects its assignment covers. No role is new. That permission is not in
 * force in the "legacy" and "dual" modes, so there everyone gets a refusal.
 *
 * Attaching a report needs the report store of #234 and has no route here.
 *
 * Contract: docs/data-contracts/incidents.md, "Routes".
 */

import { requirePrincipal } from "../lib/admin.js";
import { authorize } from "../lib/permissions.js";
import { redactText, REASON_MAX } from "../lib/audit.js";
import { incidentAction, readIncident, replayAttribution, recordHistory, listIncidentQueue, bulkAcknowledge } from "../lib/reviewer-api.js";
import { D1IncidentStore } from "../lib/review-incidents-d1.js";
import { ReviewHistory } from "../lib/review-queue-d1.js";
import { evaluatorFor, scanReviewIncidents as scan } from "../lib/review-incident-scan.js";
import { SNAPSHOT_EVALUATORS } from "../lib/risk-cohort.js";
import { holderAccess } from "../lib/holder-access.js";
import { json, readBody, ifMatch, refuseWithoutRole } from "./review-queue.js";

export const REVIEW_INCIDENT_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/review/incidents", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/acknowledge", issue: 232 },
  { method: "GET", path: "/api/v1/review/incidents/{id}", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/{id}/actions", issue: 232 },
  { method: "POST", path: "/api/v1/review/incidents/{id}/attribution/replay", issue: 232 },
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
  const m = /^\/api\/v1\/review\/(?:(history)|incidents(?:\/(acknowledge)|\/([^/]+)(?:\/(actions|attribution\/replay))?)?)\/?$/.exec(url.pathname);
  if (!m) return null;
  const [, history, bulk, id, sub] = m;
  const method = bulk || sub ? "POST" : "GET";
  if (request.method !== method) return json({ error: "method_not_allowed" }, 405, { allow: method });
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
      if (!reviewer) return await refuseWithoutRole(new ReviewHistory(env.HEALTH_DB), auth.user.id, bulk || (replay ? "replay" : body.type), now);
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
    return send(await readIncident(store, { incident_id: id, now, session: session([incident]) }));
  } catch (e) {
    console.warn("[review-incidents] failed:", String(e?.message || e).slice(0, 200));
    return json({ error: "store_unavailable" }, 503);   // also before migration 0073
  }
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
