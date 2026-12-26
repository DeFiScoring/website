// Access classes on the real Worker (#223): signed-out public reads and typed
// refusals for personal features, as the Worker answers them today and as the
// shared reader (assets/js/access-state.js, DefiAccess) renders them.
//
// test/access-classes.mjs checks the proposed map and the renderer against
// hand-written envelopes. This suite sends requests to the real routes in
// worker/index.js over the D1 shim (real migrations) and feeds the actual
// responses to DefiAccess, so a refusal the Worker really sends cannot render
// as "not available" or as allowed.
//
// No tier value is invented: every limit comes from worker/lib/tiers.js and
// every gate from the handler that enforces it. Synthetic users; no network.
// Standalone: node test/access-refusals-worker.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { createApiKey } from "../worker/lib/api-keys.js";
import { TIERS } from "../worker/lib/tiers.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const ctx = { globalThis: {}, location: { origin: "https://defiscoring.com", pathname: "/research/", search: "", hash: "" }, URL };
ctx.window = ctx.globalThis;
vm.runInNewContext(readFileSync(new URL("../assets/js/access-state.js", import.meta.url), "utf8"), ctx);
const A = ctx.globalThis.DefiAccess;
const map = JSON.parse(readFileSync(new URL("../assets/fixtures/access/access-map.json", import.meta.url), "utf8"));

const ORIGIN = "https://defiscoring.com";
const KEY = "test-session-key";
const db = new D1("./migrations");
const sql = (q, ...a) => db.db.prepare(q).run(...a);
const NOW = Date.now();
let failLookups = false;   // billing lookup failing: the subscriptions read throws
const wrapped = new Proxy(db, {
  get(target, prop) {
    if (prop !== "prepare") { const v = target[prop]; return typeof v === "function" ? v.bind(target) : v; }
    return (q) => {
      if (failLookups && /FROM subscriptions/.test(q)) {
        const fake = { bind: () => fake, first: async () => { throw new Error("D1_ERROR: injected"); } };
        return fake;
      }
      return target.prepare(q);
    };
  },
});
const baseEnv = { HEALTH_DB: wrapped, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN };

let ipSeq = 0;
async function user(id, tier = null, status = "active", periodEnd = null) {
  sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)", id, "0x" + id.replace(/\W/g, "").padStart(40, "0").slice(-40), NOW, NOW);
  if (tier) sql("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, tier, status, periodEnd, NOW, NOW);
  const s = await createSession({ ...baseEnv, HEALTH_DB: db }, { userId: id, walletAddress: null, request: new Request(ORIGIN + "/") });
  return "ds_session=" + signSessionToken(s.id, KEY);
}
// Each call comes from its own address unless one is given, so the shared
// per-IP limiter only fires where a case means it to.
async function call(method, path, { cookie, body, bearer, ip, env = baseEnv } = {}) {
  const headers = { origin: ORIGIN, "cf-connecting-ip": ip || "198.51.100." + (++ipSeq % 250) };
  if (cookie) headers.cookie = cookie;
  if (bearer) headers.authorization = "Bearer " + bearer;
  if (body) headers["content-type"] = "application/json";
  let res;
  try {
    res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {}, passThroughOnException() {} });
  } catch (e) {
    return { status: 0, thrown: String(e && e.message || e), headers: {}, body: {} };
  }
  const text = await res.text();
  let parsed = {}; try { parsed = JSON.parse(text); } catch (_) { parsed = { _text: text.slice(0, 80) }; }
  return { status: res.status, headers: Object.fromEntries(res.headers), body: parsed };
}
const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
// Strip the response clock so two reads of the same data compare equal.
const stable = (b) => JSON.stringify(b, (k, v) => (["as_of", "known_at", "generated_at"].includes(k) ? undefined : v));
const ADDR = (n) => "0x" + n.toString(16).padStart(40, "0");

