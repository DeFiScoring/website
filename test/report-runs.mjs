// Reports on a member's own stored look-through and scenario runs (#234, #230, #231), through the /api/v1 dispatcher and
// the real stores and engines: make, download in every format, rebuild, and refuse anything that no longer adds up.
// Synthetic portfolio; no network.
//   node --no-warnings test/report-runs.mjs
import "./lib/net-guard.mjs";
import { D1 } from "./d1.mjs";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { formatParity, parseRendered } from "../worker/lib/report-render.js";
import { D1ReportRecords } from "../worker/lib/report-records-d1.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 700)}`); };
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

const db = new D1("./migrations");
const sql = (q, ...v) => db.db.prepare(q).run(...v);
const clock = Date.now();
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

const ON = { PORTFOLIO_RISK_API_ENABLED: "true", REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" };
async function call(method, path, body, { sid = "ses_a", env = ON } = {}) {
  const res = await handleV1(new Request("https://defiscoring.test/api/v1" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {} }), { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, { now: () => clock });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, body: json, text };
}
const store = new D1PortfolioStore(db, { clock: () => clock });
const rows = (await store.listPositions("usr_a", PF)).map((p) => ({ ...p, value: VALUE[p.position_id] }));
const saveRun = (o = {}) => store.saveLookthroughRun("usr_a", PF, { rows, graph: { registry_version: "reg_1", graph: GRAPH }, price_snapshot_id: "snap_1", as_of: AS_OF, ...o });
const RUN = await saveRun();
let k = 0;
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((x) => v[x] !== undefined).sort().map((x) => [x, sorted(v[x])])) : v);
const eqJson = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const portfolio = { type: "portfolio", id: PF };
const make = (body, o) => call("POST", "/reports", { request_key: `runs-${String(++k).padStart(5, "0")}`, subject: portfolio, ...body }, o);
const file = async (id, format) => (await call("GET", `/reports/${id}/download?format=${format}`)).text;
const verify = (id, body = {}) => call("POST", `/reports/${id}/verify`, body);
const record = (id) => new D1ReportRecords(db).get(id);
const formatsAgree = async (id) => { const r = await record(id); return formatParity(r).agree && (await Promise.all(["json", "csv", "html", "pdf"].map((f) => file(id, f)))).every((b, i) => {
  const p = parseRendered(["json", "csv", "html", "pdf"][i], b); return p.report.report_id === id && p.report.content_hash === r.content_hash && p.fields.length > 5; }); };

// ── look-through ────────────────────────────────────────────────────────────
const lt = await make({ type: "lookthrough" });
const LT = lt.body.id, snap = (await record(LT))?.snapshot;
check("a look-through report is made from the stored run", lt.status === 201 && lt.body.inputs.run_id === RUN.run_id && lt.body.inputs.lookthrough_id === RUN.lookthrough_id && lt.body.inputs.price_snapshot_id === "snap_1", lt.body);
check("its totals and legs are the run's own", eqJson(snap.totals, RUN.result.totals) && eqJson(snap.legs, RUN.result.legs) && snap.as_of === AS_OF, snap?.totals);
check("a holding without a price is shown as such and left out of the total", snap.legs.some((l) => l.position_id === "p5" && l.value == null && l.status !== "observed") && snap.totals.valued === "1790.2495", snap.totals);
check("all four formats agree and carry the report id and hash", await formatsAgree(LT), null);
check("no label, holder or raw reference is in any file", !(await Promise.all(["json", "csv", "html", "pdf"].map((f) => file(LT, f)))).join().includes("SECRET"), null);
const v1 = await verify(LT), v2 = await verify(LT);
check("rebuilt twice from the stored run, it is identical", v1.status === 200 && v1.body.matches && v2.body.regenerated_hash === lt.body.content_hash, v1.body);
check("an altered copy is found, with the figure that differs", await (async () => { const a = (await file(LT, "csv")).replace("1790.2495", "9790.2495"), r = await verify(LT, { format: "csv", artifact: a }); return r.body.matches === false && JSON.stringify(r.body.formats.csv.differences).includes("9790.2495"); })(), null);

