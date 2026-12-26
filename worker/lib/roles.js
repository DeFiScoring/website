// worker/lib/roles.js
// ----------------------------------------------------------------------------
// Role assignments (#239): reading a principal's assignments, and the
// audited lifecycle — grant, change, revoke, expire. Every transition commits
// with its audit row (lib/audit.js) or not at all. The decision itself is in
// lib/permissions.js.
// ----------------------------------------------------------------------------

import { newId } from "./auth.js";
import { ROLES, authorize } from "./permissions.js";
import { buildAuditRow, commitAudited, requireReason, redactText, AuditError, verifyAuditChain } from "./audit.js";
import { checkStepUp } from "./step-up.js";

export const SYSTEM_EXPIRY_ACTOR = Object.freeze({ id: "system:expiry", primary_wallet: null, role: "system" });

/**
 * The role in force for an audit row (admin_audit_log.actor_role, #236):
 *   legacy: "legacy_admin" for the flag holder, else null;
 *   roles:  the live assignments' role ids, sorted and joined with "+";
 *   dual:   both, since both had to allow.
 * Null means no role was in force (the request is then refused anyway).
 */
export function actorRoleOf(principal, mode) {
  const roles = [...new Set((principal.assignments || []).map((a) => a.role_id))].sort();
  const flag = principal.is_admin === 1 ? "legacy_admin" : null;
  if (mode === "roles") return roles.join("+") || null;
  if (mode === "dual") return [...roles, ...(flag ? [flag] : [])].join("+") || null;
  return flag;
}

/** The auth context with the audit actor's role in force attached (auth.user.role). */
export function withActorRole(auth, principal, mode) {
  return { ...auth, user: { ...auth.user, role: actorRoleOf(principal, mode) } };
}

export async function loadAssignments(db, principalId) {
  const r = await db.prepare(
    `SELECT id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, revoked_at, reason
       FROM role_assignments WHERE principal_id = ? AND status = 'active' ORDER BY granted_at`
  ).bind(principalId).all();
  return r.results || [];
}

function snapshot(a) {
  if (!a) return null;
  let scope = null;
  try { scope = a.scope_json ? JSON.parse(a.scope_json) : null; } catch { scope = { invalid: true }; }
  return { principal_id: a.principal_id, role_id: a.role_id, scope, expires_at: a.expires_at ?? null, status: a.status };
}

/**
 * Mark the principal's active assignments whose expiry has passed as
 * `expired`, one audited transition each. Authorization never depends on
 * this having run (authorizeRoles checks expires_at itself); it makes the
 * expiry visible in the audit log at the first request that meets it.
 */
export async function expireDue(env, principalId, now = Date.now()) {
  const db = env.HEALTH_DB;
  const due = (await db.prepare(
    "SELECT * FROM role_assignments WHERE principal_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?"
  ).bind(principalId, now).all()).results || [];
  for (const a of due) {
    const row = buildAuditRow(env, {
      actor: SYSTEM_EXPIRY_ACTOR, action: "role.expire", targetId: a.id,
      before: snapshot(a), after: { ...snapshot(a), status: "expired" },
      reason: "assignment reached expires_at", now,
    });
    await commitAudited(env, row, [
      db.prepare("UPDATE role_assignments SET status = 'expired' WHERE id = ? AND status = 'active'").bind(a.id),
    ]).catch(() => {});   // the decision already refuses it; a missed record retries next request
  }
  return due.length;
}

