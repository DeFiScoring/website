// /api/v2/reports through the real router (worker/index.js), over the D1 shim
// with the real migrations. The proposed pro_* tables are NOT migrated (no slot
// yet), so this also shows that the route is safe to serve before they exist.
//
//   - signed out: 401 on capabilities, and on a flagged route;
//   - signed in: capabilities is the server decision from the account's own
//     subscription row and equals resolveCapabilities() for that account;
//     Free, Pro, lapsed and unreadable plans; no-store;
//   - every other route answers 404 feature_disabled while PRO_REPORT_FLAGS is
//     unset, without one pro_* query, and also with malformed flags;
//   - a cross-site POST is refused by the CSRF guard before the handler;
//   - a book id outside the membership never reads as more than not found.
// Synthetic users only; no network.  node test/reports-v2-route.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { resolveCapabilities, PERSONAL_ACTIONS } from "../assets/js/pro/capabilities.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const db = new D1("./migrations");
const run = (sql, ...a) => db.db.prepare(sql).run(...a);
const NOW = Date.now();
for (const [uid, tier, status, end] of [["u-free", null], ["u-pro", "pro", "active", NOW + 1e9], ["u-lapsed", "pro", "canceled", NOW - 1e6]]) {
  run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, NOW, NOW);
  if (tier) run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", uid, tier, status, end, NOW, NOW);
}

// Record every SQL statement the handler prepares.
const seen = [];
const spy = new Proxy(db, { get(t, p) {
  if (p === "prepare") return (sql) => { seen.push(sql); return t.prepare(sql); };
  const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
} });

