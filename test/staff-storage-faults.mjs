// The staff console's routes while storage fails (#236, #240, #148), through the
// real Worker, in two ways: one table down at a time, and one write failing at a
// time. A change that failed must leave nothing behind and must not have reached
// Stripe or Telegram; one that did reach them must say when its audit record is
// incomplete; Health must not show a check it could not run as passed.
// Synthetic accounts and providers.   node test/staff-storage-faults.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { planBackfill } from "../worker/lib/backfill.js";

let external = [];
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  external.push(u.hostname);
  if (u.hostname === "api.stripe.com") return Response.json({ id: "x_fixture", amount: 100, status: "succeeded" });
  if (u.hostname === "api.telegram.org") return Response.json({ ok: true, result: {} });
  throw new Error("network disabled in test");
};
console.error = console.warn = () => {};   // the Worker logs each injected fault
let pass = 0, fail = 0, faults = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)}`); };
const ORIGIN = "https://defiscoring.com", KEY = "test-session-key", DAY = 864e5, W = (h) => "0x" + h.repeat(20);
const UNTRACKED = new Set(["admin_audit_log", "sessions"]);

async function send([role, method, path, body], { table = null, write = 0 } = {}) {
  const T = Date.now(), db = new D1("./migrations"), run = (q, ...v) => db.db.prepare(q).run(...v);
  for (const [user, w] of [["staff", "a1"], ["customer", "c1"]]) {
    run("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)", user, W(w), user + "@example.invalid");
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "s-" + user, user, W(w), T - 1000, T + DAY, T);
  }
  run("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES ('fx1', 'staff', ?, 'active', 'fixture', 1, 'fixture')", role);
  run("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id, stripe_subscription_id, current_period_end, created_at, updated_at) VALUES ('customer', 'plus', 'active', 'cus_x', 'sub_x', ?, 1, 1)", T + 9 * DAY);
  run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, is_active, created_at, updated_at) VALUES ('r1', 'customer', ?, 'health_factor', '{}', 1, 1, 1)", W("c1"));
  run("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c1', 'customer', 'telegram', '1', 1, 1)");
  run("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d1', 'r1', 'c1', 'customer', ?, 'failed', '{\"subject\":\"Alert\",\"text\":\"Synthetic alert\"}'), ('d2', 'r1', 'c1', 'customer', 1000, 'sending', '{}')", T);
  run("INSERT INTO chatbot_leads (email, consented_at, last_seen_at) VALUES ('lead@example.invalid', 1, 1)");
  await planBackfill({ HEALTH_DB: db }, { id: "bf", source_id: "fixture-prices", adapter: "fixture", partitions: ["a"], pages_hint: 1, pages_per_invocation: 1 });
  const names = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name).filter((n) => !UNTRACKED.has(n));
  const snapshot = () => names.map((n) => JSON.stringify(db.db.prepare(`SELECT * FROM "${n}"`).all()));
  const before = snapshot(), seen = new Set();
  let writes = 0, sentBefore = null;
  external = [];
  const boom = () => { sentBefore ??= external.length; throw new Error("D1_ERROR INTERNAL-DETAIL"); };
  const wrap = (stmt, sql) => new Proxy(stmt, { get(o, k) {
    const down = table && new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+${table}\\b`, "i").test(sql), isWrite = /^\s*(INSERT|UPDATE|DELETE)/i.test(sql);
    if (k === "raw_") return o;
    if (k === "down_") return down;
    if (k === "write_") return isWrite;
    if (k === "bind") return (...a) => wrap(o.bind(...a), sql);
    if (["run", "all", "first"].includes(k)) return async (...a) => (down || (isWrite && ++writes === write) ? boom() : o[k](...a));
    const v = o[k]; return typeof v === "function" ? v.bind(o) : v;
  } });
  const HEALTH_DB = new Proxy(db, { get(t, k) {
    if (k === "prepare") return (sql) => { for (const m of sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_0-9]+)/gi)) seen.add(m[1]); return wrap(t.prepare(sql), sql); };
    if (k === "batch") return async (list) => (list.some((s) => s.down_) || (list.some((s) => s.write_) && ++writes === write) ? boom() : t.batch(list.map((s) => s.raw_)));
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const env = { HEALTH_DB, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, AUDIT_ENV: "test", AUTHZ_MODE: "roles", STRIPE_SECRET_KEY: "sk_test_fixture_stub_only", TELEGRAM_BOT_TOKEN: "000000:fixture" };
  const res = await worker.fetch(new Request(ORIGIN + "/api/admin" + path, { method, headers: { origin: ORIGIN, "content-type": "application/json", cookie: "ds_session=" + signSessionToken("s-staff", KEY) }, body: body && JSON.stringify(body) }), env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text(), after = snapshot(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, seen, writes, changed: names.filter((_, i) => before[i] !== after[i]), external: [...external], sentBefore };
}

