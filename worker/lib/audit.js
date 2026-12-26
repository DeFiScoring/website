// worker/lib/audit.js
// ----------------------------------------------------------------------------
// Durable, attributable audit for privileged mutations (#236).
// Contract: docs/admin-audit.md.
//
// A critical mutation and its audit row commit together or not at all: they
// go to D1 in one batch, and D1 runs a batch as a single transaction (a
// failing statement rolls back the sequence). Where an external side effect
// (Stripe, email, webhook) must happen first, an `intent` row is committed
// *before* the effect and a `succeeded`/`failed` row completes it afterwards,
// so an effect can never exist without a record of having been attempted.
//
// Every row carries: actor, role (#239, NULL until roles exist), scope
// (environment, resource class, resource id), action, criticality, before,
// after, reason, request id, outcome, timestamp — and a hash chain
// (chain_seq, prev_hash, row_hash) that verifyAuditChain() re-computes to
// detect an edited or deleted row.
//
// before/after are filtered through a per-action allowlist and then scrubbed:
// a field outside the allowlist is dropped, and any value that looks like a
// credential is replaced by a reference `redacted:<sha256-prefix>` so two
// occurrences of the same secret can be correlated without storing it.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { newId } from "./auth.js";

const enc = (s) => new TextEncoder().encode(s);
const hex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
export const sha256Hex = (s) => hex(sha256(enc(String(s))));

/**
 * Every privileged mutation, classified. `fields` is the allowlist for
 * before/after. Adding a control-plane mutation means adding a row here;
 * test/admin-audit.mjs fails for a mutating /api/admin/* route without one.
 */