class RoleError extends Error {
  constructor(code, status = 400, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}
export { RoleError };

// Aborts the batch (AuditError version_conflict) unless the statement before it changed `n` rows (migration 0035).
const casGuard = (db, n) => db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = ?").bind(n);

function validScope(scope) {
  if (scope == null) return null;
  if (typeof scope !== "object" || Array.isArray(scope)) throw new RoleError("invalid_scope");
  for (const [k, v] of Object.entries(scope)) {
    if (!/^[a-z_]{1,32}$/.test(k)) throw new RoleError("invalid_scope");
    const ok = (x) => typeof x === "string" && x.length > 0 && x.length <= 64;
    if (!(ok(v) || (Array.isArray(v) && v.length && v.every(ok)))) throw new RoleError("invalid_scope");
  }
  return JSON.stringify(scope);
}

// Step-up (#242): after authorization, before any write. Returns the
// consumption to batch with the change, or null when not enforced.
async function stepUpFor(env, actor, action, resource, payload, grantId, now) {
  const su = await checkStepUp(env, { principal: actor, action, resource, payload, grantId, now });
  if (!su.required) return null;
  if (!su.ok) throw new RoleError(su.body.error, su.status, su.body);
  return su;
}

/**
 * Grant `roleId` to `principalId`. The caller must hold roles.grant in the
 * current AUTHZ_MODE; a principal cannot grant to themselves.
 */
export async function grantRole(env, { actor, actorPrincipal, request, principalId, roleId, scope = null, expiresAt = null, reason, mode, now = Date.now(), stepUpGrant = null }) {
  const db = env.HEALTH_DB;
  const decision = authorize(actorPrincipal, "roles.grant", { principal_id: principalId }, { mode, now });
  if (!decision.allow) throw new RoleError("forbidden", 403, decision.reason);
  if (typeof roleId !== "string" || !Object.hasOwn(ROLES, roleId)) throw new RoleError("unknown_role");
  if (expiresAt != null && !(Number.isSafeInteger(expiresAt) && expiresAt > now)) throw new RoleError("invalid_expiry");
  const target = await db.prepare("SELECT id, primary_wallet FROM users WHERE id = ?").bind(principalId).first();
  if (!target) throw new RoleError("principal_not_found", 404);
  // Staff permissions work only from the primary wallet (requirePrincipal), so an account without one could never use the role.
  if (!target.primary_wallet) throw new RoleError("primary_wallet_required", 409);
  const scopeJson = validScope(scope);
  const dup = await db.prepare(
    "SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = ? AND COALESCE(scope_json,'') = COALESCE(?, '') AND status = 'active'"
  ).bind(principalId, roleId, scopeJson).first();
  if (dup) throw new RoleError("already_granted", 409);
  const why = requireReason("role.grant", reason);
  const su = await stepUpFor(env, actor, "roles.grant", { principal_id: principalId },
    { role_id: roleId, scope: scopeJson, expires_at: expiresAt }, stepUpGrant, now);
  const id = newId();
  const a = { id, principal_id: principalId, role_id: roleId, scope_json: scopeJson, status: "active", expires_at: expiresAt };
  const row = buildAuditRow(env, {
    actor, action: "role.grant", targetId: id, before: null, after: snapshot(a),
    reason: why, request, now, stepUp: su ? su.audit : null,
  });
  try {
    await commitAudited(env, row, [...(su ? [su.consume(db, row.request_id, now)] : []), db.prepare(
      `INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`
    ).bind(id, principalId, roleId, scopeJson, String(actor.id), now, expiresAt, redactText(why))]);
  } catch (e) {
    if (e instanceof AuditError) {
      const live = await db.prepare(
        "SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = ? AND COALESCE(scope_json,'') = COALESCE(?, '') AND status = 'active'"
      ).bind(principalId, roleId, scopeJson).first();
      if (live) throw new RoleError("already_granted", 409);
    }
    throw e;
  }
  return a;
}

async function transition(env, { actor, actorPrincipal, request, assignmentId, reason, mode, now = Date.now(), stepUpGrant = null }, permission, auditAction, patch, stepUpPayload = {}) {
  const db = env.HEALTH_DB;
  const cur = await db.prepare("SELECT * FROM role_assignments WHERE id = ?").bind(assignmentId).first();
  if (!cur) {
    // Only someone who may make the change learns that the assignment does not exist.
    const may = authorize(actorPrincipal, permission, {}, { mode, now });
    throw may.allow ? new RoleError("assignment_not_found", 404) : new RoleError("forbidden", 403, may.reason);
  }
  const decision = authorize(actorPrincipal, permission, { principal_id: cur.principal_id }, { mode, now });
  if (!decision.allow) throw new RoleError("forbidden", 403, decision.reason);
  if (cur.status !== "active") throw new RoleError("assignment_not_active", 409);
  const next = { ...cur, ...patch };
  const why = requireReason(auditAction, reason);
  const su = await stepUpFor(env, actor, permission, { assignment_id: assignmentId }, stepUpPayload, stepUpGrant, now);
  const row = buildAuditRow(env, {
    actor, action: auditAction, targetId: assignmentId, before: snapshot(cur), after: snapshot(next),
    reason: why, request, now, stepUp: su ? su.audit : null,
  });
  const sets = Object.keys(patch).map((k) => `${k} = ?`).join(", ");
  await commitAudited(env, row, [...(su ? [su.consume(db, row.request_id, now)] : []), db.prepare(
    `UPDATE role_assignments SET ${sets} WHERE id = ? AND status = 'active' AND scope_json IS ? AND expires_at IS ?`
  ).bind(...Object.values(patch), assignmentId, cur.scope_json ?? null, cur.expires_at ?? null),
  casGuard(db, 1),   // changed meanwhile: neither the change nor its audit row is stored
  ...(patch.status === "revoked" ? endPrincipalAccess(db, cur.principal_id) : [])]);
  return next;
}

/**
 * Revocation is immediate (#243): the principal's sessions end and any
 * step-up challenge or grant they hold becomes unusable, in the same batch
 * as the revocation and its audit row.
 */
export function endPrincipalAccess(db, principalId) {
  return [
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(principalId),
    db.prepare("UPDATE step_up_grants SET status = 'cancelled' WHERE principal_id = ? AND status IN ('challenged','verified')").bind(principalId),
  ];
}

/**
 * Revoke every active assignment of a principal in one audited batch. The
 * last-owner guard (migration 0031) applies to each row, so this is refused
 * with 409 if it would leave no durable owner.
 */
export async function revokeAllRoles(env, { actor, actorPrincipal, request, principalId, reason, mode, now = Date.now(), stepUpGrant = null }) {
  const db = env.HEALTH_DB;
  const decision = authorize(actorPrincipal, "roles.revoke", { principal_id: principalId }, { mode, now });
  if (!decision.allow) throw new RoleError("forbidden", 403, decision.reason);
  const live = (await db.prepare("SELECT * FROM role_assignments WHERE principal_id = ? AND status = 'active' ORDER BY id")
    .bind(principalId).all()).results || [];
  if (!live.length) throw new RoleError("no_active_assignments", 409);
  const why = requireReason("role.revoke_all", reason);
  const su = await stepUpFor(env, actor, "roles.revoke", { principal_id: principalId }, { all: true }, stepUpGrant, now);
  const [sessions, grants] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(principalId).first(),
    db.prepare("SELECT COUNT(*) AS n FROM step_up_grants WHERE principal_id = ? AND status IN ('challenged','verified')").bind(principalId).first(),
  ]);
  const row = buildAuditRow(env, {
    actor, action: "role.revoke_all", targetId: principalId,
    before: { principal_id: principalId, role_ids: live.map((a) => a.role_id) },
    after: { principal_id: principalId, role_ids: [], revoked: live.length, sessions_ended: sessions.n, grants_cancelled: grants.n },
    reason: why, request, now, stepUp: su ? su.audit : null,
  });
  await commitAudited(env, row, [
    ...(su ? [su.consume(db, row.request_id, now)] : []),
    db.prepare("UPDATE role_assignments SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE principal_id = ? AND status = 'active'")
      .bind(String(actor.id), now, principalId),
    casGuard(db, live.length),   // the audit row names exactly the roles that end here
    ...endPrincipalAccess(db, principalId),
  ]);
  return { principal_id: principalId, revoked: live.map((a) => a.id) };
}

