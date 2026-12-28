// Look-through, concentration and scenario routes (#230, #231) over HTTP on
// migration 0066: worker/handlers/portfolio-risk-v1.js through handleV1.
//
// One frozen, invented portfolio is read through every view. Expected numbers
// are worked out by hand here, not taken from the engines:
//   direct 1000 STB at 1           = 1000
//   500 WSTB at 1.02               =  510      (wraps STB)
//   250.5 BSTB at 0.999            =  250.2495 (STB bridged by BRG)
//   10 GOV at 3                    =   30
//   valued 1790.2495; resting on STB 1760.2495; one position unpriced.
//
// Standalone: node --import ./test/lib/net-guard.mjs test/portfolio-risk-v1.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { analyzePortfolio } from "../worker/lib/portfolio-analysis.js";
import { collectAccountExport } from "../worker/lib/account-export.js";
import { runRetentionPrune, SCENARIO_RUN_RETENTION_DAYS } from "../worker/lib/retention-prune.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { SCENARIO_DISCLAIMER } from "../worker/lib/scenarios.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const KEY = "test-session-key", DAY = 86_400_000;
const id = (p, c) => `${p}_${c.repeat(26)}`;
const A = { STB: id("ast", "1"), WSTB: id("ast", "2"), BSTB: id("ast", "3"), GOV: id("ast", "4"), DARK: id("ast", "5") };
const ISS = id("ent", "1"), BRG = id("ent", "2"), CUS = id("ent", "3");
const AS_OF = "2026-06-01T23:00:00.000Z", T = "2026-06-01T00:00:00Z";
const edge = (asset_id, extra = {}) => ({ asset_id, share: "1", as_of: T, source: "registry", status: "observed", ...extra });
const GRAPH = {
  [A.STB]: { issuer_id: ISS, custodian_id: CUS, class: "stablecoin", pegged: true, label: "Stable One" },
  [A.WSTB]: { relation: "wraps", to: [edge(A.STB)], label: "Wrapped One" },
  [A.BSTB]: { relation: "bridged_from", to: [edge(A.STB, { bridge_id: BRG })], label: "Bridged One" },
  [A.GOV]: { class: "governance", pegged: false, label: "Gov" },
  [ISS]: { label: "Issuer One" }, [BRG]: { label: "Bridge One" }, [CUS]: { label: "Custodian One" },
  [id("ast", "9")]: { label: "NOT-REACHED" },
};
const HELD = [["p1", A.STB, "1000", "1"], ["p2", A.WSTB, "500", "1.02"], ["p3", A.BSTB, "250.5", "0.999"], ["p4", A.GOV, "10", "3"], ["p5", A.DARK, "7", null]];
const VALUE = { p1: "1000", p2: "510", p3: "250.2495", p4: "30", p5: null };
const PF = id("prt", "a"), OTHER = id("prt", "b"), EMPTY = id("prt", "c");

const db = new D1(MIGRATIONS);
const sql = (q, ...v) => db.db.prepare(q).run(...v);
const count = (t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
let clock = Date.now();
for (const [u, w, tier] of [["usr_a", "a1", "pro"], ["usr_b", "b2", "pro"], ["usr_f", "c3", null]]) {
  sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, "0x" + "0".repeat(38) + w);
  sql("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, "0x" + "0".repeat(38) + w, clock, clock + DAY, clock);
  if (tier) sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)", u, tier);
}
for (const [p, u] of [[PF, "usr_a"], [OTHER, "usr_b"], [EMPTY, "usr_a"]]) {
  sql("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, 'Fixture', 'USD', 1, 1)", p, u);
}
sql("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES ('src_1', ?, 'file', 'test-file', 'SECRET-LABEL', 1)", PF);
sql("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES ('run_1', ?, 'src_1', 'confirmed', '{}', 1)", PF);
for (const [p, asset, q] of HELD) {
  sql(`INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref, quantity, read, label, as_of, provenance_json, created_at)
    VALUES (?, ?, 'src_1', 'run_1', 'SECRET-HOLDER', 'ethereum', ?, 'SECRET-RAW', ?, 'ok', 'SECRET-LABEL', NULL, '{}', 1)`, p, PF, asset, q);
}

