// After an offline restore of D1 (S08-25/N50): re-apply what the durable
// audit log (#357) says was revoked or ended, for role assignments and
// credential references together. The audit log is the only record trusted,
// so it is checked first; when it cannot be trusted nothing is changed.
//
// Refusals, changing nothing:
//   audit_chain_invalid  the hash chain does not verify;
//   audit_behind_data    a role assignment or credential reference changed
//                        after the newest audit row: the log is older than the
//                        data it guards (a truncated tail still verifies).
// A log rolled back to the same point as both tables is consistent and cannot
// be detected here; that is a full rollback, for the owner to decide.
//
// Owner recovery (#243), when its table exists: a restore must not undo a
// recovery's revocation of the subject owner, and must not reopen a request
// that was cancelled or completed. Both come from the audit log. The guard
// only ever lowers: it never re-grants the beneficiary's owner assignment.
// If revoking the subject would leave no owner (the restore lost the
// beneficiary's grant), the revocation is refused by the last-owner guard.
// The subject's sessions and step-up grants are still ended, and the result
// is reported as an owner decision.
//
// No caller in the worker: an explicit owner step after a restore.
import { verifyAuditChain, buildAuditRow, commitAudited, AuditError } from "./audit.js";
import { reapplyRevocationsAfterRestore, endPrincipalAccess } from "./roles.js";
import { reapplyCredentialEndsAfterRestore } from "./chain/credentials.js";
import { endpointUpdateStatements } from "./provider-registry.js";
import { recoveryAuditRow } from "./owner.js";
import { identityStoreReady, reapplyIdentityLinksAfterRestore } from "./identity-store.js";

// Audited change times only (last_used_at is written on use, without audit).
const NEWEST_DATA = [
  "SELECT MAX(MAX(granted_at, COALESCE(revoked_at, 0))) AS t FROM role_assignments",
  "SELECT MAX(MAX(created_at, COALESCE(verified_at, 0), COALESCE(activated_at, 0), COALESCE(last_rotated_at, 0), COALESCE(retired_at, 0), COALESCE(revoked_at, 0))) AS t FROM chain_credentials",
];

