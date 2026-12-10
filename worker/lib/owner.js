// worker/lib/owner.js
// ----------------------------------------------------------------------------
// Owner lifecycle (#243). Design: docs/owner-lifecycle.md.
//
// Bootstrap ceremony: the first owner of an environment is enrolled once,
// explicitly and on the record. The candidate is *nominated* by
// configuration (ADMIN_BOOTSTRAP_ADDRESS, the value that today grants the
// legacy admin flag at row creation); nomination alone grants nothing. The
// nominee completes the ceremony by stepping up — signing a statement of this
// exact enrollment — and the owner assignment, the once-per-environment
// record and the audit row commit in one batch. A second attempt is refused
// by the database and audited.
//
// The last-owner guard lives in the database (migration 0031); this module
// only reports status and offers a preflight for paths that do several
// independent writes (account deletion), so they can refuse before the first.
//
// Recovery (lost/compromised key, unavailable owner) needs the private record
// (#237) and verified identity links (#238) and is not implemented here.
// ----------------------------------------------------------------------------

import { newId } from "./auth.js";
import { buildAuditRow, commitAudited, requireReason, AuditError } from "./audit.js";
import { checkStepUp } from "./step-up.js";

export const BOOTSTRAP_ACTION = "roles.grant";   // stepped up as a grant of `owner` to oneself
export const bootstrapResource = (principalId) => ({ principal_id: String(principalId) });
export const BOOTSTRAP_ACTOR_ROLE = "bootstrap_nominee";
export const BOOTSTRAP_PAYLOAD = Object.freeze({ role_id: "owner", bootstrap: true });

export class OwnerError extends Error {
  constructor(code, status = 400, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}

const DURABLE = `a.role_id = 'owner' AND a.status = 'active' AND a.expires_at IS NULL AND a.scope_json IS NULL AND u.suspended_at IS NULL`;

/** uninitialised | one_owner | multiple_owners, with the bootstrap record. */
export async function ownerStatus(env) {
  const db = env.HEALTH_DB;
  const scope = env.AUDIT_ENV || null;
  const [owners, boot] = await Promise.all([
    db.prepare(`SELECT a.principal_id FROM role_assignments a JOIN users u ON u.id = a.principal_id WHERE ${DURABLE}`).all(),
    scope ? db.prepare("SELECT env, principal_id, completed_at FROM owner_bootstrap WHERE env = ?").bind(scope).first() : null,
  ]);
  const n = new Set((owners.results || []).map((r) => r.principal_id)).size;
  return { state: n === 0 ? "uninitialised" : n === 1 ? "one_owner" : "multiple_owners", durableOwners: n, bootstrap: boot || null, env: scope };
}

/**
 * Would removing this principal (account deletion, suspension) leave no
 * durable owner? Paths with several independent writes call this first; the
 * database triggers refuse the decisive write regardless.
 */
export async function wouldRemoveLastOwner(db, principalId) {
  const mine = await db.prepare(`SELECT 1 AS x FROM role_assignments a JOIN users u ON u.id = a.principal_id WHERE a.principal_id = ? AND ${DURABLE}`).bind(principalId).first();
  if (!mine) return false;
  const others = await db.prepare(`SELECT 1 AS x FROM role_assignments a JOIN users u ON u.id = a.principal_id WHERE a.principal_id <> ? AND ${DURABLE}`).bind(principalId).first();
  return !others;
}

/** Is `user` the nominee, and may the ceremony run here now? */
export async function bootstrapEligibility(env, user) {
  if (!env.AUDIT_ENV) return { ok: false, code: "environment_unspecified", status: 503 };
  const nominee = String(env.ADMIN_BOOTSTRAP_ADDRESS || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(nominee)) return { ok: false, code: "no_nominee_configured", status: 503 };
  if (!user || String(user.primary_wallet || "").toLowerCase() !== nominee) return { ok: false, code: "not_nominated", status: 403 };
  const st = await ownerStatus(env);
  if (st.bootstrap || st.state !== "uninitialised") return { ok: false, code: "already_bootstrapped", status: 409 };
  return { ok: true };
}

/**
 * Complete the ceremony. Requires the nominee's step-up grant for
 * roles.grant / { principal_id: self } / { role_id: "owner", bootstrap: true },
 * always — whatever STEP_UP_ENFORCE says.
 */
export async function bootstrapOwner(env, { user, reason, stepUpGrant, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  // The nominee holds no role until the ceremony completes; record that
  // explicitly so a NULL actor_role keeps meaning "written before #292".
  if (user) user = { ...user, role: user.role || BOOTSTRAP_ACTOR_ROLE };
  const why = requireReason("owner.bootstrap", reason);
  const elig = await bootstrapEligibility(env, user);
  if (!elig.ok) {
    if (elig.code === "already_bootstrapped" || elig.code === "not_nominated") {
      await commitAudited(env, buildAuditRow(env, {
        actor: user, action: "owner.bootstrap", targetId: user && user.id, outcome: "failed",
        after: { error: elig.code, env: env.AUDIT_ENV || null }, reason: (why || "") + " [refused: " + elig.code + "]", request, now,
      }), []).catch(() => {});
    }
    throw new OwnerError(elig.code, elig.status);
  }
  const su = await checkStepUp(env, {
    principal: user, action: BOOTSTRAP_ACTION, resource: bootstrapResource(user.id), payload: BOOTSTRAP_PAYLOAD,
    grantId: stepUpGrant, now, force: true,
  });
  if (!su.ok) throw new OwnerError(su.body.error, su.status, su.body);
  const id = newId();
  const row = buildAuditRow(env, {
    actor: user, action: "owner.bootstrap", targetId: id, before: null,
    after: { principal_id: user.id, role_id: "owner", scope: null, expires_at: null, status: "active", env: env.AUDIT_ENV },
    reason: why, request, now, stepUp: su.audit,
  });
  await commitAudited(env, row, [
    su.consume(db, row.request_id, now),
    db.prepare(`INSERT INTO owner_bootstrap (env, principal_id, assignment_id, wallet, completed_at, reason, step_up_ref)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(env.AUDIT_ENV, user.id, id, String(user.primary_wallet).toLowerCase(), now, why, su.audit.nonce_ref),
    db.prepare(`INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
                VALUES (?, ?, 'owner', NULL, 'active', ?, ?, NULL, ?)`)
      .bind(id, user.id, "bootstrap:" + user.id, now, why),
  ]);
  return { assignment_id: id, env: env.AUDIT_ENV, principal_id: user.id };
}

export { AuditError };
