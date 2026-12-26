// The Stripe webhook, wallet sign-in and the public routes while storage fails
// (#240, #255, #591), through the real Worker: one table down at a time, then one
// write failing at a time. A webhook may only say "received" once the change is
// stored (Stripe does not send it again), a sign-in may only set a cookie for a
// session that exists, and an unreadable history is not an empty one.
// Synthetic keys and events.   node test/public-storage-faults.mjs
import crypto from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest, signSessionToken } from "../worker/lib/auth.js";

const ORIGIN = "https://defiscoring.com", KEY = "test-session-key", HOOK = "whsec_fixture_only", W = (h) => "0x" + h.repeat(20), DAY = 864e5;
const signer = new Uint8Array(32).fill(7), address = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(signer, false).slice(1))).toString("hex").slice(-40);
const subscription = (status) => ({ id: "sub_x", customer: "cus_x", status, metadata: { user_id: "ua" }, items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor((Date.now() + DAY) / 1000) }] } });
let stripeStatus = "active";
globalThis.fetch = async (input) => {
  if (new URL(typeof input === "string" ? input : input.url).hostname === "api.stripe.com") return Response.json(subscription(stripeStatus));
  throw new Error("network disabled in test");
};
console.error = console.warn = () => {};   // the Worker logs each injected fault
let pass = 0, fail = 0, faults = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)}`); };

function world() {
  const db = new D1("./migrations"), run = (q, ...v) => db.db.prepare(q).run(...v), T = Date.now();
  run("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES ('ua', ?, 'a@example.invalid', 1, 1)", W("a1"));
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('sa', 'ua', ?, ?, ?, ?)", W("a1"), T - 1000, T + DAY, T);
  run("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id, stripe_subscription_id, created_at, updated_at) VALUES ('ua', 'plus', 'active', 'cus_x', 'sub_x', 1, 1)");
  const w = { db, seen: new Set(), table: null, write: 0, writes: 0 };
  const boom = () => { throw new Error("D1_ERROR INTERNAL-DETAIL"); };
  const wrap = (stmt, sql) => new Proxy(stmt, { get(o, k) {
    const down = w.table && new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+${w.table}\\b`, "i").test(sql), isWrite = /^\s*(INSERT|UPDATE|DELETE)/i.test(sql);
    if (k === "raw_") return o;
    if (k === "down_") return down;
    if (k === "write_") return isWrite;
    if (k === "bind") return (...a) => wrap(o.bind(...a), sql);
    if (["run", "all", "first"].includes(k)) return async (...a) => (down || (isWrite && ++w.writes === w.write) ? boom() : o[k](...a));
    const v = o[k]; return typeof v === "function" ? v.bind(o) : v;
  } });
  const HEALTH_DB = new Proxy(db, { get(t, k) {
    if (k === "prepare") return (sql) => { for (const m of sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+(?!SET\b)([a-z_0-9]+)/gi)) w.seen.add(m[1]); return wrap(t.prepare(sql), sql); };
    if (k === "batch") return async (list) => (list.some((s) => s.down_) || (list.some((s) => s.write_) && ++w.writes === w.write) ? boom() : t.batch(list.map((s) => s.raw_)));
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const env = { HEALTH_DB, DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, STRIPE_SECRET_KEY: "sk_test_fixture_stub_only", STRIPE_WEBHOOK_SECRET: HOOK, STRIPE_PRICE_ID_PRO: "price_pro" };
  w.send = async (method, path, body, headers = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, body: typeof body === "object" ? JSON.stringify(body) : body }), env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* an image or a page */ }
    return { status: res.status, text, json, cookie: res.headers.get("set-cookie"), cache: res.headers.get("cache-control") };
  };
  w.row = (sql, ...v) => db.db.prepare(sql).get(...v);
  w.fault = (f) => { w.seen.clear(); w.writes = 0; w.table = f.table ?? null; w.write = f.write ?? 0; };
  return w;
}
// Runs a request without a fault, then once per table and once per write.
async function sweep(prepare, request, judge) {
  const w = world(), ready = await prepare?.(w); w.fault({});
  const fine = await request(w, ready), seen = [...w.seen], writes = w.writes;
  judge(fine, w, null);
  for (const f of [...seen.map((table) => ({ table })), ...Array.from({ length: writes }, (_, i) => ({ write: i + 1 }))]) {
    const x = world(), r2 = await prepare?.(x); x.fault(f); faults++;
    const r = await request(x, r2); x.fault({});
    await judge(r, x, f.table ? `${f.table} down` : `write ${f.write} of ${writes} fails`, r2);
  }
}

