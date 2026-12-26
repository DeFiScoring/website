/* DeFiScoring – Admin: routes for staff roles and the owner's lifecycle (#239, #240, #243), and the identity link (#238)
 *
 * The handlers, and what each one checks, are in roles.js and owner.js.
 *
 * Off by default: until ADMIN_ROLES_API_ENABLED is "true" these paths are
 * unknown, as before. The switch opens the door only. AUTHZ_MODE still decides
 * who may do what (in `legacy` nobody may read, grant or revoke a role), the
 * owner ceremony still needs AUDIT_ENV, the nominee and a step-up, and
 * recovery answers 503 until its waiting period is decided.
 */
import { handleAdminRolesList, handleAdminRolesMe, handleAdminRoleGrant, handleAdminRoleChange, handleAdminRoleRevoke } from "./roles.js";
import { handleAdminOwnerStatus, handleAdminOwnerBootstrap, handleAdminRoleRevokeAll, handleAdminRecoveryNotices, handleAdminRecoveryRequest,
  handleAdminRecoveryVerify, handleAdminRecoveryCancel, handleAdminRecoveryComplete } from "./owner.js";
import { handleAdminIdentityStatus, handleAdminIdentityLinks, handleAdminPasskeyChallenge, handleAdminPasskeyRegister, handleAdminPasskeyAssert,
  handleAdminIdentityPropose, handleAdminIdentityActivate, handleAdminIdentitySuspend, handleAdminIdentityRevoke } from "./identity.js";

// [method, path, handler, the permission it needs]. "self": any signed-in account, about itself;
// "staff": the same, for someone who holds a role;
// "nominee" and "beneficiary": a fixed rule in worker/lib/owner.js, for someone who holds no role yet.
export const GOVERNANCE_ROUTES = Object.freeze([
  ["GET",   "/api/admin/roles",                              handleAdminRolesList,        "roles.read"],
  ["GET",   "/api/admin/roles/me",                           handleAdminRolesMe,          "self"],
  ["POST",  "/api/admin/roles/assignments",                  handleAdminRoleGrant,        "roles.grant"],
  ["PATCH", "/api/admin/roles/assignments/{id}",             handleAdminRoleChange,       "roles.grant"],
  ["POST",  "/api/admin/roles/assignments/{id}/revoke",      handleAdminRoleRevoke,       "roles.revoke"],
  ["POST",  "/api/admin/roles/principals/{id}/revoke-all",   handleAdminRoleRevokeAll,    "roles.revoke"],
  ["GET",   "/api/admin/owner/status",                       handleAdminOwnerStatus,      "roles.read"],
  ["POST",  "/api/admin/owner/bootstrap",                    handleAdminOwnerBootstrap,   "nominee"],
  ["GET",   "/api/admin/owner/recovery",                     handleAdminRecoveryNotices,  "self"],
  ["POST",  "/api/admin/owner/recovery",                     handleAdminRecoveryRequest,  "beneficiary"],
  ["POST",  "/api/admin/owner/recovery/{id}/verify",         handleAdminRecoveryVerify,   "recovery.execute"],
  ["POST",  "/api/admin/owner/recovery/{id}/cancel",         handleAdminRecoveryCancel,   "recovery.execute"],
  ["POST",  "/api/admin/owner/recovery/{id}/complete",       handleAdminRecoveryComplete, "recovery.execute"],
  ["GET",   "/api/admin/identity",                           handleAdminIdentityStatus,   "self"],
  ["GET",   "/api/admin/identity/links",                     handleAdminIdentityLinks,    "roles.read"],
  ["POST",  "/api/admin/identity/passkey/challenge",         handleAdminPasskeyChallenge, "staff"],
  ["POST",  "/api/admin/identity/passkey/register",          handleAdminPasskeyRegister,  "staff"],
  ["POST",  "/api/admin/identity/passkey/assert",            handleAdminPasskeyAssert,    "staff"],
  ["POST",  "/api/admin/identity/{id}/propose",              handleAdminIdentityPropose,  "roles.grant"],
  ["POST",  "/api/admin/identity/{id}/activate",             handleAdminIdentityActivate, "roles.grant"],
  ["POST",  "/api/admin/identity/{id}/suspend",              handleAdminIdentitySuspend,  "roles.revoke"],
  ["POST",  "/api/admin/identity/{id}/revoke",               handleAdminIdentityRevoke,   "roles.revoke"],
].map(([method, path, handle, action]) => Object.freeze({
  method, path, handle, action, match: new RegExp("^" + path.replace("{id}", "([A-Za-z0-9_-]{1,64})") + "$"),
})));

const answer = (error, status, extra) => new Response(JSON.stringify({ success: false, error }),
  { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

/** The answer, or null when the path is not one of these or the switch is off. */
export async function handleAdminGovernance(request, env, url, { rateLimit } = {}) {
  if (env.ADMIN_ROLES_API_ENABLED !== "true") return null;
  const here = GOVERNANCE_ROUTES.filter((r) => r.match.test(url.pathname));
  if (!here.length) return null;
  const route = here.find((r) => r.method === request.method);
  if (!route) return answer("method_not_allowed", 405, { allow: here.map((r) => r.method).join(", ") });
  // Some refusals are written to the append-only audit log, and any signed-in
  // account can cause one, so the number of attempts is limited.
  if (route.method !== "GET" && rateLimit) {
    const limited = await rateLimit(request);
    if (limited) return limited;
  }
  try {
    const res = await route.handle(request, env, route.match.exec(url.pathname)[1]);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) {
    console.warn("[admin-governance] failed:", String(e?.message || e).slice(0, 200));
    return answer("unavailable", 503);
  }
}
