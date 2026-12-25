// worker/lib/identity-store.js
// ----------------------------------------------------------------------------
// The verified identity link in D1 (#238, migration 0081), the passkeys that
// option A binds to it, and the state authorize() reads.
//
//   identityGate()   what a principal's link allows now. requirePrincipal()
//                    puts it on the principal, so every authorize() call sees
//                    it. Null while IDENTITY_LINK_MODE is off: no read, no
//                    change from before.
//   d1LinkStore()    storage for worker/lib/identity-link.js. A write, its
//                    audit row and the session changes commit together.
//   passkey steps    challenge → register, and challenge → assert.
//
// A person is trusted in this order: they register a passkey (which alone
// means nothing); a verifier who is present proposes the link, naming the
// passkey's fingerprint from the person's screen; the same verifier activates
// it with a step-up. After that, each session must use the passkey once.
// ----------------------------------------------------------------------------

import { buildAuditRow, commitAudited } from "./audit.js";
import { linkMode, linkDecision, effectiveState, expireLink, IdentityLinkError } from "./identity-link.js";
import { relyingParty, readRegistration, checkAssertion, b64u, PasskeyError } from "./passkey.js";
import { loadAssignments } from "./roles.js";

const TABLE = "verified_identity";
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const EXPIRY_ACTOR = Object.freeze({ id: "system:expiry", role: "system" });

