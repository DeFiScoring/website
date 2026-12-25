/* DeFiScoring – Admin: source enrollment (#214)
 *
 *   GET  /api/admin/nodes                         registry.read  endpoints with workflow state and allocation
 *   GET  /api/admin/nodes/{id}                    registry.read  summary + transition history
 *   POST /api/admin/nodes                         (lib)          register { provider_id, chain_id, capabilities, ... , reason }
 *   POST /api/admin/nodes/{id}/{op}               (lib)          op ∈ start-verification | approve-canary | increase |
 *                                                                roll-back | quarantine | retire   { reason, step_up_grant?, to_zero? }
 *
 * Verification probes and shadow runs need an adapter for the endpoint, which
 * the scoped HTTPS adapter (#212) and connector (#213) provide; until then they
 * are library calls (worker/lib/chain/enrollment.js) used by tests and the
 * simulator.
 *
 * worker/index.js serves the two GET routes. The POST routes are not served:
 * they need a step-up grant, and the challenge routes that issue one (#242)
 * are not served either.
 */

import { requirePermission, requirePrincipal, checkActions, readStepUpGrant } from "../../lib/admin.js";
import { register, applyNodeOperation, isNodeOperation, nodeOperationPermission, endpointSummary, history, workflowState, EnrollmentError } from "../../lib/chain/enrollment.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
async function readBody(request) { try { return await request.json(); } catch { return {}; } }
const schemaMissing = (e) => /no such (table|column)/i.test(String((e && e.message) || ""));
async function guarded(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    // A step-up refusal (required or unavailable) is the library's body, flat, as users.js answers it.
    if (e instanceof EnrollmentError && (e.code === "step_up_required" || e.code === "step_up_unavailable") && e.detail && typeof e.detail === "object") return json(e.detail, e.status);
    if (e instanceof EnrollmentError) return json({ success: false, error: e.code, detail: e.detail || undefined }, e.status);
    // A database without the registry migrations (0017, 0035, 0038) has no answer to give. Say so: an
    // empty list would read as "no nodes".
    if (schemaMissing(e)) return json({ success: false, error: "registry_unavailable" }, 503);
    throw e;
  }
}

export async function handleAdminNodesList(request, env) {
  const auth = await requirePermission(request, env, "registry.read");
  if (auth instanceof Response) return auth;
  return guarded(async () => {
    const rows = (await env.HEALTH_DB.prepare(
      // owner_class (from the provider) and hosting (0038) let the console tell owner
      // nodes from managed sources; without them it must not claim either (S08-N29).
      "SELECT e.id, e.provider_id, e.chain_id, e.enrollment_state, e.last_verification, e.traffic_bps, e.version, e.last_verified_at, e.hosting, p.owner_class " +
      "FROM provider_endpoints e LEFT JOIN providers p ON p.id = e.provider_id ORDER BY e.chain_id, e.priority, e.id"
    ).all()).results || [];
    return json({ success: true, endpoints: rows.map((r) => ({ ...r, state: workflowState(r) })) });
  });
}

export async function handleAdminNodeDetail(request, env, endpointId) {
  const auth = await requirePermission(request, env, "registry.read");
  if (auth instanceof Response) return auth;
  try { endpointId = decodeURIComponent(endpointId); } catch { return json({ success: false, error: "endpoint_not_found" }, 404); }
  return guarded(async () => json({ success: true, endpoint: await endpointSummary(env.HEALTH_DB, endpointId), history: await history(env.HEALTH_DB, endpointId) }));
}

export async function handleAdminNodeRegister(request, env) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const b = await readBody(request);
  return guarded(async () => json({ success: true, ...(await register(env, auth, {
    id: b.id, providerId: b.provider_id, chainId: b.chain_id, capabilities: b.capabilities, locatorRef: b.locator_ref,
    rate: b.rate, region: b.region, costClass: b.cost_class, unitCostMicros: b.unit_cost_micros, priority: b.priority,
  }, { reason: b.reason, request, stepUpGrant: readStepUpGrant(request, b) })) }, 201));
}

export async function handleAdminNodeTransition(request, env, endpointId, op) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  // The operation name comes from the URL: resolve it as an own key only, and
  // authorize its permission before the body is read or anything dispatches
  // (S12 criteria 42/48). The library authorizes again.
  if (!isNodeOperation(op)) return json({ success: false, error: "unknown_operation" }, 404);
  const denied = checkActions(auth, nodeOperationPermission(op), { endpoint_id: endpointId });
  if (denied) return denied;
  const b = await readBody(request);
  return guarded(async () => json({ success: true, ...(await applyNodeOperation(env, auth, endpointId, op, {
    reason: b.reason, request, stepUpGrant: readStepUpGrant(request, b), toZero: b.to_zero === true,
  })) }));
}
