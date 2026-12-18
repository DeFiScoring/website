// worker/lib/chain/credentials.js
// ----------------------------------------------------------------------------
// Credential references for chain sources (#210).
// Contract: docs/data-contracts/chain-credentials.md
//
// The registry (#204) and this table hold *references* only. A reference
// names a platform secret (`secret_name`) whose value is set out of band
// (wrangler secret put / dashboard). No function here accepts a credential
// value from a caller, and none returns one except `resolveCredential` /
// `withCredential`, which hand it to the outbound adapter and nowhere else.
// The control plane sees a short fingerprint (fp:<8 hex>) at most.
//
// Rotation: add (pending_verification) → verify with a read-only probe →
// activate (old active becomes retiring; both valid during overlap) → retire
// the old one. Revocation is immediate and per reference: the next resolve
// fails closed, and a request that resolved before the revocation is refused
// when it returns (`unavailable`), so the router falls back for that chain
// only.
//
// Every change goes through one enforcement hook (`changeCredential`):
// `credentials.rotate` permission, step-up when enforced (#242), and one D1
// batch with the durable audit row (#236). Until step-up is enforced for the
// credentials class, only fixture and simulator references are accepted.
// ----------------------------------------------------------------------------

import { sha256Hex, buildAuditRow, commitAudited, requireReason } from "../audit.js";
import { authorize } from "../permissions.js";
import { checkStepUp, isEnforced } from "../step-up.js";

export const CREDENTIAL_STATES = Object.freeze(["pending_verification", "active", "retiring", "retired", "revoked"]);
export const ENV_CLASSES = Object.freeze(["fixture", "simulator", "production"]);
export const PERMISSION = "credentials.rotate";
// Provisional, to be set after an operator baseline: how old a verification
// may be when the reference is activated.
export const VERIFY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// last_used_at is written at most this often per reference.
export const TOUCH_INTERVAL_MS = 60 * 60 * 1000;
export const INVENTORY_DEFAULTS = Object.freeze({ unusedMs: 30 * 24 * 60 * 60 * 1000, expiringMs: 14 * 24 * 60 * 60 * 1000 });

const REF_RE = /^cred:[A-Za-z0-9_.:-]{1,91}$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const LIVE = ["pending_verification", "active", "retiring"];

