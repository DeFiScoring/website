/* DeFiScoring – Admin: steward decisions on correction requests (#158)
 *
 *   GET  /api/admin/corrections                         the open queue, oldest first
 *   POST /api/admin/corrections/{request_id}/decisions  { decision, reason, step_up_grant? }
 *
 * Both need `corrections.apply` (data steward, #239). The queue holds what
 * reporters typed, so read-only roles do not get it, and it never holds a
 * reporter's contact details.
 *
 * decision = {
 *   state,                        under-review | needs-evidence | received | accepted | rejected | duplicate
 *   base_action_id,               the queue row's action_id: a decision made on a stale read is refused
 *   category?,                    a published reason category (corrections.js REASON_CATEGORIES)
 *   disputed?,                    shows the subject as disputed while the request is open
 *   apply?: { op, args },         acceptance only: one #152 lifecycle operation about the request's subject
 *   evidence?: { url, observed_at, sha256? },   acceptance only: published with the change
 *   restatement_ref?,             acceptance only: the rank snapshot revision that restated a ranking
 * }
 *
 * The decision, the registry change it makes and the audit row are ONE batch
 * (recordAudited, #236): all of them are stored or none. `reason` is the
 * steward's own explanation. It goes to the audit log only; the registry
 * change feed is public and gets a fixed text instead.
 *
 * In AUTHZ_MODE=legacy `corrections.apply` is a planned permission and is
 * refused until its owner marks it existing. Step-up (#242) follows
 * STEP_UP_POLICY and is bound to this exact decision.
 *
 * Contract: docs/data-contracts/corrections-admin.md. Route wiring in
 * worker/index.js is requested through #200.
 */

import { requirePermission, recordAudited, readReason, readStepUpGrant } from "../../lib/admin.js";
import { authorize } from "../../lib/permissions.js";
import { checkStepUp } from "../../lib/step-up.js";
import { AuditError, auditErrorResponse, requireReason } from "../../lib/audit.js";
import { RegistryError } from "../../lib/registry.js";
import { PLANNABLE } from "../../lib/registry-lifecycle.js";
import { prepareStewardAction, stewardQueue, metrics } from "../../lib/corrections.js";

export const PERMISSION = "corrections.apply";
export const DEFAULT_LIMIT = 50, MAX_LIMIT = 200;
const MAX_BODY = 16 * 1024;
const REQUEST_ID = /^crq_[0-9a-z]{26}$/;
// A new asset is catalogued by the registry's own process, not by a correction.
export const CORRECTION_OPS = Object.freeze(PLANNABLE.filter((op) => op !== "create-asset"));
const FIELDS = new Set(["state", "base_action_id", "category", "disputed", "apply", "evidence", "restatement_ref"]);

export const REFUSAL_STATUS = Object.freeze({
  unknown_state: 400, unknown_category: 400, category_required: 400, apply_required: 400, evidence_required: 400,
  unrelated_change: 422, request_not_found: 404, stale_request: 409, invalid_transition: 409, registry_conflict: 409, bad_actor: 500,
});

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (status, error, detail = {}) => json({ success: false, error, ...detail }, status);
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

async function readBody(request) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return { tooLarge: true };
  try { const b = JSON.parse(text); return isObject(b) ? b : {}; } catch { return {}; }
}

/** The first field of a decision that is not usable, or null. */
export function malformedField(d, now) {
  if (!isObject(d)) return "decision";
  const unknown = Object.keys(d).find((k) => !FIELDS.has(k));
  if (unknown) return unknown;
  if (typeof d.state !== "string") return "state";
  if (!Number.isSafeInteger(d.base_action_id)) return "base_action_id";
  if (d.category != null && typeof d.category !== "string") return "category";
  if (d.disputed != null && typeof d.disputed !== "boolean") return "disputed";
  if (d.state !== "accepted") return ["apply", "evidence", "restatement_ref"].find((k) => d[k] != null) ?? null;
  if (!isObject(d.apply) || !CORRECTION_OPS.includes(d.apply.op)) return "apply.op";
  if (!isObject(d.apply.args) || Object.keys(d.apply).length !== 2) return "apply.args";
  const e = d.evidence;
  if (!isObject(e)) return "evidence";
  let url = null; try { url = new URL(e.url); } catch { /* not a URL */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || e.url.length > 500) return "evidence.url";
  if (!Number.isSafeInteger(e.observed_at) || e.observed_at < 0 || e.observed_at > now) return "evidence.observed_at";
  if (e.sha256 != null && !/^[0-9a-f]{64}$/.test(e.sha256)) return "evidence.sha256";
  if (d.restatement_ref != null && typeof d.restatement_ref !== "string") return "restatement_ref";
  return null;
}

export async function handleAdminCorrectionsQueue(request, env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
  const auth = await requirePermission(request, env, "corrections.apply");
  if (auth instanceof Response) return auth;
  const q = new URL(request.url).searchParams;
  const limit = q.get("limit") == null ? DEFAULT_LIMIT : Number(q.get("limit"));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return refuse(400, "malformed", { field: "limit" });
  let after = null;
  if (q.get("after") != null) {
    const m = q.get("after").match(/^(\d{1,15})~(crq_[0-9a-z]{26})$/);
    if (!m) return refuse(400, "malformed", { field: "after" });
    after = { received_at: Number(m[1]), request_id: m[2] };
  }
  const [rows, m] = await Promise.all([stewardQueue(env.HEALTH_DB, { limit: limit + 1, after }), metrics(env.HEALTH_DB)]);
  const page = rows.slice(0, limit), last = page.at(-1);
  return json({ success: true, requests: page, open: m.counts.open, next: rows.length > limit ? `${last.received_at}~${last.request_id}` : null });
}

