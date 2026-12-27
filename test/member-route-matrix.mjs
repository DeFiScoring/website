// Every private member route × every caller who may not use it (#226 to #234,
// #847, #1024, #822). Driven by the route tables themselves, through the real
// Worker: a route added without a row here fails the suite.
//
// Callers without a usable session: none, a forged cookie, an expired session,
// one that was signed out, and a suspended account. Then another member, signed
// in, who names the first member's records. For each: refused, nothing written,
// and no private text of the first member in the answer. Another member's answer
// is also the same as for a record that never existed.
//
// Last, storage that fails after the session check: the answer must be an error.
// An empty list or "not found" would be a false statement (#1043).
//
// The owner calls every route too, on a fresh copy, so that a wrong path cannot
// pass as a refusal. Synthetic accounts only.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { ACCOUNT_RISK_ROUTES, SAVED_VIEW_ROUTES, PORTFOLIO_RISK_ROUTES, PORTFOLIO_ROUTES, REPORT_RECORD_ROUTES } from "../worker/handlers/v1/index.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700))); };
globalThis.fetch = async () => { throw new Error("network disabled in test"); };
const KEY = "test-session-key", ORIGIN = "https://defiscoring.com", NOW = Date.now(), DAY = 864e5, SECRET = "PRIVATE-A";
const rid = (p, c) => `${p}_${c.repeat(26)}`;
const W = (h) => "0x" + h.repeat(20);
const ID = { portfolio: rid("prt", "a"), report: "rpt_" + "a".repeat(26), run: "run_a", asset: rid("ast", "1"), book: "bk_a" };
const FLAGS = { ACCOUNT_RISK_API_ENABLED: "true", SAVED_VIEWS_API_ENABLED: "true", PORTFOLIO_RISK_API_ENABLED: "true", PORTFOLIO_API_ENABLED: "true", REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" };

async function world() {
  const db = new D1("./migrations"), run = (q, ...v) => db.db.prepare(q).run(...v);
  for (const [u, w] of [["usr_a", "a1"], ["usr_b", "b1"], ["usr_s", "c1"]]) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(w));
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, W(w), NOW - DAY, NOW + DAY, NOW);
    run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'active', ?, 1, 1)", u, NOW + 40 * DAY);
    run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES (?, ?, '', '', 1, 1)", u, W(w));
    run("INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at, verified_at) VALUES (?, ?, 'email', ?, ?, 1, 1, 2)", "ch_" + u.slice(-1), u, u + "@example.invalid", u === "usr_a" ? SECRET : "own");
  }
  run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, '', '', 1, 1)", W("a2"));
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_old', 'usr_a', ?, 1, ?, 1)", W("a1"), NOW - 1);
  run("UPDATE users SET suspended_at = 5 WHERE id = 'usr_s'");
  run("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, 'usr_a', ?, 'USD', 1, 1)", ID.portfolio, SECRET);
  run("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, 'usr_b', 'own', 'USD', 1, 1)", rid("prt", "b"));
  run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES ('src_a', ?, 'file', ?, ?, 1)", ID.portfolio, SECRET, SECRET);
  run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES (?, ?, 'src_a', 'preview', ?, 1)", ID.run, ID.portfolio, JSON.stringify({ note: SECRET, ok: true, positions: [], needs_choice: [], warnings: [] }));
  run(`INSERT INTO report_records (id, owner_user_id, record_schema, type, subject_type, subject_id, inputs_json, snapshot_schema, snapshot_json, content_hash, created_at, expires_at)
       VALUES (?, 'usr_a', 'report-record/1', 'asset', 'asset', ?, '{}', 'x', ?, ?, ?, ?)`, ID.report, ID.asset, JSON.stringify({ note: SECRET }), "sha256:" + "a".repeat(64), new Date(NOW - DAY).toISOString(), new Date(NOW + DAY).toISOString());
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, ...FLAGS };
  const call = async (method, path, { cookie, body, headers = {} } = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { origin: ORIGIN, "content-type": "application/json", ...(cookie ? { cookie: "ds_session=" + cookie } : {}), ...headers },
      body: method === "GET" || body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {}, passThroughOnException() {} });
    return { status: res.status, text: await res.text() };
  };
  const a = signSessionToken("ses_a", KEY), ids = { ...ID };
  const make = async (path, body, pick, headers) => { const r = await call("POST", path, { cookie: a, body, headers }); let v; try { v = pick(JSON.parse(r.text)); } catch { /* below */ } if (v && r.status < 300) return v; throw new Error(`fixture ${path}: ${r.status} ${r.text}`); };
  ids.list = await make("/api/v1/watchlists/assets", { name: SECRET }, (j) => j.list.list_id);
  ids.view = await make("/api/v1/views", { kind: "watchlist", name: SECRET, params: {}, pin_mode: "live" }, (j) => (j.view || j).id);
  ids.rule = rid("sar", "a");
  const cols = db.db.prepare("SELECT name, \"notnull\" AS nn, dflt_value AS d, type FROM pragma_table_info('subject_alert_rules')").all();
  const rule = { id: ids.rule, user_id: "usr_a", target_type: "asset", target_id: ids.asset, metric: "coverage", comparator: "below", trigger_level: 80, clear_level: 85, channels_json: '["ch_a"]', status: "active", created_at: 1, updated_at: 1, metric_label: SECRET };
  for (const c of cols) if (c.nn && c.d === null && !(c.name in rule)) rule[c.name] = c.type === "TEXT" ? "{}" : 1;
  run(`INSERT INTO subject_alert_rules (${Object.keys(rule).join()}) VALUES (${Object.keys(rule).map(() => "?").join()})`, ...Object.values(rule));
  run("INSERT INTO portfolio_lookthrough_runs (id, portfolio_id, " + needed(db, "portfolio_lookthrough_runs").cols + ") VALUES ('ltr_a', ?, " + needed(db, "portfolio_lookthrough_runs").marks + ")", ID.portfolio, ...needed(db, "portfolio_lookthrough_runs").values);
  ids.event = "sae_a";
  if (db.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'subject_alert_events'").get()) {
    run("INSERT INTO subject_alert_events (id, rule_id, type, at, event_json, created_at) VALUES (?, ?, 'fired', ?, ?, ?)", ids.event, ids.rule, NOW - DAY, JSON.stringify({ id: ids.event, type: "fired", at: NOW - DAY, note: SECRET }), NOW - DAY);
  }
  ids.scenario = "scn_" + "a".repeat(32);
  run("INSERT INTO scenario_runs (id, user_id, portfolio_id, lookthrough_run_id, contract_version, run_json, created_at) VALUES (?, 'usr_a', ?, 'ltr_a', '1', ?, 1)", ids.scenario, ID.portfolio, JSON.stringify({ note: SECRET }));
  // Made through the routes themselves, so that they are what a member really has.
  const book = `/api/v1/portfolios/${ID.portfolio}`;
  await make(`${book}/members`, { op: "join", chain: 1, address: W("a1"), source: "linked" }, (j) => j, { "if-match": '"0"' });
  await make(`${book}/members`, { op: "join", chain: 1, address: W("a2"), source: "linked" }, (j) => j, { "if-match": '"1"' }); // the change to revert
  ids.job = await make(`${book}/snapshots`, {}, (j) => j.job.job_id);
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name).filter((t) => t !== "sessions");
  const digest = () => JSON.stringify(tables.map((t) => db.db.prepare(`SELECT * FROM "${t}"`).all()));
  return { db, env, call, ids, digest, first: digest(), a };
}
function needed(db, table) {
  const cols = db.db.prepare(`SELECT name, "notnull" AS nn, dflt_value AS d, type FROM pragma_table_info('${table}')`).all().filter((c) => c.nn && c.d === null && !["id", "portfolio_id"].includes(c.name));
  return { cols: cols.map((c) => c.name).join(), marks: cols.map(() => "?").join(), values: cols.map((c) => (c.type !== "TEXT" ? 1 : /_json$/.test(c.name) ? "{}" : c.name === "currency" ? "USD" : "x")) };
}

