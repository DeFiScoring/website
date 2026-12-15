/* DeFiScoring – Admin: owner lifecycle (#243)
 *
 *   GET  /api/admin/owner/status                 roles.read   uninitialised | one_owner | multiple_owners
 *   POST /api/admin/owner/bootstrap              (nominee)    { reason, step_up_grant }  — once per environment
 *   POST /api/admin/roles/principals/{id}/revoke-all   roles.revoke   { reason, step_up_grant }
 *
 * Route wiring in worker/index.js is deferred through #200; test/owner-lifecycle.mjs
 * calls these handlers directly. No owner exists until the nominee completes the
 * ceremony; nothing here enrolls anyone by itself.
 */

import { requirePermission, requirePrincipal, readStepUpGrant } from "../../lib/admin.js";
import { ownerStatus, bootstrapOwner, OwnerError } from "../../lib/owner.js";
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
