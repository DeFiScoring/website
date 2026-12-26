// S08-N50: one restored database, both guards. A backup taken before a role
// revocation, a credential revocation and a credential rotation is restored;
// the durable audit log (kept) is the only record of what changed since.
// lib/restore-guard.js checks the log can be trusted, then re-applies the
// role revocations (roles.js) and the credential ends (credentials.js).
// Offline: the D1 shim, synthetic principals, fake secret values made at
// runtime, no network.
import { randomBytes } from "node:crypto";
import { D1 } from "./d1.mjs";
import { loadAssignments, revokeRole } from "../worker/lib/roles.js";
import { authorize } from "../worker/lib/permissions.js";
import { verifyAuditChain, buildAuditRow, commitAudited } from "../worker/lib/audit.js";
import { addCredential, verifyCredential, activateCredential, retireCredential, revokeCredential, resolveCredential } from "../worker/lib/chain/credentials.js";
import { runRestoreGuards, checkAuditTrust } from "../worker/lib/restore-guard.js";
import { readFileSync } from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import { issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import { requestRecovery, verifyRecovery, cancelRecovery, completeRecovery, recoveryResource, recoveryPayload } from "../worker/lib/owner.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
const observe = (id, facts) => console.log("OBS   " + id + "  " + JSON.stringify(facts));
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const NET = "eip155:999999250", G = "0x" + "52".repeat(32);
const fake = (t) => `fixture-${t}-` + randomBytes(12).toString("hex");
const SECRETS = { FIXTURE_RG_A: fake("a"), FIXTURE_RG_B: fake("b"), FIXTURE_RG_C: fake("c"), FIXTURE_RG_D: fake("d") };
const mkEnv = () => ({ HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles", ...SECRETS });
const env = mkEnv();
const db = env.HEALTH_DB;
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
const req = () => new Request("https://example.test/x");
const T0 = 1_900_000_000_000;
let clock = T0;
const tick = () => (clock += 1000);
const wallet = (n) => "0x" + n.toString(16).padStart(2, "0").repeat(20);

// ---- live database ---------------------------------------------------------------------
for (const [id, n] of [["u_owner", 0xb1], ["u_op", 0xb2], ["u_op2", 0xb3]]) {
  await run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)", id, wallet(n), T0, T0);
  await run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "s_" + id, id, wallet(n), T0, T0 + 864e5, T0);
}
// Credential work (credentials.rotate) is owner-only since the #214 owner decision (2026-12-10), so
// the two node operators u_op and u_op2 hold `owner`. u_op2 must hold a role that grants credential
// work for "the offboarded operator is denied credential work" to prove the lowered assignment.
for (const [id, p, r] of [["ra_owner", "u_owner", "owner"], ["ra_op", "u_op", "owner"], ["ra_op2", "u_op2", "owner"]]) {
  await run("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, reason) VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, 'fixture grant')", id, p, r, T0);
}
await run("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-rg','evm',?,?,'FXR',0,0)", NET, G);
for (const [e, i] of [["ERG1", 1], ["ERG2", 2], ["ERG3", 3]]) {
  await run("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)", "p-rg" + i, "p-rg" + i);
  await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
             VALUES (?, ?, 'fx-rg', NULL, 1, 'serving', 0, ?, ?, 'pass', 0, 0)`, e, "p-rg" + i, NET, G);
}
const principal = async (id) => ({ id, assignments: await loadAssignments(db, id) });
const authOp = { user: { id: "u_op", primary_wallet: wallet(0xb2), role: "owner" }, principal: await principal("u_op"), mode: "roles" };
check("setup: the operator about to be offboarded can do credential work before the backup",
  authorize(await principal("u_op2"), "credentials.rotate", {}, { mode: "roles", now: T0 }).allow);
const probe = async () => ({ ok: true, networkId: NET });
const activeCred = async (endpointId, ref, secretName) => {
  await addCredential(env, authOp, { endpointId, ref, secretName, envClass: "fixture" }, { reason: "fixture key", request: req(), now: tick() });
  await verifyCredential(env, authOp, ref, { probe, reason: "fixture verify", request: req(), now: tick() });
  await activateCredential(env, authOp, ref, { reason: "fixture activate", request: req(), now: tick() });
};
await activeCred("ERG1", "cred:rg.a", "FIXTURE_RG_A");
await activeCred("ERG2", "cred:rg.b", "FIXTURE_RG_B");
await activeCred("ERG3", "cred:rg.d", "FIXTURE_RG_D");

// ---- the backup ------------------------------------------------------------------------
const TABLES = ["users", "sessions", "role_assignments", "chains", "providers", "provider_endpoints", "chain_credentials"];
const backup = {};
for (const t of TABLES) backup[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;

// ---- after the backup: one role revoked, one reference revoked, one rotated out --------
const ownerP = await principal("u_owner");
await revokeRole(env, { actor: { id: "u_owner", primary_wallet: wallet(0xb1), role: "owner" }, actorPrincipal: ownerP, assignmentId: "ra_op2", reason: "operator left", mode: "roles", now: tick() });
const T_REVOKE_B = tick();
await revokeCredential(env, authOp, "cred:rg.b", { reason: "key exposed in a fixture drill", request: req(), now: T_REVOKE_B });
await activeCred("ERG1", "cred:rg.c", "FIXTURE_RG_C");          // a → retiring
const T_RETIRE_A = tick();
await retireCredential(env, authOp, "cred:rg.a", { reason: "end overlap", request: req(), now: T_RETIRE_A });
const liveAudit = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY id").all()).results;
check("live: the audit chain verifies before the restore", verifyAuditChain(liveAudit.filter((r) => r.chain_seq != null)).ok);

// A restore replaces the database: a freshly migrated D1 holding the backup's
// rows; the audit log is kept (or cut) as the scenario says.
async function restore({ audit = liveAudit, tamper = null } = {}) {
  const e2 = mkEnv(); const d2 = e2.HEALTH_DB;
  for (const t of TABLES) {
    const verb = ["chains", "providers", "provider_endpoints"].includes(t) ? "INSERT OR IGNORE" : "INSERT";
    for (const r of backup[t]) { const c = Object.keys(r); await d2.prepare(`${verb} INTO ${t} (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run(); }
  }
  for (const r of tamper ? audit.map(tamper) : audit) { const c = Object.keys(r); await d2.prepare(`INSERT INTO admin_audit_log (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run(); }
  return e2;
}
const resolves = async (e2, ep) => { try { const r = await resolveCredential(e2, ep, { now: clock }); return r ? r.ref : null; } catch (x) { return (x.detail && x.detail.reason) || x.code || x.message; } };
const state = async (e2, ref) => (await e2.HEALTH_DB.prepare("SELECT state, revoked_at, retired_at FROM chain_credentials WHERE ref = ?").bind(ref).first());

// ---- plain restore (observation) -------------------------------------------------------
{
  const plain = await restore();
  observe("plain-restore", { revoked_ref_resolves_again: await resolves(plain, "ERG2"), rotated_out_ref_resolves: await resolves(plain, "ERG1"),
    revoked_role_active: (await loadAssignments(plain.HEALTH_DB, "u_op2")).length });
}

// ---- guarded restore -------------------------------------------------------------------
const e2 = await restore();
const out = await runRestoreGuards(e2, { now: tick() });
check("guarded: the audit log is trusted (chain verifies, not older than the data)", out.ok && out.trust.ok, out);
check("guarded: the revoked role assignment is lowered", out.roles.lowered.map((l) => l.assignment_id).join() === "ra_op2", out.roles);
check("guarded: the revoked reference is lowered active → revoked, the rotated-out one active → retired",
  JSON.stringify(out.credentials.lowered.map((l) => [l.ref, l.from, l.to]).sort()) === JSON.stringify([["cred:rg.a", "active", "retired"], ["cred:rg.b", "active", "revoked"]]), out.credentials);
check("guarded: the revoked reference no longer resolves", (await resolves(e2, "ERG2")) === "no_active_credential", await resolves(e2, "ERG2"));
check("guarded: the rotated-out reference no longer resolves (its replacement was created after the backup, so nothing does)", (await resolves(e2, "ERG1")) === "no_active_credential");
check("guarded: an untouched reference still resolves", (await resolves(e2, "ERG3")) === "cred:rg.d");
const sb = await state(e2, "cred:rg.b"), sa = await state(e2, "cred:rg.a");
check("guarded: the audited revocation and retirement times are restored, not the guard's", sb.revoked_at === T_REVOKE_B && sa.retired_at === T_RETIRE_A, { sb, sa });
check("guarded: the offboarded operator holds no role and is denied credential work",
  (await loadAssignments(e2.HEALTH_DB, "u_op2")).length === 0 && !authorize({ id: "u_op2", assignments: await loadAssignments(e2.HEALTH_DB, "u_op2") }, "credentials.rotate", {}, { mode: "roles", now: clock }).allow);
const g = (await e2.HEALTH_DB.prepare("SELECT action, actor_id, after_json FROM admin_audit_log WHERE action LIKE '%.restore_guard' ORDER BY chain_seq").all()).results;
check("guarded: each lowering is audited by system:restore-guard, naming the audit row it re-applied",
  g.length === 3 && g.every((r) => r.actor_id === "system:restore-guard") && g.filter((r) => r.action === "credential.restore_guard").every((r) => Number.isInteger(JSON.parse(r.after_json).by_audit_seq)), g);
check("guarded: the audit chain still verifies", verifyAuditChain((await e2.HEALTH_DB.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL").all()).results).ok);
check("guarded: no audit row holds a secret value", !Object.values(SECRETS).some((v) => JSON.stringify(g).includes(v) || JSON.stringify(liveAudit).includes(v)));
const again = await runRestoreGuards(e2, { now: tick() });
check("guarded: a second run lowers nothing", again.ok && again.roles.lowered.length === 0 && again.credentials.lowered.length === 0, again);
let raised = null;
try { await activateCredential(e2, authOp, "cred:rg.a", { reason: "bring back", request: req(), now: tick() }); } catch (x) { raised = x.code; }
check("guarded: the retired reference cannot be raised again", raised === "invalid_transition", raised);

// ---- the guard refuses an untrustworthy log, changing nothing ----------------------------
{
  const seqD = (await db.prepare("SELECT MIN(chain_seq) s FROM admin_audit_log WHERE action = 'credential.change' AND target_id = 'cred:rg.d'").first()).s;
  const old = await restore({ audit: liveAudit.filter((r) => r.chain_seq == null || r.chain_seq < seqD) });
  const before = await resolves(old, "ERG2");
  const r = await runRestoreGuards(old, { now: tick() });
  check("refuses audit_behind_data when a credential changed after the newest audit row", r.refused === "audit_behind_data" && r.roles === null && r.credentials === null, r);
  check("a refusal changes nothing (the revived reference is reported, not silently kept or lowered)",
    before === "cred:rg.b" && (await resolves(old, "ERG2")) === "cred:rg.b" && (await old.HEALTH_DB.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE action LIKE '%.restore_guard'").first()).n === 0);
  const bad = await restore({ tamper: (x) => (x.action === "credential.change" && x.target_id === "cred:rg.b" && /revoked/.test(x.after_json || "") ? { ...x, reason: "edited" } : x) });
  const rb = await checkAuditTrust(bad.HEALTH_DB);
  check("refuses audit_chain_invalid when a credential audit row was edited", !rb.ok && rb.refused === "audit_chain_invalid" && rb.problems.some((p) => p.kind === "edited"), rb);
}
// ---- owner recovery (#243): a restore keeps a recovery's revocation and never reopens a request ----
// Proposed request table (test/fixtures/owner/proposed-owner-recovery.sql);
// fixture waiting period and step-up window; synthetic keys made here.
{
  const RECOVERY_SQL = readFileSync("./test/fixtures/owner/proposed-owner-recovery.sql", "utf8");
  const WAIT = 60_000;
  const mk = () => { const e = { ...mkEnv(), OWNER_RECOVERY_WAIT_MS: String(WAIT), STEP_UP_FRESHNESS_MS: "300000" }; e.HEALTH_DB.db.exec(RECOVERY_SQL); return e; };
  const rv = mk(); const rdb = rv.HEALTH_DB;
  const key = (n) => new Uint8Array(32).fill(n);
  const addr = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key(n), false).slice(1))).toString("hex").slice(-40);
  const signWith = (msg, n) => { const sg = secp256k1.sign(eip191Digest(msg), key(n)); return "0x" + Buffer.from(sg.toCompactRawBytes()).toString("hex") + (27 + sg.recovery).toString(16).padStart(2, "0"); };
  const P = { o1: 0xe1, o2: 0xe2, n: 0xe3, m: 0xe4 };   // o1 subject (key compromised), o2 verifier, n and m beneficiaries
  let rc = T0 + 10_000_000;
  const rtick = (ms = 1000) => (rc += ms);
  for (const [id, n] of Object.entries(P)) {
    await rdb.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind("u_" + id, addr(n), rc, rc).run();
    await rdb.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").bind("s_" + id, "u_" + id, addr(n), rc, rc + 864e5, rc).run();
  }
  for (const id of ["o1", "o2"]) {
    await rdb.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, reason) VALUES (?, ?, 'owner', NULL, 'active', 'fixture', ?, 'fixture grant')").bind("ra_" + id, "u_" + id, rc).run();
  }
  const U = async (id) => rdb.prepare("SELECT * FROM users WHERE id = ?").bind("u_" + id).first();
  const grantFor = async (who, reqId) => {
    const row = await rdb.prepare("SELECT * FROM owner_recovery_requests WHERE id = ?").bind(reqId).first();
    const u = await U(who);
    const c = await issueChallenge(rv, { principal: u, action: "recovery.execute", resource: recoveryResource(row), payload: recoveryPayload(row), now: rc });
    return (await verifyChallenge(rv, { principal: u, challengeId: c.challengeId, signature: signWith(c.statement, P[who]), now: rtick() })).grantId;
  };
  // R1 requested and verified, then the backup.
  const R1 = (await requestRecovery(rv, { user: await U("n"), kind: "compromised_key", subjectOwnerId: "u_o1", recordRef: "test-record-rg-0001", reason: "fixture: key exposed", now: rtick() })).request_id;
  await verifyRecovery(rv, { actor: await U("o2"), requestId: R1, recordRef: "test-record-rg-0001", method: "private_record_check", reason: "checked", now: rtick() });
  const RT = ["users", "sessions", "role_assignments", "owner_recovery_requests", "owner_recovery_notices"];
  const snap = {};
  for (const t of RT) snap[t] = (await rdb.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  // After the backup: R1 is cancelled; R2 (same subject) is requested, verified and completed.
  await cancelRecovery(rv, { actor: await U("o2"), requestId: R1, reason: "fixture: superseded", now: rtick() });
  const R2 = (await requestRecovery(rv, { user: await U("m"), kind: "compromised_key", subjectOwnerId: "u_o1", recordRef: "test-record-rg-0002", reason: "fixture: key exposed", now: rtick() })).request_id;
  await verifyRecovery(rv, { actor: await U("o2"), requestId: R2, recordRef: "test-record-rg-0002", method: "private_record_check", reason: "checked", now: rtick() });
  rtick(WAIT);
  const done = await completeRecovery(rv, { actor: await U("o2"), requestId: R2, reason: "fixture recovery", stepUpGrant: await grantFor("o2", R2), now: rtick() });
  check("recovery live: completed, the subject's owner assignment revoked", done.status === "completed" && done.revoked_assignment_ids.join() === "ra_o1", done);
  const recAudit = (await rdb.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;

  const restoreRecovery = async ({ drop = () => false } = {}) => {
    const e = mk(); const d = e.HEALTH_DB;
    for (const t of RT) for (const r of snap[t]) {
      if (drop(t, r)) continue;
      const c = Object.keys(r); await d.prepare(`INSERT INTO ${t} (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run();
    }
    for (const r of recAudit) { const c = Object.keys(r); await d.prepare(`INSERT INTO admin_audit_log (${c.join(", ")}) VALUES (${c.map(() => "?").join(", ")})`).bind(...c.map((k) => r[k])).run(); }
    return e;
  };
  {
    const plain = await restoreRecovery();
    observe("recovery-plain-restore", {
      subject_owner_active: !!(await plain.HEALTH_DB.prepare("SELECT 1 FROM role_assignments WHERE id = 'ra_o1' AND status = 'active'").first()),
      r1_status: (await plain.HEALTH_DB.prepare("SELECT status FROM owner_recovery_requests WHERE id = ?").bind(R1).first()).status,
    });
  }
  const rr = await restoreRecovery();
  const rdb2 = rr.HEALTH_DB;
  const gout = await runRestoreGuards(rr, { now: rtick() });
  check("recovery restore: the audit log is trusted, recovery times included", gout.trust.ok && gout.ok, gout);
  check("recovery restore: the completed recovery's revocation of the subject is re-applied",
    gout.recovery.revoked.map((x) => x.assignment_id).join() === "ra_o1" && (await rdb2.prepare("SELECT status, revoked_by FROM role_assignments WHERE id = 'ra_o1'").first()).status === "revoked", gout.recovery);
  check("recovery restore: the subject's restored sessions are ended", (await rdb2.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = 'u_o1'").first()).n === 0);
  check("recovery restore: the request cancelled after the backup is not reopened",
    gout.recovery.closed.map((x) => [x.request_id, x.from, x.by].join()).join() === [R1, "verified", "owner.recovery_cancel"].join() &&
    (await rdb2.prepare("SELECT status, cancelled_by FROM owner_recovery_requests WHERE id = ?").bind(R1).first()).status === "cancelled", gout.recovery.closed);
  rtick(WAIT);
  let reopened = null;
  try { await completeRecovery(rr, { actor: await rdb2.prepare("SELECT * FROM users WHERE id = 'u_o2'").first(), requestId: R1, reason: "try again", now: rtick() }); } catch (x) { reopened = x.code; }
  check("recovery restore: the closed request cannot be completed", reopened === "recovery_cancelled", reopened);
  check("recovery restore: the guard never re-grants (the lost beneficiary grant stays absent for the owner to redo)",
    !(await rdb2.prepare("SELECT 1 FROM role_assignments WHERE principal_id = 'u_m' AND status = 'active'").first()));
  const rg = (await rdb2.prepare("SELECT action, actor_id FROM admin_audit_log WHERE action IN ('role.restore_guard', 'owner.recovery_restore_guard')").all()).results;
  check("recovery restore: each lowering is audited by system:restore-guard", rg.length === 2 && rg.every((x) => x.actor_id === "system:restore-guard"), rg);
  check("recovery restore: the audit chain still verifies", verifyAuditChain((await rdb2.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL").all()).results).ok);
  const again2 = await runRestoreGuards(rr, { now: rtick() });
  check("recovery restore: a second run lowers nothing", again2.ok && again2.recovery.revoked.length === 0 && again2.recovery.closed.length === 0, again2.recovery);
  // The restore also lost the other owner: revoking the subject would leave none.
  const lone = await restoreRecovery({ drop: (t, r) => t === "role_assignments" && r.id === "ra_o2" });
  const lout = await runRestoreGuards(lone, { now: rtick() });
  check("recovery restore, subject is the only owner left: revocation refused by the last-owner guard and reported for the owner",
    !lout.ok && lout.recovery.needs_owner_decision.length === 1 && lout.recovery.needs_owner_decision[0].refused === "last_owner" &&
    !!(await lone.HEALTH_DB.prepare("SELECT 1 FROM role_assignments WHERE id = 'ra_o1' AND status = 'active'").first()), lout.recovery);
  check("… the subject's sessions are still ended", (await lone.HEALTH_DB.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = 'u_o1'").first()).n === 0);
  const noStore = await runRestoreGuards(e2, { now: tick() });
  check("without the recovery table the recovery guard is skipped", noStore.recovery.skipped === "no_recovery_store" && noStore.ok, noStore.recovery);
}
// ---- accounts and role changes (#243): suspension, the admin flag, expiry and scope ----
{
  const N0 = 2_000_000_000_000;
  const world = async ({ owner2 = true } = {}) => {
    const e = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles" }, d = e.HEALTH_DB;
    const u = async (id, n, is_admin, suspended_at = null) => {
      await d.prepare("INSERT INTO users (id, primary_wallet, is_admin, suspended_at, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, wallet(n), is_admin, suspended_at, N0, N0).run();
      await d.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").bind("s_" + id, id, wallet(n), N0, N0 + 864e5, N0).run();
    };
    const a = (id, p, role, scope = null, expires = null) => d.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, ?, ?, 'active', 'fixture', ?, ?, 'fixture')")
      .bind(id, p, role, scope && JSON.stringify(scope), N0, expires).run();
    // What the live database recorded after the backup.
    const log = (action, target, after) => commitAudited(e, buildAuditRow(e, { actor: { id: "x_owner", role: "owner" }, action, targetId: target, before: null, after, reason: "fixture", now: N0 + 1000 }), []);
    await u("x_owner", 0xd1, 0); await a("xa_owner", "x_owner", "owner");
    if (owner2) { await u("x_owner2", 0xd2, 0); await a("xa_owner2", "x_owner2", "owner"); }
    const col = async (id) => d.prepare("SELECT is_admin, suspended_at FROM users WHERE id = ?").bind(id).first();
    const ra = async (id) => d.prepare("SELECT status, scope_json, expires_at FROM role_assignments WHERE id = ?").bind(id).first();
    const sessions = async (id) => (await d.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(id).first()).n;
    return { e, d, u, a, log, col, ra, sessions };
  };
  {
    const w = await world();
    await w.u("x_susp", 0xd3, 0); await w.log("user.patch", "x_susp", { is_admin: 0, suspended_at: N0 + 500 });
    await w.u("x_adm", 0xd4, 1); await w.log("user.patch", "x_adm", { is_admin: 0, suspended_at: null });
    await w.u("x_back", 0xd5, 0); await w.log("user.patch", "x_back", { is_admin: 0, suspended_at: N0 + 500 }); await w.log("user.patch", "x_back", { is_admin: 0, suspended_at: null });
    await w.u("x_kept", 0xd6, 0, N0 - 5); await w.log("user.patch", "x_kept", { is_admin: 1, suspended_at: null });
    await w.a("xr_exp", "x_susp", "analyst"); await w.log("role.change", "xr_exp", { principal_id: "x_susp", role_id: "analyst", scope: null, expires_at: N0 + 9000, status: "active" });
    await w.a("xr_scope", "x_back", "infra_operator", { env: ["preview", "production"] }); await w.log("role.change", "xr_scope", { principal_id: "x_back", role_id: "infra_operator", scope: { env: "preview" }, expires_at: null, status: "active" });
    await w.a("xr_wide", "x_adm", "infra_operator", { env: "preview" }, N0 + 100); await w.log("role.change", "xr_wide", { principal_id: "x_adm", role_id: "infra_operator", scope: null, expires_at: N0 + 9000, status: "active" });
    const r = await runRestoreGuards(w.e, { now: N0 + 5000 });
    check("accounts: a suspension made after the backup is applied again, with its recorded time, and the sessions end",
      r.ok && (await w.col("x_susp")).suspended_at === N0 + 500 && (await w.sessions("x_susp")) === 0 && r.accounts.suspended.map((x) => x.user_id).join() === "x_susp", r.accounts);
    check("accounts: an admin flag removed after the backup is removed again", (await w.col("x_adm")).is_admin === 0 && (await w.sessions("x_adm")) === 0, r.accounts);
    check("accounts: the newest record decides, and nothing is raised", (await w.col("x_back")).suspended_at === null && (await w.col("x_kept")).suspended_at === N0 - 5 && (await w.col("x_kept")).is_admin === 0);
    check("roles: a later expiry or narrower scope is applied again; a wider one is not", (await w.ra("xr_exp")).expires_at === N0 + 9000 && (await w.ra("xr_scope")).scope_json === '{"env":"preview"}' &&
      (await w.ra("xr_wide")).scope_json === '{"env":"preview"}' && (await w.ra("xr_wide")).expires_at === N0 + 100, r.roles);
    const n = async () => (await w.d.prepare("SELECT COUNT(*) n FROM admin_audit_log").first()).n, before = await n();
    const again = await runRestoreGuards(w.e, { now: N0 + 6000 });
    check("accounts and role changes: a second run changes nothing and the audit chain verifies", again.ok && (await n()) === before &&
      verifyAuditChain((await w.d.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL").all()).results).ok, again);
  }
  {
    const w = await world({ owner2: false });
    await w.log("role.revoke", "xa_owner", { principal_id: "x_owner", role_id: "owner", status: "revoked" });
    await w.u("x_susp", 0xd3, 0); await w.log("user.patch", "x_susp", { is_admin: 0, suspended_at: N0 + 500 });
    await w.a("xr_two", "x_susp", "infra_operator", { env: "production" }); await w.log("role.change", "xr_two", { principal_id: "x_susp", role_id: "infra_operator", scope: { env: "preview" }, expires_at: null, status: "active" });
    const r = await runRestoreGuards(w.e, { now: N0 + 5000 });
    const why = r.roles.needs_owner_decision.map((x) => x.assignment_id + ":" + x.refused).sort().join();
    check("a revocation the last-owner guard refuses is reported, and everything after it still runs", !r.ok && why === "xa_owner:last_owner,xr_two:scope_differs" &&
      (await w.sessions("x_owner")) === 0 && (await w.col("x_susp")).suspended_at === N0 + 500, r);
  }
  {
    const w = await world({ owner2: false });
    await w.log("user.patch", "x_owner", { is_admin: 0, suspended_at: N0 + 500 });
    const r = await runRestoreGuards(w.e, { now: N0 + 5000 });
    check("suspending the only owner again is left to the owner; the sessions end", !r.ok && r.accounts.needs_owner_decision[0]?.refused === "last_owner" && (await w.sessions("x_owner")) === 0, r.accounts);
    const l = await world({ owner2: false });
    await l.d.prepare("UPDATE users SET is_admin = 1 WHERE id = 'x_owner'").run();
    await l.log("user.patch", "x_owner", { is_admin: 0, suspended_at: null });
    const q = await runRestoreGuards(l.e, { now: N0 + 5000 });
    check("so is removing the only admin flag", !q.ok && q.accounts.needs_owner_decision[0]?.refused === "last_admin" && (await l.col("x_owner")).is_admin === 1, q.accounts);
  }
}
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nrestore-guards: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
