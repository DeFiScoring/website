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
import { reapplyRevocationsAfterRestore } from "./roles.js";
import { reapplyCredentialEndsAfterRestore } from "./chain/credentials.js";
import { recoveryAuditRow } from "./owner.js";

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
  for (const q of [...NEWEST_DATA, ...((await hasRecoveryStore(db)) ? [RECOVERY_NEWEST] : [])]) {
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
  return { ok: !roles.refused && !recovery.needs_owner_decision.length, trust, roles, credentials, recovery };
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