const ON = { PORTFOLIO_RISK_API_ENABLED: "true" };
async function call(method, path, body, { sid = "ses_a", env = ON } = {}) {
  const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    headers: sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {} }),
  { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const store = new D1PortfolioStore(db, { clock: () => clock });
const rowsOf = async () => (await store.listPositions("usr_a", PF)).map((p) => ({ ...p, value: VALUE[p.position_id] }));
const save = async (o = {}) => store.saveLookthroughRun("usr_a", PF, { rows: await rowsOf(), graph: { registry_version: "reg_1", graph: GRAPH }, price_snapshot_id: "snap_1", as_of: AS_OF, ...o });
const LT = `/portfolios/${PF}/lookthrough`, CC = `/portfolios/${PF}/concentration`;
const peg = (o = {}) => ({ template_id: "peg_loss", template_version: 1, subject: { type: "portfolio", id: PF }, parameters: { asset_id: A.STB }, ...o });
const metric = (run, m) => run.results.find((r) => r.metric === m);

/* ---------- gate, session and method ---------- */
{
  const off = await call("GET", "/scenarios/templates", undefined, { env: {} });
  check("off by default: typed 404", off.status === 404 && off.body.data.error.code === "not_found");
  const t = await call("GET", "/scenarios/templates", undefined, { sid: null });
  check("templates are public: seven runnable, with bounds and what is not modelled", t.status === 200 && t.body.templates.length === 7
    && t.body.templates.every((x) => x.parameters.length && x.not_modelled.length && x.horizon.max) && t.body.disclaimer === SCENARIO_DISCLAIMER, t.body?.templates?.length);
  check("the redemption run is listed as not runnable, with the reason", t.body.not_runnable[0].id === "redemption_run" && /reserve ladder/.test(t.body.not_runnable[0].reason));
  const codes = [];
  for (const [m, p] of [["GET", LT], ["GET", CC], ["POST", "/scenarios/run"], ["GET", "/scenarios/runs/scn_" + "0".repeat(32)]]) codes.push((await call(m, p, m === "POST" ? {} : undefined, { sid: null })).status);
  check("every other route needs a session", eq(codes, [401, 401, 401, 401]), codes);
  check("wrong method is 405", (await call("DELETE", LT)).status === 405 && (await call("GET", "/scenarios/run")).status === 405 && (await call("POST", "/scenarios/templates", {})).status === 405);
}

/* ---------- before any run is stored ---------- */
{
  const none = await call("GET", LT);
  check("holdings with no stored run: unavailable, and no figure", none.status === 200 && none.body.status === "unavailable" && !JSON.stringify(none.body.data).includes("valued"), none.body);
  const scn = await call("POST", "/scenarios/run", peg());
  check("scenario with no stored run: 422 naming the missing input, no number, no quota used", scn.status === 422 && scn.body.missing[0].input === "lookthrough_run" && !scn.body.run && count("tier_quotas") === 0, scn.body);
  const empty = await call("GET", `/portfolios/${EMPTY}/concentration`);
  check("an empty portfolio is empty, with no sample rows", empty.body.status === "empty" && empty.body.data.rows.length === 0, empty.body);
}

/* ---------- the page's one read (#230) ---------- */
const AN = `/portfolios/${PF}/analysis`;
{
  const before = await call("GET", AN), empty = await call("GET", `/portfolios/${EMPTY}/analysis`);
  check("analysis with no stored run: 422 naming it, and no figure", before.status === 422 && before.body.missing[0].input === "lookthrough_run" && !before.body.totals, before.body);
  check("analysis of an empty portfolio has no position and no sample row", empty.status === 200 && empty.body.kind === "portfolio_analysis" && empty.body.inputs.position_count === 0 && empty.body.lookthrough.legs.length === 0, empty.body);
}

/* ---------- look-through and concentration ---------- */
const saved = await save();
{
  check("fixture run stored", saved.ok, saved);
  const lt = await call("GET", LT), d = lt.body.data;
  check("look-through: valued 1790.2495, one unpriced, partial", lt.status === 200 && d.totals.valued === "1790.2495" && d.totals.unpriced === 1 && lt.body.status === "partial", d.totals);
  check("the run states its date, currency and that holdings are unchanged", eq(d.run, { run_id: saved.run_id, as_of: AS_OF, currency: "USD", positions_changed_since: false, snapshot: null }), d.run);
  check("account data is never cached", lt.headers.get("cache-control") === "no-store");
  const by = async (k) => (await call("GET", CC + "?by=" + k)).body.data.rows;
  const row = (rows, k) => rows.find((r) => r.key === k);
  const u = await by("underlying"), iss = await by("issuer"), br = await by("bridge");
  check("underlying: direct, wrapped and bridged are one row of 1760.2495", row(u, A.STB).value === "1760.2495" && row(u, A.STB).positions === 3 && row(u, A.STB).label === "Stable One", u);
  check("issuer and bridge names come from the stored relationships", row(iss, ISS).label === "Issuer One" && row(iss, ISS).value === "1760.2495" && row(br, BRG).value === "250.2495" && row(br, BRG).label === "Bridge One", [iss, br]);
  // 1760.2495 / 1790.2495 = 0.98324255920…
  check("share is over the whole valued total", row(u, A.STB).share_of_valued === "0.983242559208", row(u, A.STB).share_of_valued);
  const d1 = (await call("GET", LT + "?depth=1")).body.data;
  check("a different depth is recomputed from the stored inputs, total unchanged", d1.depth === 1 && d1.totals.valued === "1790.2495" && d1.run.run_id === saved.run_id, d1.totals);
  check("bad depth, by and as_of are 400 with the field", (await call("GET", LT + "?depth=9")).body.data.error.field === "depth" && (await call("GET", CC + "?by=mood")).body.data.error.field === "by"
    && (await call("GET", LT + "?as_of=yesterday")).body.data.error.code === "invalid_as_of");
  check("another user's portfolio and an unknown one are the same 404", (await call("GET", LT, undefined, { sid: "ses_b" })).status === 404 && (await call("GET", `/portfolios/${id("prt", "z")}/lookthrough`)).status === 404);

  const at = async (t) => (await call("GET", LT + "?as_of=" + encodeURIComponent(t))).body;
  check("a read exactly at the run's time finds it, whatever the time format", (await at("2026-06-01T23:00:00Z")).data.run?.run_id === saved.run_id && (await at("2026-06-02T01:00:00+02:00")).data.run?.run_id === saved.run_id);
  const early = await at("2026-06-01T22:59:59.999Z");
  check("one millisecond earlier there is no run: unavailable, not the later one", early.status === "unavailable" && !early.data.run, early.data);
  const past = await at("2026-06-03T00:00:00Z");
  check("a historical read is flagged and does not compare with today's holdings", past.data.flags.includes("historical") && past.data.run.positions_changed_since === null, past.data.run);

  /* one named run (#233) */
  const lkt = saved.lookthrough_id;
  // Same figures on a later date: the same look-through id, another run. Then different holdings' values: another id.
  clock += 1000;
  const twin = await save({ as_of: "2026-06-05T00:00:00Z" });
  const newer = await save({ as_of: "2026-06-06T00:00:00Z", price_snapshot_id: "snap_2" });
  const pin = await call("GET", LT + "?run=" + lkt), pinC = await call("GET", CC + "?by=issuer&run=" + lkt);
  check("a named run is read as stored, dated by the run, although newer runs exist", twin.lookthrough_id === lkt && twin.run_id !== saved.run_id && newer.lookthrough_id !== lkt
    && pin.status === 200 && pin.body.data.lookthrough_id === lkt && pin.body.data.run.run_id === saved.run_id && Date.parse(pin.body.meta.as_of) === Date.parse(AS_OF) && pin.body.data.flags.includes("historical")
    && pin.body.data.run.positions_changed_since === null && pinC.body.data.run.run_id === saved.run_id && pinC.body.data.rows.length > 0, [pin.body.meta, pin.body.data.run, twin.run_id]);
  check("without a name the newest run is still the one read", (await call("GET", LT)).body.data.run.run_id === newer.run_id);
  const absent = await call("GET", LT + "?run=lkt_" + "0".repeat(32));
  check("a run that is not stored is 404 naming the run, with no figure from another one", absent.status === 404 && absent.body.data.error.field === "run" && !JSON.stringify(absent.body).includes("1790"), absent.body);
  check("another account's portfolio answers the same with a real run id as with none", (await call("GET", LT + "?run=" + lkt, undefined, { sid: "ses_b" })).body.data.error.field === undefined
    && (await call("GET", LT + "?run=" + lkt, undefined, { sid: "ses_b" })).status === 404 && (await call("GET", `/portfolios/${EMPTY}/lookthrough?run=${lkt}`)).status === 404);
  const f = async (x) => { const r = await call("GET", LT + x); return [r.status, r.body.data.error?.field]; };
  check("a malformed run, or a run with a date or depth, is 400 with the field", eq([await f("?run=latest"), await f("?run="), await f(`?run=${lkt}&as_of=2026-06-02`), await f(`?run=${lkt}&depth=1`)],
    [[400, "run"], [400, "run"], [400, "as_of"], [400, "depth"]]));

  /* the list of stored runs (#233) */
  const RUNS = LT + "/runs", list = async (q = "", o) => call("GET", RUNS + q, undefined, o);
  const all = await list(), rows = all.body.data.runs;
  check("the runs are listed newest date first, with the date each is of", all.status === 200 && all.body.status === "populated" && all.headers.get("cache-control") === "no-store"
    && eq(rows.map((r) => [r.run_id, r.as_of]), [[newer.run_id, "2026-06-06T00:00:00.000Z"], [twin.run_id, "2026-06-05T00:00:00.000Z"], [saved.run_id, AS_OF]]) && all.body.links.next === null, all.body);
  check("of two runs with one look-through id, the one ?run= opens is marked", eq(rows.map((r) => r.opened_by_id), [true, false, true]) && pin.body.data.run.run_id === saved.run_id, rows);
  check("a listed run holds no figure, holder or position", eq(Object.keys(rows[0]).sort(), ["as_of", "currency", "depth", "lookthrough_id", "opened_by_id", "run_id", "stored_at"]));
  const walked = [];
  for (let next = RUNS + "?limit=1", n = 0; next && n < 5; n++) { const p = (await call("GET", next)).body; walked.push(...p.data.runs.map((r) => r.run_id)); next = p.links.next?.replace("/api/v1", ""); }
  check("following next one row at a time gives every run once, in order", eq(walked, rows.map((r) => r.run_id)), walked);
  // Same as_of and stored in the same millisecond: only the run id orders them.
  const ties = [await save({ as_of: "2026-06-07T00:00:00Z", price_snapshot_id: "snap_3" }), await save({ as_of: "2026-06-07T00:00:00Z", price_snapshot_id: "snap_4" })].map((r) => r.run_id).sort().reverse();
  const t1 = (await list("?limit=1")).body, t2 = (await call("GET", t1.links.next.replace("/api/v1", ""))).body;
  check("runs of the same moment are neither skipped nor repeated between pages, and the first is the one the live read uses", eq([t1.data.runs[0].run_id, t2.data.runs[0].run_id], ties)
    && (await call("GET", LT)).body.data.run.run_id === ties[0], [ties, t1.data.runs, t2.data.runs]);
  sql("DELETE FROM portfolio_lookthrough_runs WHERE id IN (?, ?)", ...ties);
  const none = (await call("GET", `/portfolios/${EMPTY}/lookthrough/runs`)).body;
  check("a portfolio with no stored run lists none, and says empty", none.status === "empty" && eq(none.data.runs, []), none);
  check("another account's portfolio and an unknown one are the same 404; no session is 401", (await list("", { sid: "ses_b" })).status === 404
    && (await call("GET", `/portfolios/${id("prt", "z")}/lookthrough/runs`)).status === 404 && (await list("", { sid: null })).status === 401);
  const field = async (path) => { const r = await call("GET", path); return [r.status, r.body.data.error?.field]; };
  check("a bad limit, and an after that is not a run of this portfolio, are 400 with the field", eq([await field(RUNS + "?limit=0"), await field(RUNS + "?limit=101"), await field(RUNS + "?limit=x"),
    await field(RUNS + "?after=nope"), await field(`/portfolios/${EMPTY}/lookthrough/runs?after=${saved.run_id}`)], [[400, "limit"], [400, "limit"], [400, "limit"], [400, "after"], [400, "after"]]));
  check("the list is read only, and off by default", (await call("POST", RUNS, {})).status === 405 && (await list("", { env: {} })).status === 404);

  sql("DELETE FROM portfolio_lookthrough_runs WHERE id IN (?, ?)", twin.run_id, newer.run_id);

  const dump = JSON.stringify(["portfolio_lookthrough_runs", "portfolio_exposures"].map((t) => db.db.prepare(`SELECT * FROM ${t}`).all()));
  check("stored runs hold no holder, raw reference, label or unrelated registry node", !/SECRET|NOT-REACHED/.test(dump));
  check("a run can be recomputed from what it stored alone", (await store.recomputeLookthroughRun("usr_a", saved.run_id)).identical === true);
  const relabelled = await save({ graph: { registry_version: "reg_1", graph: { ...GRAPH, [A.GOV]: { ...GRAPH[A.GOV], issuer_id: ISS } } }, as_of: "2026-05-01T00:00:00Z" });
  const original = await save({ as_of: "2026-05-01T00:00:00Z" });
  check("changed issuer facts make a new run, they do not reuse the old one", relabelled.ok && original.ok && relabelled.run_id !== original.run_id);
}

/* ---------- scenarios ---------- */
{
  const r = await call("POST", "/scenarios/run", peg({ parameters: { asset_id: A.STB, discount: { value: "0.05", low: "0.02", high: "0.1" } } })), run = r.body.run;
  // 1760.2495 × 0.05 = 88.012475; × 0.1 = 176.02495; × 0.02 = 35.20499
  const v = metric(run, "value_change");
  check("peg loss: exact change and range on the wrapped and bridged holdings once", r.status === 201 && metric(run, "affected_exposure").value === "1760.2495" && eq([v.value, v.low, v.high], ["-88.012475", "-176.02495", "-35.20499"]), v);
  check("every result has a range with its basis, or says it has none", run.results.every((x) => (x.low != null && x.high != null && x.range_basis) || x.status === "range_not_available"), run.results);
  check("the run states horizon, assumptions, inputs, limits and the disclaimer", run.horizon && run.assumptions.length && eq(run.inputs.snapshot_ids, ["snap_1"]) && run.inputs.registry_version === "reg_1" && run.not_modelled.length && run.disclaimer === SCENARIO_DISCLAIMER);
  const words = JSON.stringify(r.body).replaceAll(SCENARIO_DISCLAIMER, "");
  check("outside the disclaimer nothing claims a forecast or probability", !/forecast|prediction|expected loss|probabilit|likelihood/i.test(words));
  clock += 60_000;
  const again = await call("POST", "/scenarios/run", peg({ parameters: { asset_id: A.STB, discount: { value: "0.05", low: "0.02", high: "0.1" } } }));
  const used = () => db.db.prepare("SELECT used FROM tier_quotas WHERE user_id = 'usr_a' AND quota_key = 'simulator.runs.day'").get()?.used;
  check("the same request later gives the identical run, stored once and counted once", again.status === 200 && eq(again.body.run, run) && again.body.already_stored && count("scenario_runs") === 1 && used() === 1, [again.status, used()]);
  check("a stored run is readable by its owner only", eq((await call("GET", "/scenarios/runs/" + run.run_id)).body.run, run) && (await call("GET", "/scenarios/runs/" + run.run_id, undefined, { sid: "ses_b" })).status === 404
    && (await call("GET", "/scenarios/runs/nope")).status === 404);

  const shock = await call("POST", "/scenarios/run", peg({ template_id: "price_shock", parameters: { direction: "down", magnitude: "0.1", classes: ["governance", "stablecoin"] } }));
  check("price shock by class moves the governance token only: pegged assets are excluded", shock.status === 201 && metric(shock.body.run, "value_change").value === "-3" && shock.body.run.excluded.some((x) => x.reason === "pegged_not_named"), shock.body.run?.results ?? shock.body);
  const both = await call("POST", "/scenarios/run", { subject: { type: "portfolio", id: PF }, shocks: [
    { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STB, discount: "0.05" } },
    { template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: "0.5", asset_ids: [A.STB, A.GOV] } }] });
  // 88.012475 on STB from the first shock only, then 15 on GOV.
  check("composite: a holding hit twice is counted once", both.status === 201 && metric(both.body.run, "value_change").value === "-103.012475" && both.body.run.conservation.holds, both.body.run?.results ?? both.body);
  const before = [count("scenario_runs"), used()];
  const bad = async (o) => { const x = await call("POST", "/scenarios/run", o); return [x.status, x.body.error]; };
  const cases = [
    [peg({ template_id: "liquidity_withdrawal" }), 422, "insufficient_inputs"],
    [peg({ template_id: "bridge_failure", parameters: { bridge_id: BRG, mode: "non_transferable" } }), 422, "insufficient_inputs"],
    [peg({ template_id: "redemption_run", parameters: {} }), 422, "insufficient_inputs"],
    [peg({ parameters: { asset_id: A.STB, discount: "1.01" } }), 400, "parameter_out_of_bounds"],
    [peg({ horizon: "91" }), 400, "parameter_out_of_bounds"],
    [peg({ template_id: "moon" }), 404, "unknown_template"],
    [peg({ subject: { type: "portfolio", id: OTHER } }), 404, "not_found"],
    [peg({ subject: { type: "asset", id: A.STB } }), 400, "invalid_request"],
    [peg({ evidence: { depth: "1" } }), 400, "invalid_request"],
    [peg({ as_of: "soon" }), 400, "invalid_as_of"],
    [peg({ as_of: 5 }), 400, "invalid_as_of"],
    [peg({ parameters: [] }), 400, "invalid_request"],
    [peg({ shocks: [] }), 400, "invalid_request"],
    ["{", 400, "invalid_json"], ["null", 400, "invalid_request"], ["x".repeat(17000), 413, "payload_too_large"],
  ];
  const wrong = [];
  for (const [o, s, e] of cases) { const g = await bad(o); if (!eq(g, [s, e])) wrong.push([typeof o === "string" ? o.slice(0, 8) : o.template_id, s, e, g]); }
  check("refusals are typed: missing evidence 422, bounds 400, unknown 404, caller-supplied evidence 400", !wrong.length, wrong);
  check("a refused request stores nothing and uses no quota", eq([count("scenario_runs"), used()], before));
  check("bounds are inclusive: discount 1 and horizon 90 run", (await call("POST", "/scenarios/run", peg({ horizon: "90", parameters: { asset_id: A.STB, discount: "1" } }))).status === 201);
  const na = await call("POST", "/scenarios/run", peg({ parameters: { asset_id: id("ast", "8") } }));
  check("no affected holdings is an answer, not an error", na.status === 201 && na.body.run.status === "not_applicable" && metric(na.body.run, "affected_exposure").value === "0", na.body);

  check("a free plan cannot run a scenario", (await call("POST", "/scenarios/run", peg(), { sid: "ses_f" })).status === 402);
  db.db.exec("UPDATE tier_quotas SET used = 10 WHERE user_id = 'usr_a'");
  const over = await call("POST", "/scenarios/run", peg({ horizon: "3" }));
  check("over the daily limit: 429 with the limit, no result", over.status === 429 && over.body.error === "quota_exceeded" && over.body.limit === 10 && !over.body.run, over.body);
  check("…but a run already stored can still be read", (await call("POST", "/scenarios/run", peg({ parameters: { asset_id: A.STB, discount: { value: "0.05", low: "0.02", high: "0.1" } } }))).status === 200);
  db.db.exec("DELETE FROM tier_quotas");
}