/* One row per route: which record each {parameter} names, a body the route accepts, and the owner's expected answer. */
const P = "/api/v1/portfolios/{id}", L = "/api/v1/watchlists/assets", R = "/api/v1/alerts/rules", V = "/api/v1/views", X = "/api/v1/reports";
const RULE = { subject_type: "asset", subject_id: ID.asset, metric: "coverage", comparator: "below", trigger: 80, clear: 85, channels: ["ch_a"] };
const pf = { id: "portfolio" }, imp = { id: "portfolio", run_id: "run" };
const ROWS = {
  "GET /api/v1/portfolios": {}, "POST /api/v1/portfolios": { body: { name: "New" } },
  [`GET ${P}`]: { p: pf }, [`DELETE ${P}`]: { p: pf }, [`GET ${P}/members`]: { p: pf },
  [`POST ${P}/members`]: { p: pf, body: { op: "join", chain: 8453, address: W("a1"), source: "linked" }, h: { "if-match": '"2"' } },
  [`POST ${P}/members/revert`]: { p: pf, body: { seq: 2 }, h: { "if-match": '"2"' } },
  [`POST ${P}/imports`]: { p: pf, body: { format: "csv", text: `chain,contract,quantity\nethereum,${W("e1")},1\n` } },
  [`GET ${P}/imports/{run_id}`]: { p: imp }, [`DELETE ${P}/imports/{run_id}`]: { p: imp }, [`POST ${P}/imports/{run_id}/confirm`]: { p: imp, body: {} },
  [`GET ${P}/snapshots`]: { p: pf }, [`POST ${P}/snapshots`]: { p: pf, body: {} },
  [`GET ${P}/snapshots/{job_id}`]: { p: { id: "portfolio", job_id: "job" } },
  [`GET ${P}/snapshots/{job_id}/report`]: { p: { id: "portfolio", job_id: "job" }, own: [409] }, // nothing has read the snapshot
  "GET /api/v1/portfolio-capacity": {}, "POST /api/v1/portfolio-capacity": { body: { selection: [W("a1")] } },
  [`GET ${P}/lookthrough`]: { p: pf }, [`GET ${P}/lookthrough/runs`]: { p: pf }, [`GET ${P}/concentration`]: { p: pf }, [`GET ${P}/analysis`]: { p: pf, own: [200, 422] },
  "GET /api/v1/scenarios/templates": { public: true },
  "POST /api/v1/scenarios/run": { p: pf, body: { template_id: "peg_loss", template_version: 1, subject: { type: "portfolio", id: "{id}" }, parameters: { asset_id: ID.asset } }, own: [200, 201, 404, 409, 422, 503] },
  "GET /api/v1/scenarios/runs/{id}": { p: { id: "scenario" } },
  [`GET ${L}`]: {}, [`POST ${L}`]: { body: { name: "New" } }, [`POST ${L}/import`]: { body: { source: "local", dry_run: true, items: [{ item: "ABC", kind: "token" }] } },
  [`PATCH ${L}/{list_id}`]: { p: { list_id: "list" }, body: { name: "Mine now" } }, [`DELETE ${L}/{list_id}`]: { p: { list_id: "list" } },
  [`PUT ${L}/{list_id}/items/{asset_id}`]: { p: { list_id: "list", asset_id: "asset" }, body: {}, own: [200, 201, 404, 422, 503] },
  [`DELETE ${L}/{list_id}/items/{asset_id}`]: { p: { list_id: "list", asset_id: "asset" }, own: [200, 204, 404] },
  "GET /api/v1/alerts/metrics": { q: "?subject_type=asset" }, [`GET ${R}`]: {}, [`POST ${R}`]: { body: RULE, own: [201, 400, 503], refuses: true }, [`POST ${R}/dry-run`]: { body: RULE, own: [200, 400, 422, 503] },
  [`PUT ${R}/{id}`]: { p: { id: "rule" }, body: { status: "paused" }, h: { "if-match": "1" }, own: [200, 400] }, [`DELETE ${R}/{id}`]: { p: { id: "rule" }, h: { "if-match": "1" } },
  // The next two arrive with migrations 0071 and 0075 (#1476); `later` rows are used once their route is declared.
  "GET /api/v1/alerts/events": { later: true }, "POST /api/v1/alerts/events/{id}/acknowledge": { later: true, p: { id: "event" }, body: {} },
  "GET /api/v1/alerts/preferences": {}, "PUT /api/v1/alerts/preferences": { body: { timezone: "UTC" }, h: { "if-match": "0" } },
  [`GET ${V}`]: {}, [`POST ${V}`]: { body: { kind: "watchlist", name: "New", params: {}, pin_mode: "live" } },
  [`PATCH ${V}/{id}`]: { p: { id: "view" }, body: { name: "Mine now" } }, [`DELETE ${V}/{id}`]: { p: { id: "view" } }, [`GET ${V}/{id}/changes`]: { p: { id: "view" }, own: [200, 409, 422, 503] },
  [`POST ${X}`]: { body: { request_key: "matrix-key-1", type: "asset", subject: { type: "asset", id: ID.asset } }, own: [201, 400, 404, 409, 422, 503] }, [`GET ${X}`]: {}, [`GET ${X}/verify`]: { public: true },
  // 500 integrity_check_failed: the record was reached, and its made-up hash was noticed.
  [`GET ${X}/{id}`]: { p: { id: "report" }, own: [500] }, [`DELETE ${X}/{id}`]: { p: { id: "report" } }, [`GET ${X}/{id}/download`]: { p: { id: "report" }, q: "?format=json", own: [500] },
  [`POST ${X}/{id}/verify`]: { p: { id: "report" }, body: {}, own: [200, 409, 422, 503] },
};
const declared = [...ACCOUNT_RISK_ROUTES, ...SAVED_VIEW_ROUTES, ...PORTFOLIO_RISK_ROUTES, ...PORTFOLIO_ROUTES, ...REPORT_RECORD_ROUTES].map((r) => `${r.method} ${r.path}`);
check("every declared private route has a row, and every row a route", declared.every((r) => ROWS[r]) && Object.keys(ROWS).every((r) => declared.includes(r) || ROWS[r].later),
  [declared.filter((r) => !ROWS[r]), Object.keys(ROWS).filter((r) => !declared.includes(r) && !ROWS[r].later)]);