const RECOVERY_NEWEST = "SELECT MAX(MAX(requested_at, COALESCE(verified_at, 0), COALESCE(cancelled_at, 0), COALESCE(completed_at, 0))) AS t FROM owner_recovery_requests";
async function hasRecoveryStore(db) {
  return !!(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_recovery_requests'").first());
}

export async function checkAuditTrust(db) {
  const chain = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results || [];
  const v = verifyAuditChain(chain);
  if (!v.ok) return { ok: false, refused: "audit_chain_invalid", problems: v.problems };
  const newestAudit = (await db.prepare("SELECT MAX(created_at) AS t FROM admin_audit_log").first())?.t ?? null;
  let newestData = null;
  for (const q of [...NEWEST_DATA, ...((await hasRecoveryStore(db)) ? [RECOVERY_NEWEST] : []),
    ...((await identityStoreReady(db)) ? ["SELECT MAX(updated_at) AS t FROM verified_identity"] : [])]) {
    const t = (await db.prepare(q).first())?.t ?? null;
    if (t != null && (newestData == null || t > newestData)) newestData = t;
  }
  if (newestData != null && (newestAudit == null || newestData > newestAudit)) {
    return { ok: false, refused: "audit_behind_data", newest_audit_at: newestAudit, newest_change_at: newestData };
  }
  return { ok: true, chain_rows: chain.length, newest_audit_at: newestAudit };
}

export async function runRestoreGuards(env, { now = Date.now(), request = null } = {}) {
  const trust = await checkAuditTrust(env.HEALTH_DB);
  if (!trust.ok) return { ...trust, roles: null, credentials: null };
  const roles = await reapplyRevocationsAfterRestore(env, { now, request });
  const credentials = await reapplyCredentialEndsAfterRestore(env, { now, request });
  const recovery = await reapplyRecoveryAfterRestore(env, { now, request });
  const accounts = await reapplyAccountEndsAfterRestore(env, { now, request });
  const endpoints = await reapplyEndpointEndsAfterRestore(env, { now, request });
  const identity = await reapplyIdentityLinksAfterRestore(env, { now, request });
  const undecided = [roles, recovery, accounts].some((x) => x.needs_owner_decision?.length);
  return { ok: !roles.refused && !undecided, trust, roles, credentials, recovery, endpoints, accounts, identity };
}

/**
 * Accounts after a restore (call only after checkAuditTrust passed): the
 * newest succeeded `user.patch` row holds an account's last audited suspension
 * and admin flag. A restored account that was suspended, or no longer an
 * admin, is lowered to that again, with its sessions and step-up grants
 * ended. Nothing is ever raised: an account suspended in the backup and
 * reinstated since stays suspended, for the owner to lift. When no one else
 * could administer the site, the lowering is left to the owner; the account's
 * sessions still end.
 */
export async function reapplyAccountEndsAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB, out = { suspended: [], admin_removed: [], needs_owner_decision: [] }, last = new Map();
  const rows = (await db.prepare(
    "SELECT chain_seq, target_id, created_at, after_json FROM admin_audit_log WHERE action = 'user.patch' AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq"
  ).all()).results || [];
  for (const r of rows) last.set(String(r.target_id), r);
  for (const [id, r] of last) {
    let want = null; try { want = JSON.parse(r.after_json); } catch { want = null; }
    const cur = want && await db.prepare("SELECT id, is_admin, suspended_at FROM users WHERE id = ?").bind(id).first();
    if (!cur) continue;
    const next = {};
    if (want.suspended_at != null && cur.suspended_at == null) next.suspended_at = want.suspended_at;
    if (want.is_admin === 0 && cur.is_admin === 1) next.is_admin = 0;
    if (!Object.keys(next).length) continue;
    const ends = endPrincipalAccess(db, id);
    const left = (refused) => out.needs_owner_decision.push({ user_id: id, by_audit_seq: r.chain_seq, refused, access_ended: true });
    // The owner role has its own trigger (migration 0031); the older admin flag has none.
    if (cur.is_admin === 1 && cur.suspended_at == null && !(await db.prepare(
      `SELECT 1 FROM users u WHERE u.id <> ? AND u.suspended_at IS NULL AND (u.is_admin = 1 OR EXISTS (
         SELECT 1 FROM role_assignments a WHERE a.principal_id = u.id AND a.role_id = 'owner' AND a.status = 'active')) LIMIT 1`
    ).bind(id).first())) { await db.batch(ends); left("last_admin"); continue; }
    const row = buildAuditRow(env, {
      actor: { id: "system:restore-guard", role: "system" }, action: "user.restore_guard", targetId: id,
      before: { is_admin: cur.is_admin, suspended_at: cur.suspended_at }, after: { is_admin: cur.is_admin, suspended_at: cur.suspended_at, ...next, by_audit_seq: r.chain_seq },
      reason: `restored account was less restricted; user.patch at ${r.created_at} re-applied`, request, now,
    });
    try {
      await commitAudited(env, row, [
        db.prepare(`UPDATE users SET ${Object.keys(next).map((k) => k + " = ?").join(", ")} WHERE id = ?`).bind(...Object.values(next), id), ...ends,
      ]);
    } catch (e) {
      if (!(e instanceof AuditError && e.code === "last_owner")) throw e;
      await db.batch(ends); left("last_owner"); continue;
    }
    if ("suspended_at" in next) out.suspended.push({ user_id: id, by_audit_seq: r.chain_seq });
    if ("is_admin" in next) out.admin_removed.push({ user_id: id, by_audit_seq: r.chain_seq });
  }
  return out;
}

// Lowering only: retired outranks quarantined, which outranks every serving state.
const END_RANK = Object.freeze({ quarantined: 1, retired: 2 });

/**
 * Endpoints after a restore (call only after checkAuditTrust passed; S12
 * criterion 47, #257/#259). For each endpoint, the newest succeeded
 * `node.transition` audit row is its last audited workflow state. When that
 * state is `retired` or `quarantined` and the restored row is less
 * restrictive, the end is re-applied: no traffic, and for a retirement no
 * locator and no live credential reference. It never raises an endpoint: a
 * restored row that is already as restrictive, or more, is left alone, and a
 * later audited transition (say a quarantined endpoint sent back to
 * verification) is respected.
 */