// ---- 1. Public reads: no cookie and no key, and an account changes nothing visible --------
const freeCookie = await user("u-free");
const plusCookie = await user("u-plus", "plus");
const SAMPLE = { "{id}": "x", "{cohort}": "all", "{snapshot_id}": "x" };
const publicApi = map.rows.filter((r) => r.kind === "api" && r.class === "public");
const routed = [], planned = [];
for (const r of publicApi) {
  const path = r.route.replace(/^GET /, "").replace(/\{[^}]+\}/g, (m) => SAMPLE[m] || "x");
  const out = await call("GET", path);
  if (out.status === 404 && /no such \/api\/v1 route/.test(JSON.stringify(out.body))) { planned.push(r.id); continue; }
  routed.push(r.id);
  const asFree = await call("GET", path, { cookie: freeCookie });
  const asPlus = await call("GET", path, { cookie: plusCookie });
  check(`${r.id}: signed out is answered, not refused (${out.status})`,
    out.status !== 0 && ![401, 402, 403].includes(out.status) && !["sign_in_required", "tier_required", "subscription_lapsed", "billing_unavailable", "not_permitted"].includes(A.reason(out)), out);
  check(`${r.id}: a Free or Plus session sees exactly what a signed-out reader sees`,
    asFree.status === out.status && asPlus.status === out.status && stable(asFree.body) === stable(out.body) && stable(asPlus.body) === stable(out.body), { out: out.status, free: asFree.status, plus: asPlus.status });
}
check(`public /api/v1 rows routed on this revision: ${routed.length} of ${publicApi.length}`, routed.length >= 1, { routed, planned });
console.log(`note  access-map rows not routed on this revision (planned, outside this test): ${planned.join(", ") || "none"}`);
{
  // Rating pages and the research index are static and public; the Worker serves
  // no account check in front of them. The API is what could gate, and did not.
  const ws = await call("GET", "/api/wallet-score");
  check("public wallet score: signed out is not refused for sign-in or plan", ![401, 402, 403].includes(ws.status), ws.status);
}

// ---- 2. Signed out on personal features → sign_in_required --------------------------------
const PERSONAL = [
  ["GET", "/api/watched-wallets"], ["POST", "/api/watched-wallets", { wallet: ADDR(1) }],
  ["GET", "/api/alerts/rules"], ["POST", "/api/alerts/rules", {}], ["GET", "/api/alerts/channels"], ["POST", "/api/alerts/channels", {}],
  ["POST", "/api/alerts/channels/none/code"], ["POST", "/api/alerts/channels/none/verify", { code: "00000000" }],
  ["GET", "/api/wallets"], ["GET", "/api/keys"], ["POST", "/api/keys", {}], ["GET", "/api/quota"],
];
for (const [m, p, b] of PERSONAL) {
  const r = await call(m, p, { body: b });
  const h = A.html(r, { feature: "This feature" });
  check(`signed out ${m} ${p}: 401, read as sign_in_required, offers sign-in and keeps public content open`,
    r.status === 401 && A.reason(r) === "sign_in_required" && /Sign in or create a free account/.test(plain(h)) && /stays open without an account/.test(plain(h)), { status: r.status, body: r.body, reason: A.reason(r) });
}
{
  const forged = await call("GET", "/api/watched-wallets", { cookie: "ds_session=forged.value" });
  check("a forged or expired cookie reads as sign_in_required too", forged.status === 401 && A.reason(forged) === "sign_in_required", forged.body);
  const unset = await call("GET", "/api/watched-wallets", { env: { ...baseEnv, SESSION_HMAC_KEY: "" } });
  check("server without a session key: 401 is NOT shown as 'sign in' (signing in cannot help)", unset.status === 401 && A.reason(unset) === "unknown", { body: unset.body, reason: A.reason(unset) });
  check("an unknown refusal never reads as allowed", !/Sign in or create/.test(A.html(unset)) && /not available/i.test(plain(A.html(unset))), plain(A.html(unset)));
}

// ---- 3. Signed in below the tier → tier_required, naming the handler's own gate ------------
{
  const r = await call("POST", "/api/alerts/rules", { cookie: freeCookie, body: {} });
  check("Free creating an alert rule: 402 tier_required, required tier is the handler's gate (pro), current tier free",
    r.status === 402 && A.reason(r) === "tier_required" && r.body.required_tier === "pro" && r.body.current_tier === "free", r.body);
  check("…and renders 'Pro plan feature' with both plans named", /Pro plan feature/.test(plain(A.html(r, { feature: "Threshold alerts" }))) && /Your plan: Free/.test(plain(A.html(r))), plain(A.html(r)));
  check("the gate agrees with tiers.js: alerts.rules is 0 on free and above 0 on pro", TIERS.free.limits["alerts.rules"] === 0 && TIERS.pro.limits["alerts.rules"] > 0, null);
  const k = await call("POST", "/api/keys", { cookie: freeCookie, body: { name: "fixture" } });
  check("Free creating an API key: 402, read as tier_required; no required tier is invented",
    k.status === 402 && A.reason(k) === "tier_required" && !("required_tier" in k.body) && /Not on your plan/.test(plain(A.html(k))) && /Your plan: Free/.test(plain(A.html(k))), { body: k.body, text: plain(A.html(k)) });
}