for (const r of Object.keys(ROWS)) if (!declared.includes(r)) delete ROWS[r];
check("only routes meant for everyone are left out of the refusals", Object.entries(ROWS).filter(([, r]) => r.public).map(([k]) => k).join() === "GET /api/v1/scenarios/templates,GET /api/v1/reports/verify");

const at = (route, row, ids) => {
  const [method, path] = route.split(" ");
  const put = (s) => s.replace(/\{(\w+)\}/g, (_, k) => ids[row.p[k]]);
  return [method, put(path) + (row.q || ""), { body: row.body && JSON.parse(put(JSON.stringify(row.body))), headers: row.h }];
};
const w = await world(), start = w.digest();
const nobody = { "no cookie": undefined, "a forged cookie": signSessionToken("ses_a", "another-key"), "an expired session": signSessionToken("ses_old", KEY), "a session that was signed out": signSessionToken("ses_gone", KEY), "a suspended account": signSessionToken("ses_s", KEY) };
const b = signSessionToken("ses_b", KEY);
const never = { ...w.ids, portfolio: rid("prt", "z"), report: rid("rpt", "z"), run: "run_z", job: "job_z", list: w.ids.list.slice(0, -4) + "zzzz", view: rid("vw", "z"), rule: rid("sar", "z"), event: "sae_z", scenario: "scn_" + "f".repeat(32) };
let cells = 0;
for (const [route, row] of Object.entries(ROWS)) {
  if (row.public) continue;
  for (const [who, cookie] of Object.entries(nobody)) {
    const [m, path, o] = at(route, row, w.ids), r = await w.call(m, path, { ...o, cookie });
    cells++;
    check(`${route} × ${who}: 401 and nothing written`, r.status === 401 && !r.text.includes(SECRET) && w.digest() === start, r);
  }
  const [m, path, o] = at(route, row, w.ids);
  if (row.p) {
    const r = await w.call(m, path, { ...o, cookie: b }), [m2, path2, o2] = at(route, row, never), z = await w.call(m2, path2, { ...o2, cookie: b });
    const same = (t, ids) => Object.values(ids).reduce((s, v) => s.split(v).join("#"), t).replace(/"(generated_at|as_of|served_at)":"[^"]*"/g, "");
    cells++;
    check(`${route} × another member: refused, nothing written, nothing shown`, [403, 404].includes(r.status) && !r.text.includes(SECRET) && w.digest() === start, r);
    check(`${route} × another member: the same answer as for a record that never existed`, r.status === z.status && same(r.text, w.ids) === same(z.text, never), [r, z]);
    // The first member's record under the other member's own portfolio.
    if (row.p.id === "portfolio" && Object.keys(row.p).length > 1) {
      const [m4, p4, o4] = at(route, row, { ...w.ids, portfolio: rid("prt", "b") }), y = await w.call(m4, p4, { ...o4, cookie: b });
      cells++;
      check(`${route} × another member, through their own portfolio: not found, nothing written, nothing shown`, y.status === 404 && !y.text.includes(SECRET) && w.digest() === start, y);
    }
  } else {
    const x = await world(), before = x.db.db.prepare("SELECT * FROM users WHERE id = 'usr_a'").get(), r = await x.call(m, path, { ...o, cookie: b });
    cells++;
    check(`${route} × another member: only their own records`, (r.status < 500 || (r.status === 503 && (row.own || []).includes(503))) && !r.text.includes(SECRET) && !r.text.includes(x.ids.portfolio) && !(row.refuses && r.status < 300)
      && JSON.stringify(before) === JSON.stringify(x.db.db.prepare("SELECT * FROM users WHERE id = 'usr_a'").get()), r);
  }
  // Storage that fails after the session check: the answer says so. An empty list or a "not found" would be a false statement (#1043).
  const f = await world(), [mf, pf2, of] = at(route, row, f.ids), real = f.db;
  const bad = (sql) => !/\b(sessions|users|subscriptions)\b/.test(sql);
  const failing = { bind: () => failing, first: async () => { throw new Error("D1_ERROR: storage " + SECRET); }, all: async () => { throw new Error("D1_ERROR: storage " + SECRET); }, run: async () => { throw new Error("D1_ERROR: storage " + SECRET); } };
  f.env.HEALTH_DB = { prepare: (sql) => (bad(sql) ? failing : real.prepare(sql)), batch: async (list) => { if (list.includes(failing)) throw new Error("D1_ERROR: storage " + SECRET); return real.batch(list); } };
  const broken = await f.call(mf, pf2, { ...of, cookie: f.a });
  cells++;
  check(`${route} × its owner, storage down: says so, and shows no detail`, broken.status >= 500 && !broken.text.includes(SECRET) && !/D1_ERROR|stack/.test(broken.text) && f.digest() === f.first, broken);
  const x = await world(), [m3, p3, o3] = at(route, row, x.ids), mine = await x.call(m3, p3, { ...o3, cookie: x.a });
  cells++;
  check(`${route} × its owner: reached`, (row.own || [200, 201, 202, 204]).includes(mine.status), mine);
  if (route.endsWith("/members/revert")) check(`${route} × its owner: the wallet is out of the book again`, !/a2a2a2/.test((await x.call("GET", p3.replace("/revert", ""), { cookie: x.a })).text.split('"history"')[0]), mine);
  if (route.endsWith("/snapshots/{job_id}")) check(`${route} × its owner: that very job`, mine.text.includes(x.ids.job), mine);
}
console.log(`\n${cells} cells over ${declared.length} routes. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