export async function reapplyEndpointEndsAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB;
  const out = { retired: [], quarantined: [] };
  const actor = { id: "system:restore-guard", role: "system" };
  const rows = (await db.prepare(
    "SELECT chain_seq, target_id, created_at, after_json FROM admin_audit_log WHERE action = 'node.transition' AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq"
  ).all()).results || [];
  const last = new Map();
  for (const r of rows) {
    let a = null; try { a = JSON.parse(r.after_json); } catch { a = null; }
    if (a && typeof a.to_state === "string") last.set(String(r.target_id), { ...r, to: a.to_state });
  }
  for (const [endpointId, r] of last) {
    const want = END_RANK[r.to];
    if (!want) continue;
    const ep = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(endpointId).first();
    if (!ep || (END_RANK[ep.enrollment_state] || 0) >= want) continue;
    const patch = { enrollment_state: r.to };
    if (ep.traffic_bps !== 0) patch.traffic_bps = 0;
    if (r.to === "retired" && ep.locator_ref != null) patch.locator_ref = null;
    const live = r.to === "retired"
      ? ((await db.prepare("SELECT ref, version FROM chain_credentials WHERE endpoint_id = ? AND state IN ('pending_verification','active','retiring')").bind(endpointId).all()).results || [])
      : [];
    const why = `restored row was ${ep.enrollment_state}; node.transition to ${r.to} at ${r.created_at} re-applied`;
    const row = buildAuditRow(env, {
      actor, action: "node.restore_guard", targetId: endpointId,
      before: { from_state: ep.enrollment_state, from_bps: ep.traffic_bps, version: ep.version },
      after: { to_state: r.to, to_bps: 0, version: ep.version + 1, by_audit_seq: r.chain_seq, revoked_refs: live.map((c) => c.ref) },
      reason: why, request, now,
    });
    await commitAudited(env, row, [
      ...endpointUpdateStatements(db, { cur: ep, patch, actor: { id: actor.id, label: "restore_guard" }, reason: why, now }),
      ...live.flatMap((c) => [
        db.prepare("UPDATE chain_credentials SET state = 'revoked', revoked_at = ?, version = version + 1 WHERE ref = ? AND version = ?").bind(now, c.ref, c.version),
        db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1"),
      ]),
    ]);
    (r.to === "retired" ? out.retired : out.quarantined).push({ endpoint_id: endpointId, from: ep.enrollment_state, by_audit_seq: r.chain_seq });
  }
  return out;
}

/**
 * Recovery after a restore (call only after checkAuditTrust passed):
 *   - each completed recovery's revocation of the subject owner is re-applied;
 *   - a request the log shows cancelled or completed, but the restored row
 *     shows open, is closed as cancelled by system:restore-guard.
 */
export async function reapplyRecoveryAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB;
  const out = { revoked: [], closed: [], needs_owner_decision: [] };
  if (!(await hasRecoveryStore(db))) return { ...out, skipped: "no_recovery_store" };
  const actor = { id: "system:restore-guard", role: "system" };
  const rows = (await db.prepare(
    "SELECT action, target_id, actor_id, after_json, created_at FROM admin_audit_log WHERE action IN ('owner.recovery_complete', 'owner.recovery_cancel') AND outcome = 'succeeded' ORDER BY created_at"
  ).all()).results || [];
  for (const r of rows) {
    let after = {};
    try { after = JSON.parse(r.after_json || "{}"); } catch { after = {}; }
    for (const aid of r.action === "owner.recovery_complete" ? after.revoked_assignment_ids || [] : []) {
      const cur = await db.prepare("SELECT * FROM role_assignments WHERE id = ? AND status = 'active'").bind(String(aid)).first();
      if (!cur) continue;
      const endAccess = [
        db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(cur.principal_id),
        db.prepare("UPDATE step_up_grants SET status = 'cancelled' WHERE principal_id = ? AND status IN ('challenged','verified')").bind(cur.principal_id),
      ];
      const row = buildAuditRow(env, {
        actor, action: "role.restore_guard", targetId: cur.id,
        before: { principal_id: cur.principal_id, role_id: cur.role_id, status: cur.status },
        after: { principal_id: cur.principal_id, role_id: cur.role_id, status: "revoked", revoked_by_audit: r.action, revoked_at: r.created_at },
        reason: `restored row was active; ${r.action} ${r.target_id} at ${r.created_at} re-applied`, request, now,
      });
      try {
        await commitAudited(env, row, [
          db.prepare("UPDATE role_assignments SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE id = ? AND status = 'active'")
            .bind("recovery:" + r.target_id, r.created_at, cur.id),
          ...endAccess,
        ]);
        out.revoked.push({ assignment_id: cur.id, principal_id: cur.principal_id, by: r.target_id });
      } catch (e) {
        if (!(e instanceof AuditError && e.code === "last_owner")) throw e;
        await db.batch(endAccess);
        out.needs_owner_decision.push({ assignment_id: cur.id, principal_id: cur.principal_id, by: r.target_id, refused: "last_owner", access_ended: true });
      }
    }
    const req = await db.prepare("SELECT id, status FROM owner_recovery_requests WHERE id = ?").bind(String(r.target_id)).first();
    if (req && ["requested", "verified"].includes(req.status)) {
      const row = recoveryAuditRow(env, {
        actor, action: "owner.recovery_restore_guard", targetId: req.id, before: { status: req.status },
        after: { status: "cancelled", closed_by_audit: r.action, from_status: req.status },
        reason: `restored request was open; ${r.action} at ${r.created_at} re-applied`, request, now,
      });
      await commitAudited(env, row, [
        db.prepare("UPDATE owner_recovery_requests SET status = 'cancelled', cancelled_by = ?, cancelled_at = ? WHERE id = ? AND status IN ('requested','verified')")
          .bind("system:restore-guard", r.created_at, req.id),
      ]);
      out.closed.push({ request_id: req.id, from: req.status, by: r.action });
    }
  }
  return out;
}