// ---- 4. Size limits at limit-1 / at / over → quota_exhausted with the tiers.js limit --------
{
  const cap = TIERS.free.limits["watchlist.size"];
  for (let i = 0; i < cap - 1; i++) sql("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, 'u-free', ?, ?)", "w" + i, ADDR(100 + i), NOW);
  const below = await call("POST", "/api/watched-wallets", { cookie: freeCookie, body: { wallet: ADDR(900) } });
  check(`watched wallets at limit-1 (${cap - 1} of ${cap}): the add is allowed`, below.status === 200 && below.body.success === true, below);
  const at = await call("POST", "/api/watched-wallets", { cookie: freeCookie, body: { wallet: ADDR(901) } });
  const t = plain(A.html(at, { feature: "Wallet watchlist" }));
  check(`watched wallets at the limit: 402 read as quota_exhausted, ${cap} of ${cap} from tiers.js, no reset invented`,
    at.status === 402 && A.reason(at) === "quota_exhausted" && at.body.limit === cap && new RegExp(`using ${cap} of ${cap} watched wallets`).test(t) && /does not reset by itself/.test(t), { body: at.body, t });
  sql("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES ('w-over', 'u-free', ?, ?)", ADDR(902), NOW);
  const over = await call("POST", "/api/watched-wallets", { cookie: freeCookie, body: { wallet: ADDR(903) } });
  check("watched wallets over the limit (a later downgrade): still refused, still quota_exhausted", over.status === 402 && A.reason(over) === "quota_exhausted" && over.body.current === cap + 1, over.body);
  const list = await call("GET", "/api/watched-wallets", { cookie: freeCookie });
  check("over the limit, nothing saved is removed (all rows still listed)", list.status === 200 && list.body.count === cap + 1, list.body.count);
}
{
  const proCookie = await user("u-pro", "pro");
  const cap = TIERS.pro.limits["alerts.rules"];
  const wallet = ADDR(7);
  sql("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES ('u-pro', ?, 'x', 'x', 1, ?, ?)", wallet, NOW, NOW);
  for (let i = 0; i < cap; i++) sql("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES (?, 'u-pro', ?, 'health_factor', '{}', ?, ?)", "r" + i, wallet, NOW, NOW);
  const r = await call("POST", "/api/alerts/rules", { cookie: proCookie, body: { wallet_address: wallet, kind: "health_factor", params: { threshold: 1.2 }, channels: ["email"] } });
  check(`Pro alert rules at the limit (${cap} from tiers.js): read as quota_exhausted with ${cap} of ${cap} alert rules`,
    r.status === 402 && A.reason(r) === "quota_exhausted" && r.body.limit === cap && new RegExp(`using ${cap} of ${cap} alert rules`).test(plain(A.html(r))), { status: r.status, body: r.body });
}

