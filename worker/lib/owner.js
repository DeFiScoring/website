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
// Recovery (lost key, compromised key, unavailable owner) is below. It is
// built and tested but cannot run anywhere yet: the waiting period is an owner
// decision with no default, and recovery refuses every step but cancel while
// it is unset. The request table is migration 0080.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { newId } from "./auth.js";
import { ACTIONS, buildAuditRow, commitAudited, requireReason, AuditError } from "./audit.js";
import { checkStepUp, checkTwoPerson } from "./step-up.js";
import { authorize } from "./permissions.js";
import { identityStoreReady } from "./identity-store.js";
import { loadAssignments } from "./roles.js";
import { validRecordRef } from "./identity-link.js";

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

/**
 * Account deletion asks this before it erases anything (#243). Returns null
 * when the deletion may proceed, else { status, body } with nothing written
 * but the refusal's audit row. A store that cannot answer refuses too: the
 * erase could otherwise stop half way at the database's own guard. An
 * installation without role tables has no owner to protect.
 */
export async function accountDeletionRefusal(env, { user, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  let code;
  try {
    if (!(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'role_assignments'").first())) return null;
    if (await wouldRemoveLastOwner(db, user.id)) code = "last_owner";
    // Role records reference the user without a cascade, so the database keeps
    // the row of anyone who ever held a role, revoked ones included. Whether
    // those records may be erased is an owner decision (#243).
    else if (await db.prepare("SELECT 1 AS x FROM role_assignments WHERE principal_id = ?1 UNION ALL SELECT 1 FROM owner_bootstrap WHERE principal_id = ?1 LIMIT 1").bind(user.id).first()) code = "role_records_retained";
    // A recovery request names its beneficiary and is never deleted, even when it was cancelled.
    else if (await storeReady(db) && await db.prepare("SELECT 1 AS x FROM owner_recovery_requests WHERE beneficiary_id = ?1 OR subject_owner_id = ?1 LIMIT 1").bind(user.id).first()) code = "role_records_retained";
    // Whose identity was verified, or who verified someone (#238).
    else if (await identityStoreReady(db) && await db.prepare("SELECT 1 AS x FROM verified_identity WHERE principal_id = ?1 OR verifier_id = ?1 LIMIT 1").bind(user.id).first()) code = "role_records_retained";
    else return null;
  } catch {
    return { status: 503, body: { success: false, error: "owner_check_unavailable", message: "Your account could not be checked, so nothing was deleted. Try again later." } };
  }
  await commitAudited(env, buildAuditRow(env, {
    actor: user, action: "user.delete", targetId: user.id, outcome: "failed",
    after: { error: code }, reason: `account deletion [refused: ${code}]`, request, now,
  }), []).catch(() => {});   // the refusal stands whether or not it could be recorded
  return { status: 409, body: { success: false, error: code, message: code === "last_owner"
    ? "This account is the only owner, so nothing was deleted. Add another owner first."
    : "This account has held or asked for an administrator role, and its role records cannot be erased here. Nothing was deleted. Contact support to request deletion." } };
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

// ---- recovery -----------------------------------------------------------------
//
//   requested ──verify (private-record match)──▶ verified ──complete (after the
//       │                                             │      waiting period, step-up,
//       └──────────── cancel (any owner) ─────────────┘      second person)──▶ completed
//                         ▼
//                     cancelled
//
// The beneficiary (the principal who is to become owner) asks for recovery
// for themselves. Every active privileged principal is notified with
// credential-free text. A second person who holds `recovery.execute` checks
// the beneficiary against the private record (#237) out of band. That person
// is never the beneficiary or the subject owner. Completion grants the
// beneficiary a durable owner assignment. For a lost or compromised key it
// also revokes the subject owner's owner assignments and ends their sessions
// and step-up grants, in the same batch. An email message is never accepted
// as the verification.

/** The waiting period is an owner decision with no default (#243). */
export const RECOVERY_WAITING_PERIOD = Object.freeze({
  status: "unknown", decided_by: "the designated owner", issue: "#243", config: "OWNER_RECOVERY_WAIT_MS",
  note: "no default; recovery refuses to proceed while it is unset",
});
export const RECOVERY_KINDS = Object.freeze(["lost_key", "compromised_key", "unavailable_owner"]);
/** Kinds after which the subject owner's own owner assignments are revoked. */
export const RECOVERY_REVOKES_SUBJECT = Object.freeze(["lost_key", "compromised_key"]);
/** The only accepted verification: a check against the private record. */
export const RECOVERY_VERIFICATION_METHODS = Object.freeze(["private_record_check"]);
export const RECOVERY_ACTION = "recovery.execute";
const RECOVERY_TABLE = "owner_recovery_requests";

/**
 * Audit rows for recovery. audit.js ACTIONS carries the same rows (S09
 * integration), so recoveryAuditRow builds them with buildAuditRow; this table
 * stays as the specification test/admin-audit.mjs compares ACTIONS against,
 * and as the fallback for a base without them. The fields are ids, states and
 * times only.
 */
export const RECOVERY_AUDIT_ACTIONS = Object.freeze({
  "owner.recovery_request":  { criticality: "critical", resource: "owner_recovery", fields: ["kind", "beneficiary_id", "subject_owner_id", "status", "wait_ms", "earliest_completion_at", "notified", "env", "error"] },
  "owner.recovery_verify":   { criticality: "critical", resource: "owner_recovery", fields: ["status", "method", "verified_by", "error"] },
  "owner.recovery_cancel":   { criticality: "critical", resource: "owner_recovery", fields: ["status", "cancelled_by", "error"] },
  "owner.recovery_complete": { criticality: "critical", resource: "owner_recovery", fields: ["status", "kind", "beneficiary_id", "assignment_id", "revoked_assignment_ids", "subject_access_ended", "error"] },
  "owner.recovery_restore_guard": { criticality: "critical", resource: "owner_recovery", fields: ["status", "closed_by_audit", "from_status"] },
});

export function recoveryAuditRow(env, opts) {
  if (ACTIONS[opts.action]) return buildAuditRow(env, opts);
  const spec = RECOVERY_AUDIT_ACTIONS[opts.action];
  if (!spec) throw new AuditError("unknown_action", 500);
  const pick = (o) => {
    if (o == null) return null;
    const kept = {};
    for (const f of spec.fields) if (Object.prototype.hasOwnProperty.call(o, f)) kept[f] = o[f];
    return JSON.stringify(kept);
  };
  const row = buildAuditRow(env, { ...opts, action: "owner.bootstrap", before: null, after: null });
  return { ...row, action: opts.action, criticality: spec.criticality, target_type: spec.resource, before_json: pick(opts.before), after_json: pick(opts.after) };
}

const hexOf = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
const refDigest = (ref) => "sha256:" + hexOf(sha256(new TextEncoder().encode(String(ref))));
const isoOf = (ms) => new Date(ms).toISOString();

/** The waiting period in ms, or null while unset or invalid. */
export function recoveryWaitMs(env) {
  const raw = env && env.OWNER_RECOVERY_WAIT_MS;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function storeReady(db) {
  const t = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").bind(RECOVERY_TABLE).first();
  return !!t;
}

/**
 * Can recovery proceed here? { ok: true, waitMs } or { ok: false, code, status }.
 * `forCancel` skips the waiting-period check: cancelling only ever lowers.
 */
export async function recoveryReadiness(env, { forCancel = false } = {}) {
  if (!env.AUDIT_ENV) return { ok: false, code: "environment_unspecified", status: 503 };
  if (!(await storeReady(env.HEALTH_DB))) return { ok: false, code: "recovery_store_unavailable", status: 503 };
  const waitMs = recoveryWaitMs(env);
  if (waitMs == null && !forCancel) return { ok: false, code: "recovery_waiting_period_unset", status: 503 };
  return { ok: true, waitMs };
}
async function ready(env, opts) {
  const r = await recoveryReadiness(env, opts);
  if (!r.ok) throw new OwnerError(r.code, r.status);
  return r;
}

const ACTIVE_OWNER = `SELECT a.id FROM role_assignments a JOIN users u ON u.id = a.principal_id
  WHERE a.principal_id = ? AND a.role_id = 'owner' AND a.status = 'active' AND u.suspended_at IS NULL
    AND (a.expires_at IS NULL OR a.expires_at > ?)`;

/** Active, unexpired assignment holders (any role) and legacy admins, not suspended. */
export async function privilegedPrincipals(db, now = Date.now()) {
  const rows = (await db.prepare(
    `SELECT DISTINCT u.id AS id FROM users u
      WHERE u.suspended_at IS NULL AND (u.is_admin = 1 OR EXISTS (
        SELECT 1 FROM role_assignments a WHERE a.principal_id = u.id AND a.status = 'active' AND (a.expires_at IS NULL OR a.expires_at > ?)))
      ORDER BY u.id`
  ).bind(now).all()).results || [];
  return rows.map((r) => r.id);
}

/**
 * The text every privileged principal receives. Fixed wording. It carries the
 * request id, kind, environment and times. It never carries a wallet,
 * a record reference, a grant, a nonce or a signature.
 */
export function recoveryNoticeText({ env, requestId, kind, requestedAt, earliestCompletionAt }) {
  return [
    "DeFi Scoring: owner recovery requested",
    "Environment: " + String(env).slice(0, 40),
    "Request: " + requestId,
    "Kind: " + kind,
    "Requested at: " + isoOf(requestedAt),
    "Earliest completion: " + isoOf(earliestCompletionAt),
    "If you did not expect this, an owner can cancel it in the admin console before that time.",
    "This message is a notice only. It cannot approve or complete the recovery.",
  ].join("\n");
}

const casGuard = (db) => db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1");   // migration 0035: abort the batch if the CAS did not apply
/** Commit; a lost race on the request row reads back as recovery_<status> (409). */
async function commitRecovery(env, row, muts, requestId) {
  try {
    await commitAudited(env, row, muts);
  } catch (e) {
    // A lost race reads back as the request's current status. recovery_closed (a trigger in the
    // request table, mapped by audit.js GUARDS) is the same race seen by the database.
    if (e instanceof AuditError && (e.code === "version_conflict" || e.code === "audit_unavailable" || e.code === "recovery_closed")) {
      const cur = await env.HEALTH_DB.prepare(`SELECT status FROM ${RECOVERY_TABLE} WHERE id = ?`).bind(requestId).first();
      if (cur) throw new OwnerError("recovery_" + cur.status, 409);
    }
    if (e instanceof AuditError && (e.code === "recovery_not_ready" || e.code === "recovery_binding_immutable")) throw new OwnerError(e.code, 409);
    throw e;
  }
}
async function loadRequest(db, id) {
  const r = await db.prepare(`SELECT * FROM ${RECOVERY_TABLE} WHERE id = ?`).bind(String(id || "")).first();
  if (!r) throw new OwnerError("recovery_not_found", 404);
  return r;
}
async function auditRefusal(env, { actor, action, targetId, code, reason, request, now }) {
  try {
    await commitAudited(env, recoveryAuditRow(env, {
      actor, action, targetId, outcome: "failed", after: { error: code },
      reason: ((reason || "").trim() + " [refused: " + code + "]").trim(), request, now,
    }), []);
  } catch { /* the refusal stands either way */ }
}
async function mayExecuteRecovery(env, actor, now) {
  const principal = { id: actor.id, is_admin: actor.is_admin, assignments: await loadAssignments(env.HEALTH_DB, actor.id) };
  return authorize(principal, RECOVERY_ACTION, {}, { mode: "roles", now }).allow;
}

/** The beneficiary asks to become owner. Audited; notifies every privileged principal. */
export async function requestRecovery(env, { user, kind, subjectOwnerId, recordRef, reason, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  const r = await ready(env);
  const why = requireReason("owner.bootstrap", reason);
  if (!RECOVERY_KINDS.includes(kind)) throw new OwnerError("invalid_recovery_kind", 400);
  if (!user || !user.id) throw new OwnerError("principal_required", 401);
  if (user.suspended_at) throw new OwnerError("principal_suspended", 403);
  if (!validRecordRef(recordRef)) throw new OwnerError("record_ref_invalid", 400);
  if (!subjectOwnerId || String(subjectOwnerId) === String(user.id)) throw new OwnerError("invalid_subject", 400);
  const st = await ownerStatus(env);
  if (st.state === "uninitialised") throw new OwnerError("not_bootstrapped", 409);   // the ceremony, not recovery
  const subjectOwns = await db.prepare(`SELECT 1 AS x FROM role_assignments WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'`).bind(String(subjectOwnerId)).first();
  if (!subjectOwns) throw new OwnerError("subject_not_owner", 409);
  if (await db.prepare(ACTIVE_OWNER).bind(user.id, now).first()) throw new OwnerError("already_owner", 409);
  // One person's request never keeps out another's until a second person has verified it. After an
  // owner cancelled a request, the same person waits one waiting period before asking again.
  const mine = await db.prepare(`SELECT status, cancelled_at FROM owner_recovery_requests WHERE env = ? AND beneficiary_id = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1`).bind(env.AUDIT_ENV, user.id).first();
  if (["requested", "verified"].includes(mine?.status)) throw new OwnerError("recovery_already_open", 409);
  if (mine?.status === "cancelled" && now < mine.cancelled_at + r.waitMs) throw new OwnerError("recovery_recently_cancelled", 409);
  const id = "rcv_" + newId();
  const earliest = now + r.waitMs;
  const recipients = await privilegedPrincipals(db, now);
  const body = recoveryNoticeText({ env: env.AUDIT_ENV, requestId: id, kind, requestedAt: now, earliestCompletionAt: earliest });
  const actor = { ...user, role: user.role || "recovery_beneficiary" };
  const row = recoveryAuditRow(env, {
    actor, action: "owner.recovery_request", targetId: id, before: null,
    after: { kind, beneficiary_id: user.id, subject_owner_id: String(subjectOwnerId), status: "requested", wait_ms: r.waitMs, earliest_completion_at: earliest, notified: recipients.length, env: env.AUDIT_ENV },
    reason: why, request, now,
  });
  try {
    await commitAudited(env, row, [
      db.prepare(`INSERT INTO ${RECOVERY_TABLE} (id, env, kind, beneficiary_id, subject_owner_id, status, reason, record_ref_digest, requested_at, wait_ms, earliest_completion_at)
                  VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?)`)
        .bind(id, env.AUDIT_ENV, kind, user.id, String(subjectOwnerId), why, refDigest(recordRef), now, r.waitMs, earliest),
      ...recipients.map((pid) => db.prepare("INSERT INTO owner_recovery_notices (id, request_id, principal_id, body, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind("rcn_" + newId(), id, pid, body, now)),
    ]);
  } catch (e) {
    if (e instanceof AuditError && e.code === "audit_unavailable" &&
        await db.prepare(`SELECT id FROM owner_recovery_requests WHERE env = ? AND beneficiary_id = ? AND status IN ('requested','verified')`).bind(env.AUDIT_ENV, user.id).first()) {
      throw new OwnerError("recovery_already_open", 409);
    }
    throw e;
  }
  return { request_id: id, status: "requested", earliest_completion_at: earliest, notified: recipients.length };
}

/** The recovery notices addressed to this person, newest first. Works while the waiting period is unset. */
export async function recoveryNotices(env, principalId) {
  const db = env.HEALTH_DB;
  if (!(await storeReady(db))) throw new OwnerError("recovery_store_unavailable", 503);
  return (await db.prepare(
    `SELECT n.request_id, r.status, n.body, n.created_at FROM owner_recovery_notices n
       JOIN owner_recovery_requests r ON r.id = n.request_id WHERE n.principal_id = ? ORDER BY n.created_at DESC, n.id LIMIT 50`
  ).bind(String(principalId)).all()).results || [];
}

/** A second person records the private-record check. Never an email message. */
export async function verifyRecovery(env, { actor, requestId, recordRef, method, reason, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  await ready(env);
  const why = requireReason("owner.bootstrap", reason);
  const req = await loadRequest(db, requestId);
  const refuse = async (code, status) => {
    await auditRefusal(env, { actor, action: "owner.recovery_verify", targetId: req.id, code, reason: why, request, now });
    throw new OwnerError(code, status);
  };
  if (!actor || !(await mayExecuteRecovery(env, actor, now))) throw new OwnerError("forbidden", 403);
  if (req.status !== "requested") throw new OwnerError("recovery_" + req.status, 409);
  if (String(actor.id) === req.beneficiary_id) return refuse("verifier_is_beneficiary", 403);
  if (String(actor.id) === req.subject_owner_id) return refuse("verifier_is_subject", 403);
  if (typeof method === "string" && /mail/i.test(method)) return refuse("email_only_not_sufficient", 403);
  if (!RECOVERY_VERIFICATION_METHODS.includes(method)) return refuse("verification_method_not_accepted", 403);
  if (!validRecordRef(recordRef) || refDigest(recordRef) !== req.record_ref_digest) return refuse("private_record_mismatch", 403);
  const other = () => db.prepare(`SELECT 1 AS x FROM owner_recovery_requests WHERE env = ? AND status = 'verified' AND id <> ?`).bind(req.env, req.id).first();
  if (await other()) return refuse("recovery_already_verified", 409);
  const row = recoveryAuditRow(env, {
    actor, action: "owner.recovery_verify", targetId: req.id, before: { status: req.status },
    after: { status: "verified", method, verified_by: String(actor.id) }, reason: why, request, now,
  });
  await commitRecovery(env, row, [
    db.prepare(`UPDATE ${RECOVERY_TABLE} SET status = 'verified', verified_by = ?, verified_at = ?, verification_method = ? WHERE id = ? AND status = 'requested'`)
      .bind(String(actor.id), now, method, req.id),
    casGuard(db),
  ], req.id).catch(async (e) => { throw e.code === "recovery_requested" && await other() ? new OwnerError("recovery_already_verified", 409) : e; });
  return { request_id: req.id, status: "verified" };
}

/** Any active owner may cancel an open request, during or after the waiting period. Works while the period is unset. */
export async function cancelRecovery(env, { actor, requestId, reason, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  await ready(env, { forCancel: true });
  const why = requireReason("owner.bootstrap", reason);
  const req = await loadRequest(db, requestId);
  if (!actor || !(await db.prepare(ACTIVE_OWNER).bind(String(actor.id), now).first())) throw new OwnerError("forbidden", 403);
  if (!["requested", "verified"].includes(req.status)) throw new OwnerError("recovery_" + req.status, 409);
  const row = recoveryAuditRow(env, {
    actor, action: "owner.recovery_cancel", targetId: req.id, before: { status: req.status },
    after: { status: "cancelled", cancelled_by: String(actor.id) }, reason: why, request, now,
  });
  await commitRecovery(env, row, [
    db.prepare(`UPDATE ${RECOVERY_TABLE} SET status = 'cancelled', cancelled_by = ?, cancelled_at = ? WHERE id = ? AND status IN ('requested','verified')`)
      .bind(String(actor.id), now, req.id),
    casGuard(db),
  ], req.id);
  return { request_id: req.id, status: "cancelled" };
}

export const recoveryResource = (req) => ({ request_id: req.id });
export const recoveryPayload = (req) => ({ beneficiary_id: req.beneficiary_id, kind: req.kind, subject_owner_id: req.subject_owner_id });

/**
 * Complete a verified request after the waiting period: a second person
 * (not the beneficiary, not the subject) with recovery.execute and a step-up
 * grant for this exact request (always required, whatever the rollout).
 */
export async function completeRecovery(env, { actor, requestId, reason, stepUpGrant, request, now = Date.now() }) {
  const db = env.HEALTH_DB;
  const r = await ready(env);
  const why = requireReason("owner.bootstrap", reason);
  const req = await loadRequest(db, requestId);
  const refuse = async (code, status) => {
    await auditRefusal(env, { actor, action: "owner.recovery_complete", targetId: req.id, code, reason: why, request, now });
    throw new OwnerError(code, status);
  };
  if (!actor || !(await mayExecuteRecovery(env, actor, now))) throw new OwnerError("forbidden", 403);
  if (req.status === "requested") return refuse("recovery_not_verified", 409);
  if (req.status !== "verified") throw new OwnerError("recovery_" + req.status, 409);
  if (String(actor.id) === req.subject_owner_id) return refuse("completer_is_subject", 403);
  const two = checkTwoPerson(RECOVERY_ACTION, { proposerId: req.beneficiary_id, approverId: actor.id });
  if (!two.ok) return refuse(two.error, 403);
  // The stricter of the period recorded at request time and the one configured now.
  if (now < req.earliest_completion_at || now < req.requested_at + r.waitMs) return refuse("recovery_waiting", 409);
  if (await db.prepare(ACTIVE_OWNER).bind(req.beneficiary_id, now).first()) return refuse("already_owner", 409);
  const ben = await db.prepare("SELECT id, suspended_at FROM users WHERE id = ?").bind(req.beneficiary_id).first();
  if (!ben || ben.suspended_at) return refuse("beneficiary_unavailable", 409);
  const su = await checkStepUp(env, { principal: actor, action: RECOVERY_ACTION, resource: recoveryResource(req), payload: recoveryPayload(req), grantId: stepUpGrant, now, force: true });
  if (!su.ok) throw new OwnerError(su.body.error, su.status, su.body);
  const revokeSubject = RECOVERY_REVOKES_SUBJECT.includes(req.kind);
  const subjectRows = revokeSubject
    ? ((await db.prepare("SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'").bind(req.subject_owner_id).all()).results || []).map((x) => x.id)
    : [];
  const id = newId();
  const row = recoveryAuditRow(env, {
    actor, action: "owner.recovery_complete", targetId: req.id, before: { status: req.status },
    after: { status: "completed", kind: req.kind, beneficiary_id: req.beneficiary_id, assignment_id: id, revoked_assignment_ids: subjectRows, subject_access_ended: revokeSubject },
    reason: why, request, now, stepUp: su.audit,
  });
  const muts = [
    su.consume(db, row.request_id, now),
    db.prepare(`UPDATE ${RECOVERY_TABLE} SET status = 'completed', completed_by = ?, completed_at = ?, assignment_id = ? WHERE id = ? AND status = 'verified'`)
      .bind(String(actor.id), now, id, req.id),
    casGuard(db),   // a concurrent completion or cancellation won: nothing below may apply
    // Grant before revoking, so the last-owner guard never sees zero owners in between.
    db.prepare(`INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
                VALUES (?, ?, 'owner', NULL, 'active', ?, ?, NULL, ?)`).bind(id, req.beneficiary_id, "recovery:" + req.id, now, why),
  ];
  if (revokeSubject) {
    muts.push(
      db.prepare("UPDATE role_assignments SET status = 'revoked', revoked_by = ?, revoked_at = ? WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'")
        .bind("recovery:" + req.id, now, req.subject_owner_id),
      db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(req.subject_owner_id),
      db.prepare("UPDATE step_up_grants SET status = 'cancelled' WHERE principal_id = ? AND status IN ('challenged','verified')").bind(req.subject_owner_id),
    );
  }
  await commitRecovery(env, row, muts, req.id);
  return { request_id: req.id, status: "completed", assignment_id: id, revoked_assignment_ids: subjectRows };
}

export { AuditError };
