// Role × action authorization matrix for the control plane (#240).
//
// Table-driven from worker/lib/permissions.js MATRIX: every principal
// fixture is sent to every routed /api/admin/* endpoint through the real
// router (AUTHZ_MODE=roles), and each cell must resolve to exactly one
// expected status:
//   200 allowed · 401 no or expired session · 403 not permitted
// Denials must carry no protected field; allowed mutations must add an
// audit row. A handler routed in worker/index.js without a row in ROUTES
// fails the suite, as does a ROUTES row whose action is not in the matrix.
//
// Principals (all synthetic keys generated here; no output describes a real
// account): signed out · signed in without a role · one per role · expired
// assignment · revoked assignment · expired session · suspended account.
//
// Library-level cells (S09) cover the four classes the route matrix cannot
// reach yet, through the handler modules and libraries directly:
//   step-up (#242): every role × action that the step-up policy requires is
//     refused with 403 step_up_required without a grant; a grant for the exact
//     change lets the role-grant handler through;
//   identity (#238, decision-free part): the email field never changes a
//     decision, and two principals sharing an email are decided apart;
//   last owner (#243): revoking the last durable owner is refused with 409,
//     leaves the assignment active and records the refusal;
//   console parity (#244): consoleView(permissions) shows each role only the
//     sections and actions it holds, and the node console has no action.
// The route-level versions wait for S03 routing and are printed as pending.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { ROLES, MATRIX, PERMISSIONS, CONSOLE_SECTIONS, consoleView, authorize, RETIRE_PERMISSION } from "../worker/lib/permissions.js";
import { STEP_UP_POLICY, policyFor, checkStepUp, issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import { revokeAllRoles } from "../worker/lib/roles.js";
import { handleAdminRoleGrant, handleAdminRoleRevoke, handleAdminRolesMe } from "../worker/handlers/admin/roles.js";
import { planBackfill } from "../worker/lib/backfill.js";
import worker from "../worker/index.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  if (!cond || process.env.VERBOSE) console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const t0 = Date.now();
const ORIGIN = "https://defiscoring.com";

// Every routed admin endpoint: handler (as imported in worker/index.js),
// method, a path builder over fixture ids, a body, and the action.
const ROUTES = [
  { handler: "handleAdminHealth",           method: "GET",    path: () => "/api/admin/health",                                  action: "health.read" },
  { handler: "handleAdminUsersList",        method: "GET",    path: () => "/api/admin/users",                                   action: "users.read" },
  { handler: "handleAdminUserDetail",       method: "GET",    path: (f) => `/api/admin/users/${f.customer}`,                     action: "users.read" },
  { handler: "handleAdminUserPatch",        method: "PATCH",  path: (f) => `/api/admin/users/${f.customer}`,                     action: "users.suspend", body: { suspended: false, reason: "authz fixture" } },
  { handler: "handleAdminUserPatch",        method: "PATCH",  path: (f) => `/api/admin/users/${f.customer}`,                     action: "users.note",    body: { note: "authz fixture" } },
  { handler: "handleAdminUserPatch",        method: "PATCH",  path: (f) => `/api/admin/users/${f.customer}`,                     action: "users.admin_flag", body: { is_admin: false, reason: "authz fixture" } },
  { handler: "handleAdminSubsList",         method: "GET",    path: () => "/api/admin/subscriptions",                           action: "subscriptions.read" },
  { handler: "handleAdminSubCancel",        method: "POST",   path: (f) => `/api/admin/subscriptions/${f.customer}/cancel`,      action: "subscriptions.cancel", body: { reason: "authz fixture" } },
  { handler: "handleAdminSubRefund",        method: "POST",   path: (f) => `/api/admin/subscriptions/${f.customer}/refund`,      action: "subscriptions.refund", body: { chargeId: "ch_fixture", reason: "authz fixture" } },
  { handler: "handleAdminSubPatch",         method: "PATCH",  path: (f) => `/api/admin/subscriptions/${f.customer}`,             action: "subscriptions.tier_override", body: { tier: "pro", reason: "authz fixture" } },
  { handler: "handleAdminAlertDeliveries",  method: "GET",    path: () => "/api/admin/alerts/deliveries",                       action: "alerts.read" },
  { handler: "handleAdminAlertReplay",      method: "POST",   path: () => "/api/admin/alerts/deliveries/d_fx/replay",           action: "alerts.replay", body: {} },
  { handler: "handleAdminLeadsList",        method: "GET",    path: () => "/api/admin/leads",                                   action: "leads.read" },
  { handler: "handleAdminLeadPatch",        method: "PATCH",  path: (f) => `/api/admin/leads/${encodeURIComponent(f.lead())}`,   action: "leads.opt_out", body: { optOut: true } },
  { handler: "handleAdminLeadDelete",       method: "DELETE", path: (f) => `/api/admin/leads/${encodeURIComponent(f.lead())}`,   action: "leads.delete", body: { reason: "authz fixture" } },
  { handler: "handleAdminAuditList",        method: "GET",    path: () => "/api/admin/audit",                                   action: "audit.read" },
  { handler: "handleAdminRetentionRun",     method: "POST",   path: () => "/api/admin/retention/run",                           action: "retention.run", body: { reason: "authz fixture" } },
  { handler: "handleAdminBackfill",         method: "GET",    path: () => "/api/admin/backfill/bf_fx",                          action: "backfill.read" },
  { handler: "handleAdminBackfill",         method: "POST",   path: () => "/api/admin/backfill/bf_fx/start",                    action: "backfill.run", body: { reason: "authz fixture" } },
];
// Fields only an authorized caller may see.
const PROTECTED = /"(users|user|subscriptions|deliveries|leads|entries|checks|summary|before|after|wallets|notes|refund|stripe|delivery_id|marketing_opt_out|tier)"/;

// ---- coverage guard: router ↔ table ↔ matrix ---------------------------------
const indexSrc = fs.readFileSync("worker/index.js", "utf8");
const routed = new Set([...indexSrc.matchAll(/return (handleAdmin\w+)\(/g)].map((m) => m[1]));
const tabled = new Set(ROUTES.map((r) => r.handler));
const untabled = [...routed].filter((h) => !tabled.has(h));
const unrouted = [...tabled].filter((h) => !routed.has(h));

// ---- harness -----------------------------------------------------------------
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles",
  STRIPE_SECRET_KEY: "sk_test_fixture_stub_only", TELEGRAM_BOT_TOKEN: "000000:fixture",
};
const db = env.HEALTH_DB;
const ctx = { waitUntil() {} };
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  const { hostname, pathname } = new URL(url);
  if (hostname === "api.stripe.com" && pathname.includes("/subscriptions/")) return Response.json({ id: "sub_fixture", status: "active" });
  if (hostname === "api.stripe.com" && pathname.includes("/refunds")) return Response.json({ id: "re_fixture", amount: 100, status: "succeeded" });
  if (hostname === "api.telegram.org") return Response.json({ ok: true, result: {} });
  return new Response("unexpected host " + url, { status: 599 });
};
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
async function call(path, { cookie, method = "GET", body } = {}) {
  const r = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  return { status: r.status, text: await r.text() };
}
async function signIn(n) {
  const address = addrFor(n);
  const nonce = JSON.parse((await call("/api/auth/nonce?address=" + address)).text);
  const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
  const r = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ message: msg, signature: sign(msg, n) }),
  }), env, ctx);
  const id = (await db.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id;
  return { id, address, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
let fxn = 0;
const assign = (p, role, extra = {}) => db.prepare(
  `INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, expires_at, reason)
   VALUES (?, ?, ?, ?, 'fixture', ?, ?, 'fixture')`
).bind("fx" + (++fxn), p.id, role, extra.status || "active", Date.now(), extra.expires ?? null).run();

(async () => {
  check("coverage: every admin handler routed in worker/index.js has a matrix row", untabled.length === 0, untabled);
  check("coverage: every matrix row names a routed handler", unrouted.length === 0, unrouted);
  check("coverage: every row's action is a declared permission", ROUTES.every((r) => PERMISSIONS[r.action]), ROUTES.filter((r) => !PERMISSIONS[r.action]).map((r) => r.action));

  // Fixture data the allowed mutations act on.
  const customer = await signIn(0xc0);
  const now = Date.now();
  await db.prepare("UPDATE subscriptions SET stripe_customer_id='cus_fx', stripe_subscription_id='sub_fx' WHERE user_id = ?").bind(customer.id).run();
  await db.prepare("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, is_active, created_at, updated_at) VALUES ('r_fx', ?, ?, 'health_factor', '{}', 1, ?, ?)").bind(customer.id, customer.address, now, now).run();
  await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c_fx', ?, 'telegram', '1', 1, ?)").bind(customer.id, now).run();
  await db.prepare("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d_fx', 'r_fx', 'c_fx', ?, ?, 'failed', '{}')").bind(customer.id, now).run();
  // A planned backfill: the one principal allowed backfill.run starts it.
  await planBackfill(env, { id: "bf_fx", source_id: "fixture-prices", adapter: "fixture", partitions: ["a"], pages_hint: 1, pages_per_invocation: 1 });
  let leadN = 0;
  const f = {
    customer: customer.id,
    lead: () => { const e = `lead${++leadN}@example.test`; db.db.prepare("INSERT INTO chatbot_leads (email, consented_at, last_seen_at) VALUES (?, ?, ?)").run(e, now, now); return e; },
  };

  // Principals.
  const principals = [{ name: "signed out", cookie: null, roles: [], expect: "401" }];
  const noRole = await signIn(0xc1);
  principals.push({ name: "signed in, no role", cookie: noRole.cookie, roles: [] });
  let n = 0xd0;
  const byRole = {};
  for (const role of Object.keys(ROLES)) {
    const p = await signIn(n);
    byRole[role] = { ...p, n: n++ };
    await assign(p, role);
    principals.push({ name: role, cookie: p.cookie, roles: [role] });
  }
  const expired = await signIn(n++); await assign(expired, "support", { expires: Date.now() - 1 });
  principals.push({ name: "expired assignment (support)", cookie: expired.cookie, roles: [] });
  const revoked = await signIn(n++); await assign(revoked, "support", { status: "revoked" });
  principals.push({ name: "revoked assignment (support)", cookie: revoked.cookie, roles: [] });
  const lapsed = await signIn(n++); await assign(lapsed, "support");
  await db.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").bind(Date.now() - 1, lapsed.id).run();
  principals.push({ name: "expired session (support)", cookie: lapsed.cookie, roles: [], expect: "401" });
  // #127 (public part only): a suspended account holding a role is denied on every route, as is a
  // revoked assignment and an expired session above. Review details stay in private triage.
  const suspended = await signIn(n++); await assign(suspended, "support");
  await db.prepare("UPDATE users SET suspended_at = ? WHERE id = ?").bind(Date.now(), suspended.id).run();
  principals.push({ name: "suspended account (support)", cookie: suspended.cookie, roles: [], expect: "401" });
  const legacy = await signIn(n++); await db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(legacy.id).run();
  principals.push({ name: "legacy is_admin, no role", cookie: legacy.cookie, roles: [] });

  // The matrix.
  const counts = { cells: 0, allowed: 0, denied: 0, unauth: 0 };
  const coveredActions = new Set();
  for (const p of principals) {
    for (const r of ROUTES) {
      counts.cells++;
      coveredActions.add(r.action);
      const allowed = p.roles.some((role) => MATRIX[role].includes(r.action));
      const want = p.expect === "401" ? 401 : allowed ? 200 : 403;
      const auditBefore = (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log").first()).c;
      const res = await call(r.path(f), { cookie: p.cookie, method: r.method, body: r.body });
      const label = `${p.name} × ${r.method} ${r.path({ customer: "{id}", lead: () => "{email}" })} [${r.action}] → ${want}`;
      check(label, res.status === want, [res.status, res.text.slice(0, 160)]);
      if (want === 200) {
        counts.allowed++;
        if (PERMISSIONS[r.action].mutates) {
          const auditAfter = (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log").first()).c;
          check(label + ": wrote an audit row", auditAfter > auditBefore, [auditBefore, auditAfter]);
        }
      } else {
        want === 401 ? counts.unauth++ : counts.denied++;
        check(label + ": denial carries no protected field", !PROTECTED.test(res.text), res.text.slice(0, 160));
        // The only row a denial may cause is the system marking an expired
        // assignment as expired (#239), never one for the refused action.
        const extra = (await db.prepare("SELECT action FROM admin_audit_log ORDER BY created_at DESC, chain_seq DESC LIMIT ?").bind(
          (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log").first()).c - auditBefore).all()).results;
        check(label + ": denial wrote no audit row for the refused action", extra.every((x) => x.action === "role.expire"), extra);
      }
    }
  }
  const routedActions = new Set(ROUTES.map((r) => r.action));
  const existing = Object.entries(PERMISSIONS).filter(([a, p]) => p.status === "existing" && !a.startsWith("roles.") && a !== "registry.read").map(([a]) => a);
  check("coverage: every existing routed action is exercised", existing.every((a) => coveredActions.has(a)), existing.filter((a) => !coveredActions.has(a)));
  check(`coverage: ${principals.length} principals × ${ROUTES.length} routes = ${principals.length * ROUTES.length} cells`, counts.cells === principals.length * ROUTES.length, counts);

  // ---- library-level cells for the four classes the route matrix cannot reach yet ----------------
  const lib = { stepUp: 0, identity: 0, lastOwner: 0, console: 0 };
  const direct = async (fn, path, { cookie, method = "GET", body, headers = {} } = {}, ...args) => {
    const r = await fn(new Request(ORIGIN + path, {
      method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }), env, ...args);
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const auditRows = async () => (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log").first()).c;

  // Step-up (#242): every (role, action) the matrix allows and the policy marks required.
  const enforcedEnv = { ...env, STEP_UP_ENFORCE: "all" };
  const waitingPolicy = [];
  for (const [role, p] of Object.entries(byRole)) {
    const who = { id: p.id, primary_wallet: p.address };
    for (const action of MATRIX[role]) {
      if (!STEP_UP_POLICY[action]) {
        // No policy row yet: the step-up library refuses to answer (fails closed) rather than skip.
        let code = null; try { policyFor(action); } catch (e) { code = e.code; }
        check(`step-up · ${role} × ${action}: no policy row yet, so the library fails closed (unknown_action)`, code === "unknown_action", code);
        waitingPolicy.push(action);
        lib.stepUp++;
        continue;
      }
      if (!STEP_UP_POLICY[action].required) continue;
      const allowedByRole = authorize({ id: p.id, assignments: [{ role_id: role, status: "active", expires_at: null }] }, action, {}, { mode: "roles" }).allow;
      const su = await checkStepUp(enforcedEnv, { principal: who, action, resource: {}, payload: {} });
      check(`step-up · ${role} × ${action}: permitted by role, refused 403 step_up_required without a completed step-up`,
        allowedByRole && su.required && !su.ok && su.status === 403 && su.body.error === "step_up_required", { allowedByRole, su: su.body });
      lib.stepUp++;
    }
  }
  {
    // End to end through the role-grant handler: refused without a grant, through with one for this exact change.
    const o = byRole.owner, target = await signIn(n++);
    env.STEP_UP_ENFORCE = "all";
    const before = await auditRows();
    const body = { principal_id: target.id, role_id: "analyst", reason: "authz fixture: step-up cell" };
    const refused = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: o.cookie, method: "POST", body });
    check("step-up · owner × roles.grant (handler): 403 step_up_required, no assignment, no audit row",
      refused.status === 403 && refused.json.error === "step_up_required" && (await auditRows()) === before
        && !(await db.prepare("SELECT 1 FROM role_assignments WHERE principal_id = ? AND status = 'active'").bind(target.id).first()), refused.json);
    const ch = await issueChallenge(enforcedEnv, { principal: { id: o.id, primary_wallet: o.address }, action: "roles.grant",
      resource: { principal_id: target.id }, payload: { role_id: "analyst", scope: null, expires_at: null }, summary: "authz fixture" });
    const g = await verifyChallenge(enforcedEnv, { principal: { id: o.id }, challengeId: ch.challengeId, signature: sign(ch.statement, o.n) });
    const ok = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: o.cookie, method: "POST", body: { ...body, step_up_grant: g.grantId } });
    const row = await db.prepare("SELECT step_up_json FROM admin_audit_log WHERE action = 'role.grant' ORDER BY chain_seq DESC LIMIT 1").first();
    check("step-up · owner × roles.grant (handler): with a grant for this change → 201 and the audit row records the step-up",
      ok.status === 201 && row && row.step_up_json && JSON.parse(row.step_up_json).method_class === "wallet_signature", [ok.status, ok.json]);
    const replay = await direct(handleAdminRoleRevoke, `/api/admin/roles/assignments/${ok.json && ok.json.assignment && ok.json.assignment.id}/revoke`,
      { cookie: o.cookie, method: "POST", body: { reason: "authz fixture", step_up_grant: g.grantId } }, ok.json && ok.json.assignment && ok.json.assignment.id);
    check("step-up · the same grant does not serve another action (revoke) → 403", replay.status === 403, replay.json);
    lib.stepUp += 3;
    delete env.STEP_UP_ENFORCE;
  }

  // Identity (#238), the part that needs no owner decision: email is never an authorization source.
  {
    const asMe = async (p) => (await direct(handleAdminRolesMe, "/api/admin/roles/me", { cookie: p.cookie })).json.permissions.join();
    const meBefore = Object.fromEntries(await Promise.all(Object.entries(byRole).map(async ([r, p]) => [r, await asMe(p)])));
    await db.prepare("UPDATE users SET email = 'shared-fake@example.test' WHERE id IN (?, ?, ?)").bind(byRole.owner.id, customer.id, noRole.id).run();
    const meAfter = Object.fromEntries(await Promise.all(Object.entries(byRole).map(async ([r, p]) => [r, await asMe(p)])));
    for (const r of Object.keys(byRole)) {
      check(`identity · ${r}: setting the email field changes no effective permission`, meBefore[r] === meAfter[r], [meBefore[r], meAfter[r]]);
      lib.identity++;
    }
    const twin = await call("/api/admin/users", { cookie: noRole.cookie });
    check("identity · a principal sharing the owner's email is decided on its own (403 not permitted)", twin.status === 403, twin.status);
    const ownerReads = await call("/api/admin/audit", { cookie: byRole.owner.cookie });
    check("identity · the owner sharing that email is unaffected (audit.read → 200)", ownerReads.status === 200, ownerReads.status);
    lib.identity += 2;
    await db.prepare("UPDATE users SET email = NULL WHERE id IN (?, ?, ?)").bind(byRole.owner.id, customer.id, noRole.id).run();
  }

  // Last owner (#243): a revocation that would leave no durable owner is refused with 409.
  {
    const o1 = byRole.owner;
    const o2 = await signIn(n++);
    await assign(o2, "owner", { expires: Date.now() + 3_600_000 });     // an owner with an expiry is not durable
    const o1a = (await db.prepare("SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = 'owner'").bind(o1.id).first()).id;
    const before = await auditRows();
    const r = await direct(handleAdminRoleRevoke, `/api/admin/roles/assignments/${o1a}/revoke`, { cookie: o2.cookie, method: "POST", body: { reason: "authz fixture: last owner" } }, o1a);
    const still = await db.prepare("SELECT status FROM role_assignments WHERE id = ?").bind(o1a).first();
    const refusal = await db.prepare("SELECT outcome, after_json FROM admin_audit_log ORDER BY chain_seq DESC LIMIT 1").first();
    check("last owner · revoking the only durable owner → 409 last_owner, assignment still active",
      r.status === 409 && r.json.error === "last_owner" && still.status === "active", [r.status, r.json, still]);
    check("last owner · the refusal is recorded (one failed row, no succeeded row)",
      (await auditRows()) === before + 1 && refusal.outcome === "failed" && /last_owner/.test(refusal.after_json), refusal);
    let code = null;
    try {
      await revokeAllRoles(env, { actor: { id: o2.id, primary_wallet: o2.address, role: "owner" },
        actorPrincipal: { id: o2.id, assignments: [{ role_id: "owner", status: "active", expires_at: Date.now() + 3_600_000 }] },
        principalId: o1.id, reason: "authz fixture: last owner", mode: "roles" });
    } catch (e) { code = e.code; }
    check("last owner · revoking every role of the only durable owner → last_owner", code === "last_owner", code);
    const o3 = await signIn(n++); await assign(o3, "owner");
    const ok = await direct(handleAdminRoleRevoke, `/api/admin/roles/assignments/${o1a}/revoke`, { cookie: o2.cookie, method: "POST", body: { reason: "authz fixture: second durable owner" } }, o1a);
    check("last owner · with a second durable owner the same revocation → 200", ok.status === 200, [ok.status, ok.json]);
    lib.lastOwner += 4;
  }

  // Console parity (#244): only permitted sections, only held actions, the node console read-only.
  {
    const tabs = [...fs.readFileSync("admin/index.html", "utf8").matchAll(/data-tab="([a-z_]+)"/g)].map((m) => m[1]).sort();
    check("console · every tab in admin/index.html has a CONSOLE_SECTIONS row (nodes is admin/nodes.html)",
      tabs.join() === Object.keys(CONSOLE_SECTIONS).filter((s) => s !== "nodes").sort().join() && fs.existsSync("admin/nodes.html"), tabs);
    check("console · every section names declared permissions", Object.values(CONSOLE_SECTIONS).every((s) => PERMISSIONS[s.read] && s.actions.every((a) => PERMISSIONS[a])), null);
    lib.console += 2;
    for (const role of Object.keys(ROLES)) {
      const perms = MATRIX[role];
      const view = consoleView(perms);
      const wantSections = Object.entries(CONSOLE_SECTIONS).filter(([, s]) => perms.includes(s.read)).map(([k]) => k);
      check(`console · ${role}: sees exactly the sections it may read, and only actions it holds`,
        view.map((v) => v.section).join() === wantSections.join() && view.every((v) => v.actions.every((a) => perms.includes(a))), view);
      check(`console · ${role}: the node console offers no action`, view.every((v) => v.section !== "nodes" || v.actions.length === 0), view);
      lib.console += 2;
    }
    check("console · the auditor sees no action in any section", consoleView(MATRIX.auditor).every((v) => v.actions.length === 0), consoleView(MATRIX.auditor));
    check("console · a principal with no role sees no section", consoleView([]).length === 0, null);
    lib.console += 2;
  }

  // Route-level cells that wait for S03 to route the handlers (worker/index.js), counted so they are not forgotten.
  const PENDING = [
    ["route-level 403 step_up_required for every #242 action (routes /api/admin/step-up/*, /api/admin/roles*, nodes, credentials)", "#242, S03 routing"],
    ["403 identity_link_required for a privileged action without an active link", "#238 owner decision + identity-link module"],
    ["route-level 409 last_owner on POST /api/admin/roles/assignments/{id}/revoke", "#243, S03 routing"],
    ["console renders from consoleView(GET /api/admin/roles/me) in a browser", "#244 console adoption"],
  ];
  if (waitingPolicy.length) PENDING.push([`step-up policy row for ${[...new Set(waitingPolicy)].join(", ")}`, "#242 STEP_UP_POLICY"]);
  const failed = results.filter((x) => !x.ok);
  console.log(`\nmatrix: ${counts.cells} cells (${counts.allowed} allowed, ${counts.denied} denied 403, ${counts.unauth} unauthenticated 401) across ${routedActions.size} actions and ${ROUTES.length} routes`);
  console.log(`library-level cells: ${lib.stepUp} step-up, ${lib.identity} identity, ${lib.lastOwner} last owner, ${lib.console} console`);
  console.log(`pending route-level (${PENDING.length}): ` + PENDING.map(([d, i]) => `${d} [${i}]`).join("; "));
  console.log(`runtime: ${Date.now() - t0} ms`);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
