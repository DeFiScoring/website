// worker/lib/step-up.js
// ----------------------------------------------------------------------------
// Step-up for sensitive admin actions (#242). Design: docs/step-up.md.
//
// A session proves who signed in, possibly weeks ago. A step-up grant proves
// that the same principal approved *this exact change* moments ago:
//
//   1. challenge — the server computes the digest of { action, resource,
//      payload }, mints a single-use nonce and returns a human-readable
//      statement of the change to sign;
//   2. verify    — the signature over that statement must recover the
//      principal's wallet before the challenge expires; the grant is then
//      fresh for STEP_UP_FRESHNESS_MS (a recorded unknown: unset, step-up
//      is unavailable and every enforced action fails closed);
//   3. consume   — the mutation's audited batch inserts a consumption row;
//      a trigger aborts the batch unless the grant is verified, unexpired and
//      bound to the same principal, action and digest (migration 0030).
//
// Which actions need it is data (STEP_UP_POLICY, one row per permission).
// Enforcement is rolled out per action class with STEP_UP_ENFORCE (comma
// list of classes, or "all"); with enforcement on and no method available
// (STEP_UP_METHODS empty or "none"), every enforced action fails closed and
// routine actions are unaffected.
//
// The mechanism is an owner/security decision (#238): this module implements
// the method class `wallet_signature` (EIP-191 personal_sign by the
// principal's primary EOA wallet) and keeps the class name in every grant and
// audit row so another method can be added without changing the contract.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { PERMISSIONS } from "./permissions.js";
import { recoverPersonalSignAddress } from "./auth.js";

const enc = (s) => new TextEncoder().encode(s);
const hex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256Hex = (s) => hex(sha256(enc(String(s))));

/**
 * The freshness window is an owner decision, to be set after a usability
 * baseline (#242). It has no default: while STEP_UP_FRESHNESS_MS is unset or
 * not a positive whole number of milliseconds, no challenge is issued or
 * verified and every enforced action answers 403 step_up_unavailable with
 * reason `freshness_unset`. Routine actions are unaffected.
 */
export const STEP_UP_FRESHNESS = Object.freeze({
  status: "unknown", decided_by: "the designated owner", issue: "#242", config: "STEP_UP_FRESHNESS_MS",
  note: "set after a usability baseline; no default",
});
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const METHOD_CLASSES = Object.freeze(["wallet_signature"]);
export const STEP_UP_CLASSES = Object.freeze(["credentials", "routing", "model", "override", "roles"]);

/**
 * One row per permission (test/step-up.mjs checks the set is equal to
 * PERMISSIONS). `class` is set when step-up is required; `twoPerson` marks
 * actions whose change must be proposed and approved by different principals.
 *
 * Every owner node action is stepped up, quarantine, rollback and retire
 * included. Owner decision on #214 (2026-12-10): "Super Admin | every node
 * action: canary, allocation, drain, rollback, quarantine, rotate, revoke,
 * retire, register and verify | Step-up: each one", and "`owner` gains ...
 * `endpoint.quarantine` and `credentials.rotate`, all behind step-up." The
 * automatic guard quarantine (no human action) is not a principal's action
 * and needs no step-up.
 */