/* ---------- the analysis page over the real route (#230) ---------- */
{
  const r = await call("GET", AN), a = r.body, own = await analyzePortfolio(
    { getPortfolio: async () => ({ portfolio_id: PF, base_currency: "USD" }), listPositions: async () => (await rowsOf()).map(({ value, ...p }) => p),
      getPrices: async () => ({ snapshot_id: "snap_1", as_of: AS_OF, prices: Object.fromEntries(HELD.filter((h) => h[3]).map((h) => [h[1], { price: h[3], as_of: AS_OF, source: "x" }])) }),
      getGraph: async () => ({ registry_version: "reg_1", graph: GRAPH }) }, { portfolio_id: PF, as_of: AS_OF, price_snapshot_id: "snap_1", registry_version: "reg_1" });
  check("the stored run gives the adapter's own figures: totals and every concentration", r.status === 200 && eq(a.totals, own.analysis.totals) && eq(a.concentration, own.analysis.concentration) && a.contract_version === own.analysis.contract_version, [a.totals, own.analysis?.totals]);
  check("it names its run, and leaks no holder, label or raw reference", a.run.run_id && a.run.positions_changed_since === false && !/SECRET/.test(JSON.stringify(a)) && r.headers.get("cache-control") === "no-store", a.run);
  const page = { window: {} };
  vm.createContext(page);
  for (const f of ["data-table", "table-money", "portfolio-analysis"]) vm.runInContext(readFileSync(new URL(`../assets/js/${f}.js`, import.meta.url), "utf8"), page);
  const text = page.window.DefiPortfolio.render(a).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  check("the page shows it: priced subtotal, what is left out, names and no failed status", /\$1,790\.25 priced subtotal/.test(text) && /had no price at the snapshot/.test(text) && /Stable One/.test(text) && /Issuer One/.test(text) && !/undefined|\[object/.test(text), text.slice(0, 600));
  const quota = count("tier_quotas"), runs = count("scenario_runs"), q = (d) => `?scenario=peg_loss&asset_id=${A.STB}&discount=${d}`;
  const discount = (await call("GET", "/scenarios/templates")).body.templates.find((t) => t.id === "peg_loss").parameters.find((p) => p.key === "discount");
  const never = await call("GET", AN + q("0.0123"));
  check("a scenario that was never run is not run by reading the page", never.status === 200 && never.body.scenario === null && count("tier_quotas") === quota && count("scenario_runs") === runs, never.body.scenario);
  const made = await call("POST", "/scenarios/run", peg({ parameters: { asset_id: A.STB, discount: "0.07" } }));
  const with_ = await call("GET", AN + q("0.07"));
  check("one that was run is shown, the same stored run", made.status === 201 && with_.body.scenario?.run_id === made.body.run.run_id && /Scenario: /.test(page.window.DefiPortfolio.render(with_.body)), [made.body, discount]);
  check("another member's portfolio, an unknown one and a signed-out reader get nothing", eq([(await call("GET", AN, undefined, { sid: "ses_b" })).status, (await call("GET", `/portfolios/${id("prt", "z")}/analysis`)).status, (await call("GET", AN, undefined, { sid: null })).status], [404, 404, 401]));
  check("unknown query names, scenarios, depths and dates are 400 with the field", eq(await Promise.all(["?by=chain", "?scenario=mood", "?depth=9", "?as_of=soon"].map(async (x) => (await call("GET", AN + x)).body.field)), ["by", "scenario", "depth", "as_of"]));
  const shallow = (await call("GET", AN + "?depth=1")).body, early = await call("GET", AN + "?as_of=2026-03-01");
  check("another depth keeps the total; before the first run there is no figure", shallow.inputs.max_depth === 1 && shallow.totals.valued === "1790.2495" && early.status === 422 && !early.body.totals, early.body);
}

/* ---------- one frozen input, every view ---------- */
{
  const prices = { snapshot_id: "snap_1", as_of: AS_OF, currency: "USD", prices: Object.fromEntries(HELD.filter((h) => h[3]).map(([, a, , price]) => [a, { price, as_of: AS_OF, source: "test-prices" }])) };
  const reader = store.reader("usr_a", { prices: async () => prices, graph: async () => ({ registry_version: "reg_1", graph: GRAPH }) });
  const { analysis } = await analyzePortfolio(reader, { portfolio_id: PF, as_of: AS_OF, price_snapshot_id: "snap_1", registry_version: "reg_1", dimensions: ["underlying", "issuer", "bridge", "chain", "class", "custodian"],
    scenario: { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STB } } });
  const lt = (await call("GET", LT)).body.data;
  const scn = (await call("POST", "/scenarios/run", peg())).body.run;
  const total = (await call("POST", "/scenarios/run", peg({ template_id: "price_shock", parameters: { direction: "down", magnitude: "0.1", asset_ids: [A.GOV] } }))).body.run;
  const exp = (await collectAccountExport(db, "usr_a")).portfolio_risk_runs;
  const stored = exp.find((x) => x.type === "lookthrough" && x.id === saved.run_id);
  check("total: analysis, route, scenario and export agree with the hand figure", new Set([analysis.totals.valued, lt.totals.valued, metric(total, "total_exposure_before").value, stored.totals.valued, "1790.2495"]).size === 1,
    [analysis.totals.valued, lt.totals.valued, stored.totals.valued]);
  const legs = (l) => l.map((x) => [x.position_id, (Array.isArray(x.path) ? x.path : x.path.split(">")).join(">"), x.value, x.status]).sort();
  check("every leg is the same in the analysis, the route and the export", eq(legs(analysis.lookthrough.legs), legs(lt.legs)) && eq(legs(lt.legs), legs(stored.exposures)));
  const off = [];
  for (const by of ["underlying", "issuer", "bridge", "chain", "class", "custodian"]) {
    const mine = (await call("GET", CC + "?by=" + by)).body.data.rows.map((r) => [r.key, r.value, r.share_of_valued, r.positions]);
    if (!eq(mine, analysis.concentration[by].rows.map((r) => [r.key, r.value, r.share_of_valued, r.positions]))) off.push(by);
  }
  check("concentration rows are the same in the analysis and the route, in all six dimensions", !off.length, off);
  check("the scenario gives the same results through the analysis and the route", eq(analysis.scenario.results, scn.results));
}

