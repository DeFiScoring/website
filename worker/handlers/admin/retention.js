/* DeFiScoring – Admin: retention prune (manual trigger)
 *
 *   POST /api/admin/retention/run
 *
 * SIWE-gated replacement for the retired POST /api/account/retention/run
 * (which uses the X-Admin-Token header). Both invoke the same
 * `runRetentionPrune` logic, but this one writes an audit log row.
 */

import { requirePermission, recordAudited, readReason } from "../../lib/admin.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

// Critical (#236): a reason is required, and the prune is preceded by an
// intent row because it deletes in statements this handler does not own.
export async function handleAdminRetentionRun(request, env, runRetentionPrune) {
  const auth = await requirePermission(request, env, "retention.run");
  if (auth instanceof Response) return auth;
  let body; try { body = await request.json(); } catch { body = {}; }
  const reason = readReason(request, body);

  let intent;
  try {
    intent = await recordAudited(env, request, auth, {
      action: "retention.run", targetId: "global", before: null, after: {}, reason, outcome: "intent",
    });
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }

  const summary = await runRetentionPrune(env);

  const done = await recordAudited(env, request, auth, {
    action: "retention.run", targetId: "global", before: null,
    after: { ok: !!summary.ok, deleted: summary.deleted || {}, remaining: summary.remaining || [], cutoff_ms: summary.cutoffMs || null },
    reason, outcome: summary.ok ? "succeeded" : "failed", completesId: intent.id, reqId: intent.request_id,
  }).catch(() => null);

  return json({ success: !!summary.ok, summary, ...(done ? {} : { audit: "intent_only" }) });
}
