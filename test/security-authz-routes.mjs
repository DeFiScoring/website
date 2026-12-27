// Route-level authorization probe (security criteria 1, 2, 3, 23, 48).
//
// Drives the real Worker fetch handler over the D1 shim with synthetic
// wallets (deterministic throwaway keys, the same scheme as test/flow.mjs).
// For every session- or admin-protected /api route it checks, server side:
//   - no session            → 401/403, and no row changes anywhere;
//   - a signed-in non-admin → 403 on every /api/admin/* route;
//   - user B cannot read, change or delete user A's records by id;
//   - refusal bodies carry an error code only (no stack, SQL or other user's data).
// "UI hiding is never the only control" (3) follows: every admin action the
// admin pages call is refused by the API itself for a non-admin session.
//
// Out of scope here: the legacy wallet-keyed routes, whose review is tracked
// in private security triage (#226).
//
// Standalone: node --no-warnings test/security-authz-routes.mjs
import { D1, KV } from "./d1.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import worker from "../worker/index.js";
import { suiteResult } from "./lib/suite-result.mjs";
import { MAIL_SETTINGS, mailFetch } from "./lib/mailbox.mjs";

// Adding an email channel sends it a code; nothing else here may go out.
const inbox = [];
globalThis.fetch = mailFetch(inbox, globalThis.fetch);

const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  PROFILE_CACHE: new KV(),
  SESSION_HMAC_KEY: "test-hmac-key-secauthz-0123456789",
  ALLOWED_ORIGINS: "https://defiscoring.com",
  ADMIN_TOKEN: "test-admin-token-not-real-000000",
  STRIPE_SECRET_KEY: "sk_test_placeholder_not_real",
  ...MAIL_SETTINGS,
};
const ORIGIN = "https://defiscoring.com";
const keyFor = (n) => new Uint8Array(32).fill(n);
function addrFor(n) {
  const pub = secp256k1.getPublicKey(keyFor(n), false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1))).toString("hex").slice(-40);
}
function personalSign(msg, n) {
  const enc = new TextEncoder();
  const mb = enc.encode(msg);
  const prefix = enc.encode(`\x19Ethereum Signed Message:\n${mb.length}`);
  const all = new Uint8Array(prefix.length + mb.length);
  all.set(prefix); all.set(mb, prefix.length);
  const sig = secp256k1.sign(keccak_256(all), keyFor(n));
  return "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16).padStart(2, "0");
}
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const siwe = (address, nonce) => [
  "defiscoring.com wants you to sign in with your Ethereum account:", address, "",
  "Sign in to DeFi Scoring to access your dashboard, alerts, and saved wallets.", "",
  "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce,
  "Issued At: " + iso(Date.now()), "Expiration Time: " + iso(Date.now() + 300000),
].join("\n");

async function call(method, path, { cookie, body, headers = {} } = {}) {
  const h = { origin: ORIGIN, "user-agent": "secauthz-probe", ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (cookie) h.cookie = cookie;
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined }), env, { waitUntil() {} });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, setCookie: res.headers.get("set-cookie") };
}
async function login(n) {
  const addr = addrFor(n);
  const nr = await call("GET", "/api/auth/nonce?address=" + addr);
  const msg = siwe(nr.json.address_checksum || addr, nr.json.nonce);
  const vr = await call("POST", "/api/auth/verify", { body: { message: msg, signature: personalSign(msg, n) } });
  return { addr, cookie: vr.setCookie ? vr.setCookie.split(";")[0] : null, user: vr.json?.user };
}

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}

// Row counts across every table, to prove a refused call changed nothing.
function tableNames() {
  return env.HEALTH_DB.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all().map((r) => r.name);
}
function snapshot() {
  const out = {};
  for (const t of tableNames()) out[t] = env.HEALTH_DB.db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get().c;
  return out;
}
function diff(a, b) { return Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]); }
// Rows that only exist to make a session or a nonce: a refused call may touch these.
const AUTH_BOOKKEEPING = new Set(["rate_limits", "siwe_nonces", "sessions", "request_log", "refusal_events"]);

