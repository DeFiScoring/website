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
// Recovery (lost key, compromised key, unavailable owner) is not implemented:
// it needs the private record (#237) and verified identity links (#238).
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { ownerStatus, wouldRemoveLastOwner, BOOTSTRAP_PAYLOAD } from "../worker/lib/owner.js";
import { checkStepUp } from "../worker/lib/step-up.js";
import { expireDue } from "../worker/lib/roles.js";
import worker from "../worker/index.js";
import { handleAdminOwnerBootstrap, handleAdminOwnerStatus, handleAdminRoleRevokeAll } from "../worker/handlers/admin/owner.js";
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
check("path delete account: the user row cannot be deleted",
  /last_owner/.test(await sqlErr(() => db.prepare("DELETE FROM users WHERE id = ?").bind(A.id).run()) || ""));
check("path delete assignment: refused",
  /last_owner/.test(await sqlErr(() => db.prepare("DELETE FROM role_assignments WHERE id = ?").bind(aId).run()) || ""));
check("path change role id: refused",
  /last_owner/.test(await sqlErr(() => db.prepare("UPDATE role_assignments SET role_id = 'auditor' WHERE id = ?").bind(aId).run()) || ""));
check("every API refusal wrote an audit row", (await refusals("last_owner")) === before409 + 5, (await refusals("last_owner")) - before409);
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
const dGrant = await stepUp(D, "traffic.allocate", {}, { endpoint: "fixture", bps: 100 });
check("delegate holds a verified step-up grant", typeof dGrant.grant === "string", dGrant.challenge.json);
const dOldCookie = D.cookie;
check("delegate's session works before revocation", (await call("/api/admin/health", { cookie: dOldCookie })).status === 200);
const dInfra = (await assignmentOf(D, "infra_operator")).id;
r = await direct(handleAdminRoleRevoke, "/x", { cookie: survivorAuth.cookie, method: "POST", body: { reason: "offboarding" } }, dInfra);
check("single-role revocation succeeds", r.status === 200, r.json);
check("revoked principal's old session is gone (401)", (await call("/api/admin/health", { cookie: dOldCookie })).status === 401);
check("no session rows remain for the revoked principal", (await db.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(D.id).first()).n === 0);
const dUser = await db.prepare("SELECT * FROM users WHERE id = ?").bind(D.id).first();
const replay = await checkStepUp({ ...env, STEP_UP_ENFORCE: "all" }, { principal: dUser, action: "traffic.allocate", resource: {}, payload: { endpoint: "fixture", bps: 100 }, grantId: dGrant.grant });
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

// ---- audit integrity -------------------------------------------------------------
const rows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
check("audit chain verifies across ceremony, refusals and revocations", verifyAuditChain(rows).ok, verifyAuditChain(rows).problems);
check("no audit row holds a signature or raw nonce", rows.every((x) => !/0x[0-9a-f]{130}/.test(JSON.stringify(x))));

const failed = results.filter((x) => !x.ok);
console.log(`\nowner-lifecycle: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