export const STEP_UP_POLICY = Object.freeze({
  "users.read":                  { required: false },
  "users.suspend":               { required: false },
  "users.note":                  { required: false },
  "users.admin_flag":            { required: true, class: "roles" },
  "subscriptions.read":          { required: false },
  "subscriptions.cancel":        { required: false },
  "subscriptions.refund":        { required: false },
  "subscriptions.tier_override": { required: false },
  "alerts.read":                 { required: false },
  "alerts.replay":               { required: false },
  "leads.read":                  { required: false },
  "leads.opt_out":               { required: false },
  "leads.delete":                { required: false },
  "retention.run":               { required: false },
  "backfill.read":               { required: false },
  "backfill.run":                { required: false },
  "health.read":                 { required: false },
  "audit.read":                  { required: false },
  "registry.read":               { required: false },
  "registry.endpoint.update":    { required: true, class: "routing" },
  "registry.endpoint.retire":    { required: true, class: "routing" },
  "credentials.rotate":          { required: true, class: "credentials" },
  "routing.publish":             { required: true, class: "routing", twoPerson: true },
  "traffic.allocate":            { required: true, class: "routing" },
  "endpoint.quarantine":         { required: true, class: "routing" },
  "model.read":                  { required: false },
  "model.propose":               { required: false },
  "model.promote":               { required: true, class: "model", twoPerson: true },
  "model.rollback":              { required: true, class: "model" },
  "universe.read":               { required: false },
  "universe.configure":          { required: false },
  "corrections.apply":           { required: true, class: "override" },
  "licences.manage":             { required: false },
  "evidence.override":           { required: true, class: "override", twoPerson: true },
  "disposition.record":          { required: false },
  "roles.read":                  { required: false },
  "roles.grant":                 { required: true, class: "roles" },
  "roles.revoke":                { required: true, class: "roles" },
  "recovery.execute":            { required: true, class: "roles", twoPerson: true },
  "policy.update":               { required: true, class: "roles", twoPerson: true },
});