/** Revoke an assignment (takes effect at the principal's next request). */
export function revokeRole(env, opts) {
  return transition(env, opts, "roles.revoke", "role.revoke",
    { status: "revoked", revoked_by: String(opts.actor.id), revoked_at: opts.now ?? Date.now() });
}

/** Change an active assignment's expiry or scope. */
export function changeRole(env, opts) {
  const patch = {};
  const now = opts.now ?? Date.now();
  if ("expiresAt" in opts) {
    if (opts.expiresAt != null && !(Number.isSafeInteger(opts.expiresAt) && opts.expiresAt > now)) throw new RoleError("invalid_expiry");
    patch.expires_at = opts.expiresAt;
  }
  if ("scope" in opts) patch.scope_json = validScope(opts.scope);
  if (!Object.keys(patch).length) throw new RoleError("empty_change");
  return transition(env, opts, "roles.grant", "role.change", patch, patch);
}

/**
 * Re-apply recorded revocations after a database restore (S08-25).
 *
 * Restoring role_assignments from a backup taken before a revocation brings
 * the revoked row back as `active`. The audit log is append-only and
 * hash-chained (#357), so it, not the restored table, is the record of what
 * was revoked: every `role.revoke` names its assignment, and every
 * `role.revoke_all` revoked all of a principal's assignments granted before
 * it. Any such assignment found active is lowered to `revoked` (with the
 * original revoker and time), the principal's sessions and step-up grants
 * end, and each lowering is audited as `role.restore_guard` by
 * `system:restore-guard`. Idempotent: a second run finds nothing to lower.
 *
 * The audit log is the record this trusts, so it is checked first and the
 * guard refuses, changing nothing, when:
 *   - audit_chain_invalid: the hash chain does not verify;
 *   - audit_behind_data: a role assignment was granted or revoked after the
 *     newest audit row, i.e. the log is older than the data it guards (a
 *     truncated tail still verifies as a chain, so this is checked apart).
 * A restore that rolls back the log and the assignments to the same point is
 * consistent and cannot be detected here; it is a full rollback for the owner.
 */
