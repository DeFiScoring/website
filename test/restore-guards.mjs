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
import { verifyAuditChain } from "../worker/lib/audit.js";
import { addCredential, verifyCredential, activateCredential, retireCredential, revokeCredential, resolveCredential } from "../worker/lib/chain/credentials.js";
import { runRestoreGuards, checkAuditTrust } from "../worker/lib/restore-guard.js";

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
for (const [id, p, r] of [["ra_owner", "u_owner", "owner"], ["ra_op", "u_op", "infra_operator"], ["ra_op2", "u_op2", "infra_operator"]]) {
  await run("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, reason) VALUES (?, ?, ?, NULL, 'active', 'fixture', ?, 'fixture grant')", id, p, r, T0);
}
await run("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-rg','evm',?,?,'FXR',0,0)", NET, G);
for (const [e, i] of [["ERG1", 1], ["ERG2", 2], ["ERG3", 3]]) {
  await run("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)", "p-rg" + i, "p-rg" + i);
  await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
             VALUES (?, ?, 'fx-rg', NULL, 1, 'serving', 0, ?, ?, 'pass', 0, 0)`, e, "p-rg" + i, NET, G);
}
const principal = async (id) => ({ id, assignments: await loadAssignments(db, id) });
const authOp = { user: { id: "u_op", primary_wallet: wallet(0xb2), role: "infra_operator" }, principal: await principal("u_op"), mode: "roles" };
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
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nrestore-guards: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