export class StepUpError extends Error {
  constructor(code, status = 403, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}

export function policyFor(action) {
  const p = STEP_UP_POLICY[action];
  if (!p) throw new StepUpError("unknown_action", 500);
  return p;
}

/** The configured freshness window in ms, or null when unset or invalid (fail closed). */
export function freshnessMs(env) {
  const raw = env && env.STEP_UP_FRESHNESS_MS;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export function enabledMethods(env) {
  const raw = env && env.STEP_UP_METHODS;
  if (raw == null) return ["wallet_signature"];
  return String(raw).split(",").map((s) => s.trim()).filter((m) => METHOD_CLASSES.includes(m));
}
/**
 * Can step-up be performed at all here? { ok: true, methods, freshness } or
 * { ok: false, reason } with reason `no_method` (STEP_UP_METHODS empty or
 * "none") or `freshness_unset`. Every caller treats "not ok" as refusal.
 */
export function stepUpAvailability(env) {
  const methods = enabledMethods(env);
  if (!methods.length) return { ok: false, reason: "no_method" };
  const freshness = freshnessMs(env);
  if (freshness == null) return { ok: false, reason: "freshness_unset" };
  return { ok: true, methods, freshness };
}

/**
 * Every way step-up can refuse, and what the caller sees. None of them
 * writes the change; the client keeps its form and can ask again.
 */
export const STEP_UP_FAILURE_STATES = Object.freeze({
  unavailable_no_method:   { status: 403, error: "step_up_unavailable", reason: "no_method" },
  unavailable_freshness:   { status: 403, error: "step_up_unavailable", reason: "freshness_unset" },
  required_absent:         { status: 403, error: "step_up_required" },
  grant_not_found:         { status: 403, error: "step_up_required", reason: "grant_not_found" },
  grant_principal_mismatch:{ status: 403, error: "step_up_required", reason: "grant_principal_mismatch" },
  grant_consumed:          { status: 403, error: "step_up_required", reason: "grant_consumed" },
  grant_not_verified:      { status: 403, error: "step_up_required", reason: "grant_not_verified" },
  grant_action_mismatch:   { status: 403, error: "step_up_required", reason: "grant_action_mismatch" },
  grant_payload_mismatch:  { status: 403, error: "step_up_required", reason: "grant_payload_mismatch" },
  grant_expired:           { status: 403, error: "step_up_required", reason: "grant_expired" },
  challenge_expired:       { status: 403, error: "challenge_expired" },
  challenge_cancelled:     { status: 409, error: "challenge_cancelled" },
  challenge_reused:        { status: 409, error: "challenge_verified" },
  signature_mismatch:      { status: 403, error: "signature_mismatch" },
});

/** Is step-up enforced for this action in this environment? */
export function isEnforced(env, action) {
  const p = policyFor(action);
  if (!p.required) return false;
  const set = env && env.STEP_UP_ENFORCE;
  if (set == null || set === "") return false;
  const raw = String(set).split(",").map((s) => s.trim()).filter(Boolean);
  // A name that is no class, or a value that names none, is a typing error:
  // every class is enforced, so that "role" for "roles" does not switch the
  // confirmation off unnoticed.
  return !raw.length || raw.includes("all") || raw.includes(p.class) || raw.some((c) => !STEP_UP_CLASSES.includes(c));
}

/** Canonical JSON: object keys sorted at every level, undefined dropped. */
export function canonical(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonical(x) ?? "null").join(",") + "]";
  return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}
/** Digest of the exact change: action, target resource and payload. */
export function payloadDigest(action, resource = {}, payload = {}) {
  return sha256Hex(canonical({ action, resource: resource || {}, payload: payload || {} }));
}

const iso = (ms) => new Date(ms).toISOString();
function oneLine(s, max = 200) { return String(s ?? "").replace(/[\r\n\t]+/g, " ").slice(0, max); }

const word = (v) => (/^[\w:.\-]{1,100}$/.test(String(v)) ? String(v) : "(unreadable)");
const only = (o, ...keys) => Object.keys(o || {}).sort().join() === keys.sort().join();
const until = (ms) => (ms == null ? "no expiry" : Number.isSafeInteger(ms) && Math.abs(ms) <= 8.64e15 ? "expires " + new Date(ms).toISOString() : "unreadable expiry");
const scoped = (s) => (s == null ? "all scopes" : "scope " + oneLine(s, 80));

/**
 * The change in words, from the same values as the digest, never from the
 * page. An action or a payload not described here gives the action and the
 * ids it names: its payload may hold something that must not be stored in a
 * statement, so the person is told that only the digest covers the details.
 */
export function describeChange(action, resource = {}, payload = {}) {
  if (action === "users.admin_flag" && typeof payload.is_admin === "boolean") {
    return (payload.is_admin ? "Give admin access to account " : "Remove admin access from account ") + word(resource.user_id);
  }
  if (["roles.grant", "roles.revoke"].includes(action) && only(resource, "principal_id") && only(payload, "identity_link", "version")) {
    const who = "account " + word(resource.principal_id) + " (version " + word(payload.version) + ")";
    if (payload.identity_link === "activate" && action === "roles.grant") return "Confirm that I verified the person behind " + who;
    if (["suspended", "revoked"].includes(payload.identity_link) && action === "roles.revoke") return (payload.identity_link === "revoked" ? "Revoke" : "Suspend") + " the verified identity of " + who;
  }
  if (action === "roles.grant" && only(resource, "principal_id")) {
    const to = " to account " + word(resource.principal_id);
    if (only(payload, "role_id", "bootstrap")) return "Give role " + word(payload.role_id) + to + " (first owner)";
    if (only(payload, "role_id", "scope", "expires_at")) return `Give role ${word(payload.role_id)}${to}, ${scoped(payload.scope)}, ${until(payload.expires_at)}`;
  }
  if (action === "roles.grant" && only(resource, "assignment_id")) {
    const parts = [...("scope_json" in payload ? [scoped(payload.scope_json)] : []), ...("expires_at" in payload ? [until(payload.expires_at)] : [])];
    if (parts.length && parts.length === Object.keys(payload).length) return `Change role assignment ${word(resource.assignment_id)}: ${parts.join(", ")}`;
  }
  if (action === "roles.revoke" && only(resource, "assignment_id") && only(payload)) return "Revoke role assignment " + word(resource.assignment_id);
  if (action === "roles.revoke" && only(resource, "principal_id") && only(payload, "all") && payload.all === true) return "Revoke every role of account " + word(resource.principal_id);
  if (action === "recovery.execute" && only(resource, "request_id") && only(payload, "beneficiary_id", "kind", "subject_owner_id")) {
    return `Complete owner recovery ${word(resource.request_id)} (${word(payload.kind)}): owner role to account ${word(payload.beneficiary_id)}`
      + (payload.subject_owner_id == null ? "" : `, replacing account ${word(payload.subject_owner_id)}`);
  }
  const ids = Object.keys(resource).sort().slice(0, 3).map((k) => word(k) + " " + word(resource[k])).join(", ");
  return action + (ids ? " on " + ids : "") + " (details: only in the digest)";
}

/** The human-readable statement the principal signs. */
export function buildStatement({ action, principalId, wallet, digest, summary, nonce, issuedAt, expiresAt, env }) {
  return [
    "DeFi Scoring admin step-up",
    "I approve this change and only this change.",
    "",
    "Environment: " + oneLine((env && env.AUDIT_ENV) || "unspecified", 40),
    "Action: " + action,
    "Principal: " + principalId,
    "Wallet: " + wallet,
    "Change: " + oneLine(summary || action),
    "Change digest: " + digest,
    "Nonce: " + nonce,
    "Issued At: " + iso(issuedAt),
    "Expires At: " + iso(expiresAt),
  ].join("\n");
}

const newId = () => "su_" + crypto.randomUUID().replace(/-/g, "");

/**
 * Issue a challenge for { action, resource, payload } on behalf of `principal`
 * ({ id, primary_wallet }). Returns { challengeId, statement, digest, expiresAt }.
 */
export async function issueChallenge(env, { principal, action, resource = {}, payload = {}, summary, now = Date.now() }) {
  const p = policyFor(action);
  if (!p.required) throw new StepUpError("step_up_not_required", 400);
  const avail = stepUpAvailability(env);
  if (!avail.ok) throw new StepUpError("step_up_unavailable", 403, avail.reason);
  const methods = avail.methods;
  if (!principal || !principal.id || !/^0x[0-9a-fA-F]{40}$/.test(principal.primary_wallet || "")) {
    throw new StepUpError("step_up_method_unavailable_for_principal", 403);
  }
  const digest = payloadDigest(action, resource, payload);
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const expiresAt = now + CHALLENGE_TTL_MS;
  const wallet = principal.primary_wallet.toLowerCase();
  const statement = buildStatement({ action, principalId: String(principal.id), wallet, digest, summary, nonce, issuedAt: now, expiresAt, env });
  const id = newId();
  await env.HEALTH_DB.prepare(
    `INSERT INTO step_up_grants (id, principal_id, wallet_address, action, payload_digest, method_class, nonce, statement,
                                 status, challenge_issued_at, challenge_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'challenged', ?, ?)`
  ).bind(id, String(principal.id), wallet, action, digest, methods[0], nonce, statement, now, expiresAt).run();
  return { challengeId: id, statement, digest, method: methods[0], expiresAt };
}

/**
 * Verify the signed statement. The signer must be the challenged principal's
 * wallet, the caller must be that principal, and the challenge must not have
 * expired (server clock; `now >= expires` is expired). Returns the grant.
 */
export async function verifyChallenge(env, { principal, challengeId, signature, now = Date.now() }) {
  const avail = stepUpAvailability(env);
  if (!avail.ok) throw new StepUpError("step_up_unavailable", 403, avail.reason);
  const g = await env.HEALTH_DB.prepare("SELECT * FROM step_up_grants WHERE id = ?").bind(String(challengeId || "")).first();
  if (!g) throw new StepUpError("challenge_not_found", 404);
  if (!principal || String(principal.id) !== g.principal_id) throw new StepUpError("challenge_principal_mismatch", 403);
  if (g.status !== "challenged") throw new StepUpError("challenge_" + g.status, 409);
  if (now >= g.challenge_expires_at) throw new StepUpError("challenge_expired", 403);
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{128,130}$/.test(signature)) throw new StepUpError("malformed_signature", 400);
  const signer = recoverPersonalSignAddress(g.statement, signature);
  if (!signer || signer.toLowerCase() !== g.wallet_address) throw new StepUpError("signature_mismatch", 403);
  const fresh = avail.freshness;
  const res = await env.HEALTH_DB.prepare(
    `UPDATE step_up_grants SET status = 'verified', verified_at = ?, grant_expires_at = ?, freshness_ms = ?
      WHERE id = ? AND status = 'challenged' AND challenge_expires_at > ?`
  ).bind(now, now + fresh, fresh, g.id, now).run();
  if (!res.meta.changes) throw new StepUpError("challenge_consumed", 409);
  return { grantId: g.id, action: g.action, digest: g.payload_digest, method: g.method_class, verifiedAt: now, expiresAt: now + fresh };
}

