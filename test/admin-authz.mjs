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
//     change lets the role-grant handler through; and, per docs/step-up.md
//     "Requested", for each stepped-up action a handler serves (users.admin_flag
//     through the router; roles, credentials and nodes through their handlers):
//     no grant → 403 step_up_required, exact grant → allowed, freshness window
//     unset → 403 step_up_unavailable, denied principal → 403 forbidden;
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
import { eip191Digest, signSessionToken } from "../worker/lib/auth.js";
import { ROLES, MATRIX, PERMISSIONS, CONSOLE_SECTIONS, consoleView, authorize, RETIRE_PERMISSION } from "../worker/lib/permissions.js";
import { STEP_UP_POLICY, policyFor, checkStepUp, issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import { revokeAllRoles, changeRole, loadAssignments } from "../worker/lib/roles.js";
import { handleAdminRoleGrant, handleAdminRoleRevoke, handleAdminRolesMe } from "../worker/handlers/admin/roles.js";
import { handleAdminCredentialAdd } from "../worker/handlers/admin/credentials.js";
import { GOVERNANCE_ROUTES } from "../worker/handlers/admin/governance.js";
import { handleAdminNodeRegister, handleAdminNodeTransition } from "../worker/handlers/admin/nodes.js";
import { planBackfill } from "../worker/lib/backfill.js";
import { sha256Hex } from "../worker/lib/audit.js";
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
const CHALLENGE = "ach_" + "0".repeat(26);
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
  { handler: "handleAdminAlertReconcile",   method: "POST",   path: () => "/api/admin/alerts/deliveries/d_fx_open/reconcile",   action: "alerts.replay", body: { outcome: "not_delivered", reason: "authz fixture" } },
  // The queue, one item and the decision (#806): every role in test/answer-review.mjs.
  { handler: "handleAdminAnswerReviews",    method: "POST",   path: (f) => `/api/admin/answer-reviews/${f.challenge || CHALLENGE}/take`,        action: "disposition.record", body: { version: 1 } },
  { handler: "handleAdminLeadsList",        method: "GET",    path: () => "/api/admin/leads",                                   action: "leads.read" },
  { handler: "handleAdminLeadPatch",        method: "PATCH",  path: (f) => `/api/admin/leads/${encodeURIComponent(f.lead())}`,   action: "leads.opt_out", body: { optOut: true } },
  { handler: "handleAdminLeadDelete",       method: "DELETE", path: (f) => `/api/admin/leads/${encodeURIComponent(f.lead())}`,   action: "leads.delete", body: { reason: "authz fixture" } },
  { handler: "handleAdminAuditList",        method: "GET",    path: () => "/api/admin/audit",                                   action: "audit.read" },
  { handler: "handleAdminRetentionRun",     method: "POST",   path: () => "/api/admin/retention/run",                           action: "retention.run", body: { reason: "authz fixture" } },
  { handler: "handleAdminBackfill",         method: "GET",    path: () => "/api/admin/backfill/bf_fx",                          action: "backfill.read" },
  { handler: "handleAdminBackfill",         method: "POST",   path: () => "/api/admin/backfill/bf_fx/start",                    action: "backfill.run", body: { reason: "authz fixture" } },
];
// Step-up (#242) changes nothing by itself, so it has its own cells below: a challenge needs the
// permission for the change it names, verify and cancel need the caller's own challenge.
const STEP_UP = ["handleAdminStepUpChallenge", "handleAdminStepUpVerify", "handleAdminStepUpCancel"];
// Fields only an authorized caller may see.
const PROTECTED = /"(users|user|subscriptions|deliveries|leads|entries|checks|summary|before|after|wallets|notes|refund|stripe|delivery_id|marketing_opt_out|tier)"/;

