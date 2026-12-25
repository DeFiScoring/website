// Owner lifecycle (#243): bootstrap ceremony, last-owner guard, revocation.
//
// Real worker in AUTHZ_MODE=roles with synthetic principals:
//   A — the nominee (ADMIN_BOOTSTRAP_ADDRESS), becomes the first owner
//   B — an owner whose assignment carries an expiry (never counts as durable)
//   C — a second durable owner, for the concurrency fixture
//   D — a delegate (infra_operator + analyst) who gets revoked
//   S — support (can suspend users)      X — not nominated
// Every key is generated here; nothing is enrolled outside this database.
//
// Recovery (lost key, compromised key, unavailable owner) runs on the
// request table (migration 0080) with a fixture waiting period. The real period is an owner decision; unset,
// every recovery step is refused.
import { readFileSync } from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain, AuditError } from "../worker/lib/audit.js";
import {
  ownerStatus, wouldRemoveLastOwner, BOOTSTRAP_PAYLOAD, RECOVERY_WAITING_PERIOD, recoveryWaitMs, recoveryReadiness,
  requestRecovery, verifyRecovery, cancelRecovery, completeRecovery, recoveryResource, recoveryPayload, OwnerError,
} from "../worker/lib/owner.js";
import { checkStepUp } from "../worker/lib/step-up.js";
import { expireDue } from "../worker/lib/roles.js";
import worker from "../worker/index.js";
import {
  handleAdminOwnerBootstrap, handleAdminOwnerStatus, handleAdminRoleRevokeAll, handleAdminRecoveryNotices,
  handleAdminRecoveryRequest, handleAdminRecoveryVerify, handleAdminRecoveryCancel, handleAdminRecoveryComplete,
} from "../worker/handlers/admin/owner.js";
import { handleAdminRoleGrant, handleAdminRoleRevoke, handleAdminRoleChange } from "../worker/handlers/admin/roles.js";
import { handleAdminStepUpChallenge, handleAdminStepUpVerify } from "../worker/handlers/admin/step-up.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function sqlErr(fn) { try { await fn(); return null; } catch (e) { return String(e.message); } }

