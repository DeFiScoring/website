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
// assignment · revoked assignment · expired session. Cells that need step-up
// (#242) or a verified identity link (#238) are listed as PENDING until
// those exist; they are counted, not silently skipped.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { ROLES, MATRIX, PERMISSIONS } from "../worker/lib/permissions.js";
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
  for (const role of Object.keys(ROLES)) {
    const p = await signIn(n++);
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

  // Cells that cannot exist yet, counted so they are not forgotten.
  const PENDING = [
    ["principal without a completed step-up, for actions #242 marks step-up", "#242"],
    ["principal without an active identity link, where #238 requires one", "#238"],
    ["last-owner guard (409) on role revocation", "#243"],
    ["console renders only permitted sections (UI parity, DOM shim from #125)", "#244 console permission rendering"],
  ];
  const failed = results.filter((x) => !x.ok);
  console.log(`\nmatrix: ${counts.cells} cells (${counts.allowed} allowed, ${counts.denied} denied 403, ${counts.unauth} unauthenticated 401) across ${routedActions.size} actions and ${ROUTES.length} routes`);
  console.log(`pending (${PENDING.length}): ` + PENDING.map(([d, i]) => `${d} [${i}]`).join("; "));
  console.log(`runtime: ${Date.now() - t0} ms`);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