const reason = "storage fault fixture";
const READS = [["support", "GET", "/users"], ["support", "GET", "/users/customer"], ["support", "GET", "/subscriptions"], ["support", "GET", "/alerts/deliveries"], ["support", "GET", "/leads"], ["owner", "GET", "/audit"], ["infra_operator", "GET", "/backfill/bf"]];
const CHANGES = [
  ["support", "PATCH", "/users/customer", { suspended: true, reason }], ["support", "PATCH", "/users/customer", { note: "n" }], ["owner", "PATCH", "/users/customer", { is_admin: true, reason }],
  ["support", "POST", "/subscriptions/customer/cancel", { reason }], ["support", "POST", "/subscriptions/customer/refund", { chargeId: "ch_x", reason }], ["support", "PATCH", "/subscriptions/customer", { tier: "pro", reason }],
  ["support", "POST", "/alerts/deliveries/d1/replay", {}], ["support", "POST", "/alerts/deliveries/d2/reconcile", { outcome: "not_delivered", reason }],
  ["support", "PATCH", "/leads/lead@example.invalid", { optOut: true }], ["support", "DELETE", "/leads/lead@example.invalid", { reason }],
  ["infra_operator", "POST", "/backfill/bf/start", { reason }],
];
const label = ([, m, p, b]) => `${m} ${p}${b ? " " + Object.keys(b).filter((k) => k !== "reason").join() : ""}`;
const refused = (r) => r.status >= 500 && !r.text.includes("INTERNAL-DETAIL") && !r.changed.length && !r.external.length;

for (const route of [...READS, ...CHANGES]) {
  const fine = await send(route);
  check(`${label(route)}: works while storage works`, fine.status === 200 && (route[1] === "GET" || fine.writes > 0), fine);
  for (const table of fine.seen) {
    const r = await send(route, { table }); faults++;
    check(`${label(route)}, ${table} down: an error, nothing changed, nothing sent`, refused(r), r);
  }
  if (route[1] === "GET") continue;
  for (let write = 1; write <= fine.writes; write++) {
    const r = await send(route, { write }); faults++;
    // Once Stripe or Telegram has acted, an error would invite a second refund.
    if (r.sentBefore) check(`${label(route)}, write ${write} fails after the provider acted: says so, and that the audit record is incomplete`, r.status === 200 && r.json.success === true && r.json.audit === "intent_only" && r.external.length === 1 && !r.text.includes("INTERNAL-DETAIL"), r);
    else check(`${label(route)}, write ${write} fails: an error, nothing changed, nothing sent`, refused(r), r);
  }
}
{
  const route = ["infra_operator", "POST", "/retention/run", { reason }], fine = await send(route);
  check("retention: works while storage works, and mentions no audit gap", fine.json?.success === true && !("audit" in fine.json), fine);
  for (let write = 1; write <= fine.writes; write++) {
    const r = await send(route, { write }); faults++;
    check(`retention, write ${write} of ${fine.writes} fails: refused, or not a success, or an incomplete audit record`,
      !r.text.includes("INTERNAL-DETAIL") && (write === 1 ? refused(r) : write === fine.writes ? r.json.success === true && r.json.audit === "intent_only" : r.json.success === false), r);
  }
}
{
  const route = ["owner", "GET", "/health"], fine = await send(route), telegram = (r) => r.json.channels.find((c) => c.channel === "telegram");
  check("health: the fixture's channel is failing, and nothing is unread", telegram(fine).status === "failing" && !fine.text.includes("could not be read"), fine.json);
  for (const table of ["alert_deliveries", "alert_channels"]) {
    const r = await send(route, { table }); faults++;
    check(`health, ${table} down: the channel is unknown with no counts, never idle, and a warning says so`,
      r.status === 200 && telegram(r).status === "unknown" && telegram(r).last_7d === null && r.json.channels[0].status === "not_configured" && r.json.warnings.some((w) => /could not be read.*delivery history/.test(w)), r.json);
  }
  for (const [table, field, name] of [["health_scores", "scores_last_24h", "scores of the last 24h"], ["alert_rules", "active_alert_rules", "active alert rules"]]) {
    const r = await send(route, { table }); faults++;
    check(`health, ${table} down: the count is null and a warning names it`, r.json.jobs[field] === null && r.json.warnings.some((w) => w.includes("could not be read") && w.includes(name)), r.json);
  }
}
console.log(`\n${faults} faults over ${READS.length + CHANGES.length + 2} routes. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