/* ---------- the Stripe webhook ---------- */
for (const [type, object, now, stored] of [
  ["checkout.session.completed", { metadata: { user_id: "ua" }, customer: "cus_x", subscription: "sub_x" }, "active", (r) => r.status === "active" && r.tier === "pro"],
  ["customer.subscription.deleted", subscription("canceled"), "canceled", (r) => r.status === "canceled"],
  ["invoice.payment_failed", { customer: "cus_x", subscription: "sub_x" }, "past_due", (r) => r.status === "past_due"],
]) {
  stripeStatus = now;
  const deliver = (w) => {
    const raw = JSON.stringify({ id: "evt_1", type, data: { object } }), ts = Math.floor(Date.now() / 1000);
    return w.send("POST", "/api/webhooks/stripe", raw, { "stripe-signature": `t=${ts},v1=${crypto.createHmac("sha256", HOOK).update(`${ts}.${raw}`).digest("hex")}` });
  };
  const applied = (w) => stored(w.row("SELECT tier, status FROM subscriptions WHERE user_id = 'ua'"));
  await sweep(null, deliver, async (r, w, fault) => {
    if (!fault) return check(`${type}: received and stored`, r.status === 200 && applied(w), r);
    check(`${type}, ${fault}: "received" only when it is stored`, r.status === 200 ? applied(w) : r.status >= 500 && !applied(w), r);
    if (r.status >= 500) check(`${type}, ${fault}: Stripe's next try stores it`, (await deliver(w)).status === 200 && applied(w));
  });
}

/* ---------- wallet sign-in ---------- */
const siwe = async (w) => {
  const n = (await w.send("GET", "/api/auth/nonce?address=" + address)).json;
  const message = ["defiscoring.com wants you to sign in with your Ethereum account:", n.address_checksum, "", "Sign in to DeFi Scoring.", "", "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + n.nonce, "Issued At: " + new Date().toISOString().replace(/\.\d{3}Z$/, "Z")].join("\n");
  const s = secp256k1.sign(eip191Digest(message), signer);
  return { message, signature: "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16) };
};
const verify = (w, signed) => w.send("POST", "/api/auth/verify", signed);
await sweep(siwe, verify, async (r, w, fault) => {
  if (!fault) return check("sign-in: sets a cookie", r.status === 200 && !!r.cookie, r);
  check(`sign-in, ${fault}: a server error, not a refusal, and no cookie`, r.status >= 500 && !r.cookie && !r.text.includes("INTERNAL-DETAIL"), r);
  const again = await verify(w, await siwe(w));
  check(`sign-in, ${fault}: the next try works, with one account`, again.status === 200 && !!again.cookie && w.row("SELECT COUNT(*) AS n FROM users WHERE primary_wallet = ?", address).n === 1, again);
});
await sweep(null, (w) => w.send("GET", "/api/auth/nonce?address=" + address), (r, w, fault) => check(`nonce${fault ? ", " + fault : ""}`, fault ? r.status >= 500 && !r.json.nonce : r.status === 200, r));

/* ---------- public routes ---------- */
const member = { cookie: "ds_session=" + signSessionToken("sa", KEY) };
const plain = (fault, r) => (fault ? r.status >= 500 && !r.text.includes("INTERNAL-DETAIL") : r.status === 200);
const unavailable = (fault, r) => r.status === 200 && /unavailable|could not be read/i.test(r.text) === !!fault && (!fault || r.cache === "no-store");
for (const [method, path, body, headers, judge] of [
  ["GET", "/api/votes/aave", undefined, {}, plain], ["POST", "/api/votes/aave", { wallet: W("a1"), vote: 1 }, {}, plain],
  ["GET", "/api/watchlist/" + W("a1"), undefined, {}, plain], ["PUT", "/api/watchlist/" + W("a1"), { items: [{ item: "aave", kind: "protocol" }] }, {}, plain],
  ["POST", "/api/chatbot/consent", { email: "z@example.invalid", consent: true }, {}, plain],
  ["GET", `/api/health-score/${W("a1")}/history`, undefined, {}, plain], ["GET", `/api/health-score/${W("a1")}/history`, undefined, member, plain],
  ["GET", `/badge/${W("a1")}.svg`, undefined, {}, unavailable], ["GET", `/card/${W("a1")}.svg`, undefined, {}, unavailable],
]) await sweep(null, (w) => w.send(method, path, body, headers), (r, w, fault) => check(`${method} ${path.replace(/0x\w+/, "{wallet}")}${headers.cookie ? " (member)" : ""}${fault ? ", " + fault : ""}`, judge(fault, r), r));

console.log(`\n${faults} faults. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
