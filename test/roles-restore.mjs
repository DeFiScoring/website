// S08-25: a revoked operator scope stays revoked after an offline restore.
//
// Restoring role_assignments (and sessions) from a backup taken before a
// revocation brings the revoked rows back as active. The durable audit log
// (#357) is the record of what was revoked; reapplyRevocationsAfterRestore
// re-applies it. Offline: the D1 test shim, synthetic principals.
import { D1 } from "./d1.mjs";
import { grantRole, revokeRole, revokeAllRoles, loadAssignments, reapplyRevocationsAfterRestore } from "../worker/lib/roles.js";
import { authorize } from "../worker/lib/permissions.js";
import { verifyAuditChain } from "../worker/lib/audit.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const env = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles" };
const db = env.HEALTH_DB;
const T0 = 1_900_000_000_000;
const wallet = (n) => "0x" + n.toString(16).padStart(2, "0").repeat(20);
async function user(id, n) {
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind(id, wallet(n), T0, T0).run();
  await db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind("s_" + id, id, wallet(n), T0, T0 + 86400e3, T0).run();
}
async function assign(id, principal, role, at = T0, scope = null) {
  await db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, reason) VALUES (?, ?, ?, ?, 'active', 'fixture', ?, 'fixture grant')")
    .bind(id, principal, role, scope, at).run();
}
await user("u_owner", 0xa1); await user("u_op", 0xa2); await user("u_op2", 0xa3); await user("u_analyst", 0xa4);
await assign("ra_owner", "u_owner", "owner");
await assign("ra_op_prod", "u_op", "infra_operator", T0, JSON.stringify({ env: "production" }));
await assign("ra_op_prev", "u_op", "infra_operator", T0, JSON.stringify({ env: "preview" }));
await assign("ra_op2", "u_op2", "infra_operator");
await assign("ra_op2_an", "u_op2", "analyst");
await assign("ra_an", "u_analyst", "analyst");

const principal = async (id) => ({ id, assignments: await loadAssignments(db, id) });
const ownerP = await principal("u_owner");
const actor = { id: "u_owner", primary_wallet: wallet(0xa1), role: "owner" };

// The backup: every role assignment and session as they stand now.
const backup = {
  roles: (await db.prepare("SELECT * FROM role_assignments").all()).results,
  sessions: (await db.prepare("SELECT * FROM sessions").all()).results,
};

// After the backup: one production scope revoked, and every role of u_op2.
await revokeRole(env, { actor, actorPrincipal: ownerP, assignmentId: "ra_op_prod", reason: "operator left the production rota", mode: "roles", now: T0 + 1000 });
await revokeAllRoles(env, { actor, actorPrincipal: ownerP, principalId: "u_op2", reason: "offboarded", mode: "roles", now: T0 + 2000 });
const prodAllowed = async (now) => authorize(await principal("u_op"), "registry.endpoint.update", { env: "production" }, { mode: "roles", now });
check("before restore: the revoked production scope is denied", !(await prodAllowed(T0 + 3000)).allow);