sql("UPDATE portfolio_positions SET quantity = '1' WHERE position_id = 'p1'");
const later = await saveRun({ as_of: "2026-06-02T23:00:00.000Z", price_snapshot_id: "snap_2" });
check("a later run and changed holdings leave the report as it was", (await verify(LT)).body.matches === true && (await make({ type: "lookthrough" })).body.inputs.run_id === later.run_id, null);
const page = await call("GET", `/portfolios/${PF}/lookthrough?as_of=2026-06-02`), dated = await make({ type: "lookthrough", as_of: "2026-06-02" });
check("a date picks the same run as the portfolio page does", dated.body.inputs.run_id === RUN.run_id && page.text.includes(RUN.lookthrough_id) && (await make({ type: "lookthrough", as_of: "2026-05-01" })).status === 404, [dated.body, page.text.slice(0, 200)]);

// ── scenario runs ───────────────────────────────────────────────────────────
const scenario = async (body) => { const r = await call("POST", "/scenarios/run", { subject: portfolio, as_of: "2026-06-02", ...body }); return r.body.run; };
const PEG = { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STB } };
const made = {};
for (const [name, body] of Object.entries({
  "template defaults": PEG,
  "stated values, thresholds and horizon": { ...PEG, horizon: "30", parameters: { asset_id: A.STB, discount: { value: "0.05", low: "0.02", high: "0.1" } }, thresholds: { concentration_share: "0.1" } },
  "a price shock by class": { template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: "0.1", classes: ["governance", "stablecoin"] } },
  "two shocks at once": { shocks: [{ template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STB, discount: "0.05" } }, { template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: "0.5", asset_ids: [A.STB, A.GOV] } }] },
})) {
  const run = await scenario(body), r = run && await make({ type: "scenario_run", run_id: run.run_id });
  const v = r?.body?.id && await verify(r.body.id), saved = r?.body?.id && (await record(r.body.id)).snapshot;
  made[name] = { run, r };
  check(`scenario (${name}): the report holds the stored run and rebuilds to it`, r?.status === 201 && v.body.matches === true && eqJson({ schema_version: "scenario-report/1", ...run }, saved), [run?.run_id, r?.body, v?.body]);
}
const S1 = made["template defaults"];
check("a scenario's four formats agree, and say it is not a forecast", await formatsAgree(S1.r.body.id) && /not a forecast/i.test(await file(S1.r.body.id, "html")), null);
{
  const lent = rows.map((r) => (r.position_id === "p4" ? { ...r, oracle_feeds: ["feed_1"], lending: { collateral_value: "30", debt_value: "20", liquidation_threshold: "0.8" } } : r));
  await saveRun({ rows: lent, as_of: "2026-05-28T00:00:00.000Z" });
  const run = await scenario({ template_id: "oracle_interruption", template_version: 1, parameters: { feed_id: "feed_1" }, thresholds: { health_factor: "1.3" }, as_of: "2026-05-28" });
  const r = run && await make({ type: "scenario_run", run_id: run.run_id });
  check("a health-factor threshold the member set is kept in the report's inputs and rebuilt with", r?.status === 201 && r.body.inputs.parameters.thresholds.health_factor === "1.3" && run.breaches.length > 0 && (await verify(r.body.id)).body.matches === true, [run?.breaches, r?.body]);
}
const wantShare = await scenario({ ...PEG, thresholds: { concentration_share: "0.99" } });
const unread = await make({ type: "scenario_run", run_id: wantShare.run_id });
check("a run whose threshold it does not record is refused, not reported with another", unread.status === 409 && unread.body.error === "input_mismatch", unread.body);

