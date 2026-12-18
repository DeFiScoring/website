/* DeFiScoring – Admin: role assignments (#239)
 *
 *   GET    /api/admin/roles                         roles.read   catalogue, matrix, live assignments
 *   GET    /api/admin/roles/me                      (session)    caller's effective permissions — for
 *                                                               rendering only; never trusted back
 *   POST   /api/admin/roles/assignments             roles.grant  { principal_id, role_id, scope?, expires_at?, reason }
 *   PATCH  /api/admin/roles/assignments/{id}        roles.grant  { expires_at?, scope?, reason }
 *   POST   /api/admin/roles/assignments/{id}/revoke roles.revoke { reason }
 *
 * Route wiring in worker/index.js is deferred until #86/#256 merge (#200);
 * the handlers are exercised directly by test/roles.mjs. No assignment is
 * created by this code path except an owner's explicit, audited request.
 */

import { requirePermission, requirePrincipal, readStepUpGrant } from "../../lib/admin.js";
import { ROLES, PERMISSIONS, MATRIX, CONSTRAINTS, effectivePermissions } from "../../lib/permissions.js";
import { grantRole, revokeRole, changeRole, RoleError } from "../../lib/roles.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    // A step-up refusal (required or unavailable) is the library's body, flat, as users.js answers it.
    if (e instanceof RoleError && (e.code === "step_up_required" || e.code === "step_up_unavailable") && e.detail && typeof e.detail === "object") return json(e.detail, e.status);
    if (e instanceof RoleError) return json({ success: false, error: e.code, reason: e.detail || undefined }, e.status);
    throw e;
  }
}
async function readBody(request) { try { return await request.json(); } catch { return {}; } }

export async function handleAdminRolesList(request, env) {
  const auth = await requirePermission(request, env, "roles.read");
  if (auth instanceof Response) return auth;
  const rows = await env.HEALTH_DB.prepare(
    `SELECT a.id, a.principal_id, u.primary_wallet, a.role_id, a.scope_json, a.status, a.granted_by,
            a.granted_at, a.expires_at, a.revoked_by, a.revoked_at, a.reason
       FROM role_assignments a LEFT JOIN users u ON u.id = a.principal_id
      ORDER BY a.granted_at DESC LIMIT 500`
  ).all();
  return json({ success: true, roles: ROLES, permissions: PERMISSIONS, matrix: MATRIX, constraints: CONSTRAINTS,
    assignments: rows.results || [], mode: auth.mode });
}

export async function handleAdminRolesMe(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  return json({ success: true, mode: auth.mode, permissions: effectivePermissions(auth.principal, { mode: auth.mode }) });
}

export async function handleAdminRoleGrant(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => {
    const a = await grantRole(env, {
      actor: auth.user, actorPrincipal: auth.principal, request, mode: auth.mode,
      principalId: body.principal_id, roleId: body.role_id, scope: body.scope ?? null,
      expiresAt: body.expires_at ?? null, reason: body.reason, stepUpGrant: readStepUpGrant(request, body),
    });
    return json({ success: true, assignment: a }, 201);
  });
}

export async function handleAdminRoleChange(request, env, assignmentId) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => {
    const opts = { actor: auth.user, actorPrincipal: auth.principal, request, mode: auth.mode, assignmentId, reason: body.reason,
      stepUpGrant: readStepUpGrant(request, body) };
    if ("expires_at" in body) opts.expiresAt = body.expires_at;
    if ("scope" in body) opts.scope = body.scope;
    return json({ success: true, assignment: await changeRole(env, opts) });
  });
}

export async function handleAdminRoleRevoke(request, env, assignmentId) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => json({ success: true, assignment: await revokeRole(env, {
    actor: auth.user, actorPrincipal: auth.principal, request, mode: auth.mode, assignmentId, reason: body.reason,
    stepUpGrant: readStepUpGrant(request, body),
  }) }));
}