// ---- 5. Request budgets: API key over its daily budget → quota_exhausted with a reset time ---
{
  const key = await createApiKey({ HEALTH_DB: db }, "u-plus", "fixture");
  const cap = TIERS.plus.limits["bulk_api.requests.day"];
  const windowEnd = NOW + 3_600_000;
  sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES ('u-plus', 'bulk_api.requests.day', ?, ?, ?)", cap, NOW, windowEnd);
  const r = await call("GET", "/api/wallet-score?address=" + ADDR(5), { bearer: key.raw });
  const h = A.html(r, { feature: "API requests" });
  check(`Plus key at its daily budget (${cap} from tiers.js): 429 read as quota_exhausted, not rate_limited`,
    r.status === 429 && A.reason(r) === "quota_exhausted" && r.body.limit === cap && r.body.used === cap, { status: r.status, body: r.body });
  check("…shows the window's own reset time and a Retry-After header",
    /data-reset-at="/.test(h) && h.includes(new Date(windowEnd).toISOString()) && Number(r.headers["retry-after"]) > 0, { h, ra: r.headers["retry-after"] });
  const freeKey = await createApiKey({ HEALTH_DB: db }, "u-free", "fixture");
  const fk = await call("GET", "/api/wallet-score?address=" + ADDR(5), { bearer: freeKey.raw });
  check("a key on Free (no API allowance in tiers.js) is refused as tier_required; without the key the same read is public",
    fk.status === 402 && A.reason(fk) === "tier_required" && TIERS.free.limits["bulk_api.requests.day"] === 0, { status: fk.status, body: fk.body });
}

// ---- 6. Shared per-IP limiter → rate_limited with seconds to wait --------------------------
{
  let r;
  for (let i = 0; i < 31; i++) r = await call("GET", "/api/keys", { cookie: plusCookie, ip: "203.0.113.77" });
  const t = plain(A.html(r));
  check("per-IP limiter: 429 whose body is a sentence still reads as rate_limited with Retry-After seconds",
    r.status === 429 && A.reason(r) === "rate_limited" && /Try again in \d+ seconds?/.test(t) && Number(r.headers["retry-after"]) > 0, { status: r.status, body: r.body, t });
}

// ---- 7. Lapsed subscriptions never widen access and keep data ------------------------------
{
  const canceled = await user("u-canceled", "pro", "canceled");
  const r = await call("POST", "/api/alerts/rules", { cookie: canceled, body: {} });
  check("canceled Pro: creating an alert rule is refused as subscription_lapsed, free entitlement, older error word kept",
    r.status === 402 && A.reason(r) === "subscription_lapsed" && r.body.current_tier === "free" && r.body.error === "upgrade_required" && r.body.subscription_status === "canceled", r.body);
  check("…and renders 'Subscription paused', says the data is kept and links to billing", /Subscription paused/.test(plain(A.html(r))) && /saved data is kept/.test(plain(A.html(r))) && /Review billing/.test(A.html(r)), plain(A.html(r)));
  const lapsed = await user("u-pastdue", "pro", "past_due", NOW - 86_400_000);
  sql("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES ('kept', 'u-pastdue', ?, 'health_factor', '{}', ?, ?)", ADDR(8), NOW, NOW);
  const r2 = await call("POST", "/api/alerts/rules", { cookie: lapsed, body: {} });
  const list = await call("GET", "/api/alerts/rules", { cookie: lapsed });
  check("past-due Pro after the period end: refused, and the existing rule is still listed", r2.status === 402 && list.status === 200 && list.body.rules.some((x) => x.id === "kept"), { r2: r2.status, list: list.body });
  check("…and it reads as subscription_lapsed, past due", A.reason(r2) === "subscription_lapsed" && /past due/.test(plain(A.html(r2))), r2.body);
  const ended = await user("u-ended", "pro", "active", NOW - 86_400_000);
  sql("UPDATE subscriptions SET cancel_at_period_end = 1 WHERE user_id = 'u-ended'");
  const r3 = await call("POST", "/api/alerts/rules", { cookie: ended, body: {} });
  check("a plan set to end, past its period: subscription_lapsed", A.reason(r3) === "subscription_lapsed" && r3.body.subscription_status === "canceled", r3.body);
  const hook = await call("POST", "/api/alerts/channels", { cookie: lapsed, body: { kind: "webhook", destination: "https://hooks.example.com/x" } });
  check("a lapsed Pro asking for a Plus feature is told about the Plus plan, not only that Pro lapsed", hook.status === 402 && !(hook.body.required_tier === "plus" && A.reason(hook) === "subscription_lapsed"), hook.body);
  const kPro = await call("POST", "/api/keys", { cookie: canceled, body: {} });
  const plusEnded = await user("u-plus-ended", "plus", "canceled");
  const kPlus = await call("POST", "/api/keys", { cookie: plusEnded, body: {} });
  check("API key: a lapsed Plus reads as lapsed; a lapsed Pro, which never had keys, as not on the plan", A.reason(kPlus) === "subscription_lapsed" && A.reason(kPro) === "tier_required", { kPlus: kPlus.body, kPro: kPro.body });
}

// ---- 8. Billing lookup failing: paid features fail closed, public reads unaffected ---------
{
  failLookups = true;
  const paid = await call("POST", "/api/alerts/rules", { cookie: plusCookie, body: {} });
  const more = [await call("POST", "/api/keys", { cookie: plusCookie, body: {} }), await call("POST", "/api/watched-wallets", { cookie: plusCookie, body: { wallet: ADDR(9) } })];
  const pub = await call("GET", "/api/v1/assets");
  failLookups = false;
  check("subscription lookup failing: a paid feature is not allowed (fails closed)", paid.status === 0 || paid.status >= 400, { status: paid.status, thrown: paid.thrown });
  check("…and public reads are unaffected", pub.status === 200, pub.status);
  check("…and every plan-gated write answers 503 billing_unavailable, rendered as 'Plan check unavailable'",
    [paid, ...more].every((x) => x.status === 503 && A.reason(x) === "billing_unavailable") && /Plan check unavailable/.test(plain(A.html(paid))), [paid, ...more].map((x) => [x.status, x.body]));
}

const failed = results.filter((x) => !x).length;
console.log(`\naccess-refusals-worker: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