export async function reapplyRevocationsAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB;
  const actor = { id: "system:restore-guard", role: "system" };
  const chain = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results || [];
  const verified = verifyAuditChain(chain);
  if (!verified.ok) return { refused: "audit_chain_invalid", problems: verified.problems, checked: 0, lowered: [] };
  const newestAudit = (await db.prepare("SELECT MAX(created_at) AS t FROM admin_audit_log").first())?.t ?? null;
  const newestData = (await db.prepare("SELECT MAX(MAX(granted_at, COALESCE(revoked_at, 0))) AS t FROM role_assignments").first())?.t ?? null;
  if (newestData != null && (newestAudit == null || newestData > newestAudit)) {
    return { refused: "audit_behind_data", newest_audit_at: newestAudit, newest_assignment_change_at: newestData, checked: 0, lowered: [] };
  }
  const revokes = (await db.prepare(
    "SELECT action, target_id, actor_id, created_at FROM admin_audit_log WHERE action IN ('role.revoke', 'role.revoke_all') AND outcome = 'succeeded' ORDER BY created_at"
  ).all()).results || [];
  const lowered = [], needs_owner_decision = [];
  for (const r of revokes) {
    const rows = r.action === "role.revoke"
      ? (await db.prepare("SELECT * FROM role_assignments WHERE id = ? AND status = 'active'").bind(r.target_id).all()).results || []
      : (await db.prepare("SELECT * FROM role_assignments WHERE principal_id = ? AND status = 'active' AND granted_at <= ?").bind(r.target_id, r.created_at).all()).results || [];
    for (const cur of rows) {
      const after = { ...snapshot(cur), status: "revoked", revoked_by_audit: r.action, revoked_at: r.created_at };
      const row = buildAuditRow(env, {
        actor, action: "role.restore_guard", targetId: cur.id, before: snapshot(cur), after,
        reason: `restored row was active; ${r.action} at ${r.created_at} by ${r.actor_id} re-applied`, request, now,
      });
      try {
        await commitAudited(env, row, [
          db.prepare("UPDATE role_assignments SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE id = ? AND status = 'active'")
            .bind(String(r.actor_id), r.created_at, cur.id),
          ...endPrincipalAccess(db, cur.principal_id),
        ]);
      } catch (e) {
        // The restore lost every other owner. One such row must not stop the rest.
        if (!(e instanceof AuditError && e.code === "last_owner")) throw e;
        await db.batch(endPrincipalAccess(db, cur.principal_id));
        needs_owner_decision.push({ assignment_id: cur.id, principal_id: cur.principal_id, by: r.action, refused: "last_owner", access_ended: true });
        continue;
      }
      lowered.push({ assignment_id: cur.id, principal_id: cur.principal_id, role_id: cur.role_id, by: r.action });
    }
  }
  const changes = await reapplyRoleChanges(env, { actor, request, now });
  return { checked: revokes.length, lowered, narrowed: changes.narrowed, needs_owner_decision: [...needs_owner_decision, ...changes.needs_owner_decision] };
}