// ---- coverage guard: router ↔ table ↔ matrix ---------------------------------
const indexSrc = fs.readFileSync("worker/index.js", "utf8");
const routed = new Set([...indexSrc.matchAll(/(?:return|const res = await) (handleAdmin\w+)\(/g)].map((m) => m[1]));
const tabled = new Set(ROUTES.map((r) => r.handler));
// Staff roles and the owner's lifecycle go through one dispatcher with its own table, off by default; its cells are below.
const DISPATCHERS = ["handleAdminGovernance"];
const untabled = [...routed].filter((h) => !tabled.has(h) && !STEP_UP.includes(h) && !DISPATCHERS.includes(h));
const unrouted = [...tabled].filter((h) => !routed.has(h));

// ---- harness -----------------------------------------------------------------
const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", ANSWER_REVIEW_ENABLED: "true",
  // The step-up freshness window is an owner decision (#242) with no default; a fixture value
  // here. One cell per stepped-up action below runs with it unset (step_up_unavailable).
  STEP_UP_FRESHNESS_MS: "300000",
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
// Four bytes of n: one repeated byte ran out at 255 sign-ins.
const keyFor = (n) => { const k = new Uint8Array(32).fill(1); new DataView(k.buffer).setUint32(28, n); return k; };
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
async function call(path, { cookie, method = "GET", body, e = env } = {}) {
  const r = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), e, ctx);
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
  await db.prepare("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d_fx_open', 'r_fx', 'c_fx', ?, 1000, 'sending', '{}')").bind(customer.id).run();
  // A planned backfill: the one principal allowed backfill.run starts it.
  await planBackfill(env, { id: "bf_fx", source_id: "fixture-prices", adapter: "fixture", partitions: ["a"], pages_hint: 1, pages_per_invocation: 1 });
  // A challenged answer the one principal allowed disposition.record takes for review.
  await db.prepare("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES ('prt_fx', ?, 'fixture', 'USD', ?, ?)").bind(customer.id, now, now).run();
  await db.prepare("INSERT INTO answer_challenges (id, user_id, portfolio_id, scenario_run_id, lookthrough_run_id, wording_version, consent_version, content_json, content_hash, created_at) VALUES (?, ?, 'prt_fx', 'scn_fx', 'lkr_fx', 'w', 'c', '{}', ?, ?)").bind(CHALLENGE, customer.id, "sha256:" + sha256Hex("{}"), now).run();
  await db.prepare("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 1, 'received', 'asker', ?, ?)").bind(CHALLENGE, customer.id, now).run();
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

  // Step-up (#242): who may ask, and only the account that asked may confirm or cancel.
  for (const p of principals) {
    const holds = p.roles.some((r) => MATRIX[r].includes("users.admin_flag"));
    const r = await call("/api/admin/step-up/challenge", { cookie: p.cookie, method: "POST", body: { action: "users.admin_flag", resource: { user_id: customer.id }, payload: { is_admin: true } } });
    check(`${p.name} × step-up challenge for users.admin_flag → ${p.expect || (holds ? 201 : 403)}`, r.status === Number(p.expect || (holds ? 201 : 403)) && (holds || !/statement|challenge_id/.test(r.text)), r);
  }
  {
    const asked = async (p) => JSON.parse((await call("/api/admin/step-up/challenge", { cookie: p.cookie, method: "POST", body: { action: "users.admin_flag", resource: { user_id: customer.id }, payload: { is_admin: true }, summary: "Read a report" } })).text);
    const mine = await asked(byRole.owner), signature = sign(mine.statement || "", byRole.owner.n);
    check("the signed text names the change itself, not what the page called it", mine.statement?.includes("Change: Give admin access to account " + customer.id) && !mine.statement.includes("Read a report"), mine);
    const state = async () => (await db.prepare("SELECT status FROM step_up_grants WHERE id = ?").bind(mine.challenge_id).first())?.status;
    for (const [name, cookie] of [["signed out", null], ["no role", noRole.cookie], ["another role", byRole.support.cookie], ["suspended", suspended.cookie]]) {
      const v = await call("/api/admin/step-up/verify", { cookie, method: "POST", body: { challenge_id: mine.challenge_id, signature } });
      const c = await call("/api/admin/step-up/cancel", { cookie, method: "POST", body: { challenge_id: mine.challenge_id } });
      check(`step-up verify and cancel, ${name}: another account's challenge is not touched`, v.status === (cookie && name !== "suspended" ? 403 : 401) && !/"cancelled":true/.test(c.text) && await state() === "challenged", [v, c]);
    }
  }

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
  // Access that ends between the permission check and the change: the first statement after the
  // caller's roles were read finds the access gone. Nothing may change, nor reach another service.
  {
    const raced = async (r, path, cookie, end) => {
      let state = "waiting";
      const seen = new Proxy(db, { get(t, k) {
        const v = t[k]; if (k !== "prepare") return typeof v === "function" ? v.bind(t) : v;
        return (q) => {
          if (state === "read") { state = "ended"; end(); }
          if (/FROM role_assignments WHERE principal_id = \? AND status = 'active' ORDER BY/.test(q)) state = "read";
          return t.prepare(q);
        };
      } });
      const res = await call(path, { cookie, method: r.method, body: r.body, e: { ...env, HEALTH_DB: seen } });
      return { status: res.status, text: res.text, ended: state === "ended" };
    };
    const stub = globalThis.fetch; let sent = 0;
    globalThis.fetch = (...a) => { sent++; return stub(...a); };
    const rows = async () => (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log WHERE action <> 'role.expire'").first()).c;
    const dump = async () => JSON.stringify(await Promise.all(["users WHERE id = '" + f.customer + "'", "subscriptions", "alert_deliveries", "chatbot_leads", "admin_notes", "job_checkpoints", "answer_challenge_events"].map((t) => db.prepare("SELECT * FROM " + t).all().then((x) => x.results))));
    for (const [how, sql] of [["the role is revoked", "UPDATE role_assignments SET status = 'revoked' WHERE principal_id = ?"], ["the account is suspended", "UPDATE users SET suspended_at = 1 WHERE id = ?"]]) {
      for (const r of ROUTES.filter((x) => x.method !== "GET")) {
        db.db.exec("UPDATE alert_deliveries SET status = 'sending', reason = NULL WHERE id = 'd_fx_open'; UPDATE job_checkpoints SET cursor = json_set(cursor, '$.status', 'planned') WHERE partition_key = 'plan:bf_fx'");
        const p = await signIn(n++);
        // A challenge of its own: one that is already taken stops at its version, before the access check.
        const challenge = "ach_" + String(n).padStart(26, "0");
        await db.prepare("INSERT INTO answer_challenges (id, user_id, portfolio_id, scenario_run_id, lookthrough_run_id, wording_version, consent_version, content_json, content_hash, created_at) VALUES (?, ?, 'prt_fx', ?, 'lkr_fx', 'w', 'c', '{}', ?, ?)").bind(challenge, f.customer, "scn_" + n, "sha256:" + sha256Hex("{}"), now).run();
        await db.prepare("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 1, 'received', 'asker', ?, ?)").bind(challenge, f.customer, now).run();
        const path = r.path({ ...f, challenge }), role = Object.keys(MATRIX).find((k) => MATRIX[k].includes(r.action));
        await db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?, ?, ?, 'active', 'fixture', 1, 'fixture')").bind("ra_raced_" + p.id, p.id, role).run();
        const before = [await rows(), await dump()]; sent = 0;
        const got = await raced(r, path, p.cookie, () => db.db.prepare(sql).run(p.id));
        const after = [await rows(), await dump()];
        check(`${how} just after the permission check × ${r.method} ${r.path({ customer: "{id}", lead: () => "{email}" })} [${r.action}]: refused, nothing changed, nothing sent`,
          got.ended && got.status === 403 && sent === 0 && after[0] === before[0] && after[1] === before[1], [got, sent, before[0], after[0], after[1] === before[1]]);
        await db.prepare("UPDATE role_assignments SET status = 'revoked' WHERE principal_id = ?").bind(p.id).run().catch(() => {});
      }
    }
    globalThis.fetch = stub;
  }

  const routedActions = new Set(ROUTES.map((r) => r.action));
  const existing = Object.entries(PERMISSIONS).filter(([a, p]) => p.status === "existing" && !a.startsWith("roles.") && a !== "registry.read").map(([a]) => a);
  check("coverage: every existing routed action is exercised", existing.every((a) => coveredActions.has(a)), existing.filter((a) => !coveredActions.has(a)));
  check(`coverage: ${principals.length} principals × ${ROUTES.length} routes = ${principals.length * ROUTES.length} cells`, counts.cells === principals.length * ROUTES.length, counts);

  // ---- library-level cells for the four classes the route matrix cannot reach yet ----------------
  const lib = { stepUp: 0, identity: 0, lastOwner: 0, console: 0 };
  const direct = async (fn, path, { cookie, method = "GET", body, headers = {}, e = env } = {}, ...args) => {
    const r = await fn(new Request(ORIGIN + path, {
      method, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }), e, ...args);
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

  // Step-up cells requested by docs/step-up.md ("Requested", #240): for each stepped-up action a
  // handler serves, four cells. Run with STEP_UP_ENFORCE=all and the fixture freshness window, and
  // once with the window unset. Order per action: the refusals first, then the allowed change.
  const stepUpCovered = new Set();
  {
    const enforced = { ...env, STEP_UP_ENFORCE: "all" };
    const unset = { ...enforced }; delete unset.STEP_UP_FRESHNESS_MS;
    const grantOf = async (p, action, resource, payload) => {
      const ch = await issueChallenge(enforced, { principal: { id: p.id, primary_wallet: p.address }, action, resource, payload, summary: "authz fixture" });
      return (await verifyChallenge(enforced, { principal: { id: p.id }, challengeId: ch.challengeId, signature: sign(ch.statement, p.n) })).grantId;
    };
    const o = byRole.owner;
    // Node fixtures: one chain, provider and a shadow endpoint for quarantine; a registered one for retire.
    const NET = "eip155:999999240", GEN = "0x" + "24".repeat(32);
    await db.prepare("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-authz','evm',?,?,'FXZ',0,0)").bind(NET, GEN).run();
    for (const pid of ["p-authz-q", "p-authz-r", "p-authz-n"]) await db.prepare("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)").bind(pid, pid).run();
    for (const [eid, pid, st] of [["EAZQ", "p-authz-q", "shadow"], ["EAZR", "p-authz-r", "registered"]]) {
      await db.prepare(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
                        VALUES (?, ?, 'fx-authz', 9, ?, 0, ?, ?, 'pass', 0, 0)`).bind(eid, pid, st, NET, GEN).run();
    }
    const epState = async (id) => (await db.prepare("SELECT enrollment_state FROM provider_endpoints WHERE id = ?").bind(id).first())?.enrollment_state ?? null;
    const grantee = await signIn(n++), revokee = await signIn(n++), flagged = await signIn(n++);
    await assign(revokee, "analyst");
    const revokeeA = (await db.prepare("SELECT id FROM role_assignments WHERE principal_id = ? AND role_id = 'analyst'").bind(revokee.id).first()).id;
    const credRow = (ref) => db.prepare("SELECT state FROM chain_credentials WHERE ref = ?").bind(ref).first();

    const CASES = [
      { action: "users.admin_flag", via: "router", denied: byRole.support,
        send: (p, e, grant) => call(`/api/admin/users/${flagged.id}`, { cookie: p.cookie, method: "PATCH", e, body: { is_admin: true, reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } })
          .then((r) => ({ status: r.status, json: JSON.parse(r.text) })),
        grant: () => grantOf(o, "users.admin_flag", { user_id: flagged.id }, { is_admin: true }), ok: 200,
        unchanged: async () => (await db.prepare("SELECT is_admin FROM users WHERE id = ?").bind(flagged.id).first()).is_admin !== 1 },
      { action: "roles.grant", via: "handler", denied: byRole.auditor,
        send: (p, e, grant) => direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: p.cookie, method: "POST", e,
          body: { principal_id: grantee.id, role_id: "analyst", reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }),
        grant: () => grantOf(o, "roles.grant", { principal_id: grantee.id }, { role_id: "analyst", scope: null, expires_at: null }), ok: 201,
        unchanged: async () => !(await db.prepare("SELECT 1 FROM role_assignments WHERE principal_id = ? AND status = 'active'").bind(grantee.id).first()) },
      { action: "roles.revoke", via: "handler", denied: byRole.auditor,
        send: (p, e, grant) => direct(handleAdminRoleRevoke, `/api/admin/roles/assignments/${revokeeA}/revoke`, { cookie: p.cookie, method: "POST", e,
          body: { reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }, revokeeA),
        grant: () => grantOf(o, "roles.revoke", { assignment_id: revokeeA }, {}), ok: 200,
        unchanged: async () => (await db.prepare("SELECT status FROM role_assignments WHERE id = ?").bind(revokeeA).first()).status === "active" },
      { action: "credentials.rotate", via: "handler", denied: byRole.infra_operator,
        send: (p, e, grant) => direct(handleAdminCredentialAdd, "/api/admin/credentials", { cookie: p.cookie, method: "POST", e,
          body: { endpoint_id: "EAZQ", ref: "cred:authz.v1", secret_name: "FIXTURE_AUTHZ", env_class: "fixture", reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }),
        grant: () => grantOf(o, "credentials.rotate", { credential_ref: "cred:authz.v1", endpoint_id: "EAZQ" }, { kind: "add", ref: "cred:authz.v1", secret_name: "FIXTURE_AUTHZ", env_class: "fixture", expires_at: null }), ok: 201,
        unchanged: async () => !(await credRow("cred:authz.v1")) },
      { action: "registry.endpoint.update", via: "handler", denied: byRole.analyst,
        send: (p, e, grant) => direct(handleAdminNodeRegister, "/api/admin/nodes", { cookie: p.cookie, method: "POST", e,
          body: { id: "EAZN", provider_id: "p-authz-n", chain_id: "fx-authz", capabilities: [{ capability: "latest_block" }], locator_ref: "bind:fixture_eazn", reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }),
        grant: () => grantOf(o, "registry.endpoint.update", { endpoint_id: "EAZN" }, { register: true, provider_id: "p-authz-n", chain_id: "fx-authz" }), ok: 201,
        unchanged: async () => (await epState("EAZN")) === null },
      { action: "endpoint.quarantine", via: "handler", denied: byRole.infra_operator,
        send: (p, e, grant) => direct(handleAdminNodeTransition, "/api/admin/nodes/EAZQ/quarantine", { cookie: p.cookie, method: "POST", e,
          body: { reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }, "EAZQ", "quarantine"),
        grant: () => grantOf(o, "endpoint.quarantine", { endpoint_id: "EAZQ" }, { kind: "quarantine" }), ok: 200,
        unchanged: async () => (await epState("EAZQ")) === "shadow" },
      { action: RETIRE_PERMISSION, via: "handler", denied: byRole.infra_operator,
        send: (p, e, grant) => direct(handleAdminNodeTransition, "/api/admin/nodes/EAZR/retire", { cookie: p.cookie, method: "POST", e,
          body: { reason: "authz fixture: step-up", ...(grant ? { step_up_grant: grant } : {}) } }, "EAZR", "retire"),
        grant: () => grantOf(o, RETIRE_PERMISSION, { endpoint_id: "EAZR" }, { kind: "retire" }), ok: 200,
        unchanged: async () => (await epState("EAZR")) === "registered" },
    ];
    for (const c of CASES) {
      const tag = `step-up · ${c.via} · ${c.action}`;
      check(`${tag}: the policy requires step-up and the owner holds it, the denied principal does not`,
        STEP_UP_POLICY[c.action].required && MATRIX.owner.includes(c.action) && !Object.entries(byRole).some(([r, p]) => p === c.denied && MATRIX[r].includes(c.action)), c.action);
      const before = await auditRows();
      const none = await c.send(o, enforced, null);
      check(`${tag}: allowed principal without a grant → 403 step_up_required, nothing written`,
        none.status === 403 && none.json.error === "step_up_required" && (await c.unchanged()) && (await auditRows()) === before, [none.status, none.json]);
      const off = await c.send(o, unset, await c.grant());
      check(`${tag}: freshness window unset → 403 step_up_unavailable (freshness_unset), even with a grant; nothing written`,
        off.status === 403 && off.json.error === "step_up_unavailable" && off.json.reason === "freshness_unset" && (await c.unchanged()), [off.status, off.json]);
      const deny = await c.send(c.denied, enforced, null);
      check(`${tag}: a principal without the permission → 403 forbidden (step-up reveals nothing more)`,
        deny.status === 403 && deny.json.error === "forbidden" && !("payload_digest" in deny.json) && (await c.unchanged()), [deny.status, deny.json]);
      const ok = await c.send(o, enforced, await c.grant());
      check(`${tag}: with a grant for this exact change → ${c.ok}`, ok.status === c.ok && !(await c.unchanged()), [ok.status, ok.json]);
      stepUpCovered.add(c.action);
      lib.stepUp += 5;
    }
  }

  {
    // Staff permissions work only from the primary wallet's session, whatever other way in the account has.
    const o = byRole.owner, second = addrFor(n++), at = Date.now();
    const as = async (label, wallet) => {
      const id = "ses_" + label;
      await db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, o.id, wallet, at, at + 36e5, at).run();
      return "ds_session=" + signSessionToken(id, env.SESSION_HMAC_KEY);
    };
    await db.prepare("INSERT INTO wallet_connections (user_id, wallet_address, is_primary, connected_at, last_seen_at, signature, message_hash) VALUES (?, ?, 0, ?, 1, 'fixture', 'fixture')").bind(o.id, second, at).run();
    for (const [label, wallet] of [["email", null], ["second", second]]) {
      const cookie = await as(label, wallet);
      const list = await call("/api/admin/audit", { cookie }), grant = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie, method: "POST", body: { principal_id: customer.id, role_id: "analyst", reason: "fixture" } });
      const me = await direct(handleAdminRolesMe, "/api/admin/roles/me", { cookie });
      check(`an owner's session from ${label === "email" ? "email or Google" : "another linked wallet"} holds no staff permission`, list.status === 403 && /primary_wallet_session_required/.test(list.text) && grant.status === 403 && !me.json.permissions.length, [list, grant.json, me.json]);
    }
    check("…and the primary wallet's session still does", (await call("/api/admin/audit", { cookie: o.cookie })).status === 200);
    await db.prepare("DELETE FROM sessions WHERE id IN ('ses_email', 'ses_second')").run();
    await db.prepare("DELETE FROM wallet_connections WHERE wallet_address = ?").bind(second).run();

    // A change decided on a row that moved meanwhile is not stored, and not recorded as made.
    const t = await signIn(n++); await assign(t, "analyst");
    const a = await db.prepare("SELECT * FROM role_assignments WHERE principal_id = ?").bind(t.id).first();
    const rows = async () => (await db.prepare("SELECT COUNT(*) c FROM admin_audit_log WHERE target_id = ? AND outcome = 'succeeded'").bind(a.id).first()).c;
    let raced = false;
    const racing = { ...env, HEALTH_DB: { prepare: (s) => db.prepare(s), batch: async (x) => { if (!raced) { raced = true; await db.prepare("UPDATE role_assignments SET expires_at = ? WHERE id = ?").bind(at + 5e6, a.id).run(); } return db.batch(x); } } };
    const actorPrincipal = { id: o.id, assignments: await loadAssignments(db, o.id) }, actor = { id: o.id, primary_wallet: o.address, role: "owner" };
    let code = null;
    try { await changeRole(racing, { actor, actorPrincipal, assignmentId: a.id, expiresAt: at + 9e6, reason: "fixture", mode: "roles" }); } catch (e) { code = e.code; }
    check("a role changed by someone else meanwhile → version_conflict, no audit row, their change kept", code === "version_conflict" && (await rows()) === 0 && (await db.prepare("SELECT expires_at FROM role_assignments WHERE id = ?").bind(a.id).first()).expires_at === at + 5e6, code);
    for (const [label, body] of [["a text expiry", { role_id: "auditor", expires_at: "0xffffffffffff" }], ["an inherited object name as role", { role_id: "constructor" }]]) {
      const r = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: o.cookie, method: "POST", body: { principal_id: t.id, reason: "fixture", ...body } });
      check(`role grant: ${label} → 400`, r.status === 400, [r.status, r.json]);
    }
    const mail = "u_mail_only"; await db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").bind(mail, at, at).run();
    const noWallet = await direct(handleAdminRoleGrant, "/api/admin/roles/assignments", { cookie: o.cookie, method: "POST", body: { principal_id: mail, role_id: "analyst", reason: "fixture" } });
    check("role grant: an account without a primary wallet is refused, because it could not use the role", noWallet.status === 409 && noWallet.json.error === "primary_wallet_required", noWallet.json);
    await db.prepare("DELETE FROM users WHERE id = ?").bind(mail).run();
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

  // Route level (#239, #240, #243): the same handlers through worker/index.js. Every principal is sent to every
  // governance route, then one owner's whole life is played through the router on a fresh database.
  const gov = { cells: 0 };
  {
    const gEnv = { ...env, ADMIN_ROLES_API_ENABLED: "true", ADMIN_BOOTSTRAP_ADDRESS: addrFor(0xee), DEFI_CACHE: null };   // no cache, so no rate limit here
    const bodyFor = { "roles.grant": { role_id: "analyst" }, "nominee": {}, "beneficiary": { kind: "lost_key", subject_owner_id: "nobody", record_ref: "fixture-ref" } };
    const target = await signIn(n++), owner = await signIn(n++);   // the first owner fixture was revoked above
    await assign(target, "analyst"); await assign(owner, "owner");
    const people = principals.map((p) => (p.name === "owner" ? { ...p, cookie: owner.cookie } : p));
    const held = (await db.prepare("SELECT id FROM role_assignments WHERE principal_id = ? AND status = 'active'").bind(target.id).first()).id;
    const send = (r, p, id, e = gEnv) => call(r.path.replace("{id}", id), { cookie: p.cookie, method: r.method, e,
      body: r.method === "GET" ? undefined : { reason: "authz fixture: route cell", expires_at: null, principal_id: target.id, ...bodyFor[r.action] } });
    const rows = async () => JSON.stringify((await db.prepare("SELECT id, status, expires_at, scope_json FROM role_assignments ORDER BY id").all()).results);

    check("governance · every route's action is a declared permission or a named fixed rule",
      GOVERNANCE_ROUTES.every((r) => PERMISSIONS[r.action] || ["self", "nominee", "beneficiary"].includes(r.action)), GOVERNANCE_ROUTES.map((r) => r.action));
    for (const value of [undefined, "", "false", "1", "TRUE"]) {
      const e = { ...gEnv, ADMIN_ROLES_API_ENABLED: value }, got = [];
      for (const r of GOVERNANCE_ROUTES) got.push((await send(r, owner, held, e)).status);
      check(`governance · switch ${JSON.stringify(value) ?? "unset"}: all ${GOVERNANCE_ROUTES.length} paths are unknown, even to an owner`, got.every((x) => x === 404), got);
    }
    // Refusals first: none of these may change an assignment.
    const start = await rows();
    for (const p of people) {
      for (const r of GOVERNANCE_ROUTES) {
        const may = p.roles.some((role) => MATRIX[role].includes(r.action));
        if (may) continue;   // allowed cells below
        // Someone without a role reaches the two fixed rules: not the nominee; no waiting period, so no recovery.
        const want = p.expect === "401" ? 401 : r.action === "self" ? 200 : r.action === "beneficiary" ? 503 : 403;
        for (const id of r.path.includes("{id}") ? [held, "no_such_id"] : ["-"]) {
          const res = await send(r, p, id);
          check(`governance · ${p.name} × ${r.method} ${r.path} (${id === held ? "real id" : id}) [${r.action}] → ${want}`, res.status === want
            && !/"matrix"|"assignments?"|assignment_not_found|"bootstrap"/.test(res.text), [res.status, res.text.slice(0, 160)]);
          gov.cells++;
        }
      }
    }
    check("governance · no refusal changed an assignment", (await rows()) === start, null);
    const mine = JSON.parse((await call("/api/admin/roles/me", { cookie: byRole.auditor.cookie, e: gEnv })).text);
    check("governance · roles/me answers about the caller only: the auditor's own permissions", mine.permissions.slice().sort().join() === MATRIX.auditor.slice().sort().join(), mine);
    // The legacy flag holder of today gets nothing here in any mode it is read in.
    for (const mode of ["legacy", "dual"]) {
      const got = [];
      for (const r of GOVERNANCE_ROUTES.filter((x) => PERMISSIONS[x.action])) got.push((await send(r, legacy, held, { ...gEnv, AUTHZ_MODE: mode })).status);
      check(`governance · AUTHZ_MODE=${mode}: the admin flag opens no role, owner or recovery route`, got.every((x) => x === 403), got);
    }
    for (const r of GOVERNANCE_ROUTES.filter((x) => MATRIX.owner.includes(x.action))) {
      const res = await send(r, owner, "no_such_id");
      const want = r.action === "recovery.execute" ? 503 : r.path.includes("{id}") ? (r.path.endsWith("revoke-all") ? 409 : 404) : r.method === "GET" ? 200 : 409;
      check(`governance · owner × ${r.method} ${r.path} (nothing to act on) → ${want}`, res.status === want, [res.status, res.text.slice(0, 160)]);
      gov.cells++;
    }
    const wrong = await call("/api/admin/roles", { cookie: owner.cookie, method: "DELETE", e: gEnv });
    check("governance · another method on a known path → 405", wrong.status === 405, wrong);
    const odd = await call("/api/admin/roles/assignments/" + encodeURIComponent("a/../b") + "/revoke", { cookie: owner.cookie, method: "POST", body: { reason: "x" }, e: gEnv });
    check("governance · an id that is not an id → 404", odd.status === 404, odd);
    const lim = { ...gEnv, DEFI_CACHE: new KV() }, seen = [];
    const failures = async () => (await db.prepare("SELECT COUNT(*) AS c FROM admin_audit_log WHERE action = 'owner.bootstrap'").first()).c;
    const boots = await failures();
    for (let i = 0; i < 35; i++) seen.push((await call("/api/admin/owner/bootstrap", { cookie: noRole.cookie, method: "POST", body: { reason: "again" }, e: lim })).status);
    check("governance · repeated attempts from one place stop at 30 a minute, so refusals cannot fill the audit log",
      seen.slice(0, 30).every((x) => x === 403) && seen.slice(30).every((x) => x === 429) && (await failures()) - boots === 30, [seen, (await failures()) - boots]);
  }
  {
    // One life, only through the router: ceremony → grant → change → last-owner refusal → second owner → revocation.
    const e = { ...env, HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ADMIN_ROLES_API_ENABLED: "true", STEP_UP_ENFORCE: "all", ADMIN_BOOTSTRAP_ADDRESS: addrFor(1) };
    const d = e.HEALTH_DB;
    const send = async (p, method, path, body) => { const r = await call(path, { cookie: p.cookie, method, body, e: { ...e, DEFI_CACHE: null } }); return { status: r.status, json: JSON.parse(r.text) }; };
    const enter = async (k) => {
      const address = addrFor(k), nonce = JSON.parse((await call("/api/auth/nonce?address=" + address, { e })).text);
      const msg = ["defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "", "Sign in to DeFi Scoring.", "",
        "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce.nonce, "Issued At: " + iso(Date.now())].join("\n");
      const r = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ message: msg, signature: sign(msg, k) }) }), e, ctx);
      return { n: k, id: (await d.prepare("SELECT id FROM users WHERE primary_wallet = ?").bind(address).first()).id, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
    };
    const confirm = async (p, action, resource, payload) => {
      const c = await send(p, "POST", "/api/admin/step-up/challenge", { action, resource, payload });
      if (c.status !== 201) return c;
      const v = await send(p, "POST", "/api/admin/step-up/verify", { challenge_id: c.json.challenge_id, signature: sign(c.json.statement, p.n) });
      return v.json.step_up_grant || v.json.grant_id || v;
    };
    const count = async (sql, ...a) => (await d.prepare(sql).bind(...a).first()).c;
    const [first, second, staff] = [await enter(1), await enter(2), await enter(3)];
    const A = "/api/admin/roles/assignments";
    const grantBody = (p, role_id, extra = {}) => ({ principal_id: p.id, role_id, reason: "life: grant", ...extra });
    const payload = (role_id) => ({ role_id, scope: null, expires_at: null });

    let r = await send(first, "POST", A, grantBody(staff, "analyst"));
    check("life · before the ceremony nobody, the nominee included, can grant a role", r.status === 403 && r.json.error === "forbidden", r);
    r = await send(first, "POST", "/api/admin/owner/bootstrap", { reason: "life: first owner" });
    check("life · the ceremony needs a confirmation", r.status === 403 && r.json.error === "step_up_required", r);
    const boot = await confirm(first, "roles.grant", { principal_id: first.id }, { role_id: "owner", bootstrap: true });
    r = await send(second, "POST", "/api/admin/owner/bootstrap", { reason: "life: someone else", step_up_grant: boot });
    check("life · someone else cannot use the nominee's confirmation", r.status === 403 && r.json.error === "not_nominated", r);
    r = await send(first, "POST", "/api/admin/owner/bootstrap", { reason: "life: first owner", step_up_grant: boot });
    check("life · the nominee becomes the first owner", r.status === 201, [boot, r]);
    const firstA = r.json.assignment_id;
    r = await send(first, "GET", "/api/admin/owner/status");
    check("life · status: one owner", r.status === 200 && r.json.state === "one_owner", r);

    r = await send(first, "POST", A, grantBody(staff, "analyst"));
    check("life · a grant needs its own confirmation", r.status === 403 && r.json.error === "step_up_required", r);
    let g = await confirm(first, "roles.grant", { principal_id: staff.id }, payload("analyst"));
    r = await send(first, "POST", A, grantBody(staff, "support", { step_up_grant: g }));
    check("life · a confirmation for one role does not grant another", r.status === 403, r);
    r = await send(first, "POST", A, grantBody(second, "analyst", { step_up_grant: g }));
    check("life · … nor the same role to someone else", r.status === 403, r);
    r = await send(first, "POST", A, grantBody(staff, "analyst", { step_up_grant: g }));
    check("life · the confirmed grant is made", r.status === 201, r);
    const staffA = r.json.assignment?.id;
    r = await send(first, "POST", `${A}/${staffA}/revoke`, { reason: "life: replay", step_up_grant: g });
    check("life · a used confirmation is not accepted again", r.status === 403, r);
    r = await send(staff, "GET", "/api/admin/users");
    check("life · the new analyst reads what an analyst may", r.status === 200, r.status);
    r = await send(staff, "GET", "/api/admin/roles");
    check("life · … and not the role list", r.status === 403, r.status);

    g = await confirm(first, "roles.revoke", { assignment_id: firstA }, {});
    r = await send(first, "POST", `${A}/${firstA}/revoke`, { reason: "life: leave", step_up_grant: typeof g === "string" ? g : undefined });
    check("life · an owner cannot revoke their own role", r.status === 403 && /self_revoke/.test(r.json.reason || ""), r);
    // A second owner whose role ends is not a durable owner, so the first is still the last one.
    const soon = Date.now() + 3_600_000;
    g = await confirm(first, "roles.grant", { principal_id: second.id }, { role_id: "owner", scope: null, expires_at: soon });
    r = await send(first, "POST", A, grantBody(second, "owner", { expires_at: soon, step_up_grant: g }));
    check("life · a second owner with an end date is granted", r.status === 201, r);
    const secondA = r.json.assignment?.id;
    g = await confirm(second, "roles.revoke", { assignment_id: firstA }, {});
    r = await send(second, "POST", `${A}/${firstA}/revoke`, { reason: "life: last owner", step_up_grant: g });
    check("life · route-level last owner: revoking the only lasting owner → 409 last_owner, still active, refusal recorded",
      r.status === 409 && r.json.error === "last_owner" && await count("SELECT COUNT(*) c FROM role_assignments WHERE id = ? AND status = 'active'", firstA) === 1
        && await count("SELECT COUNT(*) c FROM admin_audit_log WHERE outcome = 'failed' AND target_id = ? AND after_json LIKE '%last_owner%'", firstA) === 1, r);
    g = await confirm(second, "roles.revoke", { principal_id: first.id }, { all: true });
    r = await send(second, "POST", `/api/admin/roles/principals/${first.id}/revoke-all`, { reason: "life: last owner", step_up_grant: g });
    check("life · route-level last owner: revoking all of their roles → 409 last_owner", r.status === 409 && r.json.error === "last_owner", r);
    g = await confirm(first, "roles.grant", { assignment_id: secondA }, { expires_at: null });
    r = await send(first, "PATCH", `${A}/${secondA}`, { expires_at: null, reason: "life: lasting", step_up_grant: g });
    check("life · the end date is removed, with a confirmation", r.status === 200, r);

    g = await confirm(first, "roles.revoke", { assignment_id: staffA }, {});
    await d.prepare("UPDATE step_up_grants SET grant_expires_at = ? WHERE id = ?").bind(Date.now() - 1, g).run();
    r = await send(first, "POST", `${A}/${staffA}/revoke`, { reason: "life: late", step_up_grant: g });
    check("life · an expired confirmation revokes nothing", r.status === 403 && await count("SELECT COUNT(*) c FROM role_assignments WHERE id = ? AND status = 'active'", staffA) === 1, r);
    g = await confirm(first, "roles.revoke", { assignment_id: staffA }, {});
    r = await send(first, "POST", `${A}/${staffA}/revoke`, { reason: "life: done", step_up_grant: g });
    check("life · the analyst's role is revoked", r.status === 200, r);
    r = await send(staff, "GET", "/api/admin/users");
    check("life · … and their session ends with it: the next request is 401", r.status === 401, r.status);
    g = await confirm(second, "roles.revoke", { principal_id: first.id }, { all: true });
    r = await send(second, "POST", `/api/admin/roles/principals/${first.id}/revoke-all`, { reason: "life: handover", step_up_grant: g });
    check("life · with a second lasting owner the first can go", r.status === 200, r);
    r = await send(first, "GET", "/api/admin/roles");
    check("life · … and is signed out", r.status === 401, r.status);
    r = await send(second, "POST", "/api/admin/owner/recovery", { kind: "lost_key", subject_owner_id: first.id, record_ref: "fixture-ref", reason: "life: recovery" });
    check("life · recovery stays shut: no request table yet, and no waiting period decided", r.status === 503 && r.json.error === "recovery_store_unavailable", r);
    const list = await send(second, "GET", "/api/admin/audit?limit=500&verify=1");
    const wrote = await count("SELECT COUNT(*) c FROM admin_audit_log WHERE outcome = 'succeeded' AND step_up_json IS NOT NULL");
    check("life · the six changes each have one succeeded row with its confirmation, and the audit chain verifies",
      wrote === 6 && list.json.chain?.ok === true, [wrote, list.json.chain]);
    gov.cells += 12;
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
  const stepUpUncovered = Object.entries(STEP_UP_POLICY).filter(([a, p]) => p.required && !stepUpCovered.has(a)).map(([a]) => a);
  const PENDING = [
    ["route-level step-up cells through worker/index.js for credentials and nodes (handler-level above), and cells for "
      + stepUpUncovered.join(", ") + " once a handler serves them", "#242, S03 routing"],
    ["403 identity_link_required for a privileged action without an active link", "#238 owner decision + identity-link module"],
    ["console renders from consoleView(GET /api/admin/roles/me) in a browser", "#244 console adoption"],
  ];
  if (waitingPolicy.length) PENDING.push([`step-up policy row for ${[...new Set(waitingPolicy)].join(", ")}`, "#242 STEP_UP_POLICY"]);
  const failed = results.filter((x) => !x.ok);
  console.log(`\nmatrix: ${counts.cells} cells (${counts.allowed} allowed, ${counts.denied} denied 403, ${counts.unauth} unauthenticated 401) across ${routedActions.size} actions and ${ROUTES.length} routes`);
  console.log(`library-level cells: ${lib.stepUp} step-up, ${lib.identity} identity, ${lib.lastOwner} last owner, ${lib.console} console; ${gov.cells} governance route cells`);
  console.log(`pending route-level (${PENDING.length}): ` + PENDING.map(([d, i]) => `${d} [${i}]`).join("; "));
  console.log(`runtime: ${Date.now() - t0} ms`);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