const ORIGIN = "https://defiscoring.com";
const baseEnv = { HEALTH_DB: spy, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const cookieFor = async (env, uid) => { const s = await createSession(env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") }); return "ds_session=" + signSessionToken(s.id, "k"); };
const call = (env, path, { method = "GET", cookie, origin = ORIGIN, body, auth } = {}) => worker.fetch(new Request(ORIGIN + path, {
  method, body, headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(auth ? { authorization: auth } : {}), ...(body ? { "content-type": "application/json" } : {}) },
}), env, ctx);

// ---- 1. Signed out ----------------------------------------------------------------
{
  const r = await call(baseEnv, "/api/v2/reports/capabilities");
  check("signed out: capabilities is 401", r.status === 401, r.status);
  const r2 = await call(baseEnv, "/api/v2/reports", { method: "POST", body: "{}" });
  check("signed out: a POST is 401 before any flag or book is revealed", r2.status === 401, r2.status);
}

// ---- 2. Signed in: the server decision ---------------------------------------------
const cookies = {};
for (const u of ["u-free", "u-pro", "u-lapsed"]) cookies[u] = await cookieFor(baseEnv, u);
for (const [uid, account] of [["u-free", { id: "u-free", plan: "free", plan_status: "active" }], ["u-pro", { id: "u-pro", plan: "pro", plan_status: "active" }], ["u-lapsed", { id: "u-lapsed", plan: "pro", plan_status: "canceled" }]]) {
  const r = await call(baseEnv, "/api/v2/reports/capabilities", { cookie: cookies[uid] });
  const body = await r.json();
  const want = resolveCapabilities({ account, flags: {}, grants: { issuance: false, archive_consent: false }, quota: {} });
  check(`${uid}: 200, no-store, equals resolveCapabilities() for the account's own subscription`,
    r.status === 200 && /no-store/.test(r.headers.get("cache-control") || "") && body.plan_state === want.plan_state
    && JSON.stringify(body.allowed) === JSON.stringify(want.allowed) && JSON.stringify(body.denied) === JSON.stringify(want.denied),
    { status: r.status, got: body.allowed, want: want.allowed });
}
{
  const pro = await (await call(baseEnv, "/api/v2/reports/capabilities", { cookie: cookies["u-pro"] })).json();
  const free = await (await call(baseEnv, "/api/v2/reports/capabilities", { cookie: cookies["u-free"] })).json();
  const lapsed = await (await call(baseEnv, "/api/v2/reports/capabilities", { cookie: cookies["u-lapsed"] })).json();
  check("Pro: every personal action allowed; restricted actions feature_disabled", PERSONAL_ACTIONS.every((a) => pro.allowed.includes(a)) && ["sync", "client_review", "sign", "archive", "share"].every((a) => pro.denied[a] === "feature_disabled"));
  check("Free: create denied as plan_required with its message", free.denied.create === "plan_required" && /included in Pro/.test(free.messages.create));
  check("lapsed: create denied as plan_expired", lapsed.denied.create === "plan_expired");
  check("a plan in the request body or query is ignored", (await (await call(baseEnv, "/api/v2/reports/capabilities?plan=pro", { cookie: cookies["u-free"] })).json()).denied.create === "plan_required");
}
{
  // An unreadable subscription is unknown, never Free and never Pro.
  const broken = new Proxy(db, { get(t, p) {
    if (p === "prepare") return (sql) => /FROM subscriptions/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("D1_ERROR: injected"); } }) } : t.prepare(sql);
    const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const r = await (await call({ ...baseEnv, HEALTH_DB: broken }, "/api/v2/reports/capabilities", { cookie: cookies["u-pro"] })).json();
  check("subscription read failure: plan unknown, nothing new starts", r.plan_state === "unknown" && r.denied.create === "plan_unknown");
}

// ---- 3. Flagged routes stay off, without touching pro_* tables ---------------------
for (const flags of [undefined, "not json"]) {
  const env = { ...baseEnv, ...(flags === undefined ? {} : { PRO_REPORT_FLAGS: flags }) };
  const routes = [
    ["POST", "/api/v2/reports", JSON.stringify({ book_id: "b1", review_id: "r1" }), null],
    ["GET", "/api/v2/reports/job_1", null, null],
    ["POST", "/api/v2/reports/r1/approve", "{}", null],
    ["GET", "/api/v2/reports/capabilities?book=b1", null, null],
    ["GET", "/api/v2/reports/art_1/files/pdf", null, "Bearer t"],
    ["GET", "/api/v2/reports/art_1/history", null, "Bearer t"],
  ];
  for (const [method, path, body, auth] of routes) {
    seen.length = 0;
    const r = await call(env, path, { method, body, cookie: cookies["u-pro"], auth });
    const j = await r.json().catch(() => null);
    check(`flags ${flags === undefined ? "unset" : "malformed"}: ${method} ${path} → 404 feature_disabled, no pro_* query`, r.status === 404 && j?.error === "feature_disabled" && !seen.some((s) => /pro_/.test(s)), { status: r.status, j, sql: seen.filter((s) => /pro_/.test(s)) });
  }
}
{
  const r = await call(baseEnv, "/api/v2/reports/nope/nope/nope", { cookie: cookies["u-pro"] });
  check("an unknown sub-path is a typed 404", r.status === 404 && (await r.json()).error === "not_found");
}

{
  seen.length = 0;
  await call({ ...baseEnv, PRO_REPORT_FLAGS: JSON.stringify({ report_issuance: true }) }, "/api/v2/reports/capabilities", { cookie: cookies["u-pro"] });
  check("with report_issuance on, the archive consent is still read from its table", seen.some((q) => /FROM pro_consent_receipts/.test(q)));
}

// ---- 4. CSRF guard runs first ------------------------------------------------------
{
  const r = await call(baseEnv, "/api/v2/reports", { method: "POST", body: "{}", cookie: cookies["u-pro"], origin: "https://evil.example" });
  const j = await r.json();
  check("cross-site POST refused by the CSRF guard (403 origin_not_allowed)", r.status === 403 && j.reason === "origin_not_allowed", { status: r.status, j });
}

// ---- 5. Client books flag on, table absent: fails closed -----------------------------
{
  const env = { ...baseEnv, PRO_REPORT_FLAGS: JSON.stringify({ client_books: true }) };
  const r = await call(env, "/api/v2/reports/capabilities?book=b-other", { cookie: cookies["u-pro"] });
  check("client books on before the migration: a foreign book is never 200", r.status !== 200, r.status);
}

const failed = results.filter((x) => !x).length;
console.log(`\nreports-v2-route: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
