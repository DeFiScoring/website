/* DeFiScoring – Admin: step-up challenges (#242)
 *
 *   POST /api/admin/step-up/challenge  { action, resource, payload, summary }
 *        → { challenge_id, statement, payload_digest, method, expires_at }
 *   POST /api/admin/step-up/verify     { challenge_id, signature }
 *        → { grant_id, expires_at }   (single use, bound to this change)
 *   POST /api/admin/step-up/cancel     { challenge_id }
 *
 * A challenge is only issued for an action the caller is permitted to take
 * on that resource, so step-up never reveals more than the permission check.
 * The grant id is then sent with the mutation (`step_up_grant` in the body or
 * the `x-step-up-grant` header). The console flow is assets/js/admin-step-up.js.
 */

import { requirePrincipal, checkActions } from "../../lib/admin.js";
import { issueChallenge, verifyChallenge, cancelChallenge, describeChange, StepUpError, STEP_UP_POLICY, canonical } from "../../lib/step-up.js";
import { bootstrapEligibility, BOOTSTRAP_ACTION, BOOTSTRAP_PAYLOAD, bootstrapResource } from "../../lib/owner.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
async function readBody(request) { try { return await request.json(); } catch { return {}; } }
async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof StepUpError) return json({ success: false, error: e.code, ...(e.detail ? { reason: e.detail } : {}) }, e.status);
    throw e;
  }
}

export async function handleAdminStepUpChallenge(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  const action = String(body.action || "");
  if (!STEP_UP_POLICY[action]) return json({ success: false, error: "unknown_action" }, 400);
  // Which actions need step-up is public policy, so this answer reveals nothing.
  if (!STEP_UP_POLICY[action].required) return json({ success: false, error: "step_up_not_required" }, 400);
  const resource = body.resource && typeof body.resource === "object" ? body.resource : {};
  const payloadIn = body.payload && typeof body.payload === "object" ? body.payload : {};
  // The owner ceremony (#243): the nominee holds no role yet, so the only
  // challenge they may request is the one for enrolling themselves, and only
  // while the environment has no owner.
  const isBootstrap = action === BOOTSTRAP_ACTION && canonical(payloadIn) === canonical(BOOTSTRAP_PAYLOAD) &&
    canonical(resource) === canonical(bootstrapResource(auth.user.id));
  const eligible = isBootstrap && (await bootstrapEligibility(env, auth.user)).ok;
  if (!eligible) {
    const denied = checkActions(auth, action, resource);
    if (denied) return denied;
  }
  return guarded(async () => {
    const c = await issueChallenge(env, {
      principal: auth.user, action, resource,
      payload: payloadIn,
      // What the person signs names the change the digest covers, not what the page says it is.
      summary: describeChange(action, resource, payloadIn) ?? (typeof body.summary === "string" ? body.summary : action),
    });
    return json({ success: true, challenge_id: c.challengeId, statement: c.statement, payload_digest: c.digest,
      method: c.method, expires_at: c.expiresAt }, 201);
  });
}

export async function handleAdminStepUpVerify(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return guarded(async () => {
    const g = await verifyChallenge(env, { principal: auth.user, challengeId: body.challenge_id, signature: body.signature });
    return json({ success: true, grant_id: g.grantId, action: g.action, payload_digest: g.digest, method: g.method, expires_at: g.expiresAt });
  });
}

export async function handleAdminStepUpCancel(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const body = await readBody(request);
  return json({ success: true, cancelled: await cancelChallenge(env, { principal: auth.user, challengeId: body.challenge_id }) });
}
