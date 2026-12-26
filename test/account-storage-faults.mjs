// The account routes while one table at a time cannot be read or written (#127,
// #255, #1043), through the real Worker. An answer may be an error, or may say
// which part is unknown. It may never state something false: an empty list, a
// used quota of 0, a finished sign-out or a finished deletion.
// Synthetic account, no network.   node test/account-storage-faults.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";

globalThis.fetch = async () => { throw new Error("network disabled in test"); };
console.error = console.warn = () => {};   // the Worker logs each injected fault
let pass = 0, fail = 0, cells = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)}`); };
const ORIGIN = "https://defiscoring.com", KEY = "test-session-key", T = Date.now(), DAY = 864e5, W = (h) => "0x" + h.repeat(20);

function world(broken) {
  const db = new D1("./migrations"), run = (q, ...v) => db.db.prepare(q).run(...v);
  run("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES ('ua', ?, 'a@example.invalid', 1, 1)", W("a1"));
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('sa', 'ua', ?, ?, ?, ?)", W("a1"), T - 1000, T + DAY, T);
  run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES ('ua', 'plus', 'active', ?, 1, 1)", T + 9 * DAY);
  for (const w of ["a1", "a2"]) run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('ua', ?, '', '', 1, 1)", W(w));
  run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES ('ww1', 'ua', ?, 1)", W("d1"));
  run("INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at, verified_at) VALUES ('ch1', 'ua', 'email', 'a@example.invalid', 'x', 1, 1, 2)");
  run(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, created_at, updated_at) VALUES ('r1', 'ua', ?, 'score_change', '{"delta":10}', '["email"]', 1, 1, 1)`, W("a1"));
  const seen = new Set(), state = { broken };
  const hit = (sql) => state.broken && new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+${state.broken}\\b`, "i").test(sql);
  const boom = async () => { throw new Error("D1_ERROR INTERNAL-DETAIL"); };
  const dead = { bind: () => dead, first: boom, all: boom, run: boom };
  const HEALTH_DB = new Proxy(db, { get(t, p) {
    if (p === "prepare") return (sql) => { for (const m of sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/gi)) seen.add(m[1]); return hit(sql) ? dead : t.prepare(sql); };
    if (p === "batch") return async (list) => (list.includes(dead) ? boom() : t.batch(list));
    const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const env = { HEALTH_DB, DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN,
    GOOGLE_SA_EMAIL: "a@example.invalid", GMAIL_SENDER: "b@example.invalid", GOOGLE_SA_PRIVATE_KEY: "synthetic" };  // mail is set up, or no e-mail channel can be added
  const call = async (method, path, body) => {
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { origin: ORIGIN, "content-type": "application/json", cookie: "ds_session=" + signSessionToken("sa", KEY) }, body: body && JSON.stringify(body) }), env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json, cookie: res.headers.get("set-cookie") };
  };
  return { db, call, seen, state };
}

const ROUTES = [
  ["GET", "/api/auth/me"], ["GET", "/api/auth/identities"], ["POST", "/api/auth/sessions/revoke-all", {}], ["POST", "/api/auth/logout", {}], ["GET", "/api/quota"],
  ["GET", "/api/keys"], ["POST", "/api/keys", { name: "n" }], ["GET", "/api/wallets"], ["DELETE", "/api/wallets/" + W("a2")], ["PATCH", "/api/wallets/" + W("a2"), { label: "x" }],
  ["GET", "/api/watched-wallets"], ["POST", "/api/watched-wallets", { wallet: W("d2"), label: "p" }], ["PUT", "/api/watched-wallets/ww1", { label: "x" }], ["DELETE", "/api/watched-wallets/ww1"],
  ["GET", "/api/alerts/rules"], ["POST", "/api/alerts/rules", { kind: "score_change", params: { delta: 10 }, channels: ["email"], wallet_address: W("a1") }], ["PUT", "/api/alerts/rules/r1", { params: { delta: 5 } }], ["DELETE", "/api/alerts/rules/r1"],
  ["GET", "/api/alerts/channels"], ["POST", "/api/alerts/channels", { kind: "email", destination: "b@example.invalid" }], ["DELETE", "/api/alerts/channels/ch1"], ["GET", "/api/alerts/deliveries"],
  ["GET", "/api/account/export"], ["POST", "/api/account/delete", { confirm: "DELETE" }],
];
// Routes that may answer in part, and how each must say so.
const PARTIAL = {
  "/api/quota": (r) => r.status === 200 && r.json.complete === false,
  "/api/account/export": (r) => r.status === 200 && r.json.complete === false && r.json.unavailable.length > 0,
  "/api/account/delete": (r) => r.status === 207 && r.json.success === false && Object.keys(r.json.errors).length > 0,
};
for (const [method, path, body] of ROUTES) {
  const w = world(null), fine = await w.call(method, path, body);
  check(`${method} ${path}: works while every table can be read`, fine.status >= 200 && fine.status < 300 && fine.status !== 207, fine);
  for (const table of w.seen) {
    const x = world(table), r = await x.call(method, path, body); cells++;
    check(`${method} ${path}, ${table} down: an error, or says what is missing`, (r.status >= 500 || !!PARTIAL[path]?.(r)) && !r.text.includes("INTERNAL-DETAIL"), r);
  }
}
{
  const w = world("sessions"), key = "/api/auth/logout";
  const r = await w.call("POST", key, {});
  check("sign-out that could not end the session: says so and keeps the cookie, so it can be tried again", r.status === 503 && r.json.error === "sign_out_failed" && r.cookie === null, r);
  w.state.broken = null;
  check("…the session does still work", (await w.call("GET", "/api/auth/me")).status === 200);
  const again = await w.call("POST", key, {});
  check("…the second try ends it and clears the cookie", again.status === 200 && /Max-Age=0/.test(again.cookie) && (await w.call("GET", "/api/auth/me")).status === 401, again);
}
console.log(`\n${cells} faults over ${ROUTES.length} routes. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