export async function cancelChallenge(env, { principal, challengeId }) {
  const res = await env.HEALTH_DB.prepare(
    "UPDATE step_up_grants SET status = 'cancelled' WHERE id = ? AND principal_id = ? AND status IN ('challenged','verified')"
  ).bind(String(challengeId || ""), String(principal && principal.id)).run();
  return res.meta.changes > 0;
}

function required(action, digest, extra = {}) {
  return { required: true, error: "step_up_required", action, payload_digest: digest, challenge: "/api/admin/step-up/challenge", ...extra };
}

/**
 * Check, before any write, whether the request carries a usable grant for this
 * exact change. Returns
 *   { required: false }                                   — not enforced here
 *   { required: true, ok: true, grant, consume(db, reqId, now), audit }
 *   { required: true, ok: false, status, body }           — answer the client
 *
 * `consume` is the D1 statement to put in the same batch as the mutation and
 * its audit row; the trigger is the authority, this check only explains.
 */
export async function checkStepUp(env, { principal, action, resource = {}, payload = {}, grantId, now = Date.now(), force = false }) {
  // `force`: always required here, whatever the rollout (the owner ceremony, #243).
  if (!force && !isEnforced(env, action)) return { required: false };
  const digest = payloadDigest(action, resource, payload);
  // Unavailable (no method, or the freshness window not decided): fail
  // closed, even for a grant verified while it was available.
  const avail = stepUpAvailability(env);
  if (!avail.ok) return { required: true, ok: false, status: 403, body: { success: false, error: "step_up_unavailable", action, reason: avail.reason } };
  if (!grantId) return { required: true, ok: false, status: 403, body: { success: false, ...required(action, digest) } };
  const g = await env.HEALTH_DB.prepare("SELECT * FROM step_up_grants WHERE id = ?").bind(String(grantId)).first();
  let reason = null;
  if (!g) reason = "grant_not_found";
  else if (g.principal_id !== String(principal && principal.id)) reason = "grant_principal_mismatch";
  else if (g.status === "consumed") reason = "grant_consumed";
  else if (g.status !== "verified") reason = "grant_not_verified";
  else if (g.action !== action) reason = "grant_action_mismatch";
  else if (g.payload_digest !== digest) reason = "grant_payload_mismatch";
  else if (!(g.grant_expires_at > now)) reason = "grant_expired";
  if (reason) return { required: true, ok: false, status: 403, body: { success: false, ...required(action, digest, { reason }) } };
  return {
    required: true, ok: true, grant: g,
    consume: (db, reqId, at = now) => db.prepare(
      `INSERT INTO step_up_consumptions (grant_id, principal_id, action, payload_digest, consumed_at, request_id) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(g.id, g.principal_id, action, digest, at, reqId || null),
    audit: stepUpAuditRecord(g),
  };
}

/** What the audit row keeps: method class, times, freshness and a nonce reference — no signature. */
export function stepUpAuditRecord(g) {
  return {
    method_class: g.method_class,
    grant_id: g.id,
    verified_at: g.verified_at,
    freshness_ms: g.freshness_ms,
    nonce_ref: "sha256:" + sha256Hex(g.nonce).slice(0, 16),
    payload_digest: g.payload_digest,
  };
}

/** Two-person rule: the approver of a change may not be its proposer. */
export function checkTwoPerson(action, { proposerId, approverId }) {
  const p = policyFor(action);
  if (!p.twoPerson) return { ok: true };
  if (!proposerId || !approverId) return { ok: false, error: "second_approver_required" };
  if (String(proposerId) === String(approverId)) return { ok: false, error: "self_approval" };
  return { ok: true };
}

/** The error a failed consumption (trigger abort) surfaces as. */
export function isStepUpAbort(e) {
  return /step_up_grant_invalid/.test(String(e && e.message));
}