export async function identityStoreReady(db) {
  return !!(await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").bind(TABLE).first());
}
const mustChange = (db) => db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1");
/**
 * In the batch of a suspension or revocation: abort it if the actor's own link
 * was ended meanwhile. Without this, two owners could end each other's links
 * at the same moment and leave nobody who can verify anyone.
 */
export const stillAllowed = (db, actorId) => db.prepare(
  "INSERT INTO batch_guards (ok) SELECT NOT EXISTS (SELECT 1 FROM verified_identity WHERE principal_id = ? AND status IN ('suspended','revoked'))").bind(String(actorId));
/** End what the old state allowed: the passkey sessions and any step-up already granted. */
const endPrivilege = (db, principalId) => [
  db.prepare("DELETE FROM passkey_sessions WHERE principal_id = ?").bind(principalId),
  db.prepare("UPDATE step_up_grants SET status = 'cancelled' WHERE principal_id = ? AND status IN ('challenged','verified')").bind(principalId),
];

/**
 * Storage for the link contract. `also(link)` returns the statements that go
 * in the same batch after the link itself (the passkey's own state).
 */
export function d1LinkStore(env, { actor, request = null, stepUp = null, also = () => [] }) {
  const db = env.HEALTH_DB;
  return {
    get: (id) => db.prepare("SELECT * FROM verified_identity WHERE principal_id = ?").bind(String(id)).first(),
    async put(link, expectVersion, audit) {
      const row = buildAuditRow(env, {
        actor, action: audit.action, targetId: link.principal_id, before: { version: expectVersion }, after: { ...audit.after, version: link.version },
        reason: audit.reason, request, now: audit.at, stepUp: stepUp ? stepUp.audit : null,
      });
      const v = [link.record_ref, link.option, link.method_class, link.verifier_id, link.status, link.verified_at, link.expires_at, link.version, link.updated_at];
      const write = expectVersion == null
        ? db.prepare(`INSERT OR IGNORE INTO verified_identity (record_ref, option, method_class, verifier_id, status, verified_at, expires_at, version, updated_at, principal_id)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...v, link.principal_id)
        : db.prepare(`UPDATE verified_identity SET record_ref = ?, option = ?, method_class = ?, verifier_id = ?, status = ?, verified_at = ?, expires_at = ?, version = ?, updated_at = ?
                       WHERE principal_id = ? AND version = ?`).bind(...v, link.principal_id, expectVersion);
      await commitAudited(env, row, [
        ...(stepUp ? [stepUp.consume(db, row.request_id, audit.at)] : []),
        write, mustChange(db), ...also(link), ...endPrivilege(db, link.principal_id),
      ]);
    },
  };
}

/**
 * What the principal's link allows in this session, for authorize():
 *   null                              the link is not required here
 *   { ok: true }                      active link, and the passkey was used in this session
 *   { ok: false, code, reads, warn }  refuse privileged actions with `code`; `reads` says
 *                                     whether reading is still allowed; `warn` only reports
 * A store that cannot be read refuses.
 */
export async function identityGate(env, { principalId, sessionId, now = Date.now() }) {
  const mode = linkMode(env);
  if (mode === "off") return null;
  const refuse = (code, reads = true) => Object.freeze({ ok: false, code, reads, warn: mode === "warn" });
  try {
    const db = env.HEALTH_DB;
    const store = d1LinkStore(env, { actor: EXPIRY_ACTOR });
    const link = await store.get(principalId);
    const d = linkDecision(link, now);
    if (!d.ok) {
      // The state is already refused above; this records it once.
      if (d.state === "expired" && link.status === "active") await expireLink(env, store, { principalId, now }).catch(() => {});
      return refuse(d.code, !["suspended", "revoked"].includes(d.state));
    }
    if (link.option !== "passkey") return refuse("identity_method_unavailable");
    const used = await db.prepare(
      `SELECT 1 AS x FROM passkey_sessions s JOIN principal_passkeys p ON p.credential_id = s.credential_id
        WHERE s.session_id = ?1 AND s.principal_id = ?2 AND p.principal_id = ?2 AND p.status = 'active'`
    ).bind(String(sessionId || ""), String(principalId)).first();
    return used ? Object.freeze({ ok: true }) : refuse("identity_passkey_required");
  } catch (e) {
    console.warn("[identity] link could not be read:", String(e?.message || e).slice(0, 160));
    return refuse("identity_link_unavailable");
  }
}

// ---- passkey steps ---------------------------------------------------------------

function rpOf(env) {
  const rp = relyingParty(env);
  if (!rp) throw new PasskeyError("passkey_host_unset", 503);
  return rp;
}
/** Only staff may store a passkey: the legacy flag, or a live role. */
async function mustBeStaff(env, user, now) {
  if (user.is_admin === 1) return;
  const live = (await loadAssignments(env.HEALTH_DB, user.id)).some((a) => a.status === "active" && (a.expires_at == null || a.expires_at > now));
  if (!live) throw new PasskeyError("staff_role_required", 403);
}

/** Options for navigator.credentials.create() or .get(). */
export async function issuePasskeyChallenge(env, { user, session, kind, now = Date.now() }) {
  await mustBeStaff(env, user, now);
  if (kind !== "register" && kind !== "assert") throw new PasskeyError("passkey_kind_invalid");
  const db = env.HEALTH_DB, rp = rpOf(env);
  const active = await db.prepare("SELECT credential_id FROM principal_passkeys WHERE principal_id = ? AND status = 'active'").bind(user.id).first();
  if (kind === "assert" && !active) throw new PasskeyError("passkey_not_enrolled", 409);
  const id = "pc_" + crypto.randomUUID().replace(/-/g, "");
  const challenge = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    db.prepare("DELETE FROM passkey_challenges WHERE principal_id = ? AND (expires_at <= ? OR used_at IS NOT NULL)").bind(user.id, now),
    db.prepare("INSERT INTO passkey_challenges (id, principal_id, session_id, kind, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, user.id, session.id, kind, challenge, now + PASSKEY_CHALLENGE_TTL_MS),
  ]);
  return { challenge_id: id, challenge, expires_at: now + PASSKEY_CHALLENGE_TTL_MS, rp_id: rp.id, user_verification: "required",
    ...(kind === "assert" ? { credential_id: active.credential_id } : { algorithms: [-7, -8] }) };
}

/** Take a challenge once. It must be this principal's, from this session, unused and in time. */
async function takeChallenge(env, { user, session, kind, id, now }) {
  const db = env.HEALTH_DB;
  const c = await db.prepare("SELECT * FROM passkey_challenges WHERE id = ?").bind(String(id || "")).first();
  if (!c || c.principal_id !== user.id || c.session_id !== session.id || c.kind !== kind) throw new PasskeyError("passkey_challenge_not_found", 404);
  const r = await db.prepare("UPDATE passkey_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?").bind(now, c.id, now).run();
  if (!r.meta.changes) throw new PasskeyError(c.used_at != null ? "passkey_challenge_used" : "passkey_challenge_expired", 403);
  return c.challenge;
}

/** Store the caller's new passkey as `registered`. It gives no access until a verifier binds it. */
export async function registerPasskey(env, { user, session, challengeId, response, request, now = Date.now() }) {
  await mustBeStaff(env, user, now);
  const db = env.HEALTH_DB, rp = rpOf(env);
  const challenge = await takeChallenge(env, { user, session, kind: "register", id: challengeId, now });
  const k = await readRegistration(response, { challenge, rp });
  if (await db.prepare("SELECT 1 AS x FROM principal_passkeys WHERE credential_id = ?").bind(k.credentialId).first()) throw new PasskeyError("passkey_already_registered", 409);
  // The person reads this fingerprint out to their verifier, so another open session may not exchange the passkey under them.
  if (await db.prepare(
    `SELECT 1 AS x FROM principal_passkeys p JOIN sessions s ON s.id = p.session_id
      WHERE p.principal_id = ? AND p.status = 'registered' AND p.session_id <> ? AND s.expires_at > ?`
  ).bind(user.id, session.id, now).first()) throw new PasskeyError("passkey_from_other_session", 409);
  await commitAudited(env, buildAuditRow(env, {
    actor: user, action: "identity.passkey_register", targetId: user.id, after: { fingerprint: k.fingerprint, syncable: k.syncable }, request, now,
  }), [
    db.prepare("DELETE FROM principal_passkeys WHERE principal_id = ? AND status = 'registered'").bind(user.id),
    db.prepare(`INSERT INTO principal_passkeys (credential_id, principal_id, public_key, alg, sign_count, fingerprint, syncable, session_id, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?, ?)`)
      .bind(k.credentialId, user.id, k.publicKey, k.alg, k.signCount, k.fingerprint, k.syncable ? 1 : 0, session.id, now, now),
  ]);
  return { fingerprint: k.fingerprint, syncable: k.syncable };
}

/** Record that the active passkey was used in this session. */
export async function assertPasskey(env, { user, session, challengeId, response, now = Date.now() }) {
  await mustBeStaff(env, user, now);
  const db = env.HEALTH_DB, rp = rpOf(env);
  const challenge = await takeChallenge(env, { user, session, kind: "assert", id: challengeId, now });
  const link = await db.prepare("SELECT * FROM verified_identity WHERE principal_id = ?").bind(user.id).first();
  const d = linkDecision(link, now);
  if (!d.ok) throw new PasskeyError(d.code, 403);
  const p = await db.prepare("SELECT * FROM principal_passkeys WHERE principal_id = ? AND status = 'active'").bind(user.id).first();
  if (!p || !response || response.id !== p.credential_id) throw new PasskeyError("passkey_not_enrolled", 403);
  const count = await checkAssertion(response, { challenge, rp, passkey: p });
  await db.batch([
    db.prepare("UPDATE principal_passkeys SET sign_count = ?, updated_at = ? WHERE credential_id = ? AND status = 'active' AND sign_count = ?").bind(count, now, p.credential_id, p.sign_count),
    mustChange(db),
    db.prepare("INSERT OR REPLACE INTO passkey_sessions (session_id, principal_id, credential_id, asserted_at) VALUES (?, ?, ?, ?)").bind(session.id, user.id, p.credential_id, now),
  ]).catch((e) => { throw /cas_conflict/.test(String(e)) ? new PasskeyError("version_conflict", 409) : e; });
  return { asserted_at: now };
}

/** The passkey option's step for proposeLink: the evidence is the fingerprint the verifier read from the person's screen. */
export function passkeyAdapter(env, { principalId, methodClass }) {
  const db = env.HEALTH_DB;
  let found = null;
  return {
    option: "passkey", methodClass,
    async verify(evidence) {
      if (typeof evidence !== "string" || !/^[0-9a-f]{16}$/.test(evidence)) return false;
      found = await db.prepare("SELECT credential_id FROM principal_passkeys WHERE principal_id = ? AND fingerprint = ? AND status = 'registered'").bind(String(principalId), evidence).first();
      return !!found;
    },
    /** With the pending link: this passkey waits for activation, and an earlier proposal is dropped. */
    also: () => [
      db.prepare("DELETE FROM principal_passkeys WHERE principal_id = ? AND status = 'proposed'").bind(String(principalId)),
      db.prepare("UPDATE principal_passkeys SET status = 'proposed', updated_at = ? WHERE credential_id = ? AND status = 'registered'").bind(Date.now(), found.credential_id),
      mustChange(db),
    ],
  };
}
/** With an activation: a proposed passkey replaces the active one. A suspended link comes back with the passkey it had. */
export function passkeysOnActivate(env, from, now) {
  const db = env.HEALTH_DB;
  return (link) => (from !== "pending" ? [] : [
    db.prepare("UPDATE principal_passkeys SET status = 'revoked', updated_at = ? WHERE principal_id = ? AND status = 'active'").bind(now, link.principal_id),
    db.prepare("UPDATE principal_passkeys SET status = 'active', updated_at = ? WHERE principal_id = ? AND status = 'proposed'").bind(now, link.principal_id),
    mustChange(db),
  ]);
}
/** With a revocation: every passkey of the principal ends. */
export function passkeysOnEnd(env, now) {
  const db = env.HEALTH_DB;
  return (link) => (link.status !== "revoked" ? [] : [
    db.prepare("UPDATE principal_passkeys SET status = 'revoked', updated_at = ? WHERE principal_id = ? AND status <> 'revoked'").bind(now, link.principal_id),
  ]);
}

/** One principal's own state, for their page. No reference and no key. */
export async function identityStatus(env, { principalId, sessionId, now = Date.now() }) {
  const db = env.HEALTH_DB;
  const link = await db.prepare("SELECT * FROM verified_identity WHERE principal_id = ?").bind(principalId).first();
  const keys = (await db.prepare("SELECT fingerprint, syncable, status, created_at, session_id FROM principal_passkeys WHERE principal_id = ? AND status <> 'revoked' ORDER BY created_at").bind(principalId).all()).results || [];
  const used = await db.prepare("SELECT asserted_at FROM passkey_sessions WHERE session_id = ? AND principal_id = ?").bind(sessionId, principalId).first();
  return {
    mode: linkMode(env), state: effectiveState(link, now), expires_at: link?.expires_at ?? null,
    passkeys: keys.map(({ session_id, ...k }) => ({ ...k, syncable: !!k.syncable, this_session: session_id === sessionId })), passkey_used_at: used?.asserted_at ?? null,
  };
}
/** Every link, for the owner. The reference is left out: it belongs to the private record. */
export async function listIdentityLinks(env, now = Date.now()) {
  const rows = (await env.HEALTH_DB.prepare(
    `SELECT v.principal_id, v.option, v.method_class, v.verifier_id, v.status, v.verified_at, v.expires_at, v.version, v.updated_at,
            (SELECT p.fingerprint FROM principal_passkeys p WHERE p.principal_id = v.principal_id AND p.status = 'active') AS passkey
       FROM verified_identity v ORDER BY v.updated_at DESC LIMIT 500`).all()).results || [];
  return rows.map((r) => ({ ...r, state: effectiveState(r, now) }));
}

/**
 * After a database restore (call only after checkAuditTrust passed). The audit
 * log holds each link's last change with its version. A restored row that is
 * older gets the end the log records; if the log's last change was not an end,
 * the restored link becomes `expired`, so the person is verified again. It only
 * lowers: nothing is ever made active here.
 */
export async function reapplyIdentityLinksAfterRestore(env, { now = Date.now(), request = null } = {}) {
  const db = env.HEALTH_DB;
  const out = { lowered: [], missing: [] };
  if (!(await identityStoreReady(db))) return { ...out, skipped: "no_identity_store" };
  const rows = (await db.prepare(
    `SELECT action, target_id, after_json, chain_seq FROM admin_audit_log
      WHERE action IN ('identity.link_propose','identity.link_activate','identity.link_expire','identity.link_suspend','identity.link_revoke','identity.link_restore_guard')
        AND outcome = 'succeeded' AND chain_seq IS NOT NULL ORDER BY chain_seq`).all()).results || [];
  const last = new Map();
  for (const r of rows) {
    let a = null; try { a = JSON.parse(r.after_json); } catch { a = null; }
    if (a && Number.isSafeInteger(a.version)) last.set(r.target_id, { status: a.status, version: a.version, seq: r.chain_seq });
  }
  for (const [principalId, l] of last) {
    const cur = await db.prepare("SELECT * FROM verified_identity WHERE principal_id = ?").bind(principalId).first();
    if (!cur) { out.missing.push({ principal_id: principalId, last_status: l.status }); continue; }
    if (cur.version >= l.version || cur.status === "revoked") continue;
    const to = l.status === "revoked" || l.status === "suspended" ? l.status : "expired";
    const row = buildAuditRow(env, {
      actor: { id: "system:restore-guard", role: "system" }, action: "identity.link_restore_guard", targetId: principalId,
      before: { status: cur.status, version: cur.version }, after: { status: to, version: l.version + 1, by_audit_seq: l.seq },
      reason: `restored link was older than the audit log; ${to} applied`, request, now,
    });
    await commitAudited(env, row, [
      db.prepare("UPDATE verified_identity SET status = ?, version = ?, updated_at = ? WHERE principal_id = ? AND version = ?").bind(to, l.version + 1, now, principalId, cur.version),
      mustChange(db),
      ...passkeysOnEnd(env, now)({ principal_id: principalId, status: to }),
      ...endPrivilege(db, principalId),
    ]);
    out.lowered.push({ principal_id: principalId, from: cur.status, to });
  }
  return out;
}

export { IdentityLinkError, PasskeyError };