// Offline restore of the two tables from the backup (the audit log is not restored).
async function restore() {
  // role_assignments rows are written back in place (the last-owner trigger
  // refuses deleting the only owner row); every backed-up column is restored.
  await db.prepare("DELETE FROM sessions").run();
  for (const r of backup.roles) {
    const cols = Object.keys(r).filter((c) => c !== "id");
    await db.prepare(`UPDATE role_assignments SET ${cols.map((c) => c + " = ?").join(", ")} WHERE id = ?`).bind(...cols.map((c) => r[c]), r.id).run();
  }
  for (const s of backup.sessions) {
    const cols = Object.keys(s);
    await db.prepare(`INSERT INTO sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => s[c])).run();
  }
}
await restore();
check("plain restore (observation): the revoked production scope is allowed again", (await prodAllowed(T0 + 3000)).allow === true);
check("plain restore (observation): the offboarded operator holds two active roles again", (await loadAssignments(db, "u_op2")).length === 2);

const r1 = await reapplyRevocationsAfterRestore(env, { now: T0 + 4000 });
check("guard: lowers exactly the three revoked assignments", JSON.stringify(r1.lowered.map((l) => l.assignment_id).sort()) === JSON.stringify(["ra_op2", "ra_op2_an", "ra_op_prod"]), r1);
check("guard: the production scope is denied again", !(await prodAllowed(T0 + 5000)).allow);
check("guard: the unrevoked preview scope of the same operator still holds", authorize(await principal("u_op"), "registry.endpoint.update", { env: "preview" }, { mode: "roles", now: T0 + 5000 }).allow === true);
check("guard: the offboarded operator has no active role", (await loadAssignments(db, "u_op2")).length === 0);
check("guard: other principals are untouched", (await loadAssignments(db, "u_analyst")).length === 1 && (await loadAssignments(db, "u_owner")).length === 1);
const rp = await db.prepare("SELECT status, revoked_by, revoked_at FROM role_assignments WHERE id = 'ra_op_prod'").first();
check("guard: the original revoker and time are restored, not the guard's", rp.status === "revoked" && rp.revoked_by === "u_owner" && rp.revoked_at === T0 + 1000, rp);
const sess = async (u) => (await db.prepare("SELECT COUNT(*) n FROM sessions WHERE user_id = ?").bind(u).first()).n;
check("guard: restored sessions of the revoked principals end", (await sess("u_op")) === 0 && (await sess("u_op2")) === 0 && (await sess("u_analyst")) === 1);
const g = (await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'role.restore_guard' ORDER BY chain_seq").all()).results;
check("guard: each lowering is audited by system:restore-guard with the original revocation named",
  g.length === 3 && g.every((x) => x.actor_id === "system:restore-guard" && /re-applied/.test(x.reason) && JSON.parse(x.after_json).status === "revoked"), g.map((x) => x.reason));
const rows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
check("guard: the audit chain still verifies", verifyAuditChain(rows).ok, verifyAuditChain(rows).problems);
const r2 = await reapplyRevocationsAfterRestore(env, { now: T0 + 6000 });
check("guard: a second run lowers nothing and adds no audit row", r2.lowered.length === 0 && (await db.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE action = 'role.restore_guard'").first()).n === 3);

// A role granted (audited) after the revoke_all is not swept up by it.
await grantRole(env, { actor, actorPrincipal: await principal("u_owner"), principalId: "u_op2", roleId: "analyst", reason: "re-onboarded as analyst", mode: "roles", now: T0 + 7000 });
const r3 = await reapplyRevocationsAfterRestore(env, { now: T0 + 8000 });
check("guard: revoke_all only reaches roles granted before it (a later re-grant stays)", r3.lowered.length === 0 && (await loadAssignments(db, "u_op2")).length === 1);

// ---- the guard refuses when the audit log cannot be trusted ----------------------------
// A restore produces a new database; model it as a fresh D1 loaded from rows
// (the append-only triggers apply to writes, not to a restore).
async function restoredCopy({ auditUpTo = Infinity, tamper = null } = {}) {
  const env2 = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles" };
  const copy = async (table, rows) => {
    for (const r of rows) {
      const cols = Object.keys(r);
      await env2.HEALTH_DB.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => r[c])).run();
    }
  };
  await copy("users", (await db.prepare("SELECT * FROM users").all()).results);
  await copy("role_assignments", (await db.prepare("SELECT * FROM role_assignments ORDER BY granted_at").all()).results);
  const audit = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY id").all()).results.filter((r) => r.chain_seq == null || r.chain_seq <= auditUpTo);
  await copy("admin_audit_log", tamper ? audit.map(tamper) : audit);
  return env2;
}
const seqOf = async (action) => (await db.prepare("SELECT MIN(chain_seq) AS s FROM admin_audit_log WHERE action = ?").bind(action).first()).s;
// Audit log restored to just before the re-grant: the assignment is newer than the log.
const behind = await restoredCopy({ auditUpTo: (await seqOf("role.grant")) - 1 });
const ra = await reapplyRevocationsAfterRestore(behind, { now: T0 + 9000 });
check("refuses audit_behind_data when an assignment changed after the newest audit row (a truncated tail still verifies)",
  ra.refused === "audit_behind_data" && ra.lowered.length === 0 && ra.newest_assignment_change_at === T0 + 7000, ra);
check("a refusal writes nothing (no audit row, no assignment change)",
  (await behind.HEALTH_DB.prepare("SELECT COUNT(*) n FROM admin_audit_log WHERE action = 'role.restore_guard'").first()).n === 3);
const tampered = await restoredCopy({ tamper: (r) => (r.action === "role.revoke" ? { ...r, reason: "edited after the fact" } : r) });
const rt = await reapplyRevocationsAfterRestore(tampered, { now: T0 + 9000 });
check("refuses audit_chain_invalid when an audit row was edited", rt.refused === "audit_chain_invalid" && rt.problems.some((p) => p.kind === "edited") && rt.lowered.length === 0, rt);
const intact = await restoredCopy();
const ri = await reapplyRevocationsAfterRestore(intact, { now: T0 + 9000 });
check("an intact restored copy is accepted (no refusal, nothing left to lower)", !ri.refused && ri.lowered.length === 0, ri);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nroles-restore: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