export const ACTIONS = Object.freeze({
  "user.patch":        { criticality: "critical", resource: "user",           fields: ["is_admin", "suspended_at", "note_added"] },
  // A refused self-service deletion (the last durable owner, or an account with role records, #243). An accepted
  // one leaves no audit row: the person asked to be erased.
  "user.delete":       { criticality: "critical", resource: "user",           fields: ["error"] },
  "user.note":         { criticality: "routine",  resource: "user",           fields: ["note_added"] },
  "sub.cancel":        { criticality: "critical", resource: "subscription",   fields: ["cancel_at_period_end", "tier", "mode", "stripe_status", "error"], external: true },
  "sub.refund":        { criticality: "critical", resource: "subscription",   fields: ["charge_id", "amount_cents", "refund_id", "refund_status", "error"], external: true },
  "sub.tier_override": { criticality: "critical", resource: "subscription",   fields: ["tier", "manual_override"] },
  "alert.replay":      { criticality: "routine",  resource: "alert_delivery", fields: ["new_delivery_id", "status", "error"], external: true },
  // What became of a send with no known outcome (#757). Sends nothing.
  "alert.reconcile":   { criticality: "critical", resource: "alert_delivery", fields: ["status", "event_id"] },
  "lead.opt_out":      { criticality: "routine",  resource: "lead",           fields: ["marketing_opt_out"] },
  "lead.delete":       { criticality: "critical", resource: "lead",           fields: ["existed", "deleted"] },
  "retention.run":     { criticality: "critical", resource: "retention",      fields: ["ok", "deleted", "cutoff_ms"] },
  // Governance (#239): role assignment lifecycle.
  "role.grant":        { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status"] },
  "role.change":       { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status"] },
  "role.revoke":       { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status"] },
  "role.expire":       { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status"] },
  // Control plane (#204/#214): registry changes are versioned in
  // provider_registry_versions and also audited here once routes exist.
  "owner.bootstrap":   { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status", "env", "error"] },
  "role.revoke_all":   { criticality: "critical", resource: "principal",       fields: ["principal_id", "role_ids", "revoked", "sessions_ended", "grants_cancelled", "error"] },
  // Owner recovery (#243, worker/lib/owner.js RECOVERY_AUDIT_ACTIONS): ids, states and times only.
  "owner.recovery_request":  { criticality: "critical", resource: "owner_recovery", fields: ["kind", "beneficiary_id", "subject_owner_id", "status", "wait_ms", "earliest_completion_at", "notified", "env", "error"] },
  "owner.recovery_verify":   { criticality: "critical", resource: "owner_recovery", fields: ["status", "method", "verified_by", "error"] },
  "owner.recovery_cancel":   { criticality: "critical", resource: "owner_recovery", fields: ["status", "cancelled_by", "error"] },
  "owner.recovery_complete": { criticality: "critical", resource: "owner_recovery", fields: ["status", "kind", "beneficiary_id", "assignment_id", "revoked_assignment_ids", "subject_access_ended", "error"] },
  "owner.recovery_restore_guard": { criticality: "critical", resource: "owner_recovery", fields: ["status", "closed_by_audit", "from_status"] },
  // Verified identity link (#238, worker/lib/identity-store.js): states, times and a key fingerprint. The private reference is not copied here.
  "identity.link_propose":  { criticality: "critical", resource: "identity_link", fields: ["status", "option", "method_class", "expires_at", "version"] },
  "identity.link_activate": { criticality: "critical", resource: "identity_link", fields: ["status", "option", "method_class", "expires_at", "version"] },
  "identity.link_expire":   { criticality: "critical", resource: "identity_link", fields: ["status", "option", "method_class", "expires_at", "version"] },
  "identity.link_suspend":  { criticality: "critical", resource: "identity_link", fields: ["status", "option", "method_class", "expires_at", "version"] },
  "identity.link_revoke":   { criticality: "critical", resource: "identity_link", fields: ["status", "option", "method_class", "expires_at", "version"] },
  "identity.link_restore_guard": { criticality: "critical", resource: "identity_link", fields: ["status", "version", "by_audit_seq"] },
  "identity.passkey_register":   { criticality: "routine",  resource: "identity_link", fields: ["fingerprint", "syncable"] },
  // A revocation re-applied after a database restore (S08-25): the restored
  // assignment row was active although the audit log records it revoked.
  "credential.restore_guard": { criticality: "critical", resource: "chain_credential", fields: ["ref", "endpoint_id", "from_state", "to_state", "by_audit_seq", "version"] },
  "node.restore_guard": { criticality: "critical", resource: "provider_endpoint", fields: ["from_state", "to_state", "from_bps", "to_bps", "version", "by_audit_seq", "revoked_refs"] },
  "role.restore_guard": { criticality: "critical", resource: "role_assignment", fields: ["principal_id", "role_id", "scope", "expires_at", "status", "revoked_by_audit", "revoked_at", "by_audit_seq"] },
  "user.restore_guard": { criticality: "critical", resource: "user", fields: ["is_admin", "suspended_at", "by_audit_seq"] },
  "node.transition":   { criticality: "critical", resource: "provider_endpoint", fields: ["from_state", "to_state", "from_bps", "to_bps", "version", "evidence_ref", "kind", "revoked_refs"] },
  // Credential references (#210): never a value; fingerprint at most.
  "credential.change": { criticality: "critical", resource: "chain_credential", fields: ["ref", "endpoint_id", "kind", "from_state", "to_state", "fingerprint", "env_class", "expires_at", "replaces_ref", "version"] },
  "registry.endpoint.update": { criticality: "critical", resource: "provider_endpoint", fields: ["enrollment_state", "traffic_bps", "priority", "version"] },
  // Backfill controls (#145, worker/handlers/admin/backfill.js): operator
  // state changes on an offline-planned job; no external effect.
  "backfill.plan":     { criticality: "routine",  resource: "backfill",       fields: ["status", "dry_run"] },
  "backfill.start":    { criticality: "routine",  resource: "backfill",       fields: ["status"] },
  "backfill.pause":    { criticality: "routine",  resource: "backfill",       fields: ["status"] },
  "backfill.resume":   { criticality: "routine",  resource: "backfill",       fields: ["status"] },
  "backfill.cancel":   { criticality: "routine",  resource: "backfill",       fields: ["status"] },
  // Universe configuration (#241, worker/handlers/admin/universe-change.js):
  // the rows lib/universe-change.js AUDIT_ACTIONS names; test/universe-change.mjs
  // fails if these differ from it.
  "universe.subject.set":    { criticality: "critical", resource: "universe", fields: ["decision", "reason_code", "override_expires_at", "version"] },
  "universe.source.enable":  { criticality: "critical", resource: "universe", fields: ["enabled", "use", "licence_id", "version"] },
  "universe.source.disable": { criticality: "critical", resource: "universe", fields: ["enabled", "use", "licence_id", "version"] },
  // Steward decisions on correction requests (#158, worker/handlers/admin/corrections.js).
  // The published category, never the reporter's text or contact details.
  "correction.decide":  { criticality: "critical", resource: "correction_request", fields: ["state", "category", "disputed", "op", "lifecycle_event_key", "restatement_ref"] },
  // Offline computation results (#529, worker/handlers/admin/compute-import.js):
  // outputs go to the evidence bucket, so an intent row precedes the import.
  "compute.run.import": { criticality: "critical", resource: "compute_run", fields: ["state", "model_family", "model_version", "envelope_hash", "result", "objects", "error"], external: true },
});

export const REASON_MAX = 500;

// Values that must never be stored, whatever field they arrive in.
const SECRET_VALUE = [
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{6,}/,   // Stripe keys
  /\bwhsec_[A-Za-z0-9]{6,}/,                      // webhook signing secrets
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,           // bearer tokens
  /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /\b0x[0-9a-fA-F]{64}\b/,                         // 32-byte hex (private key / secret)
  /:\/\/[^/\s:@]+:[^/\s@]+@/,                      // credentials in a URL
  /\/v[0-9]+\/[A-Za-z0-9_-]{20,}/,                 // API key in a provider URL path
];
const SECRET_KEY = /(secret|password|passwd|token|api_?key|private_?key|authorization|cookie|credential)/i;

function redactValue(v) {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return SECRET_VALUE.some((re) => re.test(v)) ? "redacted:" + sha256Hex(v).slice(0, 12) : v;
  if (Array.isArray(v)) return v.map(redactValue);
  if (typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = SECRET_KEY.test(k) && x != null ? "redacted:" + sha256Hex(JSON.stringify(x)).slice(0, 12) : redactValue(x);
    }
    return out;
  }
  return null;
}

/**
 * Text a person typed (a reason, a note): each credential-shaped part becomes
 * a reference, and the rest is kept. The log cannot be edited afterwards.
 */
export function redactText(text) {
  if (typeof text !== "string") return text;
  return SECRET_VALUE.reduce((t, re) => t.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"),
    (m) => "redacted:" + sha256Hex(m).slice(0, 12)), text);
}

/** Allowlist, then scrub. Returns null for null/undefined input. */
export function redact(action, snapshot) {
  if (snapshot == null) return null;
  const spec = ACTIONS[action];
  const allowed = spec ? spec.fields : [];
  const kept = {};
  for (const k of allowed) if (Object.prototype.hasOwnProperty.call(snapshot, k)) kept[k] = snapshot[k];
  return redactValue(kept);
}

export class AuditError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

/** Validate the reason for an action; returns the trimmed reason or null. */
export function requireReason(action, reason) {
  const spec = ACTIONS[action];
  if (!spec) throw new AuditError("unknown_action", 500);
  const r = typeof reason === "string" ? reason.trim().slice(0, REASON_MAX) : "";
  if (spec.criticality === "critical" && !r) throw new AuditError("reason_required", 400);
  return r || null;
}

// Fields covered by row_hash, in this order. Changing the list is a chain
// format change; verifyAuditChain() must keep reading old rows.
const HASHED = ["id", "chain_seq", "prev_hash", "actor_id", "actor_wallet", "actor_role", "action", "criticality",
  "target_type", "target_id", "scope_env", "before_json", "after_json", "reason", "request_id", "outcome",
  "completes_id", "created_at"];
export function rowHash(row) {
  const fields = HASHED.map((k) => row[k] ?? null);
  // step_up_json (#242) joins the hash only when present, so rows written
  // before it existed keep their hashes and the chain still verifies.
  if (row.step_up_json != null) fields.push(row.step_up_json);
  return sha256Hex(JSON.stringify(fields));
}

function requestId(request) {
  return (request && (request.headers.get("cf-ray") || request.headers.get("x-request-id"))) || newId();
}

/**
 * Build one audit row (not yet chained). `env.AUDIT_ENV` names the
 * environment; absent, it is recorded as "unspecified", never guessed.
 */
export function buildAuditRow(env, { actor, action, targetId, before, after, reason, outcome = "succeeded", completesId = null, request, ipHash = null, now = Date.now(), reqId, stepUp = null }) {
  const spec = ACTIONS[action];
  if (!spec) throw new AuditError("unknown_action", 500);
  if (!actor || !actor.id) throw new AuditError("actor_required", 500);
  const b = redact(action, before), a = redact(action, after);
  return {
    id: newId(),
    actor_id: String(actor.id),
    // Walletless and system actors have no wallet: null, never "" (#236).
    // actorWalletStatus() says why; see storedActorWallet() for the column.
    actor_wallet: actor.primary_wallet || null,
    actor_role: actor.role || null,
    action,
    criticality: spec.criticality,
    target_type: spec.resource,
    target_id: targetId == null ? null : String(targetId),
    scope_env: env.AUDIT_ENV || "unspecified",
    before_json: b == null ? null : JSON.stringify(b),
    after_json: a == null ? null : JSON.stringify(a),
    reason: redactText(reason) || null,
    request_id: reqId || requestId(request),
    outcome,
    completes_id: completesId,
    ip_hash: ipHash,
    created_at: now,
    step_up_json: stepUp ? JSON.stringify(stepUp) : null,
  };
}

const COLS = ["id", "actor_id", "actor_wallet", "actor_role", "action", "criticality", "target_type", "target_id",
  "scope_env", "before_json", "after_json", "reason", "request_id", "outcome", "completes_id", "ip_hash",
  "created_at", "chain_seq", "prev_hash", "row_hash", "step_up_json"];

/**
 * Why a row has (or lacks) an actor wallet (#236): "present"; "system" for a
 * system actor (actor_id "system:…"); "none" for a walletless account.
 * Accepts an audit row or an actor ({ id, primary_wallet }).
 */
export function actorWalletStatus(rowOrActor) {
  const wallet = rowOrActor && (rowOrActor.actor_wallet ?? rowOrActor.primary_wallet);
  if (wallet) return "present";
  const id = String((rowOrActor && (rowOrActor.actor_id ?? rowOrActor.id)) || "");
  return id.startsWith("system:") ? "system" : "none";
}

/**
 * An audit row as a reader should see it: a missing actor wallet is null with
 * actor_wallet_status, whether it was stored as NULL or, before the column
 * accepted NULL, as "". The stored row (and its hash) is not changed.
 */
export function presentAuditRow(row) {
  return { ...row, actor_wallet: row.actor_wallet || null, actor_wallet_status: actorWalletStatus(row) };
}

// admin_audit_log.actor_wallet is NOT NULL in migration 0009. Until the
// proposed migration (test/fixtures/admin-audit/proposed-actor-wallet-nullable.sql)
// is applied, a missing wallet is stored as "" and hashed as stored, exactly
// as before; once the column accepts NULL, it is stored and hashed as NULL.
// The column's nullability is read once per database binding.
const walletNullable = new WeakMap();
async function actorWalletNullable(db) {
  if (walletNullable.has(db)) return walletNullable.get(db);
  let nullable = false;
  try {
    const cols = (await db.prepare("PRAGMA table_info(admin_audit_log)").all()).results || [];
    const c = cols.find((x) => x.name === "actor_wallet");
    nullable = !!c && Number(c.notnull) === 0;
  } catch { nullable = false; }
  walletNullable.set(db, nullable);
  return nullable;
}
/** Forget the cached nullability (tests that apply a migration to a live binding). */
export function forgetAuditSchema(db) { walletNullable.delete(db); }
export async function storedActorWallet(db, wallet) {
  if (wallet) return wallet;
  return (await actorWalletNullable(db)) ? null : "";
}

async function chainHead(db) {
  return db.prepare("SELECT chain_seq, row_hash FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq DESC LIMIT 1").first();
}
function insertStmt(db, row) {
  return db.prepare(`INSERT INTO admin_audit_log (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`)
    .bind(...COLS.map((k) => row[k] ?? null));
}

/**
 * Trigger aborts that mean "refused", not "audit store down":
 *   step_up_grant_invalid — the step-up grant is not usable (#242)
 *   last_owner            — the change would leave no durable owner (#243)
 *   already_bootstrapped  — the owner ceremony already ran here (#243)
 * Owner-guard refusals are themselves recorded (outcome "failed").
 */
const GUARDS = [
  { re: /step_up_grant_invalid/, code: "step_up_required", status: 403 },
  { re: /\blast_owner\b/, code: "last_owner", status: 409, recordRefusal: true },
  { re: /already_bootstrapped/, code: "already_bootstrapped", status: 409, recordRefusal: true },
  { re: /cas_conflict/, code: "version_conflict", status: 409 },   // a batch guard (migration 0035) saw a lost CAS
  { re: /credential_(immutable|transition|unverified)/, code: "credential_conflict", status: 409 },   // migration 0033
  // Owner recovery (#243): triggers in owner_recovery_requests (migration 0080).
  { re: /\brecovery_not_ready\b/, code: "recovery_not_ready", status: 409 },
  { re: /\brecovery_closed\b/, code: "recovery_closed", status: 409 },
  { re: /\brecovery_binding_immutable\b/, code: "recovery_binding_immutable", status: 409 },
  { re: /\bidentity_link_closed\b/, code: "identity_link_closed", status: 409 },   // migration 0081
];
/** The trigger guards commitAudited maps to a typed refusal (code → status). */
export const AUDIT_GUARDS = Object.freeze(GUARDS.map((g) => Object.freeze({ code: g.code, status: g.status, recordRefusal: !!g.recordRefusal })));

async function recordRefusal(env, row, code) {
  const refused = {
    ...row, id: newId(), outcome: "failed", step_up_json: null,
    after_json: JSON.stringify({ error: code }),
    reason: ((row.reason || "") + " [refused: " + code + "]").trim(),
  };
  try { await commitAudited(env, refused, []); } catch { /* the refusal itself stands */ }
}

/**
 * True (1) while the person who acts may still act. A request is authorized
 * when it arrives; reads, a signature check or other changes come before the commit.
 * A suspended account, or a staff member who has lost every role and the admin
 * flag since, changes nothing. Actors that are not accounts (system:…) pass.
 * Someone who asks for or completes a recovery need not be staff yet (#243).
 */
const NOT_STAFF_YET = ["owner.recovery_request", "owner.recovery_complete"];
const ACTOR_STANDING = `SELECT NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND (u.suspended_at IS NOT NULL OR (?2 = 1
  AND u.is_admin <> 1 AND NOT EXISTS (SELECT 1 FROM role_assignments a WHERE a.principal_id = u.id AND a.status = 'active' AND (a.expires_at IS NULL OR a.expires_at > ?3))))) AS ok`;
const standing = (db, row, insert) => db.prepare((insert ? "INSERT INTO batch_guards (ok) " : "") + ACTOR_STANDING)
  .bind(row.actor_id, row.actor_role && !NOT_STAFF_YET.includes(row.action) ? 1 : 0, Date.now());

/**
 * Commit `mutations` (prepared D1 statements) and the audit row in one batch.
 * The audit row goes first, so even a store that applied statements one by
 * one would stop before the change if the audit insert failed. A concurrent
 * writer taking the same chain_seq makes the batch fail on the unique index;
 * the whole batch (mutations included) is retried on the new head.
 *
 * Throws AuditError("audit_unavailable", 503) when the batch cannot commit:
 * the change has not happened. A change is also refused, with "access_ended"
 * (403), when the actor lost access after the request was authorized. A row
 * that completes an earlier one (`completes_id`) records what already happened
 * and is always written.
 */
export async function commitAudited(env, row, mutations = []) {
  const db = env.HEALTH_DB;
  if (!db) throw new AuditError("audit_unavailable", 503);
  const guarded = (mutations.length > 0 || row.outcome === "intent") && !row.completes_id && !String(row.actor_id).startsWith("system:");
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const head = await chainHead(db);
      const chained = { ...row, actor_wallet: await storedActorWallet(db, row.actor_wallet),
        chain_seq: head ? head.chain_seq + 1 : 1, prev_hash: head ? head.row_hash : null };
      chained.row_hash = rowHash(chained);
      await db.batch([insertStmt(db, chained), ...(guarded ? [standing(db, row, true)] : []), ...mutations]);
      return chained;
    } catch (e) {
      lastErr = e;
      // A database guard aborted the batch: the change did not happen.
      const guard = GUARDS.find((g) => g.re.test(String(e && e.message)));
      if (guard) {
        // Every batch guard aborts with the same word, so ask which one it was.
        if (guarded && guard.code === "version_conflict" && (await standing(db, row, false).first())?.ok !== 1) throw new AuditError("access_ended", 403);
        if (guard.recordRefusal) await recordRefusal(env, row, guard.code);
        throw new AuditError(guard.code, guard.status);
      }
      if (!/UNIQUE|constraint/i.test(String(e && e.message))) break;
    }
  }
  console.warn("[audit] commit failed:", lastErr && lastErr.message ? lastErr.message : String(lastErr));
  throw new AuditError("audit_unavailable", 503);
}

/**
 * Re-compute the chain. Reports `edited` when a row's hash does not match its
 * content, `broken_link` when prev_hash does not match the previous row, and
 * `missing` for a gap in chain_seq. Legacy rows (chain_seq NULL) are skipped.
 */
export function verifyAuditChain(rows) {
  const chained = rows.filter((r) => r.chain_seq != null).sort((a, b) => a.chain_seq - b.chain_seq);
  const problems = [];
  let prev = null;
  for (const r of chained) {
    if (prev && r.chain_seq !== prev.chain_seq + 1) problems.push({ seq: prev.chain_seq + 1, kind: "missing" });
    if (!prev && r.chain_seq !== 1) problems.push({ seq: 1, kind: "missing" });
    if (rowHash(r) !== r.row_hash) problems.push({ seq: r.chain_seq, kind: "edited" });
    if ((prev ? prev.row_hash : null) !== (r.prev_hash ?? null) && (!prev || r.chain_seq === prev.chain_seq + 1)) {
      problems.push({ seq: r.chain_seq, kind: "broken_link" });
    }
    prev = r;
  }
  return { ok: problems.length === 0, checked: chained.length, problems };
}

export async function verifyAuditStore(db) {
  const rows = (await db.prepare(`SELECT ${COLS.join(", ")} FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq`).all()).results || [];
  return verifyAuditChain(rows);
}

/** JSON error response for an AuditError. */
export function auditErrorResponse(e) {
  return new Response(JSON.stringify({ success: false, error: e.code }), {
    status: e.status || 500, headers: { "content-type": "application/json" },
  });
}
