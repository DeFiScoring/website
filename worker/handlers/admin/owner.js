/* DeFiScoring – Admin: owner lifecycle (#243)
 *
 *   GET  /api/admin/owner/status                 roles.read   uninitialised | one_owner | multiple_owners
 *   POST /api/admin/owner/bootstrap              (nominee)    { reason, step_up_grant }  — once per environment
 *   POST /api/admin/roles/principals/{id}/revoke-all   roles.revoke   { reason, step_up_grant }
 *
 * Recovery (#243). Every step answers 503 recovery_waiting_period_unset until
 * the owner sets OWNER_RECOVERY_WAIT_MS, and 503 recovery_store_unavailable
 * until migration 0077 is applied:
 *   GET  /api/admin/owner/recovery                 (signed in)         the notices addressed to the caller
 *   POST /api/admin/owner/recovery                 (beneficiary)       { kind, subject_owner_id, record_ref, reason }
 *   POST /api/admin/owner/recovery/{id}/verify     recovery.execute    { record_ref, method, reason }
 *   POST /api/admin/owner/recovery/{id}/cancel     recovery.execute    { reason }   (any active owner)
 *   POST /api/admin/owner/recovery/{id}/complete   recovery.execute    { reason, step_up_grant }   — step-up always
 *
 * Reached through governance.js, off by default. No owner exists until the nominee completes the
 * ceremony; nothing here enrolls anyone by itself.
 */

import { requirePermission, requirePrincipal, readStepUpGrant } from "../../lib/admin.js";
import { ownerStatus, bootstrapOwner, OwnerError, recoveryNotices, requestRecovery, verifyRecovery, cancelRecovery, completeRecovery } from "../../lib/owner.js";
import { revokeAllRoles, RoleError } from "../../lib/roles.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
async function readBody(request) { try { return await request.json(); } catch { return {}; } }
async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    if ((e instanceof OwnerError || e instanceof RoleError) && /^step_up_(required|unavailable)$/.test(e.code) && e.detail && typeof e.detail === "object") return json(e.detail, e.status);
    if (e instanceof OwnerError || e instanceof RoleError) return json({ success: false, error: e.code, reason: e.detail || undefined }, e.status);
    throw e;
  }
}

export async function handleAdminOwnerStatus(request, env) {
  const auth = await requirePermission(request, env, "roles.read");
  if (auth instanceof Response) return auth;
  return json({ success: true, ...(await ownerStatus(env)) });
}

export async function handleAdminOwnerBootstrap(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await bootstrapOwner(env, {
    user: auth.user, reason: body.reason, stepUpGrant: readStepUpGrant(request, body), request,
  })) }, 201));
}

export async function handleAdminRoleRevokeAll(request, env, principalId) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await revokeAllRoles(env, {
    actor: auth.user, actorPrincipal: auth.principal, request, mode: auth.mode, principalId, reason: body.reason,
    stepUpGrant: readStepUpGrant(request, body),
  })) }));
}

export async function handleAdminRecoveryNotices(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  return guarded(async () => json({ success: true, notices: await recoveryNotices(env, auth.user.id) }));
}

export async function handleAdminRecoveryRequest(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await requestRecovery(env, {
    user: auth.user, kind: body.kind, subjectOwnerId: body.subject_owner_id, recordRef: body.record_ref, reason: body.reason, request,
  })) }, 201));
}

export async function handleAdminRecoveryVerify(request, env, requestId) {
  const auth = await requirePermission(request, env, "recovery.execute");
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await verifyRecovery(env, {
    actor: auth.user, requestId, recordRef: body.record_ref, method: body.method, reason: body.reason, request,
  })) }));
}

export async function handleAdminRecoveryCancel(request, env, requestId) {
  // recovery.execute is held by the owner role only; lib also requires an active owner assignment.
  const auth = await requirePermission(request, env, "recovery.execute");
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await cancelRecovery(env, { actor: auth.user, requestId, reason: body.reason, request })) }));
}

export async function handleAdminRecoveryComplete(request, env, requestId) {
  const auth = await requirePermission(request, env, "recovery.execute");
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, ...(await completeRecovery(env, {
    actor: auth.user, requestId, reason: body.reason, stepUpGrant: readStepUpGrant(request, body), request,
  })) }));
}