/* ---------- currency, changed holdings ---------- */
{
  clock += DAY / 4;
  const eur = await save({ currency: "EUR", as_of: "2026-06-05T00:00:00Z" });
  check("a run in another currency says so", eur.ok && (await call("GET", LT)).body.data.run.currency === "EUR");
  const refused = await call("POST", "/scenarios/run", peg({ horizon: "4" }));
  check("a scenario on it is refused: results are labelled USD", refused.status === 422 && refused.body.missing[0].currency === "EUR", refused.body);
  check("an invalid currency is refused", (await save({ currency: "eur" })).http === 400);
  sql("DELETE FROM portfolio_lookthrough_runs WHERE id = ?", eur.run_id);
  sql("UPDATE portfolio_positions SET quantity = '1001' WHERE position_id = 'p1'");
  const changed = (await call("GET", LT)).body.data;
  check("changed holdings are reported; the stored figures are not silently updated", changed.run.positions_changed_since === true && changed.totals.valued === "1790.2495", changed.run);
  sql("UPDATE portfolio_positions SET quantity = '1000' WHERE position_id = 'p1'");
  sql("DELETE FROM portfolio_positions WHERE position_id = 'p5'");
  const stale = (await call("GET", AN)).body;
  check("the analysis says that holdings changed since its run", stale.run.positions_changed_since === true && stale.uncertainty.some((u) => u.code === "positions_changed_since_run"), stale.uncertainty);
  check("a removed holding is reported too", (await call("GET", CC)).body.data.run.positions_changed_since === true);
}

