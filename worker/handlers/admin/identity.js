/* DeFiScoring – Admin: verified identity link and passkeys (#238)
 *
 *   GET  /api/admin/identity                     (session)    the caller's own link and passkeys
 *   GET  /api/admin/identity/links               roles.read   every link, without the private reference
 *   POST /api/admin/identity/passkey/challenge   (staff)      { kind: "register" | "assert" }
 *   POST /api/admin/identity/passkey/register    (staff)      { challenge_id, response }
 *   POST /api/admin/identity/passkey/assert      (staff)      { challenge_id, response }
 *   POST /api/admin/identity/{id}/propose        roles.grant  { fingerprint, method_class, record_ref, reason }
 *   POST /api/admin/identity/{id}/activate       roles.grant, step-up always  { reason }
 *   POST /api/admin/identity/{id}/suspend        roles.revoke { reason }
 *   POST /api/admin/identity/{id}/revoke         roles.revoke { reason }
 *
 * Reached through governance.js, off by default. The rules are in
 * lib/identity-link.js, the storage in lib/identity-store.js.
 */
import { requirePermission, requirePrincipal, readStepUpGrant } from "../../lib/admin.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { checkStepUp } from "../../lib/step-up.js";
import { proposeLink, activateLink, endLink, IdentityLinkError } from "../../lib/identity-link.js";
import { PasskeyError } from "../../lib/passkey.js";
import { d1LinkStore, identityStatus, listIdentityLinks, issuePasskeyChallenge, registerPasskey, assertPasskey, passkeyAdapter,
  passkeysOnActivate, passkeysOnEnd, stillAllowed, identityStoreReady } from "../../lib/identity-store.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
async function readBody(request) { try { const b = await request.json(); return b && typeof b === "object" ? b : {}; } catch { return {}; } }
async function guarded(env, fn) {
  try {
    if (!(await identityStoreReady(env.HEALTH_DB))) return json({ success: false, error: "identity_store_missing" }, 503);
    return await fn();
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    if (e instanceof IdentityLinkError || e instanceof PasskeyError) return json({ success: false, error: e.code }, e.status);
    throw e;
  }
}
const self = (fn) => async (request, env) => {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = request.method === "GET" ? {} : await readBody(request);
  return guarded(env, () => fn(env, { user: auth.user, session: auth.session, request, body }));
};
const permitted = (action, fn) => async (request, env, principalId) => {
  const auth = await requirePermission(request, env, action, principalId ? { principal_id: principalId } : {});
  if (auth instanceof Response) return auth;
  const body = request.method === "GET" ? {} : await readBody(request);
  return guarded(env, async () => {
    if (principalId && !(await env.HEALTH_DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(principalId).first())) return json({ success: false, error: "principal_not_found" }, 404);
    return fn(env, { user: auth.user, request, body, principalId });
  });
};
const shown = ({ record_ref, ...link }) => link;

export const handleAdminIdentityStatus = self(async (env, { user, session }) =>
  json({ success: true, ...(await identityStatus(env, { principalId: user.id, sessionId: session.id })) }));
export const handleAdminPasskeyChallenge = self(async (env, { user, session, body }) =>
  json({ success: true, ...(await issuePasskeyChallenge(env, { user, session, kind: body.kind })) }, 201));
export const handleAdminPasskeyRegister = self(async (env, { user, session, request, body }) =>
  json({ success: true, ...(await registerPasskey(env, { user, session, request, challengeId: body.challenge_id, response: body.response })) }, 201));
export const handleAdminPasskeyAssert = self(async (env, { user, session, body }) =>
  json({ success: true, ...(await assertPasskey(env, { user, session, challengeId: body.challenge_id, response: body.response })) }));

export const handleAdminIdentityLinks = permitted("roles.read", async (env) => json({ success: true, links: await listIdentityLinks(env) }));

export const handleAdminIdentityPropose = permitted("roles.grant", async (env, { user, request, body, principalId }) => {
  const adapter = passkeyAdapter(env, { principalId, methodClass: body.method_class });
  const store = d1LinkStore(env, { actor: user, request, also: adapter.also });
  const { link } = await proposeLink(env, store, { principalId, verifierId: user.id, recordRef: body.record_ref, adapter, evidence: body.fingerprint, reason: body.reason });
  return json({ success: true, link: shown(link) }, 201);
});

/** What the verifier's step-up signs: this person, this version of their link. */
export const activationPayload = (version) => ({ identity_link: "activate", version });
export const handleAdminIdentityActivate = permitted("roles.grant", async (env, { user, request, body, principalId }) => {
  const now = Date.now();
  const cur = await d1LinkStore(env, { actor: user }).get(principalId);
  if (!cur) return json({ success: false, error: "invalid_transition" }, 409);
  const stepUp = await checkStepUp(env, { principal: user, action: "roles.grant", resource: { principal_id: principalId },
    payload: activationPayload(cur.version), grantId: readStepUpGrant(request, body), now, force: true });
  if (!stepUp.ok) return json(stepUp.body, stepUp.status);
  const store = d1LinkStore(env, { actor: user, request, stepUp, also: passkeysOnActivate(env, cur.status, now) });
  const { link } = await activateLink(env, store, { principalId, actorId: user.id, stepUp, version: cur.version, reason: body.reason, now });
  return json({ success: true, link: shown(link) });
});

const end = (to) => permitted("roles.revoke", async (env, { user, request, body, principalId }) => {
  const now = Date.now();
  const cur = await d1LinkStore(env, { actor: user }).get(principalId);
  const stepUp = await checkStepUp(env, { principal: user, action: "roles.revoke", resource: { principal_id: principalId },
    payload: { identity_link: to, version: cur?.version ?? null }, grantId: readStepUpGrant(request, body), now });
  if (stepUp.required && !stepUp.ok) return json(stepUp.body, stepUp.status);
  const store = d1LinkStore(env, { actor: user, request, stepUp: stepUp.required ? stepUp : null, also: (link) => [stillAllowed(env.HEALTH_DB, user.id), ...passkeysOnEnd(env, now)(link)] });
  const { link } = await endLink(env, store, { principalId, actorId: user.id, to, version: cur?.version, reason: body.reason, now });
  return json({ success: true, link: shown(link) });
});
export const handleAdminIdentitySuspend = end("suspended");
export const handleAdminIdentityRevoke = end("revoked");
