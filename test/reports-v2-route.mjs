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
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import * as B from "../worker/lib/pro/books.js";
import { joinCase, templateDraft } from "../worker/lib/risk/explanation-eval.js";
import { assist } from "../worker/lib/risk/research-assistant.js";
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
const released = { ...baseEnv, PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true }) };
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
  const pro = await (await call(released, "/api/v2/reports/capabilities", { cookie: cookies["u-pro"] })).json();
  const free = await (await call(released, "/api/v2/reports/capabilities", { cookie: cookies["u-free"] })).json();
  const lapsed = await (await call(baseEnv, "/api/v2/reports/capabilities", { cookie: cookies["u-lapsed"] })).json();
  check("Pro: every personal action allowed; restricted actions feature_disabled", PERSONAL_ACTIONS.every((a) => pro.allowed.includes(a)) && ["sync", "client_review", "sign", "archive", "share"].every((a) => pro.denied[a] === "feature_disabled"));
  check("Free: create denied as plan_required with its message", free.denied.create === "plan_required" && /included in Pro/.test(free.messages.create));
  check("lapsed: create denied as plan_expired", lapsed.denied.create === "plan_expired");
  check("a plan in the request body or query is ignored", (await (await call(released, "/api/v2/reports/capabilities?plan=pro", { cookie: cookies["u-free"] })).json()).denied.create === "plan_required");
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
    ["GET", "/api/v2/reports/consents", null, null],
    ["POST", "/api/v2/reports/consents", "{}", null],
    ["DELETE", "/api/v2/reports/consents/sync", null, null],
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
  // A database that has not reached migration 0070 yet.
  db.db.exec("PRAGMA foreign_keys = OFF");
  for (const { name } of db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pro\\_%' ESCAPE '\\'").all()) db.db.exec(`DROP TABLE ${name}`);
  db.db.exec("PRAGMA foreign_keys = ON");
  const env = { ...baseEnv, PRO_REPORT_FLAGS: JSON.stringify({ client_books: true }) };
  const r = await call(env, "/api/v2/reports/capabilities?book=b-other", { cookie: cookies["u-pro"] });
  check("client books on before the migration: a foreign book is never 200", r.status !== 200, r.status);
}