/* ---------- one-year retention ---------- */
{
  const realNow = Date.now, NOW = Date.parse("2028-03-01T03:17:00Z"), YEAR = 365 * DAY;
  const before = count("scenario_runs"), legs = count("portfolio_exposures"), lookthroughs = count("portfolio_lookthrough_runs");
  sql("CREATE TEMP TABLE kept_runs AS SELECT * FROM scenario_runs");
  sql(`UPDATE scenario_runs SET created_at = ${NOW - YEAR}`);
  const oldest = db.db.prepare("SELECT rowid AS r FROM scenario_runs ORDER BY rowid LIMIT 1").get().r;
  sql(`UPDATE scenario_runs SET created_at = ${NOW - YEAR - 1} WHERE rowid = ${oldest}`);
  Date.now = () => NOW;
  try {
    const off = await runRetentionPrune({ HEALTH_DB: db });
    check("retention: off by default, nothing is deleted", before > 1 && count("scenario_runs") === before && !("scenario_runs" in off.deleted), [before, off]);
    const typo = await runRetentionPrune({ HEALTH_DB: db, SCENARIO_RUN_PRUNE_ENABLED: "1" });
    check("retention: only the exact value \"true\" turns it on", count("scenario_runs") === before && !("scenario_runs" in typo.deleted));
    const on = await runRetentionPrune({ HEALTH_DB: db, SCENARIO_RUN_PRUNE_ENABLED: "true" });
    check("retention: a run older than 365 days goes, one exactly 365 days old stays",
      SCENARIO_RUN_RETENTION_DAYS === 365 && on.deleted.scenario_runs === 1 && count("scenario_runs") === before - 1, [on, count("scenario_runs")]);
    check("retention: look-through runs and their legs are kept", count("portfolio_exposures") === legs && count("portfolio_lookthrough_runs") === lookthroughs);
  } finally { Date.now = realNow; }
  sql("DELETE FROM scenario_runs"); sql("INSERT INTO scenario_runs SELECT * FROM kept_runs");
}