/** Is every place `a` allows also allowed by `b`? Null allows everything. */
function scopeWithin(a, b) {
  if (b == null) return true;
  if (a == null) return false;
  return Object.entries(b).every(([k, v]) => k in a && [].concat(a[k]).every((x) => [].concat(v).includes(x)));
}

/**
 * The newest audited expiry and scope of each live assignment. A restored row
 * that reaches further is narrowed to them; one that is as narrow, or
 * narrower, is left alone. Two scopes of which neither contains the other are
 * for the owner to decide, and the person's sessions end meanwhile.
 */
async function reapplyRoleChanges(env, { actor, request, now }) {
  const db = env.HEALTH_DB, narrowed = [], needs_owner_decision = [], last = new Map();
  const rows = (await db.prepare(
    "SELECT chain_seq, target_id, created_at, after_json FROM admin_audit_log WHERE action = 'role.change' AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq"
  ).all()).results || [];
  for (const r of rows) last.set(String(r.target_id), r);
  for (const [id, r] of last) {
    const cur = await db.prepare("SELECT * FROM role_assignments WHERE id = ? AND status = 'active'").bind(id).first();
    let want = null; try { want = JSON.parse(r.after_json); } catch { want = null; }
    if (!cur || !want) continue;
    const have = snapshot(cur), next = {};
    if (want.expires_at != null && (have.expires_at == null || have.expires_at > want.expires_at)) next.expires_at = want.expires_at;
    if (!scopeWithin(have.scope, want.scope ?? null)) {
      if (scopeWithin(want.scope, have.scope)) next.scope_json = JSON.stringify(want.scope);
      else needs_owner_decision.push({ assignment_id: id, principal_id: cur.principal_id, by: "role.change", refused: "scope_differs", access_ended: true });
    }
    const ends = endPrincipalAccess(db, cur.principal_id);
    if (!Object.keys(next).length) {
      if (needs_owner_decision.at(-1)?.assignment_id === id) await db.batch(ends);
      continue;
    }
    const row = buildAuditRow(env, {
      actor, action: "role.restore_guard", targetId: id, before: have, after: { ...snapshot({ ...cur, ...next }), by_audit_seq: r.chain_seq },
      reason: `restored row reached further; role.change at ${r.created_at} re-applied`, request, now,
    });
    const keys = Object.keys(next);
    try {
      await commitAudited(env, row, [
        db.prepare(`UPDATE role_assignments SET ${keys.map((k) => k + " = ?").join(", ")} WHERE id = ? AND status = 'active'`).bind(...Object.values(next), id), ...ends,
      ]);
      narrowed.push({ assignment_id: id, principal_id: cur.principal_id, fields: keys, by_audit_seq: r.chain_seq });
    } catch (e) {
      if (!(e instanceof AuditError && e.code === "last_owner")) throw e;
      await db.batch(ends);
      needs_owner_decision.push({ assignment_id: id, principal_id: cur.principal_id, by: "role.change", refused: "last_owner", access_ended: true });
    }
  }
  return { narrowed, needs_owner_decision };
}
