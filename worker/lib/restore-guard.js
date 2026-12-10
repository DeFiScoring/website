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
// No caller in the worker: an explicit owner step after a restore.
import { verifyAuditChain } from "./audit.js";
import { reapplyRevocationsAfterRestore } from "./roles.js";
import { reapplyCredentialEndsAfterRestore } from "./chain/credentials.js";

// Audited change times only (last_used_at is written on use, without audit).
const NEWEST_DATA = [
  "SELECT MAX(MAX(granted_at, COALESCE(revoked_at, 0))) AS t FROM role_assignments",
  "SELECT MAX(MAX(created_at, COALESCE(verified_at, 0), COALESCE(activated_at, 0), COALESCE(last_rotated_at, 0), COALESCE(retired_at, 0), COALESCE(revoked_at, 0))) AS t FROM chain_credentials",
];

export async function checkAuditTrust(db) {
  const chain = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results || [];
  const v = verifyAuditChain(chain);
  if (!v.ok) return { ok: false, refused: "audit_chain_invalid", problems: v.problems };
  const newestAudit = (await db.prepare("SELECT MAX(created_at) AS t FROM admin_audit_log").first())?.t ?? null;
  let newestData = null;
  for (const q of NEWEST_DATA) {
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
  return { ok: !roles.refused, trust, roles, credentials };
}