export class CredentialError extends Error {
  constructor(code, status = 409, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}

/** Short, non-reversible fingerprint shown to operators. */
export const fingerprint = (value) => "fp:" + sha256Hex(String(value)).slice(0, 8);

/** Production references only once step-up is enforced for the credentials class. */
export function productionAllowed(env) { return isEnforced(env, PERMISSION); }

const isExpired = (c, now) => c.expires_at != null && Number(c.expires_at) <= now;
/** Lifecycle state with `expired` derived. */
export function credentialState(c, now = Date.now()) {
  return LIVE.includes(c.state) && isExpired(c, now) ? "expired" : c.state;
}

async function getRef(db, ref) {
  const c = await db.prepare("SELECT * FROM chain_credentials WHERE ref = ?").bind(String(ref)).first();
  if (!c) throw new CredentialError("credential_not_found", 404);
  return c;
}
async function liveFor(db, endpointId) {
  return (await db.prepare("SELECT * FROM chain_credentials WHERE endpoint_id = ? AND state IN ('pending_verification','active','retiring')").bind(endpointId).all()).results || [];
}

/** What an API may show about a reference: never the value. */
export function publicView(c, now = Date.now()) {
  return {
    ref: c.ref, endpoint_id: c.endpoint_id, secret_name: c.secret_name, env_class: c.env_class,
    fingerprint: c.fingerprint, state: credentialState(c, now), replaces_ref: c.replaces_ref,
    created_by: c.created_by, created_at: c.created_at, verified_at: c.verified_at, activated_at: c.activated_at,
    last_used_at: c.last_used_at, last_rotated_at: c.last_rotated_at, expires_at: c.expires_at,
    retired_at: c.retired_at, revoked_at: c.revoked_at, version: c.version,
  };
}

// ---- the one enforcement hook -------------------------------------------------------

// kind → step-up required (when enforced for the credentials class)
export const CHANGE_KINDS = Object.freeze({ add: true, verify: false, activate: true, retire: false, revoke: true });

/**
 * The single gate for every credential change. Checks the permission, the
 * step-up grant (bound to kind, reference and payload) and commits
 * `statements` with the audit row and the grant consumption in one batch.
 * Until #242 is enforced for "credentials", the session + durable audit are
 * the gate and only fixture/simulator references are accepted.
 */
export async function changeCredential(env, auth, { kind, ref, endpointId, envClass, before, after, payload = {}, statements, reason, request, stepUpGrant, now }) {
  if (typeof kind !== "string" || !Object.hasOwn(CHANGE_KINDS, kind)) throw new CredentialError("unknown_change", 400);
  const d = authorize(auth.principal, PERMISSION, { endpoint_id: endpointId }, { mode: auth.mode });
  if (!d.allow) throw new CredentialError("forbidden", 403, d.reason);
  if (envClass === "production" && !productionAllowed(env)) throw new CredentialError("production_requires_step_up", 409);
  const why = requireReason("credential.change", reason);
  let su = null;
  if (CHANGE_KINDS[kind]) {
    const r = await checkStepUp(env, { principal: auth.user, action: PERMISSION, resource: { credential_ref: ref, endpoint_id: endpointId }, payload: { kind, ...payload }, grantId: stepUpGrant, now });
    if (r.required && !r.ok) throw new CredentialError(r.body.error, r.status, r.body);
    if (r.required) su = r;
  }
  const row = buildAuditRow(env, {
    actor: auth.user, action: "credential.change", targetId: ref,
    before, after: { ...after, kind }, reason: why, request, now, stepUp: su ? su.audit : null,
  });
  const db = env.HEALTH_DB;
  const res = await commitAudited(env, row, [...statements, ...(su ? [su.consume(db, row.request_id, now)] : [])]);
  return { auditSeq: res.chain_seq };
}

// Compare-and-swap on the reference's version; a lost race aborts the batch
// (batch_guards, migration 0035 → AuditError version_conflict).
function cas(db, cur, set, now) {
  const cols = Object.keys(set);
  return [
    db.prepare(`UPDATE chain_credentials SET ${cols.map((k) => k + " = ?").join(", ")}, version = version + 1 WHERE ref = ? AND version = ?`)
      .bind(...cols.map((k) => set[k]), cur.ref, cur.version),
    db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1"),
  ];
}
const snap = (c, now) => c ? { ref: c.ref, endpoint_id: c.endpoint_id, from_state: credentialState(c, now), fingerprint: c.fingerprint, version: c.version } : null;

/**
 * Does an ended reference (in `ended` states) carry this secret name or
 * fingerprint while no live reference does? Then the secret was ended, and
 * bringing it back under a new reference would undo the revocation.
 */
async function endedSecret(db, column, value, ended, exceptRef = "") {
  const col = column === "fingerprint" ? "fingerprint" : "secret_name";
  const marks = ended.map(() => "?").join(",");
  const liveMarks = LIVE.map(() => "?").join(",");
  const row = await db.prepare(
    `SELECT 1 AS x FROM chain_credentials WHERE ${col} = ? AND state IN (${marks}) AND ref <> ?
       AND NOT EXISTS (SELECT 1 FROM chain_credentials WHERE ${col} = ? AND state IN (${liveMarks}) AND ref <> ?)`
  ).bind(value, ...ended, exceptRef, value, ...LIVE, exceptRef).first();
  return !!row;
}

// ---- operations ----------------------------------------------------------------------

/** Register a reference to a secret that already exists in the platform store. */
export async function addCredential(env, auth, { endpointId, ref, secretName, envClass, expiresAt = null }, { reason, request, stepUpGrant, now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  if (!REF_RE.test(String(ref || ""))) throw new CredentialError("invalid_ref", 400);
  if (!SECRET_NAME_RE.test(String(secretName || ""))) throw new CredentialError("invalid_secret_name", 400);
  if (!ENV_CLASSES.includes(envClass)) throw new CredentialError("invalid_env_class", 400);
  if (expiresAt != null && !(Number.isInteger(expiresAt) && expiresAt > now)) throw new CredentialError("invalid_expiry", 400);
  const ep = await db.prepare("SELECT id, enrollment_state FROM provider_endpoints WHERE id = ?").bind(String(endpointId || "")).first();
  if (!ep) throw new CredentialError("endpoint_not_found", 404);
  if (ep.enrollment_state === "retired") throw new CredentialError("endpoint_retired", 409);
  if (await db.prepare("SELECT 1 AS x FROM chain_credentials WHERE ref = ?").bind(ref).first()) throw new CredentialError("credential_exists", 409);
  // A revoked reference's secret must not come back under a new reference (S12
  // criterion 43): the name is refused here, the value at verify (fingerprint).
  // A secret that a live reference still names was never deleted (decision 2a,
  // secretDeletePlan), so sharing it stays allowed.
  if (await endedSecret(db, "secret_name", secretName, ["revoked"])) {
    throw new CredentialError("secret_revoked", 409);
  }
  const live = await liveFor(db, ep.id);
  if (live.some((c) => c.state === "pending_verification")) throw new CredentialError("pending_exists", 409);
  const active = live.find((c) => c.state === "active");
  const payload = { ref, secret_name: secretName, env_class: envClass, expires_at: expiresAt };
  const res = await changeCredential(env, auth, {
    kind: "add", ref, endpointId: ep.id, envClass, before: null,
    after: { ref, endpoint_id: ep.id, to_state: "pending_verification", env_class: envClass, expires_at: expiresAt, version: 1 },
    payload, reason, request, stepUpGrant, now,
    statements: [db.prepare(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, state, replaces_ref, created_by, created_at, expires_at)
                             VALUES (?, ?, ?, ?, 'pending_verification', ?, ?, ?, ?)`)
      .bind(ref, ep.id, secretName, envClass, active ? active.ref : null, String(auth.user.id), now, expiresAt)],
  });
  return { ...res, credential: publicView(await getRef(db, ref), now) };
}

/**
 * Verify a pending reference with a read-only probe. `probe(value)` is the
 * adapter's network identity check (#212/#213) and must resolve to
 * `{ ok: true, networkId }` for the endpoint's chain. Records the fingerprint.
 */
export async function verifyCredential(env, auth, ref, { probe, reason, request, now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  const cur = await getRef(db, ref);
  if (cur.state !== "pending_verification") throw new CredentialError("invalid_transition", 409, { from: cur.state, kind: "verify" });
  if (isExpired(cur, now)) throw new CredentialError("credential_expired", 409);
  if (typeof probe !== "function") throw new CredentialError("probe_required", 400);
  const value = secretValue(env, cur);
  if (value == null) throw new CredentialError("secret_missing", 409);
  const chain = await db.prepare("SELECT c.expected_network_id AS net FROM provider_endpoints e JOIN chains c ON c.id = e.chain_id WHERE e.id = ?").bind(cur.endpoint_id).first();
  let out;
  try { out = await probe(value); } catch { out = { ok: false, error: { code: "unavailable" } }; }
  if (!out || !out.ok) throw new CredentialError("verification_failed", 409, { code: (out && out.error && out.error.code) || "unavailable" });
  if (!chain || out.networkId !== chain.net) throw new CredentialError("verification_failed", 409, { code: "wrong_network" });
  const fp = fingerprint(value);
  // The same value stored under a fresh secret name: refuse a value a revoked or
  // retired reference already carried, on any endpoint (S12 criteria 40/43).
  if (await endedSecret(db, "fingerprint", fp, ["revoked", "retired"], ref)) {
    throw new CredentialError("secret_revoked", 409);
  }
  const res = await changeCredential(env, auth, {
    kind: "verify", ref, endpointId: cur.endpoint_id, envClass: cur.env_class, before: snap(cur, now),
    after: { ref, to_state: "pending_verification", fingerprint: fp, version: cur.version + 1 },
    reason, request, now, statements: cas(db, cur, { fingerprint: fp, verified_at: now }, now),
  });
  return { ...res, credential: publicView(await getRef(db, ref), now) };
}

/**
 * Switch: the verified pending reference becomes active; the previous active
 * becomes retiring and stays valid until retired. One batch.
 */
export async function activateCredential(env, auth, ref, { reason, request, stepUpGrant, now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  const cur = await getRef(db, ref);
  if (cur.state !== "pending_verification") throw new CredentialError("invalid_transition", 409, { from: cur.state, kind: "activate" });
  if (isExpired(cur, now)) throw new CredentialError("credential_expired", 409);
  if (!cur.fingerprint || cur.verified_at == null) throw new CredentialError("not_verified", 409);
  if (now - Number(cur.verified_at) > VERIFY_MAX_AGE_MS) throw new CredentialError("verification_stale", 409);
  // The secret must still be the one that was verified.
  const value = secretValue(env, cur);
  if (value == null || fingerprint(value) !== cur.fingerprint) throw new CredentialError("secret_changed_since_verification", 409);
  const live = await liveFor(db, cur.endpoint_id);
  if (live.some((c) => c.state === "retiring")) throw new CredentialError("retire_previous_first", 409);
  const old = live.find((c) => c.state === "active");
  const statements = [
    ...(old ? cas(db, old, { state: "retiring" }, now) : []),
    ...cas(db, cur, { state: "active", activated_at: now, last_rotated_at: old ? now : null }, now),
  ];
  const res = await changeCredential(env, auth, {
    kind: "activate", ref, endpointId: cur.endpoint_id, envClass: cur.env_class, before: snap(cur, now),
    after: { ref, to_state: "active", fingerprint: cur.fingerprint, version: cur.version + 1, replaces_ref: old ? old.ref : null },
    payload: { replaces: old ? old.ref : null, fingerprint: cur.fingerprint }, reason, request, stepUpGrant, now, statements,
  });
  return { ...res, credential: publicView(await getRef(db, ref), now), retiring: old ? old.ref : null };
}

/** End the overlap: a retiring reference stops being valid. Narrowing: no step-up. */
export async function retireCredential(env, auth, ref, { reason, request, now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  const cur = await getRef(db, ref);
  if (cur.state !== "retiring") throw new CredentialError("invalid_transition", 409, { from: cur.state, kind: "retire" });
  const res = await changeCredential(env, auth, {
    kind: "retire", ref, endpointId: cur.endpoint_id, envClass: cur.env_class, before: snap(cur, now),
    after: { ref, to_state: "retired", version: cur.version + 1 }, reason, request, now,
    statements: cas(db, cur, { state: "retired", retired_at: now }, now),
  });
  return { ...res, credential: publicView(await getRef(db, ref), now) };
}

/** Immediate, per reference. In-flight requests that resolved it fail closed. */
export async function revokeCredential(env, auth, ref, { reason, request, stepUpGrant, now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  const cur = await getRef(db, ref);
  if (!LIVE.includes(cur.state)) throw new CredentialError("invalid_transition", 409, { from: cur.state, kind: "revoke" });
  const res = await changeCredential(env, auth, {
    kind: "revoke", ref, endpointId: cur.endpoint_id, envClass: cur.env_class, before: snap(cur, now),
    after: { ref, to_state: "revoked", version: cur.version + 1 }, payload: { from: cur.state }, reason, request, stepUpGrant, now,
    statements: cas(db, cur, { state: "revoked", revoked_at: now }, now),
  });
  return { ...res, credential: publicView(await getRef(db, ref), now), secret_delete: (await secretDeletePlan(db, [ref]))[0] };
}

export const CREDENTIAL_OPERATIONS = Object.freeze({ activate: activateCredential, retire: retireCredential, revoke: revokeCredential });
/** Admin route dispatch for operations on an existing reference (verify needs an adapter probe: library only). */
export function applyCredentialOperation(env, auth, ref, op, opts) {
  const fn = Object.prototype.hasOwnProperty.call(CREDENTIAL_OPERATIONS, op) ? CREDENTIAL_OPERATIONS[op] : null;
  if (!fn) throw new CredentialError("unknown_operation", 404);
  return fn(env, auth, ref, opts);
}

// ---- secret deletion on revocation (owner decision 2026-12-10, 2a) ------------------
// "2a: revoking also deletes the secret value from the secret store (`wrangler
// secret delete` or the dashboard, out of band). [...] `secret_name` is not unique
// in 0033. Deleting a secret that another live reference still names would break
// that reference." (#210, owner decision recorded 2026-12-10.)
//
// The Worker cannot delete a platform secret itself, so a revocation returns the
// out-of-band step it requires. Revocation is never refused or delayed by this:
// the reference stops resolving at once either way. When another live reference
// names the same secret, deletion is held (`held_shared`) and that reference must
// be rotated onto its own secret first; the inventory keeps flagging the revoked
// reference until then.

/** Live references, other than `ref`, that name the same secret. [] = deletion is safe. */
export async function secretSharedByLive(db, ref) {
  const row = await db.prepare("SELECT secret_name FROM chain_credentials WHERE ref = ?").bind(String(ref)).first();
  if (!row) return [];
  return ((await db.prepare(`SELECT ref FROM chain_credentials WHERE secret_name = ? AND ref <> ? AND state IN (${LIVE.map(() => "?").join(",")}) ORDER BY ref`)
    .bind(row.secret_name, String(ref), ...LIVE).all()).results || []).map((r) => r.ref);
}

/**
 * For revoked references: the out-of-band secret deletion each one requires.
 *   { ref, secret_name, action: "delete_required" | "held_shared", shared_with: [refs] }
 * The secret name is a binding name, not a value; nothing here reads the value.
 */
export async function secretDeletePlan(db, refs) {
  const out = [];
  for (const ref of refs) {
    const row = await db.prepare("SELECT ref, secret_name FROM chain_credentials WHERE ref = ?").bind(String(ref)).first();
    if (!row) continue;
    const shared = await secretSharedByLive(db, row.ref);
    out.push({ ref: row.ref, secret_name: row.secret_name, action: shared.length ? "held_shared" : "delete_required", shared_with: shared });
  }
  return out;
}

// ---- resolution (outbound adapters only) ----------------------------------------------

function secretValue(env, c) {
  const v = env && Object.prototype.hasOwnProperty.call(env, c.secret_name) ? env[c.secret_name] : null;
  return typeof v === "string" && v.length ? v : null;
}

const unavailable = (endpointId, reason) => new CredentialError("unavailable", 503, { endpoint_id: endpointId, reason });

/**
 * The credential an outbound request to `endpointId` must carry.
 * Returns null when the endpoint has no references at all (keyless source).
 * Throws CredentialError("unavailable") — never a value or URL in the error —
 * when references exist but none is usable.
 */
export async function resolveCredential(env, endpointId, { now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  const rows = (await db.prepare("SELECT * FROM chain_credentials WHERE endpoint_id = ?").bind(endpointId).all()).results || [];
  if (!rows.length) return null;
  const c = rows.find((r) => r.state === "active");
  if (!c) throw unavailable(endpointId, "no_active_credential");
  if (isExpired(c, now)) throw unavailable(endpointId, "expired");
  if (c.env_class === "production" && !productionAllowed(env)) throw unavailable(endpointId, "production_not_enabled");
  const value = secretValue(env, c);
  if (value == null) throw unavailable(endpointId, "secret_missing");
  if (!c.fingerprint || fingerprint(value) !== c.fingerprint) throw unavailable(endpointId, "fingerprint_mismatch");
  return { ref: c.ref, value, fingerprint: c.fingerprint };
}

/**
 * Run `fn(value)` with the endpoint's credential, then confirm the reference
 * was not revoked meanwhile: a revoked credential's in-flight result is
 * discarded (fail closed). A rotation during the call is fine: the old
 * reference is retiring, still valid.
 */
export async function withCredential(env, endpointId, fn, { now = Date.now(), clock = Date.now } = {}) {
  const cred = await resolveCredential(env, endpointId, { now });
  const out = await fn(cred ? cred.value : null);
  if (cred) {
    const db = env.HEALTH_DB;
    const after = await db.prepare("SELECT state, expires_at FROM chain_credentials WHERE ref = ?").bind(cred.ref).first();
    if (!after || !["active", "retiring"].includes(after.state)) throw unavailable(endpointId, "revoked_in_flight");
    const t = clock();
    await db.prepare("UPDATE chain_credentials SET last_used_at = ? WHERE ref = ? AND (last_used_at IS NULL OR last_used_at < ?)")
      .bind(t, cred.ref, t - TOUCH_INTERVAL_MS).run();
  }
  return out;
}

// ---- inventory -----------------------------------------------------------------------

/**
 * Every reference with derived state and operator flags (unused, expiring,
 * expired, overlap_open, and for revoked references the 2a secret deletion:
 * secret_delete_due, or secret_delete_held while another live reference names
 * the same secret). With `secrets` (the Worker env), a revoked reference whose
 * secret is already absent from the store carries neither flag; without it the
 * store cannot be seen, so a due deletion is listed until the operator confirms.
 */
export async function credentialInventory(db, { now = Date.now(), unusedMs = INVENTORY_DEFAULTS.unusedMs, expiringMs = INVENTORY_DEFAULTS.expiringMs, secrets = null } = {}) {
  const rows = (await db.prepare("SELECT * FROM chain_credentials ORDER BY endpoint_id, created_at, ref").all()).results || [];
  const liveNames = new Set(rows.filter((c) => LIVE.includes(c.state)).map((c) => c.secret_name));
  return rows.map((c) => {
    const v = publicView(c, now);
    const live = LIVE.includes(c.state);
    const flags = [];
    if (live && v.state === "expired") flags.push("expired");
    else if (live && c.expires_at != null && Number(c.expires_at) - now <= expiringMs) flags.push("expiring");
    if (c.state === "active" && (c.last_used_at == null ? now - Number(c.activated_at || c.created_at) : now - Number(c.last_used_at)) > unusedMs) flags.push("unused");
    if (c.state === "retiring") flags.push("overlap_open");
    if (c.state === "revoked" && (secrets == null || secretValue(secrets, c) != null)) flags.push(liveNames.has(c.secret_name) ? "secret_delete_held" : "secret_delete_due");
    return { ...v, flags };
  });
}

// ---- after an offline restore (S08-N50) ----------------------------------------------
// A restore from a backup taken before a revocation brings the reference back
// as active, and since the secret still exists in the store its fingerprint
// matches and it resolves again. The durable audit log records every
// credential.change; this re-applies the ones that ended a reference
// (revoked or retired), lowering only, through the table's own transition
// edges (trg_chain_credentials_transition). It does not read the live
// inventory, which a restore has replaced. Run it through
// lib/restore-guard.js, which first checks that the audit log can be trusted.
const LOWER_PATH = Object.freeze({
  revoked: { active: ["revoked"], retiring: ["revoked"], pending_verification: ["revoked"] },
  retired: { active: ["retiring", "retired"], retiring: ["retired"], pending_verification: ["revoked"] },
});
export async function reapplyCredentialEndsAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB;
  const actor = { id: "system:restore-guard", role: "system" };
  const rows = (await db.prepare(
    "SELECT chain_seq, target_id, actor_id, created_at, after_json FROM admin_audit_log WHERE action = 'credential.change' AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq"
  ).all()).results || [];
  const ends = [];
  for (const r of rows) {
    let a = null; try { a = JSON.parse(r.after_json); } catch { a = null; }
    if (a && (a.to_state === "revoked" || a.to_state === "retired")) ends.push({ ...r, to: a.to_state });
  }
  // #214: retiring an endpoint revokes its live references inside the node.transition
  // batch; that audit row lists them, and they are re-applied like any revocation.
  const retires = (await db.prepare(
    "SELECT chain_seq, target_id, actor_id, created_at, after_json FROM admin_audit_log WHERE action = 'node.transition' AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq"
  ).all()).results || [];
  for (const r of retires) {
    let a = null; try { a = JSON.parse(r.after_json); } catch { a = null; }
    if (a && a.kind === "retire" && Array.isArray(a.revoked_refs)) {
      for (const ref of a.revoked_refs) ends.push({ ...r, target_id: ref, to: "revoked" });
    }
  }
  ends.sort((x, y) => x.chain_seq - y.chain_seq);
  const lowered = [];
  for (const end of ends) {
    const cur = await db.prepare("SELECT * FROM chain_credentials WHERE ref = ?").bind(end.target_id).first();
    const steps = cur && LOWER_PATH[end.to][cur.state];
    if (!steps) continue; // absent (created after the backup) or already at or below the audited state
    const statements = []; let from = cur.state;
    for (const s of steps) {
      const col = s === "revoked" ? "revoked_at" : s === "retired" ? "retired_at" : null;
      statements.push(db.prepare(`UPDATE chain_credentials SET state = ?${col ? `, ${col} = ?` : ""}, version = version + 1 WHERE ref = ? AND state = ?`)
        .bind(...(col ? [s, end.created_at, cur.ref, from] : [s, cur.ref, from])));
      from = s;
    }
    const to = steps[steps.length - 1];
    const row = buildAuditRow(env, {
      actor, action: "credential.restore_guard", targetId: cur.ref,
      before: { ref: cur.ref, endpoint_id: cur.endpoint_id, from_state: cur.state, version: cur.version },
      after: { ref: cur.ref, endpoint_id: cur.endpoint_id, to_state: to, by_audit_seq: end.chain_seq, version: cur.version + steps.length },
      reason: `restored reference was ${cur.state}; credential.change to ${end.to} (audit #${end.chain_seq}, ${end.created_at}) by ${end.actor_id} re-applied`,
      request, now,
    });
    await commitAudited(env, row, statements);
    lowered.push({ ref: cur.ref, from: cur.state, to, by_audit_seq: end.chain_seq });
  }
  return { checked: ends.length, lowered };
}