// A refusal body must be an error code, not internals or another user's data.
const LEAK = /(SELECT |INSERT |UPDATE |DELETE FROM|sqlite|SQLITE_|at [A-Za-z0-9_.]+ \(|\.js:\d+|stack|HMAC|test-hmac-key|test-admin-token|0x[0-9a-f]{40})/i;
function cleanRefusal(r) { return !LEAK.test(r.text || ""); }

const A = await login(11), B = await login(12);
// Give A a paid tier directly in the fixture DB so its own records can be created.
for (const u of [A, B]) env.HEALTH_DB.db.prepare(
  "INSERT OR REPLACE INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?)"
).run(u.user?.id, Date.now(), Date.now());
check("[setup] two synthetic wallets sign in with distinct sessions", A.cookie && B.cookie && A.cookie !== B.cookie, { A: !!A.cookie, B: !!B.cookie });

/* ---- A's own records, created through the API ---- */
const wwAdd = await call("POST", "/api/watched-wallets", { cookie: A.cookie, body: { wallet: addrFor(40), label: "probe" } });
const wwId = wwAdd.json?.id;
const chAdd = await call("POST", "/api/alerts/channels", { cookie: A.cookie, body: { kind: "email", destination: "alerts-a@example.com" } });
const chId = chAdd.json?.channel?.id ?? chAdd.json?.id;
const ruleAdd = await call("POST", "/api/alerts/rules", { cookie: A.cookie, body: { kind: "score_change", params: { delta: 10 }, channels: ["email"], wallet_address: A.addr } });
const ruleId = ruleAdd.json?.rule?.id ?? ruleAdd.json?.id;
const keyAdd = await call("POST", "/api/keys", { cookie: A.cookie, body: { name: "probe" } });
const keyId = keyAdd.json?.key?.id ?? keyAdd.json?.id;
console.log(`info  A's records: watched=${wwAdd.status}/${wwId ?? "-"} channel=${chAdd.status}/${chId ?? "-"} rule=${ruleAdd.status}/${ruleId ?? "-"} key=${keyAdd.status}/${keyId ?? "-"}`);

/* ---- 2. every protected route refuses with no session ---- */
const PROTECTED = [
  ["GET", "/api/auth/identities"], ["DELETE", "/api/auth/identities/google"], ["POST", "/api/auth/sessions/revoke-all", {}], ["GET", "/api/wallets"], ["POST", "/api/wallets/link", {}],
  ["DELETE", "/api/wallets/" + addrFor(40)], ["PATCH", "/api/wallets/" + addrFor(40), { label: "x" }],
  ["GET", "/api/keys"], ["POST", "/api/keys", { name: "x" }], ["DELETE", "/api/keys/" + (keyId ?? "k_none")],
  ["GET", "/api/watched-wallets"], ["POST", "/api/watched-wallets", { address: addrFor(41) }],
  ["PUT", "/api/watched-wallets/" + (wwId ?? "1"), { label: "x" }], ["DELETE", "/api/watched-wallets/" + (wwId ?? "1")],
  ["GET", "/api/alerts/rules"], ["POST", "/api/alerts/rules", { kind: "health_score_drop", threshold: 5 }],
  ["PUT", "/api/alerts/rules/" + (ruleId ?? "1"), { threshold: 1 }], ["DELETE", "/api/alerts/rules/" + (ruleId ?? "1")],
  ["GET", "/api/alerts/channels"], ["POST", "/api/alerts/channels", { kind: "email", target: "x@example.com" }],
  ["POST", "/api/alerts/channels/" + (chId ?? "1") + "/code"], ["POST", "/api/alerts/channels/" + (chId ?? "1") + "/verify", { code: "00000000" }],
  ["DELETE", "/api/alerts/channels/" + (chId ?? "1")],
  ["GET", "/api/alerts/deliveries"],
  ["POST", "/api/billing/checkout", { tier: "pro" }], ["POST", "/api/billing/portal", {}],
  ["GET", "/api/account/export"], ["POST", "/api/account/delete", {}],
];
const ADMIN = [
  ["GET", "/api/admin/health"], ["GET", "/api/admin/users"], ["GET", "/api/admin/users/" + B.user?.id],
  ["PATCH", "/api/admin/users/" + B.user?.id, { is_admin: 1, reason: "probe" }],
  ["GET", "/api/admin/subscriptions"], ["PATCH", "/api/admin/subscriptions/" + B.user?.id, { tier: "enterprise", reason: "probe" }],
  ["POST", "/api/admin/subscriptions/" + B.user?.id + "/cancel", { reason: "probe" }], ["POST", "/api/admin/subscriptions/" + B.user?.id + "/refund", { reason: "probe" }],
  ["GET", "/api/admin/alerts/deliveries"], ["POST", "/api/admin/alerts/deliveries/1/replay", { reason: "probe" }], ["POST", "/api/admin/alerts/deliveries/1/reconcile", { outcome: "delivered", reason: "probe" }],
  ["GET", "/api/admin/leads"], ["DELETE", "/api/admin/leads/lead%40example.com", { reason: "probe" }],
  ["GET", "/api/admin/audit"], ["GET", "/api/admin/backfill"], ["POST", "/api/admin/backfill", { reason: "probe" }],
  ["POST", "/api/admin/retention/run", { reason: "probe" }],
  ["GET", "/api/intel/summary"], ["GET", "/api/intel/export"],
];

for (const [method, path, body] of [...PROTECTED, ...ADMIN]) {
  const before = snapshot();
  const r = await call(method, path, { body });
  const changed = diff(before, snapshot()).filter((t) => !AUTH_BOOKKEEPING.has(t));
  check(`[2] ${method} ${path.replace(/0x[0-9a-f]{40}/, "0x…")} with no session → refused (${r.status}), no rows changed`,
    (r.status === 401 || r.status === 403) && changed.length === 0, { status: r.status, changed, body: r.text.slice(0, 160) });
  check(`[48] ${method} ${path.replace(/0x[0-9a-f]{40}/, "0x…")} refusal body is an error code only`, cleanRefusal(r), r.text.slice(0, 200));
}

/* ---- 1, 3. signed-in non-admin: every admin route refused by the server ---- */
for (const [method, path, body] of ADMIN) {
  const before = snapshot();
  const r = await call(method, path, { cookie: B.cookie, body });
  const changed = diff(before, snapshot()).filter((t) => !AUTH_BOOKKEEPING.has(t));
  check(`[1,3] ${method} ${path} as a signed-in non-admin → refused (${r.status}), no rows changed`,
    (r.status === 401 || r.status === 403) && changed.length === 0, { status: r.status, changed, body: r.text.slice(0, 160) });
}
// #127: the shared-secret retention route is retired. Even the right token,
// alone or with a session, gets 404 and prunes nothing.
{
  const token = "test-" + "a".repeat(32), saved = env.ADMIN_TOKEN;
  env.ADMIN_TOKEN = token;
// A row the prune would delete, so "nothing pruned" is not vacuous.
  env.HEALTH_DB.db.prepare("INSERT INTO intel_events (id, hashed_wallet, event_type, created_at) VALUES ('ret-1', 'fixture', 'score_render', 1)").run();
  for (const [who, cookie] of [["no session", undefined], ["a signed-in non-admin", B.cookie]]) {
    const before = snapshot();
    const r = await call("POST", "/api/account/retention/run", { cookie, headers: { "x-admin-token": token }, body: {} });
    const changed = diff(before, snapshot()).filter((t) => !AUTH_BOOKKEEPING.has(t));
    check(`[127] POST /api/account/retention/run with the right shared token and ${who} → 404, no rows changed`, r.status === 404 && changed.length === 0, { status: r.status, changed });
  }
  env.HEALTH_DB.db.prepare("DELETE FROM intel_events WHERE id = 'ret-1'").run();
  env.ADMIN_TOKEN = saved;
}
// The admin flag cannot be self-granted through a request field or header.
{
  const r = await call("GET", "/api/admin/users", { cookie: B.cookie, headers: { "x-admin": "1", "x-role": "owner", authorization: "Bearer " + "wrong-token" } });
  check("[1] admin role is not taken from request headers (x-admin, x-role, a bearer token)", r.status === 403, r.status);
  const row = env.HEALTH_DB.db.prepare("SELECT is_admin FROM users WHERE id = ?").get(B.user?.id ?? -1);
  check("[1] the non-admin's users.is_admin stays 0 after every refused admin call", row && row.is_admin === 0, row);
}

/* ---- 23. user B cannot reach A's records by id ---- */
{
  const ids = { wwId, chId, ruleId, keyId };
  const missing = Object.entries(ids).filter(([, v]) => v == null).map(([k]) => k);
  if (missing.length) console.log(`GAP   [23] could not create A's ${missing.join(", ")} through the API in this fixture; those cross-account checks are skipped`);
  const cross = [
    wwId != null && ["PUT", "/api/watched-wallets/" + wwId, { label: "hijack" }, "watched_wallets", wwId],
    wwId != null && ["DELETE", "/api/watched-wallets/" + wwId, undefined, "watched_wallets", wwId],
    ruleId != null && ["PUT", "/api/alerts/rules/" + ruleId, { threshold: 99 }, "alert_rules", ruleId],
    ruleId != null && ["DELETE", "/api/alerts/rules/" + ruleId, undefined, "alert_rules", ruleId],
    chId != null && ["POST", "/api/alerts/channels/" + chId + "/code", undefined, "alert_channels", chId],
    chId != null && ["POST", "/api/alerts/channels/" + chId + "/verify", { code: "00000000" }, "alert_channels", chId],
    chId != null && ["DELETE", "/api/alerts/channels/" + chId, undefined, "alert_channels", chId],
    keyId != null && ["DELETE", "/api/keys/" + keyId, undefined, "api_keys", keyId],
  ].filter(Boolean);
  for (const [method, path, body, table, id] of cross) {
    const rowBefore = env.HEALTH_DB.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id);
    const r = await call(method, path, { cookie: B.cookie, body });
    const rowAfter = env.HEALTH_DB.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id);
    check(`[23] ${method} ${path} as user B leaves A's ${table} row unchanged (${r.status})`,
      r.status >= 400 && JSON.stringify(rowBefore) === JSON.stringify(rowAfter), { status: r.status, body: r.text.slice(0, 160) });
    check(`[23,48] the refusal does not reveal A's row`, !(r.text || "").includes(A.addr) && !(r.text || "").includes("alerts-a@example.com"), r.text.slice(0, 200));
  }
  for (const [path, needle] of [["/api/watched-wallets", addrFor(40)], ["/api/alerts/rules", addrFor(40)], ["/api/alerts/channels", "alerts-a@example.com"], ["/api/keys", "probe"], ["/api/wallets", A.addr]]) {
    const r = await call("GET", path, { cookie: B.cookie });
    check(`[23] GET ${path} as user B lists none of A's records`, r.status === 200 && !(r.text || "").toLowerCase().includes(needle.toLowerCase()), { status: r.status, body: r.text.slice(0, 200) });
  }
  const ex = await call("GET", "/api/account/export", { cookie: B.cookie });
  check("[23] session export for B carries none of A's identifiers", ex.status === 200 && !ex.text.toLowerCase().includes(A.addr) && !ex.text.includes("alerts-a@example.com"), { status: ex.status });
}

/* ---- positive controls: the refusals above are authorization, not broken requests ---- */
{
  const own = await call("PUT", "/api/watched-wallets/" + wwId, { cookie: A.cookie, body: { label: "renamed by owner" } });
  check("[control] A can update its own watched wallet through the same route", own.status === 200, { status: own.status, body: own.text.slice(0, 160) });
  const C = await login(13);
  env.HEALTH_DB.db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").run(C.user?.id);
  for (const path of ["/api/admin/users", "/api/admin/audit", "/api/admin/subscriptions"]) {
    const r = await call("GET", path, { cookie: C.cookie });
    check(`[control] GET ${path} succeeds for a fixture admin (the gate is the role, not the route)`, r.status === 200, { status: r.status, body: r.text.slice(0, 160) });
  }
}

/* ---- 3. admin pages are static; the gate is the API ---- */
{
  const r = await call("GET", "/api/admin/users", { cookie: A.cookie });
  check("[3] the admin list is refused to a non-admin even though the admin page itself is a public static file", r.status === 403, r.status);
}

console.log(`\n${passed}/${passed + failed} passed`);
suiteResult(passed, failed);
if (failed) process.exitCode = 1;
