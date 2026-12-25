// Saved-view routes and store (#233): worker/handlers/saved-views.js on
// migration 0064, run by test/account-risk-v1.mjs. The two snapshots are the
// synthetic research rankings the browser suite uses, so the server's change
// count is compared with the one the page's fixture computes.
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { D1 } from "../d1.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { handleSavedViews } from "../../worker/handlers/saved-views.js";
import { signSessionToken } from "../../worker/lib/auth.js";
import { collectAccountExport } from "../../worker/lib/account-export.js";
import { eraseAccountRiskData } from "../../worker/lib/account-delete.js";
import { D1PortfolioStore } from "../../worker/lib/portfolio-store-d1.js";

const require = createRequire(import.meta.url);
const KEY = "test-session-key", DAY = 86_400_000;
const T = (s) => Date.parse(s);

export async function savedViewChecks(check, ROOT) {
  const FIX = path.join(ROOT, "assets/fixtures/research");
  const F = require("../fixtures/saved-views/build.cjs").build(FIX);
  const rows = (d) => ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-${d}.json`), "utf8")).rows);


  const fresh = () => {
    const db = new D1(path.join(ROOT, "migrations"));
    for (const [u, w] of [["usr_a", "a1"], ["usr_b", "b2"]]) {
      db.db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)").run(u, "0x" + "0".repeat(38) + w);
      db.db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("ses_" + u.slice(-1), u, "0x" + "0".repeat(38) + w, Date.now(), Date.now() + DAY, Date.now());
    }
    return db;
  };
  let snapN = 0;
  // Written directly: publication itself is covered by test/snapshot.mjs and needs a model registry.
  const publish = (db, day, items, { cohort = "fungible", at = day + "T06:00:00Z" } = {}) => {
    const id = String(++snapN).padStart(64, "0");
    db.db.exec("PRAGMA foreign_keys = OFF");
    db.db.prepare(`INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, coverage_json)
      VALUES (?, ?, ?, ?, 'published', '[]', ?, ?)`).run(id, cohort, day + "T00:00:00Z", at, id, JSON.stringify({ subjects: items.length }));
    const ins = db.db.prepare(`INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash)
      VALUES (?, 'asset', ?, 'ev', 'v', ?, ?, ?, '["e"]', ?)`);
    for (const r of items) ins.run(id, r.asset_id, day, r.rating.status, JSON.stringify({ overall: r.rating.band ? { band: r.rating.band } : null, class_label: r.class ?? null }), id);
    db.db.prepare("INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at) VALUES (?, ?, ?)").run(cohort, id, at);
    db.db.exec("PRAGMA foreign_keys = ON");
    return id;
  };
  let clock = T("2026-11-25T10:00:00Z");
  const caller = (db, limit = 20) => async (method, p, body, { sid = "ses_a", via = handleSavedViews, env = {} } = {}) => {
    const res = await via(new Request("https://defiscoring.test/api/v1/views" + p, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {} }), { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock, savedViewLimit: limit });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const count = (db) => db.db.prepare("SELECT COUNT(*) AS n FROM saved_views").get().n;
  const save = (o = {}) => ({ kind: "index", name: "Low", params: { sort: "name", band: "low" }, params_schema_version: 2, pin_mode: "live", as_of: null, ...o });

  const db = fresh(), call = caller(db);
  publish(db, "2026-11-24", rows("2026-11-24"));

  /* ---------- gate, session, quota ---------- */
  const off = await call("GET", "", undefined, { via: handleV1 });
  const on = await call("GET", "", undefined, { via: handleV1, env: { SAVED_VIEWS_API_ENABLED: "true" } });
  check("views: the dispatcher answers its typed 404 until SAVED_VIEWS_API_ENABLED is \"true\"", off.status === 404 && off.body.data.error.code === "not_found" && on.status === 200 && on.body.views.length === 0, { off, on });
  const outs = await Promise.all([["GET", ""], ["POST", "", save()], ["PATCH", "/vw_" + "0".repeat(26), {}], ["DELETE", "/vw_" + "0".repeat(26)], ["GET", "/vw_" + "0".repeat(26) + "/changes"]].map(([m, p, b]) => call(m, p, b, { sid: null })));
  check("views: every route is 401 without a session, and nothing is written", outs.every((r) => r.status === 401) && count(db) === 0, outs.map((r) => r.status));
  const { TIERS } = await import("../../worker/lib/tiers.js");
  const planQuota = (await caller(db, null)("GET", "")).body.quota, approved = TIERS.free.limits["saved_views.count"];
  check("views: the plan's own limit applies (Free 5, set by the owner on 2026-12-22)", approved === 5 && planQuota.limit === 5 && planQuota.status === "known", planQuota);
  delete TIERS.free.limits["saved_views.count"];
  const unset = await caller(db, null)("POST", "", save());
  check("views: with no configured limit a save is refused (503 quota_not_configured), never allowed by default", unset.status === 503 && unset.body.error === "quota_not_configured" && count(db) === 0, unset);
  check("views: the list says the quota is unknown, not zero", (await caller(db, null)("GET", "")).body.quota.status === "unknown");
  TIERS.free.limits["saved_views.count"] = approved;

  /* ---------- save and read ---------- */
  const a = await call("POST", "", save());
  check("views: a live view is stored in canonical order with no pin", a.status === 201 && /^vw_[0-9a-z]{26}$/.test(a.body.id) && JSON.stringify(a.body.params) === '{"band":"low","sort":"name"}' && a.body.pinned_as_of === null && a.body.pinned_snapshot_id === null, a);
  const pin = await call("POST", "", save({ name: "Pinned", pin_mode: "pinned", as_of: "2026-11-24" }));
  check("views: a pinned view records its date and the snapshot that date names", pin.status === 201 && pin.body.pinned_as_of === "2026-11-24" && pin.body.pinned_snapshot_id === "1".padStart(64, "0") && pin.body.retained === true && !("as_of" in pin.body.params), pin);
  const V = globalThis.DefiViewState;
  check("views: opening what the server returns gives the URL that was saved, live and pinned", V.open("index", a.body).href === "/research/?band=low&sort=name" && V.open("index", pin.body).href === "/research/?as_of=2026-11-24&band=low&sort=name", [V.open("index", a.body), V.open("index", pin.body)]);
  const dup = await call("POST", "", save());
  check("views: a taken name is 409, and the first view is unchanged", dup.status === 409 && dup.body.error === "name_taken" && count(db) === 2);
  check("views: the same name is free on another screen", (await call("POST", "", save({ kind: "compare", params: { ids: F.ids }, params_schema_version: 1 }))).status === 201);
  const byKind = await call("GET", "?kind=index");
  check("views: ?kind= filters the list; an unknown kind is refused", byKind.body.views.length === 2 && (await call("GET", "?kind=constructor")).status === 400);

  /* ---------- parameters ---------- */
  const bad = await call("POST", "", save({ name: "Bad", params: { band: "purple", chain: "ethereum", constructor: "x" } }));
  check("views: unknown and invalid filters are refused and named", bad.status === 400 && bad.body.error === "invalid_params" && bad.body.fields.sort().join() === "band,chain,constructor", bad);
  const nested = await call("POST", "", save({ name: "Bad", params: { q: { a: 1 } } }));
  check("views: a filter that is an object is refused, never turned into text", nested.status === 400 && nested.body.fields.join() === "q", nested);
  const old = await call("POST", "", save({ name: "Old", params_schema_version: 1, params: { rating_band: "elevated", sort: "severity_desc", chain: "ethereum" } }));
  check("views: filters from an older schema are migrated; what no longer applies is dropped and listed", old.status === 201 && old.body.params_schema_version === 2 && JSON.stringify(old.body.params) === '{"band":"elevated","sort":"-severity"}' && old.body.notes.length === 2 && old.body.dropped[0].key === "chain", old);
  check("views: a schema version newer than this server's is refused", (await call("POST", "", save({ name: "New", params_schema_version: 3 }))).status === 400);
  check("views: a required filter that is missing is refused", (await call("POST", "", { kind: "portfolio_exposure", name: "P", params: {} })).body.fields?.join() === "id");
  const np = await call("POST", "", { kind: "review_queue", name: "Q", params: {}, pin_mode: "pinned", as_of: "2026-11-24" });
  check("views: a screen with no stored snapshot cannot be pinned", np.status === 400 && np.body.error === "not_pinnable", np);
  const gone = await call("POST", "", save({ name: "Gone", pin_mode: "pinned", as_of: "2026-10-01" }));
  check("views: a date with no snapshot is 410 with the nearest kept date; nothing is saved in its place", gone.status === 410 && gone.body.error === "snapshot_not_retained" && gone.body.nearest_retained_as_of === "2026-11-24" && !(await call("GET", "")).body.views.some((v) => v.name === "Gone"), gone);
  check("views: a date that does not exist is refused", (await call("POST", "", save({ name: "X", pin_mode: "pinned", as_of: "2026-02-30" }))).status === 400);
  // A view pinned to a snapshot this store does not hold.
  db.db.prepare("UPDATE saved_views SET pinned_as_of = '2026-10-01' WHERE id = ?").run(pin.body.id);
  const lost = (await call("GET", "")).body.views.find((v) => v.id === pin.body.id);
  check("views: a pinned snapshot that is gone reads retained: false with the nearest date, and keeps its own", lost.retained === false && lost.nearest_retained_as_of === "2026-11-24" && lost.pinned_as_of === "2026-10-01", lost);

  /* ---------- rename, default, delete, owner ---------- */
  const id = a.body.id, other = old.body.id;
  const ren = await call("PATCH", "/" + id, { name: "Low risk" });
  check("views: rename; a taken name is 409 and changes nothing", ren.body.name === "Low risk" && (await call("PATCH", "/" + id, { name: "Old", is_default: true })).status === 409 && (await call("GET", "")).body.views.every((v) => !v.is_default));
  await call("PATCH", "/" + id, { is_default: true });
  await call("PATCH", "/" + other, { is_default: true });
  check("views: setting a default replaces the earlier one for that screen", (await call("GET", "?kind=index")).body.views.filter((v) => v.is_default).map((v) => v.id).join() === other);
  check("views: an empty or unknown change is refused", (await call("PATCH", "/" + id, {})).status === 400 && (await call("PATCH", "/" + id, { params: {} })).status === 400);
  const foreign = await Promise.all([call("PATCH", "/" + id, { name: "Mine" }, { sid: "ses_b" }), call("PATCH", "/" + id, { is_default: true }, { sid: "ses_b" }), call("DELETE", "/" + id, undefined, { sid: "ses_b" }), call("GET", `/${id}/changes`, undefined, { sid: "ses_b" })]);
  const mine = (await call("GET", "")).body.views;
  check("views: another account gets 404 on every route and an empty list, and changes nothing", foreign.every((r) => r.status === 404) && (await call("GET", "", undefined, { sid: "ses_b" })).body.views.length === 0 && mine.find((v) => v.id === id).name === "Low risk" && mine.find((v) => v.id === other).is_default, foreign);

  /* ---------- what changed ---------- */
  check("changes: nothing newer published yet, so zero with both dates", (await call("GET", `/${id}/changes`)).body.changed_rows === 0);
  const all = (await call("POST", "", save({ name: "All", params: {} }))).body.id;
  const early = (() => { const t = clock; clock = T("2026-11-01T00:00:00Z"); return call("POST", "", save({ name: "Early", params: {} })).finally(() => { clock = t; }); })();
  const none = await call("GET", `/${(await early).body.id}/changes`);
  check("changes: a view older than every snapshot has nothing to compare (409), never zero", none.status === 409 && none.body.error === "no_snapshot", none);
  const after = rows("2026-12-01");
  publish(db, "2026-12-01", after);
  clock = T("2026-12-02T00:00:00Z");
  const ch = await call("GET", `/${all}/changes`);
  check(`changes: the two research snapshots differ in ${F.changedRows} rows, as the page's fixture counts them`, F.changedRows > 0 && ch.body.changed_rows === F.changedRows && ch.body.snapshot_from === "2026-11-24" && ch.body.snapshot_to === "2026-12-01", ch);
  const r = (n, band, status = "rated", cls = "stablecoin") => ({ asset_id: "ast_" + String(n).repeat(26), class: cls, rating: { band, status } });
  publish(db, "2026-12-03", [r(1, "low"), r(2, "low"), r(3, "high"), r(4, "low"), r(5, "low", "rated", "lst")]);
  clock = T("2026-12-04T00:00:00Z");
  check("changes: opening a view moves its starting point", (await call("PATCH", "/" + all, { opened: true })).body.last_opened_at === "2026-12-04T00:00:00.000Z" && (await call("GET", `/${all}/changes`)).body.changed_rows === 0);
  const saved = {};
  for (const [name, params, kind] of [["b", { band: "low" }], ["w", { status: "withheld" }], ["c", { class: "lst" }], ["q", { q: "usd" }], ["cmp", { ids: ["ast_" + "3".repeat(26), "ast_" + "4".repeat(26)] }, "compare"]]) {
    saved[name] = (await call("POST", "", save({ kind: kind || "index", name: "f-" + name, params, params_schema_version: undefined }))).body.id;
  }
  publish(db, "2026-12-10", [r(1, "moderate"), r(2, null, "withheld"), r(3, "severe"), r(4, "low"), r(6, "low")]);
  const n = async (x) => (await call("GET", `/${x}/changes`)).body;
  check("changes: three rows differ; an asset that joined or left is not a change", (await n(all)).changed_rows === 3, await n(all));
  check("changes: an asset counts when it matched the filters before or after", (await n(saved.b)).changed_rows === 2 && (await n(saved.w)).changed_rows === 1 && (await n(saved.c)).changed_rows === 0 && (await n(saved.cmp)).changed_rows === 1, [await n(saved.b), await n(saved.w), await n(saved.c), await n(saved.cmp)]);
  check("changes: a text filter cannot be applied to a snapshot, and the answer says so", (await n(saved.q)).filters_not_applied.join() === "q" && (await n(saved.b)).filters_not_applied.length === 0);
  check("changes: a pinned view and a screen without snapshots are refused, not counted", (await call("GET", `/${pin.body.id}/changes`)).body.error === "not_live" &&
    (await call("GET", `/${(await call("POST", "", { kind: "watchlist", name: "W", params: {} })).body.id}/changes`)).body.error === "changes_not_available");

  /* ---------- a portfolio pinned to one stored run ---------- */
  {
    const p = fresh(), view = caller(p), PF = "prt_" + "a".repeat(26), PB = "prt_" + "b".repeat(26), AST = "ast_" + "1".repeat(26);
    for (const [x, u] of [[PF, "usr_a"], [PB, "usr_b"]]) p.db.prepare("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, 'Fixture', 'USD', 1, 1)").run(x, u);
    const store = new D1PortfolioStore(p, { clock: () => clock });
    const run = (u, x, value, as_of) => store.saveLookthroughRun(u, x, { rows: [{ position_id: "p1", source_id: "s1", chain: "ethereum", asset_id: AST, quantity: "1", read: "ok", value }],
      graph: { registry_version: "reg_1", graph: { [AST]: { label: "One" } } }, price_snapshot_id: "snap_1", as_of });
    const first = await run("usr_a", PF, "100", "2026-11-20T23:00:00Z"), theirs = await run("usr_b", PB, "7", "2026-11-20T00:00:00Z");
    await run("usr_a", PF, "200", "2026-11-24T00:00:00Z");
    const body = (o = {}) => ({ kind: "portfolio", name: "Pinned book", params: { id: PF, run: first.lookthrough_id }, pin_mode: "pinned", ...o });
    const ok = await view("POST", "", body());
    check("portfolio pin: stores the named run and its date, not the newest one", first.ok && ok.status === 201 && ok.body.pinned_snapshot_id === first.lookthrough_id && ok.body.pinned_as_of === "2026-11-20" && ok.body.retained === true && !("run" in ok.body.params), ok);
    check("portfolio pin: opening it gives the page address with that run", V.open("portfolio", ok.body).href === `/research/portfolio/?id=${PF}&run=${first.lookthrough_id}`, V.open("portfolio", ok.body));
    const f = async (o) => { const r = await view("POST", "", body({ name: "X", ...o })); return [r.status, r.body.error, (r.body.fields || []).join()].join(" ").trim(); };
    const refusals = [await f({ params: { id: PF } }), await f({ params: { run: first.lookthrough_id } }), await f({ params: { id: PF, run: "latest" } }), await f({ as_of: "2026-11-20" }), await f({ params: { id: PF, run: first.lookthrough_id, depth: "1" } })];
    check("portfolio pin: a missing or malformed run or portfolio, or a date or depth beside the run, is refused by name", refusals.join("|") === "400 invalid_params run|400 invalid_params id|400 invalid_params run|400 invalid_params as_of|400 invalid_params depth", refusals);
    const stolen = [await f({ params: { id: PB, run: theirs.lookthrough_id } }), await f({ params: { id: PF, run: theirs.lookthrough_id } }), await f({ params: { id: PF, run: "lkt_" + "0".repeat(32) } })];
    check("portfolio pin: another account's run and a run that does not exist are the same 410, and nothing is saved", stolen.every((x) => x === "410 snapshot_not_retained") && count(p) === 1, stolen);
    check("portfolio pin: it has no change count", (await view("GET", `/${ok.body.id}/changes`)).body.error === "not_live");
    p.db.prepare("DELETE FROM portfolio_lookthrough_runs WHERE lookthrough_id = ?").run(first.lookthrough_id);
    const lostRun = (await view("GET", "")).body.views[0];
    check("portfolio pin: when the run is gone it reads retained: false and names no other run", lostRun.retained === false && lostRun.nearest_retained_as_of === null && lostRun.pinned_snapshot_id === first.lookthrough_id, lostRun);
    p.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE scenario_runs; DROP TABLE portfolio_exposures; DROP TABLE portfolio_lookthrough_runs");
    const listed = await view("GET", "");
    check("portfolio pin: without migration 0066 the list still loads and a pin is refused", listed.status === 200 && listed.body.views[0].retained === false && await f() === "410 snapshot_not_retained", listed);
  }

  /* ---------- quota, export, deletion ---------- */
  const q = fresh(), small = caller(q, 1);
  const race = await Promise.all([small("POST", "", save({ name: "1" })), small("POST", "", save({ name: "2" }))]);
  check("views: two saves for the last slot: one wins, the other is 402 limit_reached", race.map((x) => x.status).sort().join() === "201,402" && count(q) === 1, race);
  await caller(q)("POST", "", save({ name: "B" }), { sid: "ses_b" });
  const ex = await collectAccountExport(q, "usr_a");
  check("export: saved views are included for their owner only, with parameters", ex.complete && ex.saved_views.length === 1 && ex.saved_views[0].params.band === "low" && !("user_id" in ex.saved_views[0]), ex.saved_views);
  const gonePart = await eraseAccountRiskData(q, "usr_a");
  check("deletion: removes the caller's saved views and no one else's", gonePart.saved_views === 1 && count(q) === 1, gonePart);
  q.db.exec("DROP TABLE saved_views");
  const without = await eraseAccountRiskData(q, "usr_b");
  check("deletion: still works on a database that has 0060 but not yet 0064", without.alert_preferences === 0 && !("saved_views" in without), without);
  const d = await call("DELETE", "/" + id);
  check("views: delete is 204, then 404", d.status === 204 && (await call("DELETE", "/" + id)).status === 404);
  const cols = db.db.prepare("SELECT name FROM pragma_table_info('saved_views')").all().map((c) => c.name).join();
  check("views: the table holds a name and parameters, and no result data", cols === "id,user_id,kind,name,params_json,params_schema_version,pin_mode,pinned_as_of,pinned_snapshot_id,is_default,last_opened_at,created_at,updated_at", cols);
}