const ORIGIN = "https://defiscoring.com";
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", ADMIN_BOOTSTRAP_ADDRESS: addrFor(0xd1),
  STEP_UP_FRESHNESS_MS: "300000",   // fixture value; the real window is an owner decision (#242)
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const req = (path, { cookie, method = "GET", body } = {}) => new Request(ORIGIN + path, {
  method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (path, opts) => { const r = await worker.fetch(req(path, opts), env, ctx); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, json: j }; };
const direct = async (fn, path, opts, ...args) => { const r = await fn(req(path, opts), env, ...args); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, json: j }; };
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(req("/api/auth/verify", { method: "POST", body: { message: msg, signature: sign(msg, n) } }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { n, id, address, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
async function stepUp(p, action, resource, payload) {
  const c = await direct(handleAdminStepUpChallenge, "/x", { cookie: p.cookie, method: "POST", body: { action, resource, payload } });
  if (c.status !== 201) return { challenge: c };
  const v = await direct(handleAdminStepUpVerify, "/x", { cookie: p.cookie, method: "POST", body: { challenge_id: c.json.challenge_id, signature: sign(c.json.statement, p.n) } });
  return { challenge: c, grant: v.json && v.json.grant_id };
}
const fixtureAssign = (p, role, extra = {}) => db.prepare(
  `INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, ?, 'fixture')`
).bind("fx_" + role + "_" + p.id.slice(-6), p.id, role, Date.now(), extra.expires ?? null).run();
const refusals = async (code) => (await db.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE outcome = 'failed' AND reason LIKE ?").bind(`%[refused: ${code}]%`).first()).n;
const assignmentOf = async (p, role = "owner") => db.prepare("SELECT * FROM role_assignments WHERE principal_id = ? AND role_id = ? AND status = 'active'").bind(p.id, role).first();

const A = await signIn(0xd1), B = await signIn(0xd2), C = await signIn(0xd3), D = await signIn(0xd4), S = await signIn(0xd5), X = await signIn(0xd6);
await fixtureAssign(S, "support");

// ---- bootstrap ceremony ----------------------------------------------------------
check("uninitialised before the ceremony", (await ownerStatus(env)).state === "uninitialised");
let r = await direct(handleAdminOwnerBootstrap, "/x", { cookie: X.cookie, method: "POST", body: { reason: "first owner" } });
check("a principal who is not nominated is refused (403) …", r.status === 403 && r.json.error === "not_nominated", r.json);
check("… and the refusal is audited", (await refusals("not_nominated")) === 1);
r = await direct(handleAdminStepUpChallenge, "/x", { cookie: X.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: X.id }, payload: BOOTSTRAP_PAYLOAD } });
check("a non-nominee cannot obtain the ceremony challenge", r.status === 403, r.json);
r = await direct(handleAdminStepUpChallenge, "/x", { cookie: A.cookie, method: "POST", body: { action: "roles.grant", resource: { principal_id: B.id }, payload: BOOTSTRAP_PAYLOAD } });
check("the nominee cannot obtain a challenge to enroll someone else", r.status === 403, r.json);
r = await direct(handleAdminOwnerBootstrap, "/x", { cookie: A.cookie, method: "POST", body: { reason: "first owner" } });
check("ceremony without fresh proof → 403 step_up_required (forced, whatever the rollout)", r.status === 403 && r.json.error === "step_up_required", r.json);
r = await direct(handleAdminOwnerBootstrap, "/x", { cookie: A.cookie, method: "POST", body: {} });
check("ceremony without a reason → 400", r.status === 400 && r.json.error === "reason_required", r.json);
const boot = await stepUp(A, "roles.grant", { principal_id: A.id }, BOOTSTRAP_PAYLOAD);
check("the nominee obtains the ceremony challenge", boot.challenge.status === 201 && typeof boot.grant === "string", boot.challenge.json);
r = await direct(handleAdminOwnerBootstrap, "/x", { cookie: A.cookie, method: "POST", body: { reason: "first owner of test", step_up_grant: boot.grant } });
check("ceremony completes once", r.status === 201 && r.json.env === "test" && r.json.principal_id === A.id, r.json);
const st = await ownerStatus(env);
check("one owner, bootstrap recorded", st.state === "one_owner" && st.bootstrap && st.bootstrap.principal_id === A.id, st);
const bootRow = await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'owner.bootstrap' AND outcome = 'succeeded'").first();
check("ceremony audit row names the actor role (bootstrap_nominee), never NULL", bootRow && bootRow.actor_role === "bootstrap_nominee", bootRow && bootRow.actor_role);
check("ceremony audited with reason and step-up record", bootRow && bootRow.reason === "first owner of test" && JSON.parse(bootRow.step_up_json).method_class === "wallet_signature", bootRow);
r = await direct(handleAdminOwnerBootstrap, "/x", { cookie: A.cookie, method: "POST", body: { reason: "again", step_up_grant: boot.grant } });
check("a second ceremony is refused (409) …", r.status === 409 && r.json.error === "already_bootstrapped", r.json);
check("… and audited", (await refusals("already_bootstrapped")) === 1);
check("refused ceremonies also record an actor role", (await db.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE action = 'owner.bootstrap' AND actor_role IS NULL").first()).n === 0);

check("database refuses a second bootstrap record even if the check is skipped",
  /already_bootstrapped/.test(await sqlErr(() => db.prepare("INSERT INTO owner_bootstrap (env, principal_id, assignment_id, wallet, completed_at, reason) VALUES ('test', ?, 'x', 'w', 0, 'r')").bind(X.id).run()) || ""));
check("the bootstrap record is immutable",
  /owner_bootstrap_immutable/.test(await sqlErr(() => db.prepare("DELETE FROM owner_bootstrap").run()) || ""));
{
  const saved = env.AUDIT_ENV; delete env.AUDIT_ENV;
  const r2 = await direct(handleAdminOwnerBootstrap, "/x", { cookie: A.cookie, method: "POST", body: { reason: "x" } });
  env.AUDIT_ENV = saved;
  check("ceremony refused when the environment is unnamed", r2.status === 503 && r2.json.error === "environment_unspecified", r2.json);
}
r = await direct(handleAdminOwnerStatus, "/x", { cookie: A.cookie });
check("status readable by the owner", r.status === 200 && r.json.state === "one_owner", r.json);
r = await direct(handleAdminOwnerStatus, "/x", { cookie: X.cookie });
check("status not readable without roles.read", r.status === 403);

// ---- last-owner guard ------------------------------------------------------------
const grant = (by, p, role, extra = {}) => direct(handleAdminRoleGrant, "/x", { cookie: by.cookie, method: "POST", body: { principal_id: p.id, role_id: role, reason: "fixture grant", ...extra } });
r = await grant(A, B, "owner", { expires_at: Date.now() + 60_000 });
check("owner with an expiry can be granted (not durable)", r.status === 201, r.json);
const aId = (await assignmentOf(A)).id;

// Every path that reduces the durable owners, each refused with 409 when it would reach zero.
const before409 = await refusals("last_owner");
r = await direct(handleAdminRoleRevoke, "/x", { cookie: B.cookie, method: "POST", body: { reason: "remove A" } }, aId);
check("path revoke: the last durable owner cannot be revoked (409)", r.status === 409 && r.json.error === "last_owner", r.json);
r = await direct(handleAdminRoleRevokeAll, "/x", { cookie: B.cookie, method: "POST", body: { reason: "remove A" } }, A.id);
check("path revoke-all: refused (409)", r.status === 409 && r.json.error === "last_owner", r.json);
r = await direct(handleAdminRoleChange, "/x", { cookie: B.cookie, method: "PATCH", body: { reason: "expire A", expires_at: Date.now() + 1000 } }, aId);
check("path set-expiry: refused (409)", r.status === 409 && r.json.error === "last_owner", r.json);
r = await direct(handleAdminRoleChange, "/x", { cookie: B.cookie, method: "PATCH", body: { reason: "scope A", scope: { env: "staging" } } }, aId);
check("path re-scope: refused (409)", r.status === 409 && r.json.error === "last_owner", r.json);
r = await call(`/api/admin/users/${A.id}`, { cookie: S.cookie, method: "PATCH", body: { suspended: true, reason: "fixture" } });
check("path suspend user: refused (409)", r.status === 409 && r.json.error === "last_owner", r.json);
check("path delete account: preflight reports the last owner", await wouldRemoveLastOwner(db, A.id));
{
  // The real route: 409, nothing erased, the session still works.
  await db.prepare("INSERT INTO alert_rules (id,user_id,wallet_address,kind,params_json,channels_json,is_active,cooldown_secs,created_at,updated_at) VALUES ('own-r1',?,?,'price','{}','[\"email\"]',1,60,1,1)").bind(A.id, addrFor(0xd1)).run();
  const TABLES = [["users", "id"], ["sessions", "user_id"], ["wallet_connections", "user_id"], ["alert_rules", "user_id"], ["role_assignments", "principal_id"]];
  const held = async (id) => JSON.stringify(await Promise.all(TABLES.map(async ([t, c]) => (await db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${c} = ?`).bind(id).first()).n)));
  const before = await held(A.id);
  const del = await call("/api/account/delete", { cookie: A.cookie, method: "POST", body: {} });
  check("path delete account: the last owner is refused (409 last_owner)", del.status === 409 && del.json.error === "last_owner", del.json);
  check("path delete account: the refusal erased nothing", (await held(A.id)) === before && !/^\[1,0/.test(before), { before, after: await held(A.id) });
  check("path delete account: the owner is still signed in", (await call("/api/auth/me", { cookie: A.cookie })).status === 200);
  // A store that cannot say who the owners are refuses as well.
  const prepare = db.prepare;
  db.prepare = function (sql) { if (/FROM role_assignments a JOIN users u/.test(sql) && /principal_id = \?/.test(sql)) throw new Error("D1_ERROR: fixture"); return prepare.call(this, sql); };
  const blind = await call("/api/account/delete", { cookie: A.cookie, method: "POST", body: {} });
  db.prepare = prepare;
  check("path delete account: an owner check that fails refuses (503) and erases nothing",
    blind.status === 503 && blind.json.error === "owner_check_unavailable" && (await held(A.id)) === before, blind.json);
  await db.prepare("DELETE FROM alert_rules WHERE id = 'own-r1'").run();
  // Anyone who ever held a role, revoked included: the same clean refusal.
  const Y = await signIn(0x5b);
  await db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason, revoked_at) VALUES ('own-y', ?, 'auditor', 'revoked', 'fixture', 1, 'fixture', 2)").bind(Y.id).run();
  const yBefore = await held(Y.id);
  const kept = await call("/api/account/delete", { cookie: Y.cookie, method: "POST", body: {} });
  check("path delete account: a former role holder is refused before anything is erased", kept.status === 409 && kept.json.error === "role_records_retained" && (await held(Y.id)) === yBefore, { kept: kept.json, yBefore, after: await held(Y.id) });
  check("path delete account: a former role holder stays signed in", (await call("/api/auth/me", { cookie: Y.cookie })).status === 200);
  // Control: an account that is not the last owner is deleted as before.
  const Z = await signIn(0x5a);
  const gone = await call("/api/account/delete", { cookie: Z.cookie, method: "POST", body: {} });
  check("path delete account: any other account is still deleted", gone.status === 200 && gone.json.success && !(await db.prepare("SELECT 1 x FROM users WHERE id = ?").bind(Z.id).first()), gone.json);
}
check("path delete account: the user row cannot be deleted",
  /last_owner/.test(await sqlErr(() => db.prepare("DELETE FROM users WHERE id = ?").bind(A.id).run()) || ""));
check("path delete assignment: refused",
  /last_owner/.test(await sqlErr(() => db.prepare("DELETE FROM role_assignments WHERE id = ?").bind(aId).run()) || ""));
check("path change role id: refused",
  /last_owner/.test(await sqlErr(() => db.prepare("UPDATE role_assignments SET role_id = 'auditor' WHERE id = ?").bind(aId).run()) || ""));
check("every API refusal wrote an audit row", (await refusals("last_owner")) === before409 + 6, (await refusals("last_owner")) - before409);
const stillA = await assignmentOf(A);
check("after all refusals A is still the durable owner and active", stillA && stillA.expires_at == null && stillA.scope_json == null &&
  (await db.prepare("SELECT suspended_at FROM users WHERE id = ?").bind(A.id).first()).suspended_at == null);

// Expiry by time can only lapse a non-durable owner.
await db.prepare("UPDATE role_assignments SET expires_at = ? WHERE principal_id = ? AND role_id = 'owner'").bind(Date.now() - 1, B.id).run();
await expireDue(env, B.id);
check("an expiring owner lapses; the durable owner remains", (await db.prepare("SELECT status FROM role_assignments WHERE principal_id = ? AND role_id = 'owner'").bind(B.id).first()).status === "expired" &&
  (await ownerStatus(env)).state === "one_owner");

// Two durable owners: one can go; the other cannot.
r = await grant(A, C, "owner");
check("second durable owner granted", r.status === 201, r.json);
check("with two owners neither is the last", !(await wouldRemoveLastOwner(db, A.id)) && !(await wouldRemoveLastOwner(db, C.id)));
r = await direct(handleAdminRoleRevoke, "/x", { cookie: C.cookie, method: "POST", body: { reason: "fixture" } }, aId);
check("A revoked by C while C remains", r.status === 200, r.json);
r = await grant(C, A, "owner");
check("A re-granted by C", r.status === 201, r.json);

// Concurrent: B (owner, with expiry) revokes A and C at once — exactly one durable owner is left.
await fixtureAssign(B, "owner", { expires: Date.now() + 60_000 }).catch(() => db.prepare("UPDATE role_assignments SET status='active', expires_at=? WHERE principal_id=? AND role_id='owner'").bind(Date.now() + 60_000, B.id).run());
const bAuth = await signIn(0xd2);
const aNow = (await assignmentOf(A)).id, cNow = (await assignmentOf(C)).id;
const race = await Promise.all([
  direct(handleAdminRoleRevoke, "/x", { cookie: bAuth.cookie, method: "POST", body: { reason: "race A" } }, aNow),
  direct(handleAdminRoleRevoke, "/x", { cookie: bAuth.cookie, method: "POST", body: { reason: "race C" } }, cNow),
]);
const statuses = race.map((x) => x.status).sort();
const durable = (await ownerStatus(env)).durableOwners;
check("two concurrent revocations of the last two owners: one 200, one 409", statuses.join() === "200,409", race.map((x) => [x.status, x.json.error]));
check("… ending with exactly one durable owner", durable === 1, durable);
const survivor = (await assignmentOf(A)) ? A : C;
const survivorAuth = await signIn(survivor.n);   // the revoked one lost their sessions; the survivor signs in afresh

// ---- revocation ------------------------------------------------------------------
await fixtureAssign(D, "infra_operator");
await fixtureAssign(D, "analyst");
// The delegate's grant is for an action its role holds: since the #214 owner decision (2026-12-10)
// the infrastructure operator keeps register/verify (registry.endpoint.update), not traffic.allocate.
const dGrant = await stepUp(D, "registry.endpoint.update", {}, { endpoint: "fixture", kind: "start_verification" });
check("delegate holds a verified step-up grant", typeof dGrant.grant === "string", dGrant.challenge.json);
const dOldCookie = D.cookie;
check("delegate's session works before revocation", (await call("/api/admin/health", { cookie: dOldCookie })).status === 200);
const dInfra = (await assignmentOf(D, "infra_operator")).id;
r = await direct(handleAdminRoleRevoke, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "offboarding" } }, dInfra);
check("single-role revocation succeeds", r.status === 200, r.json);
check("revoked principal's old session is gone (401)", (await call("/api/admin/health", { cookie: dOldCookie })).status === 401);
check("no session rows remain for the revoked principal", (await db.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(D.id).first()).n === 0);
const dUser = await db.prepare("SELECT * FROM users WHERE id = ?").bind(D.id).first();
const replay = await checkStepUp({ ...env, STEP_UP_ENFORCE: "all" }, { principal: dUser, action: "registry.endpoint.update", resource: {}, payload: { endpoint: "fixture", kind: "start_verification" }, grantId: dGrant.grant });
check("revoked principal's outstanding step-up grant is unusable", !replay.ok && replay.body.reason === "grant_not_verified", replay.body);
check("the other role remains until revoked", !!(await assignmentOf(D, "analyst")));

const D2 = await signIn(0xd4);
await fixtureAssign(D, "auditor");
r = await direct(handleAdminRoleRevokeAll, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "remove all access" } }, D.id);
check("revoke-all revokes every role of the principal", r.status === 200 && r.json.revoked.length === 2 &&
  (await db.prepare("SELECT COUNT(*) n FROM role_assignments WHERE principal_id = ? AND status = 'active'").bind(D.id).first()).n === 0, r.json);
check("revoke-all ends the principal's sessions", (await call("/api/admin/health", { cookie: D2.cookie })).status === 401);
const raRow = await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'role.revoke_all' AND outcome = 'succeeded'").first();
check("revoke-all audited with reason and counts", raRow && raRow.reason === "remove all access" && JSON.parse(raRow.after_json).revoked === 2 && JSON.parse(raRow.after_json).sessions_ended >= 1, raRow);
r = await direct(handleAdminRoleRevokeAll, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "again" } }, D.id);
check("revoke-all with nothing left → 409", r.status === 409 && r.json.error === "no_active_assignments", r.json);
r = await direct(handleAdminRoleRevokeAll, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "self" } }, survivor.id);
check("revoke-all on oneself refused by separation of duties", r.status === 403, r.json);
r = await direct(handleAdminRoleRevokeAll, "/x", { cookie: S.cookie, method: "POST", body: { reason: "x" } }, D.id);
check("revoke-all requires roles.revoke", r.status === 403, r.json);

// ---- recovery (#243) ---------------------------------------------------------------
// survivor: the remaining durable owner, whose key is "lost" here.
// V: a second owner who verifies and completes. N: the beneficiary (new key).
const ownerErr = async (fn) => { try { await fn(); return null; } catch (e) { return e instanceof OwnerError || e instanceof AuditError ? e.code : "unexpected:" + e.message; } };
const userRow = async (p) => db.prepare("SELECT * FROM users WHERE id = ?").bind(p.id).first();
const REF = "test-record-owner-0001", OTHER_REF = "test-record-owner-0002";
const N = await signIn(0xd8);
check("waiting period is a recorded unknown with no default", RECOVERY_WAITING_PERIOD.status === "unknown" && recoveryWaitMs({}) === null &&
  ["0", "-1", "x", "1.5", " "].every((v) => recoveryWaitMs({ OWNER_RECOVERY_WAIT_MS: v }) === null));
db.db.exec("DROP TABLE owner_recovery_notices; DROP TABLE owner_recovery_requests;");
check("no request table (migration 0080 not applied): recovery is unavailable",
  (await ownerErr(() => requestRecovery(env, { user: N, kind: "lost_key", subjectOwnerId: survivor.id, recordRef: REF, reason: "lost key" }))) === "recovery_store_unavailable");
db.db.exec(readFileSync("./migrations/0080_owner_recovery.sql", "utf8"));
const V = await signIn(0xd7);
r = await grant(survivorAuth, V, "owner");
check("a second durable owner (verifier) is granted", r.status === 201, r.json);
const Vu = await userRow(V), survivorU = await userRow(survivor), Nu = await userRow(N), Xu = await userRow(X);

check("waiting period unset: readiness refuses", (await recoveryReadiness(env)).code === "recovery_waiting_period_unset");
r = await direct(handleAdminRecoveryRequest, "/x", { cookie: N.cookie, method: "POST", body: { kind: "lost_key", subject_owner_id: survivor.id, record_ref: REF, reason: "lost key" } });
check("waiting period unset: a recovery request is refused (503 recovery_waiting_period_unset)", r.status === 503 && r.json.error === "recovery_waiting_period_unset", r.json);
check("… and nothing was stored", (await db.prepare("SELECT COUNT(*) n FROM owner_recovery_requests").first()).n === 0);

const WAIT = 3_600_000;   // fixture value, not a recommendation
env.OWNER_RECOVERY_WAIT_MS = String(WAIT);
const reqArgs = { user: Nu, kind: "lost_key", subjectOwnerId: survivor.id, recordRef: REF, reason: "fixture: owner key lost" };
check("request refused for an unknown kind", (await ownerErr(() => requestRecovery(env, { ...reqArgs, kind: "email_reset" }))) === "invalid_recovery_kind");
check("request refused without a reason", (await ownerErr(() => requestRecovery(env, { ...reqArgs, reason: " " }))) === "reason_required");
check("request refused when the record reference looks like personal data", (await ownerErr(() => requestRecovery(env, { ...reqArgs, recordRef: "owner@ops.example" }))) === "record_ref_invalid");
check("request refused when the subject is not an owner", (await ownerErr(() => requestRecovery(env, { ...reqArgs, subjectOwnerId: X.id }))) === "subject_not_owner");
check("request refused when the beneficiary is already an owner", (await ownerErr(() => requestRecovery(env, { ...reqArgs, user: Vu }))) === "already_owner");

// R1: requested now; verified; completion before the waiting period ends is refused; the existing owner cancels.
const privileged = (await db.prepare(`SELECT DISTINCT u.id FROM users u WHERE u.suspended_at IS NULL AND (u.is_admin = 1 OR EXISTS
  (SELECT 1 FROM role_assignments a WHERE a.principal_id = u.id AND a.status = 'active' AND (a.expires_at IS NULL OR a.expires_at > ?)))`).bind(Date.now()).all()).results.map((x) => x.id).sort();
const clockNow = Date.now;
Date.now = () => clockNow() - 4 * WAIT;   // the first request happened a while ago
r = await direct(handleAdminRecoveryRequest, "/x", { cookie: N.cookie, method: "POST", body: { kind: "lost_key", subject_owner_id: survivor.id, record_ref: REF, reason: "fixture: owner key lost" } });
check("recovery requested by the beneficiary (201)", r.status === 201 && r.json.status === "requested" && r.json.notified === privileged.length, r.json);
const R1 = r.json.request_id;
const notices = (await db.prepare("SELECT principal_id, body FROM owner_recovery_notices WHERE request_id = ?").bind(R1).all()).results;
check("every active privileged principal is notified, once", JSON.stringify(notices.map((x) => x.principal_id).sort()) === JSON.stringify(privileged) &&
  privileged.includes(survivor.id) && privileged.includes(V.id) && privileged.includes(S.id), { notices: notices.map((x) => x.principal_id), privileged });
const secrets = [REF, N.address.toLowerCase(), survivor.address.toLowerCase(), N.cookie.split("=")[1], survivorAuth.cookie.split("=")[1]];
check("notice text carries no credential, wallet, record reference or session",
  notices.every((x) => !secrets.some((v) => x.body.toLowerCase().includes(String(v).toLowerCase())) && !/0x[0-9a-f]{40}|signature|nonce|grant/i.test(x.body) &&
    x.body.includes("Request: " + R1) && x.body.includes("cannot approve")), notices[0] && notices[0].body);
const r1Row = await db.prepare("SELECT * FROM owner_recovery_requests WHERE id = ?").bind(R1).first();
check("the request stores a digest of the record reference, never the reference", r1Row.record_ref_digest.startsWith("sha256:") && !JSON.stringify(r1Row).includes(REF));
check("the same person cannot open a second request", (await ownerErr(() => requestRecovery(env, reqArgs))) === "recovery_already_open");
r = await direct(handleAdminRecoveryVerify, "/x", { cookie: V.cookie, method: "POST", body: { record_ref: REF, method: "private_record_check", reason: "checked against the private record" } }, R1);
check("verification by a second owner against the private record", r.status === 200 && r.json.status === "verified", r.json);
const early = await ownerErr(() => completeRecovery(env, { actor: Vu, requestId: R1, reason: "complete early" }));
check("REFUSAL before the waiting period ends (recovery_waiting) …", early === "recovery_waiting", early);
check("… is audited", (await refusals("recovery_waiting")) === 1);
check("cancel requires an active owner", (await ownerErr(() => cancelRecovery(env, { actor: Nu, requestId: R1, reason: "x" }))) === "forbidden");
r = await direct(handleAdminRecoveryCancel, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "fixture: I still hold my key" } }, R1);
check("the existing owner cancels during the waiting period", r.status === 200 && r.json.status === "cancelled", r.json);
{
  const again = (now) => ownerErr(() => requestRecovery(env, { ...reqArgs, now })), t = Date.now();
  check("after a cancellation the same person waits one waiting period", (await again(t + 1)) === "recovery_recently_cancelled" && (await again(t + WAIT - 5000)) === "recovery_recently_cancelled");
}
Date.now = clockNow;
check("a cancelled request cannot be completed", (await ownerErr(() => completeRecovery(env, { actor: Vu, requestId: R1, reason: "x" }))) === "recovery_cancelled");
check("database: a closed request cannot change", /recovery_closed/.test(await sqlErr(() => db.prepare("UPDATE owner_recovery_requests SET reason = 'edited' WHERE id = ?").bind(R1).run()) || ""));
check("database: a request cannot be deleted", /recovery_closed/.test(await sqlErr(() => db.prepare("DELETE FROM owner_recovery_requests WHERE id = ?").bind(R1).run()) || ""));

// R2: requested earlier (fixture clock), so the waiting period has passed.
const T_REQ = Date.now() - WAIT - 60_000;
const r2 = await requestRecovery(env, { ...reqArgs, now: T_REQ });
const R2 = r2.request_id;
check("REFUSAL with no verification at all, e.g. on an email message alone (recovery_not_verified)",
  (await ownerErr(() => completeRecovery(env, { actor: Vu, requestId: R2, reason: "the beneficiary emailed us" }))) === "recovery_not_verified");
check("REFUSAL of an email message as the verification (email_only_not_sufficient)",
  (await ownerErr(() => verifyRecovery(env, { actor: Vu, requestId: R2, recordRef: REF, method: "email_confirmation", reason: "reply received" }))) === "email_only_not_sufficient");
check("an unknown verification method is refused", (await ownerErr(() => verifyRecovery(env, { actor: Vu, requestId: R2, recordRef: REF, method: "phone_call", reason: "x" }))) === "verification_method_not_accepted");
check("REFUSAL without a matching private-record verification (private_record_mismatch)",
  (await ownerErr(() => verifyRecovery(env, { actor: Vu, requestId: R2, recordRef: OTHER_REF, method: "private_record_check", reason: "checked" }))) === "private_record_mismatch");
check("each recovery refusal is audited", (await refusals("recovery_not_verified")) === 1 && (await refusals("email_only_not_sufficient")) === 1 && (await refusals("private_record_mismatch")) === 1);
check("the beneficiary cannot verify (and holds no recovery.execute)", (await ownerErr(() => verifyRecovery(env, { actor: Nu, requestId: R2, recordRef: REF, method: "private_record_check", reason: "me" }))) === "forbidden");
check("the subject owner cannot verify", (await ownerErr(() => verifyRecovery(env, { actor: survivorU, requestId: R2, recordRef: REF, method: "private_record_check", reason: "me" }))) === "verifier_is_subject");
check("a principal without recovery.execute cannot verify", (await ownerErr(() => verifyRecovery(env, { actor: Xu, requestId: R2, recordRef: REF, method: "private_record_check", reason: "x" }))) === "forbidden");
check("database: the request binding is immutable", /recovery_binding_immutable/.test(await sqlErr(() => db.prepare("UPDATE owner_recovery_requests SET beneficiary_id = ? WHERE id = ?").bind(X.id, R2).run()) || ""));
{
  // Someone else asks first or at the same time: neither request blocks the other until one is verified.
  const other = await requestRecovery(env, { ...reqArgs, user: Xu, recordRef: OTHER_REF, now: T_REQ + 1 });
  check("another person's request does not keep this one out", other.status === "requested");
  await verifyRecovery(env, { actor: Vu, requestId: R2, recordRef: REF, method: "private_record_check", reason: "checked against the private record" });
  check("only one request can be verified at a time", (await ownerErr(() => verifyRecovery(env, { actor: Vu, requestId: other.request_id, recordRef: OTHER_REF, method: "private_record_check", reason: "checked" }))) === "recovery_already_verified");
  check("database: a second verified request is refused", /UNIQUE/.test(await sqlErr(() => db.prepare("UPDATE owner_recovery_requests SET status = 'verified', verified_by = ?, verified_at = 1, verification_method = 'private_record_check' WHERE id = ?").bind(V.id, other.request_id).run()) || ""));
  await cancelRecovery(env, { actor: Vu, requestId: other.request_id, reason: "fixture: not expected" });
}
check("database: completion before the waiting period is refused even if the check is skipped",
  /recovery_not_ready/.test(await sqlErr(() => db.prepare("UPDATE owner_recovery_requests SET status = 'completed', completed_by = ?, completed_at = ?, assignment_id = 'x' WHERE id = ?").bind(V.id, T_REQ + 1, R2).run()) || ""));
check("the subject owner cannot complete", (await ownerErr(() => completeRecovery(env, { actor: survivorU, requestId: R2, reason: "x" }))) === "completer_is_subject");
r = await direct(handleAdminRecoveryComplete, "/x", { cookie: V.cookie, method: "POST", body: { reason: "complete" } }, R2);
check("completion without fresh proof → 403 step_up_required (forced, whatever the rollout)", r.status === 403 && r.json.error === "step_up_required", r.json);
delete env.OWNER_RECOVERY_WAIT_MS;
check("waiting period unset after the request: completion refused", (await ownerErr(() => completeRecovery(env, { actor: Vu, requestId: R2, reason: "x" }))) === "recovery_waiting_period_unset");
check("… but cancelling would still work (readiness for cancel)", (await recoveryReadiness(env, { forCancel: true })).ok === true);
env.OWNER_RECOVERY_WAIT_MS = String(WAIT * 10);
check("a longer period configured later applies to open requests (the stricter wins)", (await ownerErr(() => completeRecovery(env, { actor: Vu, requestId: R2, reason: "x" }))) === "recovery_waiting");
env.OWNER_RECOVERY_WAIT_MS = String(WAIT);

const r2Row = await db.prepare("SELECT * FROM owner_recovery_requests WHERE id = ?").bind(R2).first();
const g1 = await stepUp(V, "recovery.execute", recoveryResource(r2Row), recoveryPayload(r2Row));
const g2 = await stepUp(V, "recovery.execute", recoveryResource(r2Row), recoveryPayload(r2Row));
check("the verifier obtains step-up grants bound to this request", typeof g1.grant === "string" && typeof g2.grant === "string", g1.challenge.json);
const survivorAssignments = (await db.prepare("SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'").bind(survivor.id).all()).results.map((x) => x.id);
// Hold the first two batches until both completions have passed every
// application check, so the database guard alone decides the race.
const realBatch = db.batch.bind(db);
let held = [];
const holdTwoBatches = () => {
  held = [];
  db.batch = (stmts) => new Promise((resolve, reject) => {
    held.push(() => realBatch(stmts).then(resolve, reject));
    if (held.length === 2) { const go = held; held = null; db.batch = realBatch; go.forEach((f) => f()); }
  });
};
holdTwoBatches();
const completions = await Promise.all([
  direct(handleAdminRecoveryComplete, "/x", { cookie: V.cookie, method: "POST", body: { reason: "fixture recovery", step_up_grant: g1.grant } }, R2),
  direct(handleAdminRecoveryComplete, "/x", { cookie: V.cookie, method: "POST", body: { reason: "fixture recovery", step_up_grant: g2.grant } }, R2),
]);
check("the race reached the database: both completions passed the application checks", held === null);
const ok = completions.filter((x) => x.status === 200);
check("two concurrent completions: exactly one succeeds, the other is 409 recovery_completed",
  ok.length === 1 && completions.some((x) => x.status === 409 && x.json.error === "recovery_completed"), completions.map((x) => [x.status, x.json.error]));
const nOwner = (await db.prepare("SELECT COUNT(*) n FROM role_assignments WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'").bind(N.id).first()).n;
check("the beneficiary holds exactly one durable owner assignment", nOwner === 1 && (await ownerStatus(env)).durableOwners >= 1);
check("lost key: the subject's owner assignment is revoked in the same batch", (await db.prepare("SELECT COUNT(*) n FROM role_assignments WHERE principal_id = ? AND role_id = 'owner' AND status = 'active'").bind(survivor.id).first()).n === 0 &&
  JSON.stringify(ok[0].json.revoked_assignment_ids) === JSON.stringify(survivorAssignments), ok[0] && ok[0].json);
check("… and the subject's sessions are gone", (await call("/api/admin/health", { cookie: survivorAuth.cookie })).status === 401);
const doneRow = await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'owner.recovery_complete' AND outcome = 'succeeded'").first();
check("completion audited with reason and step-up record, no record reference", doneRow && doneRow.reason === "fixture recovery" &&
  JSON.parse(doneRow.step_up_json).method_class === "wallet_signature" && !JSON.stringify(doneRow).includes(REF), doneRow);
check("request, verify, cancel and complete each wrote a succeeded audit row",
  (await db.prepare("SELECT COUNT(DISTINCT action) n FROM admin_audit_log WHERE outcome = 'succeeded' AND action IN ('owner.recovery_request','owner.recovery_verify','owner.recovery_cancel','owner.recovery_complete')").first()).n === 4);

// unavailable_owner: the subject keeps their assignment.
const W = await signIn(0xd9);
const r3 = await requestRecovery(env, { user: await userRow(W), kind: "unavailable_owner", subjectOwnerId: V.id, recordRef: "test-record-owner-0003", reason: "fixture: owner unavailable", now: T_REQ });
const NuOwner = await userRow(N);
await verifyRecovery(env, { actor: NuOwner, requestId: r3.request_id, recordRef: "test-record-owner-0003", method: "private_record_check", reason: "checked" });
const r3Row = await db.prepare("SELECT * FROM owner_recovery_requests WHERE id = ?").bind(r3.request_id).first();
const nAuth = await signIn(0xd8);
const g3 = await stepUp(nAuth, "recovery.execute", recoveryResource(r3Row), recoveryPayload(r3Row));
const done3 = await completeRecovery(env, { actor: NuOwner, requestId: r3.request_id, reason: "fixture successor", stepUpGrant: g3.grant });
check("unavailable owner: the successor becomes owner and the subject keeps their assignment",
  done3.status === "completed" && done3.revoked_assignment_ids.length === 0 && !!(await assignmentOf(V)) && !!(await assignmentOf(W)), done3);

// Cancel racing a completion: whichever commits first wins, and the request
// state always matches the grant (the batch guard refuses the loser).
{
  const Y = await signIn(0xda);
  const r4 = await requestRecovery(env, { user: await userRow(Y), kind: "unavailable_owner", subjectOwnerId: W.id, recordRef: "test-record-owner-0004", reason: "fixture: race", now: T_REQ });
  await verifyRecovery(env, { actor: NuOwner, requestId: r4.request_id, recordRef: "test-record-owner-0004", method: "private_record_check", reason: "checked" });
  const r4Row = await db.prepare("SELECT * FROM owner_recovery_requests WHERE id = ?").bind(r4.request_id).first();
  const g4 = await stepUp(nAuth, "recovery.execute", recoveryResource(r4Row), recoveryPayload(r4Row));
  const vAuth = await signIn(0xd7);
  holdTwoBatches();
  const [cancelled, completed] = await Promise.all([
    direct(handleAdminRecoveryCancel, "/x", { cookie: vAuth.cookie, method: "POST", body: { reason: "fixture: stop" } }, r4.request_id),
    direct(handleAdminRecoveryComplete, "/x", { cookie: nAuth.cookie, method: "POST", body: { reason: "fixture: go", step_up_grant: g4.grant } }, r4.request_id),
  ]);
  const st4 = (await db.prepare("SELECT status FROM owner_recovery_requests WHERE id = ?").bind(r4.request_id).first()).status;
  const yOwner = !!(await assignmentOf(Y));
  check("cancel racing completion: both reached the database", held === null);
  check("cancel racing completion: exactly one wins, and the request state matches the grant",
    [cancelled.status, completed.status].filter((x) => x === 200).length === 1 && ((st4 === "completed") === yOwner) &&
    (st4 === "cancelled" ? completed.json.error === "recovery_cancelled" : cancelled.json.error === "recovery_completed"),
    { cancelled: [cancelled.status, cancelled.json], completed: [completed.status, completed.json], st4, yOwner });
}

// ---- notices, and accounts named in a request -----------------------------------------
{
  const mine = async (p) => direct(handleAdminRecoveryNotices, "/x", { cookie: p.cookie });
  const vAuth = await signIn(0xd7), outsider = await signIn(0xdb), asked = await signIn(0xdc);
  const saved = env.OWNER_RECOVERY_WAIT_MS;
  const r5 = await requestRecovery(env, { user: await userRow(asked), kind: "unavailable_owner", subjectOwnerId: V.id, recordRef: "test-record-owner-0005", reason: "fixture: notices", now: Date.now() });
  delete env.OWNER_RECOVERY_WAIT_MS;
  const v = await mine(vAuth), out = await mine(outsider), none = await direct(handleAdminRecoveryNotices, "/x", {});
  check("notices: an owner reads the notice addressed to them, also while the waiting period is unset",
    v.status === 200 && v.json.notices.some((x) => x.request_id === r5.request_id && x.status === "requested" && /recovery requested/.test(x.body)), v);
  check("notices: they carry no wallet, record reference or signature", !/0x[0-9a-f]{40}|test-record|record_ref/i.test(JSON.stringify(v.json)), v.json);
  check("notices: someone who was sent none reads none; signed out → 401", out.status === 200 && out.json.notices.length === 0 && none.status === 401, [out, none.status]);
  await cancelRecovery(env, { actor: await userRow(V), requestId: r5.request_id, reason: "fixture: stop" });
  env.OWNER_RECOVERY_WAIT_MS = saved;
  const del = await call("/api/account/delete", { cookie: asked.cookie, method: "POST", body: {} });
  check("account deletion: someone named in a recovery request is refused before anything is erased",
    del.status === 409 && del.json.error === "role_records_retained" && !!(await userRow(asked)), del);
}

// ---- audit integrity -------------------------------------------------------------
const rows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
check("audit chain verifies across ceremony, refusals and revocations", verifyAuditChain(rows).ok, verifyAuditChain(rows).problems);
check("no audit row holds a signature or raw nonce", rows.every((x) => !/0x[0-9a-f]{130}/.test(JSON.stringify(x))));

const failed = results.filter((x) => !x.ok);
console.log(`\nowner-lifecycle: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