// ---- 6. Consent center (#816), before and after migration 0070 ---------------------
{
  const flags = (f) => ({ ...baseEnv, PRO_REPORT_FLAGS: JSON.stringify({ consent_center: true, ...f }) });
  const on = flags({ report_sync: true, report_issuance: true, report_sharing: true, client_books: true });
  const P = "/api/v2/reports/consents", pro = cookies["u-pro"], other = cookies["u-free"];
  const as = async (cookie, method, path, body, env = on, more = {}) => {
    const r = await call(env, path, { method, cookie, body: body && JSON.stringify(body), ...more });
    return { status: r.status, j: await r.json(), store: r.headers.get("cache-control") };
  };
  for (const [m, p, b] of [["GET", P], ["POST", P, { scope: "sync", text_digest: B.consentDigest("sync") }], ["DELETE", P + "/sync"]]) {
    const r = await as(pro, m, p, b);
    check(`consents before the tables exist: ${m} is 503, never an empty list or a false success`, r.status === 503 && r.j.error === "consent_unavailable", r);
  }

  db.db.exec(fs.readFileSync(new URL("../migrations/0070_pro_reports.sql", import.meta.url), "utf8"));
  const T = new Date(NOW).toISOString();
  for (const [b, owner] of [["bk_mine", "u-pro"], ["bk_theirs", "u-free"]]) {
    await B.createBook(db, { book_id: b, org_id: owner, owner_user_id: owner, kind: "client", client_alias: "Client", purpose: "client_review", now: T });
  }
  await B.grantMandate(db, { mandate_id: "m_an", book_id: "bk_theirs", user_id: "u-pro", role: "analyst", purpose: "client_review", expires_at: "2099-01-01T00:00:00.000Z", now: T });
  const rows = () => db.db.prepare("SELECT COUNT(*) AS n FROM pro_consent_receipts").get().n;

  check("consents signed out: 401", (await as(null, "GET", P)).status === 401);
  check("consents cross-site: refused by the CSRF guard", (await as(pro, "DELETE", P + "/sync", null, on, { origin: "https://evil.example" })).j.reason === "origin_not_allowed");
  const list = await as(pro, "GET", P);
  const digest = Object.fromEntries(list.j.scopes.map((s) => [s.scope, s.text_digest]));
  check("list: the four scopes with their wording, no receipts, no-store", list.status === 200 && Object.keys(digest).sort().join() === "ai,archive,client_share,sync"
    && list.j.scopes.every((s) => s.text.length > 40) && list.j.receipts.length === 0 && /no-store/.test(list.store), list);

  const give = (scope, book_id, cookie = pro, text_digest = digest[scope]) => as(cookie, "POST", P, { scope, book_id, text_digest });
  for (const [name, r, status, error] of [
    ["an unknown scope", await give("everything"), 400, "unknown_scope"],
    ["an inherited property name as the scope", await give("constructor"), 400, "unknown_scope"],
    ["sharing without a book", await give("client_share"), 400, "book_required"],
    ["AI without a book", await give("ai"), 400, "book_required"],
    ["a book id that is not text", await give("sync", { a: 1 }), 400, "invalid_book"],
    ["no wording digest", await give("sync", undefined, pro, null), 409, "consent_wording_changed"],
    ["another scope's wording", await give("sync", undefined, pro, digest.archive), 409, "consent_wording_changed"],
    ["a book the member has no role on", await give("archive", "bk_mine", other), 404, "not_found"],
    ["a book that does not exist", await give("archive", "bk_none"), 404, "not_found"],
    ["a book where the member is only an analyst", await give("client_share", "bk_theirs"), 403, "role_not_permitted"],
  ]) check(`give: ${name} → ${status} ${error}`, r.status === status && r.j.error === error, r);
  check("…and none of those wrote a receipt", rows() === 0, rows());

  const caps = async (book, env = on) => (await as(pro, "GET", "/api/v2/reports/capabilities" + (book ? "?book=" + book : ""), null, env)).j;
  // The next gate after the consent is the metered allowance, which is not offered yet.
  const past = (c, a) => c.denied[a] !== "grant_missing" && c.denied[a] !== "feature_disabled";
  check("before consent: sync and archive are refused as grant_missing", (await caps()).denied.sync === "grant_missing" && (await caps("bk_mine")).denied.archive === "grant_missing");
  const g1 = await give("sync"), g2 = await give("sync");
  check("give: 201 with a receipt, and twice returns the same one", g1.status === 201 && g2.status === 200 && g1.j.receipt.receipt_id === g2.j.receipt.receipt_id && rows() === 1, { g1, g2 });
  await give("archive", "bk_mine"); await give("ai", "bk_mine"); await give("client_share", "bk_mine");
  check("after consent: the next request passes the consent check", past(await caps(), "sync") && past(await caps("bk_mine"), "archive"), [(await caps()).denied, (await caps("bk_mine")).denied]);
  check("an account-wide consent does not cover a client book", (await caps("bk_mine")).denied.sync === "grant_missing");
  check("consent never turns a feature on", (await caps(null, flags({}))).denied.sync === "feature_disabled");

  const theirs = await as(other, "GET", P);
  check("another member sees none of these receipts", theirs.status === 200 && theirs.j.receipts.length === 0, theirs.j.receipts);
  const steal = await as(other, "DELETE", P + "/ai?book=bk_mine");
  const active = (scope, book_id = null) => B.activeConsent(db, { user_id: "u-pro", scope, book_id });
  check("another member's withdrawal changes nothing", steal.j.revoked === 0 && await active("ai", "bk_mine"), steal);

  // Withdraw AI and sharing separately, and check the effect on the next request.
  const read = (n) => JSON.parse(fs.readFileSync(new URL(`../validation/explanation/${n}.json`, import.meta.url), "utf8")).cases;
  const kase = joinCase(read("corpus").find((c) => c.id === "PG-A10"), read("answer-key")["PG-A10"]);
  const ask = async () => {
    let calls = 0;
    const r = await assist({ tenant: { id: "ten_A", internal_only: false }, consent: { state: (await active("ai", "bk_mine")) ? "granted" : "withdrawn" }, ai_enabled: true,
      kase, revisions: { model: "m1", evidence: "ev-7" }, provider: async () => { calls++; return templateDraft(kase); } });
    return { calls, reason: r.fallback_reason ?? null };
  };
  const asked = await ask();
  const w = await as(pro, "DELETE", P + "/ai?book=bk_mine");
  const refused = await ask();
  check("withdraw AI: the assistant is called before and not after", w.j.revoked === 1 && asked.calls === 1 && refused.calls === 0 && refused.reason === "consent_withdrawn", { w, asked, refused });
  check("…and sharing, archive and sync stay on", await active("client_share", "bk_mine") && await active("archive", "bk_mine") && await active("sync"));
  await as(pro, "DELETE", P + "/client_share?book=bk_mine");
  check("withdraw sharing: ends, and archive stays on", !(await active("client_share", "bk_mine")) && await active("archive", "bk_mine"));
  await as(pro, "DELETE", P + "/sync");
  check("withdraw sync: the next request is refused", (await caps()).denied.sync === "grant_missing");
  const logged = db.db.prepare("SELECT COUNT(*) AS n FROM pro_revocation_log WHERE kind = 'consent'").get().n;
  check("each withdrawal is in the log that a restore replays (#751)", logged === 3, logged);
  check("withdrawing again is harmless", (await as(pro, "DELETE", P + "/sync")).j.revoked === 0);
  const after = (await as(pro, "GET", P)).j.receipts;
  check("the member keeps the withdrawn receipts with both dates", after.length === 4 && after.filter((r) => r.granted_at && r.revoked_at).length === 3, after);

  run("UPDATE pro_mandates SET revoked_at = ? WHERE user_id = 'u-pro' AND book_id = 'bk_mine'", T);
  check("a member who lost the book can still withdraw, and cannot give", (await as(pro, "DELETE", P + "/archive?book=bk_mine")).j.revoked === 1 && (await give("archive", "bk_mine")).status === 404);
}

const failed = results.filter((x) => !x).length;
console.log(`\nreports-v2-route: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