export async function handleAdminCorrectionDecision(request, env, requestId, deps = {}) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });
  const auth = await requirePermission(request, env, "corrections.apply");
  if (auth instanceof Response) return auth;
  const db = env.HEALTH_DB, now = deps.now ?? Date.now();
  if (!REQUEST_ID.test(requestId || "")) return refuse(404, "request_not_found");
  const b = await readBody(request);
  if (b.tooLarge) return refuse(413, "too_large");
  const d = b.decision, field = malformedField(d, now);
  if (field) return refuse(400, "malformed", { field });
  let reason;
  try { reason = requireReason("correction.decide", readReason(request, b)); } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }

  const subject = await db.prepare("SELECT subject_type, subject_id FROM correction_requests WHERE request_id = ?").bind(requestId).first();
  if (!subject) return refuse(404, "request_not_found");
  // Checked again for this subject: a role can be scoped (#239).
  const resource = { request_id: requestId, subject_type: subject.subject_type, subject_id: subject.subject_id };
  const authz = authorize(auth.principal, PERMISSION, resource, { mode: auth.mode });
  if (!authz.allow) return refuse(403, "forbidden");
  const su = await (deps.checkStepUp ?? checkStepUp)(env, {
    principal: auth.user, action: PERMISSION, resource, payload: d, grantId: readStepUpGrant(request, b), now,
  });
  if (su.required && !su.ok) return json(su.body ?? { success: false, error: "step_up_required" }, su.status ?? 403);

  // A named restatement has to be one: a later revision of a ranking.
  if (d.restatement_ref != null) {
    const s = await db.prepare("SELECT 1 AS x FROM rank_snapshots WHERE snapshot_id = ? AND supersedes IS NOT NULL AND published_at IS NOT NULL").bind(d.restatement_ref).first();
    if (!s) return refuse(422, "restatement_not_found");
  }

  const actor = `steward:${auth.user.id}`;
  let p;
  try {
    p = await prepareStewardAction(db, requestId, {
      state: d.state, actor, reason: d.category ?? null, disputed: d.disputed === true, base_action_id: d.base_action_id,
      evidence: d.evidence ?? null, restatement_ref: d.restatement_ref ?? null,
      apply: d.state !== "accepted" ? null : {
        op: d.apply.op, args: d.apply.args, reason: `correction ${requestId}`,
        prov: { sourceRef: "steward", observedAt: d.evidence.observed_at, recordedAt: now, recordedBy: actor, evidenceLocator: d.evidence.url, evidenceHash: d.evidence.sha256 ?? null },
      },
    }, { now });
  } catch (e) {
    // Arguments the lifecycle operation cannot read: a wrong id, no time, a missing part.
    if (e instanceof RegistryError || e instanceof TypeError) return refuse(400, "malformed", { field: "apply.args", detail: e instanceof RegistryError ? e.message : undefined });
    throw e;
  }
  if (p.status !== "ready") return refuse(REFUSAL_STATUS[p.code] ?? 500, p.code, { detail: p.reason, ...(p.state ? { state: p.state } : {}), ...(p.action_id ? { action_id: p.action_id } : {}) });

  const view = (state, x = {}) => ({ state, category: null, disputed: false, op: null, lifecycle_event_key: null, restatement_ref: null, ...x });
  try {
    const row = await recordAudited(env, request, auth, {
      action: "correction.decide", targetId: requestId, reason, stepUp: su.required ? su : null,
      before: view(p.from.state, { category: p.from.reason ?? null, disputed: !!p.from.disputed }),
      after: view(p.state, { category: d.category ?? null, disputed: d.disputed === true, op: d.apply?.op ?? null, lifecycle_event_key: p.lifecycle_event_key, restatement_ref: d.restatement_ref ?? null }),
    }, p.statements);
    return json({ success: true, request_id: requestId, state: p.state, lifecycle_event_key: p.lifecycle_event_key, audit_seq: row?.chain_seq ?? null });
  } catch (e) {
    if (!(e instanceof AuditError)) throw e;
    // The audit writer reports any refused batch as "unavailable". When the
    // registry itself refuses the change, say so: a retry would not help.
    if (e.code === "audit_unavailable" && d.state === "accepted") {
      const refusal = await registryRefusal(db, p.statements);
      if (refusal) return refuse(409, "registry_conflict", { detail: refusal });
    }
    return auditErrorResponse(e);
  }
}

/** Run the statements in a batch that always aborts; returns the constraint they break, or null. */
async function registryRefusal(db, statements) {
  try { await db.batch([...statements, db.prepare("INSERT INTO batch_guards (ok) VALUES (0)")]); } catch (e) {
    const m = String(e?.message ?? e);
    if (!/cas_conflict/.test(m) && /UNIQUE|CHECK|FOREIGN KEY|constraint/i.test(m)) return "the registry already holds a row that this change would duplicate or contradict";
  }
  return null;
}
