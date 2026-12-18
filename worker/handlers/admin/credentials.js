/* DeFiScoring – Admin: chain-source credential references (#210)
 *
 *   GET  /api/admin/credentials                  registry.read      inventory: references, fingerprints, flags (never values)
 *   POST /api/admin/credentials                  (lib)              add { endpoint_id, ref, secret_name, env_class, expires_at?, reason, step_up_grant? }
 *   POST /api/admin/credentials/{ref}/{op}       (lib)              op ∈ activate | retire | revoke   { reason, step_up_grant? }
 *
 * Values are write-only and never pass through this API: an operator stores
 * the secret in the platform secret store under `secret_name`, then registers
 * the reference here. A body that carries anything shaped like a value is
 * refused. Verification needs an adapter probe (#212/#213) and is a library
 * call until then. Route wiring in worker/index.js is deferred through #200.
 */

import { requirePermission, requirePrincipal, readStepUpGrant } from "../../lib/admin.js";
import { addCredential, applyCredentialOperation, credentialInventory, CredentialError } from "../../lib/chain/credentials.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";

const VALUE_KEYS = ["value", "secret", "key", "api_key", "apiKey", "token", "password", "credential", "credential_value"];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
async function readBody(request) { try { return await request.json(); } catch { return {}; } }
function carriesValue(b) { return VALUE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(b || {}, k)); }
async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    // A step-up refusal (required or unavailable) is the library's body, flat, as users.js answers it.
    if (e instanceof CredentialError && (e.code === "step_up_required" || e.code === "step_up_unavailable") && e.detail && typeof e.detail === "object") return json(e.detail, e.status);
    if (e instanceof CredentialError) return json({ success: false, error: e.code, detail: e.status < 500 ? e.detail : undefined }, e.status);
    throw e;
  }
}

export async function handleAdminCredentialInventory(request, env) {
  const auth = await requirePermission(request, env, "registry.read");
  if (auth instanceof Response) return auth;
  return json({ success: true, credentials: await credentialInventory(env.HEALTH_DB) });
}

export async function handleAdminCredentialAdd(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const b = await readBody(request);
  if (carriesValue(b)) return json({ success: false, error: "credential_value_not_accepted" }, 400);
  return guarded(async () => json({ success: true, ...(await addCredential(env, auth, {
    endpointId: b.endpoint_id, ref: b.ref, secretName: b.secret_name, envClass: b.env_class,
    expiresAt: b.expires_at == null ? null : Number(b.expires_at),
  }, { reason: b.reason, request, stepUpGrant: readStepUpGrant(request, b) })) }, 201));
}

export async function handleAdminCredentialOperation(request, env, ref, op) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const b = await readBody(request);
  if (carriesValue(b)) return json({ success: false, error: "credential_value_not_accepted" }, 400);
  return guarded(async () => json({ success: true, ...(await applyCredentialOperation(env, auth, ref, op, {
    reason: b.reason, request, stepUpGrant: readStepUpGrant(request, b),
  })) }));
}