// ── refusals ────────────────────────────────────────────────────────────────
const errs = async (list) => (await Promise.all(list)).map((r) => `${r.status} ${r.body?.error}`).join();
check("a scenario report names its run; other types cannot", await errs([make({ type: "scenario_run" }), make({ type: "scenario_run", run_id: S1.run.run_id, as_of: "2026-06-01" }), make({ type: "lookthrough", run_id: RUN.run_id }), make({ type: "scenario_run", run_id: S1.run.run_id, results: [] })])
  === "400 invalid_request,400 invalid_request,400 invalid_request,400 unknown_field", null);
const b = { sid: "ses_b" };
check("another member cannot report on, read or check any of it", await errs([make({ type: "lookthrough" }, b), make({ type: "scenario_run", run_id: S1.run.run_id }, b), make({ type: "scenario_run", run_id: S1.run.run_id, subject: { type: "portfolio", id: OTHER } }, b), call("GET", `/reports/${LT}`, undefined, b), call("POST", `/reports/${LT}/verify`, {}, b)])
  === Array(5).fill("404 not_found").join(), null);
check("a run cannot be reported under another portfolio, the member's own included", (await make({ type: "scenario_run", run_id: S1.run.run_id, subject: { type: "portfolio", id: EMPTY } })).status === 404, null);
check("an unknown run, an empty portfolio and another kind of subject are not found", await errs([make({ type: "scenario_run", run_id: "scn_nope" }), make({ type: "lookthrough", subject: { type: "portfolio", id: EMPTY } }), make({ type: "lookthrough", subject: { type: "wallet", id: PF } })]) === Array(3).fill("404 not_found").join(), null);
check("with the portfolio switch off, there is no source, and an asset nobody rated is not found", await errs([make({ type: "lookthrough" }, { env: { ...ON, PORTFOLIO_RISK_API_ENABLED: undefined } }), make({ type: "asset", subject: { type: "asset", id: A.STB } })]) === "503 source_unavailable,404 not_found", null);
await saveRun({ as_of: "2026-05-20T00:00:00.000Z", price_snapshot_id: null });
const unpriced = await make({ type: "lookthrough", as_of: "2026-05-21" });
check("a run without a price snapshot makes no report", unpriced.status === 422 && unpriced.body.error === "inputs_incomplete", unpriced.body);
const status = await call("GET", `/reports/${LT}`);
check("nothing records later price corrections yet, so the status says unchecked, not current", status.body.status === "unavailable", status.body);

// ── stored data that no longer adds up ──────────────────────────────────────
sql("UPDATE scenario_runs SET run_json = REPLACE(run_json, '1760.2495', '9999') WHERE id = ?", S1.run.run_id);
const tampered = JSON.stringify((await store.loadScenarioRun("usr_a", S1.run.run_id)).run) !== JSON.stringify(S1.run);
const t1 = await verify(S1.r.body.id), t2 = await make({ type: "scenario_run", run_id: S1.run.run_id });
check("a changed figure in a stored scenario is caught: no match and no new report", tampered && t1.body.error === "input_mismatch" && t2.status === 409, [tampered, t1.body, t2.body]);
sql("UPDATE portfolio_lookthrough_runs SET input_positions_json = REPLACE(input_positions_json, '\"1000\"', '\"1\"') WHERE id = ?", RUN.run_id);
const t3 = await verify(LT);
check("changed inputs of a stored look-through are caught too", t3.status === 409 && t3.body.error === "input_mismatch", t3.body);
check("the report itself still opens as it was issued", (await file(LT, "json")).includes("1790.2495"), null);
sql("DELETE FROM portfolio_lookthrough_runs WHERE id = ?", later.run_id);
const pruned = (await call("GET", "/reports?type=lookthrough")).body.reports.find((r) => r.inputs?.run_id === later.run_id || r.report_id !== LT);
const gone = db.db.prepare("SELECT id FROM report_records WHERE inputs_json LIKE ?").get(`%${later.run_id}%`);
const t4 = await verify(gone.id);
check("a run that was removed: the copy stays, rebuilding says the inputs are gone", !!pruned && t4.status === 409 && t4.body.error === "inputs_not_retained" && (await call("GET", `/reports/${gone.id}/download?format=json`)).status === 200, t4.body);

console.log(`\nreport-runs: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
