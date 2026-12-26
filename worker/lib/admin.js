/* DeFiScoring – Admin middleware + audit log helper
 *
 * `requireAdmin(request, env)` is the SIWE-based gate for every /api/admin/*
 * handler. It piggybacks on the existing `requireSession` flow (HMAC-signed
 * `ds_session` cookie → sessions row → users row) and then checks the
 * `users.is_admin` column. The legacy `Authorization: Bearer <ADMIN_TOKEN>`
 * gate (used by /api/intel/*) stays in place — this module is purely additive.
 *
 * `recordAudited(env, …)` commits an admin mutation together with its audit
 * row (lib/audit.js, #236): if the record cannot be written, the change does
 * not happen and the caller answers 503. `auditLog` is the old best-effort
 * writer, kept only for non-critical callers.
 */

import { requireSession } from "./auth.js";
import { ACTIONS, buildAuditRow, commitAudited, requireReason } from "./audit.js";
import { authorize, PERMISSIONS } from "./permissions.js";
import { loadAssignments, expireDue, withActorRole } from "./roles.js";
import { identityGate } from "./identity-store.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

function utf8(s) { return new TextEncoder().encode(s); }
function bytesToHex(arr) {
  return Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function forbidden(reason) {
  return new Response(
    JSON.stringify({ success: false, error: "forbidden", reason }),
    { status: 403, headers: { "content-type": "application/json" } },
  );
}

/**
 * Resolve the calling admin. Returns `{ user, session }` or a `Response`
 * (401 if no session, 403 if signed in but not admin).
 */
export async function requireAdmin(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  if (!auth.user || auth.user.is_admin !== 1) return forbidden("not_admin");
  return withActorRole(auth, { is_admin: 1, assignments: [] }, "legacy");
}

/**
 * The caller as a principal for authorize(): the session user, the legacy
 * flag, and (outside legacy mode) their live staff permission assignments (lib/roles.js). Expired
 * assignments met here are marked expired with an audit row.
 * Staff permissions are used only from a session signed with the account's
 * primary wallet, the wallet step-up asks for (#242). An email or Google
 * session, or one from another linked wallet, holds none.
 * Returns { user, session, principal, mode } or a 401 Response.
 */
export async function requirePrincipal(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  // Only a missing or empty setting is "legacy". Anything else that is no mode is refused by authorize().
  const mode = env.AUTHZ_MODE == null || env.AUTHZ_MODE === "" ? "legacy" : env.AUTHZ_MODE;
  const principal = { id: auth.user.id, is_admin: auth.user.is_admin, assignments: [] };
  if (mode !== "legacy") {
    const now = Date.now();
    await expireDue(env, auth.user.id, now).catch(() => {});
    const held = await loadAssignments(env.HEALTH_DB, auth.user.id);
    const primary = auth.user.primary_wallet, used = auth.session.wallet_address;
    if (primary && used && primary.toLowerCase() === used.toLowerCase()) principal.assignments = held;
    else if (held.length) principal.withheld = "primary_wallet_session_required";
  }
  // The verified identity link (#238). Null, and no read, while it is not required.
  const link = await identityGate(env, { principalId: auth.user.id, sessionId: auth.session.id });
  if (link) principal.identity_link = link;
  return { ...withActorRole(auth, principal, mode), principal, mode };
}

/**
 * Check one or more actions for an already-resolved principal. Returns null
 * when every action is allowed, or a 403 Response naming the first refusal.
 */
export function checkActions(auth, actions, resource = {}) {
  for (const action of [].concat(actions)) {
    if (!PERMISSIONS[action]) return forbidden("unknown_action");
    const d = authorize(auth.principal, action, resource, { mode: auth.mode });
    if (d.disagreement) {
      console.warn("[authz] dual-mode disagreement", JSON.stringify({ action, principal: auth.principal.id, reason: d.reason }));
    }
    if (d.identity_link_warning) {
      console.warn("[identity] would refuse", JSON.stringify({ action, principal: auth.principal.id, reason: d.identity_link_warning }));
    }
    if (!d.allow) return forbidden(auth.principal.withheld || d.reason);
  }
  return null;
}

/**
 * The gate every /api/admin/* handler calls with its explicit action
 * (#239): 401 without a session, 403 when the action is not permitted in
 * the current AUTHZ_MODE. Returns the auth context on success.
 */
export async function requirePermission(request, env, action, resource = {}) {
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const denied = checkActions(auth, action, resource);
  return denied || auth;
}

/**
 * Hash an IP for audit log storage. Same posture as `worker/index.js`'s
 * rate-limit IP hashing — pepper is `IP_HASH_PEPPER`. Returns null if no
 * pepper is configured (audit log keeps working, just without IP).
 */
function hashIp(env, request) {
  if (!env.IP_HASH_PEPPER) return null;
  const ip = request.headers.get("cf-connecting-ip")
          || request.headers.get("x-forwarded-for")
          || "";
  if (!ip) return null;
  return bytesToHex(hmac(sha256, utf8(env.IP_HASH_PEPPER), utf8(ip.split(",")[0].trim())));
}

/**
 * Record one audited admin mutation (#236). `mutations` are prepared D1
 * statements committed in the same batch as the audit row, so the change and
 * its record land together or not at all. Throws AuditError (400 reason
 * required, 503 audit unavailable) and the caller returns it.
 *
 *   const row = await recordAudited(env, request, auth, {
 *     action: "user.patch", targetId, before, after, reason,
 *   }, [stmt1, stmt2]);
 */
export async function recordAudited(env, request, auth, { action, targetId, before, after, reason, outcome, completesId, reqId, stepUp = null }, mutations = []) {
  const row = buildAuditRow(env, {
    actor: auth.user, action, targetId, before, after,
    reason: requireReason(action, reason), outcome, completesId, request, reqId,
    ipHash: request ? hashIp(env, request) : null,
    stepUp: stepUp ? stepUp.audit : null,
  });
  // A step-up grant (#242) is consumed in the same batch: if it is no longer
  // valid the trigger aborts the change and its audit row together.
  const all = stepUp ? [stepUp.consume(env.HEALTH_DB, row.request_id, row.created_at), ...mutations] : mutations;
  return commitAudited(env, row, all);
}

/** The audit reason a client sent: JSON body `reason`, else `x-audit-reason`. */
export function readStepUpGrant(request, body) {
  if (body && typeof body.step_up_grant === "string") return body.step_up_grant;
  return request.headers.get("x-step-up-grant") || null;
}

export function readReason(request, body) {
  if (body && typeof body.reason === "string") return body.reason;
  return request.headers.get("x-audit-reason") || "";
}

/**
 * Legacy best-effort writer, kept for callers outside the admin handlers.
 * Now writes a chained row through lib/audit.js; still never throws, so it
 * must not be used for critical mutations (use recordAudited).
 */
export async function auditLog(env, { actor, action, targetId, before, after, request } = {}) {
  if (!env.HEALTH_DB || !actor || !action || !ACTIONS[action]) return;
  try {
    await commitAudited(env, buildAuditRow(env, {
      actor, action, targetId, before, after, request,
      ipHash: request ? hashIp(env, request) : null,
    }));
  } catch (e) {
    console.warn("[auditLog] failed:", e && e.message ? e.message : String(e));
  }
}
