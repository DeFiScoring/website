/* DeFiScoring – Admin: import an offline computation result (#529)
 *
 *   POST /api/admin/compute-runs/{run_id}/import   model.propose
 *     { envelope, content: { path: "text" | { base64: "…" } }, completion_credential, reason, step_up_grant? }
 *
 * Verifies and imports one result through lib/compute-run.js. The run must
 * already be stored and dispatched, and the delivery must carry its
 * single-use completion credential: an administrator's session alone cannot
 * bring a result in. An import publishes nothing. It changes no active model
 * version or snapshot; the result enters model change control (#185).
 *
 * model.propose holds this (owner decision, 2026-12-22): the model publisher
 * role, with a reason and an audit row. No step-up is required today; the
 * check still runs, so STEP_UP_POLICY can require it without a change here.
 *
 * Outputs go to the evidence bucket, which is outside the D1 transaction, so
 * the audit follows the external-effect pattern (#236): an `intent` row first,
 * then `succeeded` or `failed`. Without a bound bucket nothing is attempted.
 *
 * Contract: docs/data-contracts/compute-run.md. Not routed: wiring in
 * worker/index.js is a separate request on #200.
 */
import { requirePermission, recordAudited, readReason, readStepUpGrant } from "../../lib/admin.js";
import { checkStepUp } from "../../lib/step-up.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { readBoundedJson } from "../../lib/bounded-json.js";
import { containsCredential } from "../../lib/evidence.js";
import { evidenceStoreFromEnv } from "../../lib/evidence-runtime.js";
import { ComputeRunError, envelopeHash, envelopeProblems, importResult } from "../../lib/compute-run.js";
import { d1ComputeRunStore } from "../../lib/compute-run-d1.js";

export const PERMISSION = "model.propose";
export const AUDIT_ACTION = "compute.run.import";
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_ENVELOPE_CHARS = 256 * 1024;   // stored in one D1 row; outputs are not part of it

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** Delivered outputs as text or bytes; null when any entry is neither. */
export function decodeContent(content) {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const out = Object.create(null);
  for (const [path, v] of Object.entries(content)) {
    if (typeof v === "string") out[path] = v;
    else if (v && typeof v.base64 === "string") {
      try { out[path] = Uint8Array.from(atob(v.base64), (c) => c.charCodeAt(0)); } catch { return null; }
    } else return null;
  }
  return out;
}

export async function handleAdminComputeImport(request, env, runId, deps = {}) {
  if (request.method !== "POST") return json({ success: false, error: "method_not_allowed" }, 405);
  const auth = await requirePermission(request, env, "model.propose", { run_id: runId });
  if (auth instanceof Response) return auth;

  const evidence = evidenceStoreFromEnv(env);
  if (!evidence) return json({ success: false, error: "artifact_store_unavailable" }, 503);
  const read = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!read.ok) return json({ success: false, error: read.reason }, read.reason === "too_large" ? 413 : 400);
  const b = read.body && typeof read.body === "object" ? read.body : {};
  const problems = envelopeProblems(b.envelope);
  if (problems.length) return json({ success: false, error: "envelope_invalid", detail: problems }, 400);
  if (b.envelope.run_id !== runId) return json({ success: false, error: "run_id_mismatch" }, 400);
  // The envelope is stored with the run, so it is bounded and its free text must not carry a credential.
  const envelopeText = JSON.stringify(b.envelope);
  if (envelopeText.length > MAX_ENVELOPE_CHARS) return json({ success: false, error: "envelope_too_large" }, 413);
  if (containsCredential(envelopeText)) return json({ success: false, error: "credential_in_envelope" }, 400);
  const content = decodeContent(b.content);
  if (!content) return json({ success: false, error: "content_invalid" }, 400);

  const now = deps.now ?? new Date().toISOString();
  const store = d1ComputeRunStore(env.HEALTH_DB, { evidence, now: () => now });
  const run = await store.getRun(runId);
  if (!run) return json({ success: false, error: "unknown_run" }, 404);

  const envelope_hash = envelopeHash(b.envelope);
  const stepUp = await (deps.checkStepUp ?? checkStepUp)(env, {
    principal: auth.user, action: PERMISSION, resource: { run_id: runId }, payload: { envelope_hash }, grantId: readStepUpGrant(request, b), now: Date.parse(now),
  });
  if (stepUp.required && !stepUp.ok) return json(stepUp.body ?? { success: false, error: "step_up_required" }, stepUp.status ?? 403);

  const base = {
    action: AUDIT_ACTION, targetId: runId, reason: readReason(request, b),
    before: { state: run.state, model_family: run.manifest.model.family_id, model_version: run.manifest.model.version },
  };
  let intent;
  try {
    intent = await recordAudited(env, request, auth, { ...base, after: { envelope_hash }, outcome: "intent", stepUp: stepUp.required ? stepUp : null });
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }
  // The import has already happened or been refused when this row is written;
  // if it cannot be, the intent row is the record and the answer says so.
  const complete = (outcome, after) => recordAudited(env, request, auth, {
    ...base, after: { envelope_hash, ...after }, outcome, completesId: intent.id, reqId: intent.request_id,
  }).then(() => ({}), () => ({ audit: "intent_only" }));

  let r;
  try {
    r = await importResult(store, b.envelope, { content, credential: typeof b.completion_credential === "string" ? b.completion_credential : null, now });
  } catch (e) {
    const code = e instanceof ComputeRunError ? e.code : "import_failed";
    const note = await complete("failed", { error: code });
    if (!(e instanceof ComputeRunError)) console.error("[compute-import] failed:", e && e.message ? e.message : String(e));
    return json({ success: false, error: code, ...note }, code === "state_conflict" ? 409 : 503);
  }
  const state = (await store.getRun(runId)).state;
  const ok = r.status === "imported" || r.status === "duplicate" || r.status === "recorded_failure";
  const note = await complete(ok ? "succeeded" : "failed", { state, result: r.status, objects: r.objects?.length ?? 0, ...(r.reason ? { error: r.reason } : {}) });
  if (!ok) return json({ success: false, error: r.reason, result: r.status, state, ...note }, /^credential_/.test(r.reason) ? 403 : 409);
  return json({ success: true, result: r.status, state, objects: r.objects ?? [], publishes: false, ...note });
}
