// DSAR erasure: prove wallet ownership via SIWE, then erase everything.
import { D1, KV } from "./d1.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import worker from "../worker/index.js";

const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function keyFor(n) { return new Uint8Array(32).fill(n); }
function addrFor(n) {
  const pub = secp256k1.getPublicKey(keyFor(n), false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1))).toString("hex").slice(-40);
}
function sign(msg, n) {
  const s = secp256k1.sign(eip191Digest(msg), keyFor(n));
  return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0");
}
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
function siwe(address, nonce) {
  return [
    "defiscoring.com wants you to sign in with your Ethereum account:", address, "",
    "Sign in.", "", "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1",
    "Nonce: " + nonce, "Issued At: " + iso(Date.now()),
  ].join("\n");
}

const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  SESSION_HMAC_KEY: "k",
  ALLOWED_ORIGINS: ORIGIN,
};
let COOKIE = null;
async function call(method, path, body) {
  const h = { origin: ORIGIN };
  if (body) h["content-type"] = "application/json";
  if (COOKIE) h.cookie = COOKIE;
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }),
    env, { waitUntil() {} });
  const sc = res.headers.get("set-cookie");
  if (sc) COOKIE = sc.split(";")[0];
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { __raw: t.slice(0, 120) }; }
  return { status: res.status, json: j, setCookie: sc };
}

(async () => {
  const A = addrFor(51);
  const n = await call("GET", "/api/auth/nonce?address=" + A);
  const m = siwe(n.json.address_checksum, n.json.nonce);
  await call("POST", "/api/auth/verify", { message: m, signature: sign(m, 51) });
  let uid = (await env.HEALTH_DB.prepare("SELECT id FROM users WHERE primary_wallet=?").bind(A).first()).id;

  await env.HEALTH_DB.prepare(
    "INSERT INTO alert_rules (id,user_id,wallet_address,kind,params_json,channels_json,is_active,cooldown_secs,created_at,updated_at)" +
    " VALUES ('r9',?,?,'price','{}','[\"email\"]',1,60,1,1)").bind(uid, A).run();
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet,score,computed_at) VALUES (?,700,1)").bind(A).run();

  // Not signed in → 401, not 503.
  const saved = COOKIE; COOKIE = null;
  const anon = await call("POST", "/api/account/delete");
  check("anonymous DSAR delete is 401 (was an unconditional 503)", anon.status === 401, anon);
  COOKIE = saved;

  // A plan that would be charged again: nothing is erased, the session stays.
  const left = async () => (await Promise.all(["users", "sessions", "wallet_connections", "alert_rules", "subscriptions", "health_scores"].map(
    async (t) => (await env.HEALTH_DB.prepare(`SELECT COUNT(*) c FROM ${t}`).first()).c))).join();
  const DAY = 86400_000;
  const plan = (status, o = {}) => env.HEALTH_DB.prepare(
    "UPDATE subscriptions SET tier='pro', stripe_customer_id='cus_1', stripe_subscription_id='sub_1', status=?, cancel_at_period_end=?, current_period_end=?, metadata=? WHERE user_id=?"
  ).bind(status, o.cancelled ? 1 : 0, Date.now() + (o.days ?? 20) * DAY, JSON.stringify({ stripe_status: o.stripe || status }), uid).run();
  const before = await left();
  const refused = [];
  for (const [what, status, o] of [["active", "active"], ["trialing", "trialing"], ["payment overdue", "past_due"], ["unpaid at Stripe", "incomplete", { stripe: "unpaid" }], ["paused at Stripe", "incomplete", { stripe: "paused" }], ["renewal not reported yet", "active", { days: -1 }]]) {
    await plan(status, o);
    const r = await call("POST", "/api/account/delete");
    if (r.status !== 409 || r.json.error !== "subscription_active" || r.setCookie || await left() !== before) refused.push([what, r.status, r.json, await left()]);
    else if (!/would go on being charged, so nothing was deleted\. .*Manage subscription/.test(r.json.message) || r.json.portal_endpoint !== "/api/billing/portal") refused.push([what, r.json]);
  }
  check("a plan that would be charged again: 409, says why and where to cancel, and nothing is erased", before === "1,1,1,1,1,1" && !refused.length, { before, refused });
  check("the person is still signed in after the refusal", (await call("GET", "/api/auth/me")).status === 200);
  const prepare = env.HEALTH_DB.prepare;
  env.HEALTH_DB.prepare = function (sql) { if (/FROM subscriptions WHERE user_id/.test(sql)) throw new Error("D1_ERROR: fixture"); return prepare.call(this, sql); };
  const blind = await call("POST", "/api/account/delete");
  env.HEALTH_DB.prepare = prepare;
  check("a subscription that cannot be read: 503, and nothing is erased", blind.status === 503 && blind.json.error === "subscription_check_unavailable" && await left() === before, blind);

  // Already cancelled, and running until the end of the paid period.
  await plan("active", { cancelled: true });
  const del = await call("POST", "/api/account/delete");
  check("signed-in DSAR delete succeeds, at once for a plan that is already cancelled", del.status === 200 && del.json.success, del.json);
  check("DSAR delete reports what it erased",
    del.json.deleted?.users === 1 && del.json.deleted?.alert_rules === 1 &&
    del.json.deleted?.health_scores === 1, del.json.deleted);
  check("DSAR delete clears the session cookie", /Max-Age=0/.test(del.setCookie || ""), del.setCookie);

  for (const [t, sql] of [
    ["users", "SELECT COUNT(*) c FROM users"],
    ["sessions", "SELECT COUNT(*) c FROM sessions"],
    ["wallet_connections", "SELECT COUNT(*) c FROM wallet_connections"],
    ["alert_rules", "SELECT COUNT(*) c FROM alert_rules"],
    ["subscriptions", "SELECT COUNT(*) c FROM subscriptions"],
    ["health_scores", "SELECT COUNT(*) c FROM health_scores"],
  ]) {
    const r = await env.HEALTH_DB.prepare(sql).first();
    check(`${t} fully erased`, r.c === 0, r);
  }

  const after = await call("GET", "/api/auth/me");
  check("session no longer resolves after erasure", after.status === 401, after.json);

  // Nothing would be charged: Free, never paid, ended, a plan set by hand.
  const kept = [];
  for (const [what, set] of [
    ["Free", null], ["never paid", () => plan("incomplete")], ["first payment expired", () => plan("incomplete", { stripe: "incomplete_expired" })], ["ended", () => plan("canceled")],
    ["set by hand", (id) => env.HEALTH_DB.prepare("UPDATE subscriptions SET tier='plus', status='active' WHERE user_id=?").bind(id).run()],
  ]) {
    COOKIE = null;
    const again = await call("GET", "/api/auth/nonce?address=" + A), text = siwe(again.json.address_checksum, again.json.nonce);
    await call("POST", "/api/auth/verify", { message: text, signature: sign(text, 51) });
    uid = (await env.HEALTH_DB.prepare("SELECT id FROM users WHERE primary_wallet=?").bind(A).first()).id;
    if (set) await set(uid);
    const r = await call("POST", "/api/account/delete");
    if (r.status !== 200 || !r.json.success || (await env.HEALTH_DB.prepare("SELECT COUNT(*) c FROM users").first()).c !== 0) kept.push([what, r.status, r.json]);
  }
  check("an account that nothing is charged for is deleted at once", !kept.length, kept);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