/* ---------- export and deletion ---------- */
{
  const mine = (await collectAccountExport(db, "usr_a")).portfolio_risk_runs, theirs = (await collectAccountExport(db, "usr_b")).portfolio_risk_runs;
  check("export holds the owner's runs with every assumption, and no one else's", mine.some((x) => x.type === "scenario" && x.run.assumptions.length) && theirs.length === 0, [mine.length, theirs]);
  const n = count("scenario_runs");
  await eraseAccountRiskData(db, "usr_b");
  check("deleting another account leaves these runs", count("scenario_runs") === n && n > 0);
  const gone = await eraseAccountRiskData(db, "usr_a");
  check("account deletion removes runs, exposures and scenarios", gone.scenario_runs === n && ["scenario_runs", "portfolio_exposures", "portfolio_lookthrough_runs"].every((t) => count(t) === 0), gone);
  for (const t of ["scenario_runs", "portfolio_exposures", "portfolio_lookthrough_runs"]) db.db.exec("DROP TABLE " + t);
  const missing = await runRetentionPrune({ HEALTH_DB: db, SCENARIO_RUN_PRUNE_ENABLED: "true" });
  check("retention: a missing table is reported, not hidden", missing.ok === false && missing.scenario_runs_error === "retention_query_failed", missing);
  check("deletion still works where 0066 is not applied", !("scenario_runs" in await eraseAccountRiskData(db, "usr_a")));
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
