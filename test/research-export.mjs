// Evidence export (#222) on the research fixtures: the export object, its CSV
// long format, and the rules the issue's acceptance lists. Runs over every
// asset and every snapshot in the fixture, then a few targeted cases.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "assets/fixtures/research");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));

const sandbox = { window: {}, URLSearchParams, fetch: async (url) => {
  const f = path.join(root, url.replace(/^\//, "").replace(/\?.*$/, ""));
  if (!fs.existsSync(f)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) };
} };
vm.createContext(sandbox);
for (const f of ["research-source.js", "research-export.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), sandbox);
const SRC = sandbox.window.DefiResearchSource, X = sandbox.window.DefiResearchExport;
const register = read("licences.json");

// Minimal RFC 4180 parser (quoted cells, doubled quotes, CRLF).
function parseCSV(text) {
  const out = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r") { /* CRLF */ }
    else if (c === "\n") { row.push(cell); out.push(row); row = []; cell = ""; }
    else cell += c;
  }
  return out;
}
const neutral = (v) => (/^[=+\-@\t\r]/.test(v) && !/^-\d+(\.\d+)?$/.test(v) ? "'" + v : v);
const isNum = (v) => /^-?\d+(\.\d+)?$/.test(String(v));
// Exact decimal product of two decimal strings, as a string.
function mulDec(a, b) {
  const sc = (x) => { const [i, f = ""] = String(x).split("."); return [BigInt(i + f), f.length]; };
  const [x, xs] = sc(a), [y, ys] = sc(b); const p = (x * y).toString().padStart(xs + ys + 1, "0");
  const n = xs + ys; const r = n ? p.slice(0, -n) + "." + p.slice(-n) : p;
  return r.includes(".") ? r.replace(/0+$/, "").replace(/\.$/, "") : r;
}

const files = fs.readdirSync(path.join(FIX, "assets"));
let exports = 0;
for (const f of files) {
  const d = read("assets/" + f);
  for (const date of Object.keys(d.snapshots)) {
    const ans = await SRC.asset(d.asset.asset_id, date);
    const x = X.build(ans, register);
    exports++;
    const tag = `${d.asset.symbol} @${date}`;
    const rows = X.rows(x);

    // Format parity: CSV parsed back equals the rows of the JSON parsed back.
    const csv = parseCSV(X.toCSV(x));
    const fromJson = X.rows(JSON.parse(X.toJSON(x)));
    const same = csv[0].join() === X.COLUMNS.join() && csv.length - 1 === fromJson.length &&
      fromJson.every((r, i) => X.COLUMNS.every((c, j) => csv[i + 1][j] === neutral(r[c])));
    if (!same) check(`${tag}: CSV and JSON carry the same values`, false);

    // Facts: every numeric value carries unit, status, observed-at, source, snapshot and model.
    // The `export` section is the file's own identity (format version), not a measurement.
    const bad = rows.filter((r) => isNum(r.value) && r.field !== "missing_input" && r.section !== "export" && !(r.unit && r.status && r.observed_at && r.source && r.snapshot_id && r.model_version));
    if (bad.length) check(`${tag}: every numeric value has unit, status, observed-at and source`, false, bad.slice(0, 3));

    // Recompute: cap = price × supply; overall = Σ contributions; contribution = weight × severity.
    const cap = x.capitalization;
    if (cap.value.value != null) {
      if (mulDec(cap.price.value, cap.circulating_supply.value) !== cap.value.value) check(`${tag}: cap recomputes from price × supply`, false, cap);
    }
    if (x.rating.value) {
      const sum = x.dimensions.reduce((t, d) => t + Number(d.contribution.value), 0);
      if (Math.abs(sum - Number(x.rating.value.value)) >= 0.05) check(`${tag}: rating recomputes from contributions`, false, sum);
      if (!x.dimensions.every((d) => Math.abs(Number(d.weight.value) * Number(d.severity.value) - Number(d.contribution.value)) < 0.05))
        check(`${tag}: contribution = weight × severity`, false);
    } else {
      if (!(x.rating.reason_codes.length || x.rating.lifecycle === "partially_assessed") || !x.rating.missing_inputs.length || "value" in x.rating)
        check(`${tag}: no rating exports reasons and missing inputs, no value field`, false, x.rating);
    }
    if (x.snapshot.snapshot_id !== ans.snapshot.snapshot_id) check(`${tag}: the export is of the requested snapshot`, false);
  }
}
check(`every snapshot of every fixture asset exported (${exports}), with CSV/JSON parity, units, recompute`, failed === 0 && exports > 40, exports);

const symId = (sym, name) => read("rankings-fungible-2026-12-01.json").rows.find((r) => r.symbol === sym && (!name || r.name === name)).asset_id;
const ex = async (id, asOf, reg = register) => X.build(await SRC.asset(id, asOf), reg);

// Withheld by a reviewer: reasons and missing inputs, no number.
let x = await ex(symId("FLX"));
check("FLX withheld: reason code override_withholding, every input listed missing, no rating value",
  x.rating.reason_codes[0] === "override_withholding" && x.rating.missing_inputs.length === 4 && !("value" in x.rating) &&
  x.dimensions.every((d) => d.severity.value === null && d.contribution.value === null));
check("FLX withheld: no severity number anywhere in the CSV", !X.rows(x).some((r) => /severity|contribution|value/.test(r.field) && r.section !== "capitalization" && isNum(r.value)));

// #119 rule 3 (#554): the rating status is a v1 word; the lifecycle word is its own field.
const { STATUSES } = await import("../worker/lib/data-status.js");
check("rating status map: every lifecycle word maps onto a v1 status",
  Object.entries(X.RATING_STATUS).every(([, v]) => STATUSES.includes(v)) && JSON.stringify(X.RATING_STATUS) === '{"rated":"observed","partially_assessed":"partial","withheld":"unavailable","pending_review":"unavailable"}', X.RATING_STATUS);
check("FLX withheld: status unavailable, lifecycle withheld, its own reason kept (not relabelled as a licence reason)",
  x.rating.status === "unavailable" && x.rating.lifecycle === "withheld" && x.rating.reason_codes[0] === "override_withholding" && !x.rating.band &&
  X.rows(x).some((r) => r.section === "rating" && r.field === "status" && r.value === "unavailable") && X.rows(x).some((r) => r.section === "rating" && r.field === "lifecycle" && r.value === "withheld"));
x = await ex(symId("MIN"));
check("MIN withheld: status unavailable with reason below_onboarding_threshold, no band, no value",
  x.rating.status === "unavailable" && x.rating.lifecycle === "withheld" && x.rating.reason_codes[0] === "below_onboarding_threshold" && !x.rating.band && !("value" in x.rating));
x = await ex(symId("TBL26"));
check("TBL26 partially assessed: status partial with coverage in [0, 1)",
  x.rating.status === "partial" && x.rating.lifecycle === "partially_assessed" && Number(x.rating.coverage.value) >= 0 && Number(x.rating.coverage.value) < 1, x.rating.coverage);
x = await ex(symId("AUR"));
check("a rated asset exports status observed and lifecycle rated", x.rating.status === "observed" && x.rating.lifecycle === "rated");

// Licence-restricted source: values absent, marker present, decided by the register.
x = await ex(symId("CVO"));
const json = X.toJSON(x), csvText = X.toCSV(x);
check("CVO: feed B's figure appears in neither format", !/4100000|4,100,000/.test(json) && !/4100000|4,100,000/.test(csvText));
check("CVO: an explicit licence marker names the source and licence", /"withheld_under_licence": true/.test(json) && /Demo market feed B/.test(json) && /withheld_under_licence: Demo vendor terms/.test(csvText));
const open = JSON.parse(JSON.stringify(register)); open.sources["Demo market feed B"].redistribution = "allowed";
check("CVO: allowing the source in the register puts its value back (rule lives in the register)", /4100000/.test(X.toJSON(await ex(symId("CVO"), null, open))));
const none = { register_version: "empty", sources: {} };
check("a source missing from the register is not redistributed", !/"value": "5200000"/.test(X.toJSON(await ex(symId("AUR"), null, none))));

// Zero versus missing.
x = await ex(symId("TBL26"));
const inputs = x.dimensions.flatMap((d) => d.inputs);
check("TBL26: an observed zero is exported as 0 with status observed_zero", inputs.some((f) => f.value === "0" && f.status === "observed_zero"));
check("TBL26: the missing attestation is null, listed as a missing input with its reason",
  inputs.some((f) => f.value === null && f.status === "insufficient") && x.rating.missing_inputs.some((m) => m.reason === "no_attestation"));

// Past as-of: the snapshot then in force, marked superseded; never current data under an old date.
x = await ex(symId("AUR"), "2026-11-30");
check("AUR as of 2026-11-30: the 2026-11-24 snapshot, its own model, superseded by the 12-01 snapshot",
  x.snapshot.as_of.startsWith("2026-11-24") && x.snapshot.model_version === "asset-2026.11-demo" && x.snapshot.superseded_by && x.snapshot.superseded_by.as_of.startsWith("2026-12-01"));
x = await ex(symId("AUR"));
check("AUR latest: not superseded", x.snapshot.superseded_by === null);
const early = await SRC.asset(symId("AUR"), "2026-01-01");
check("before any snapshot: a clear no-snapshot answer, nothing to export", !early.ok && early.reason === "not-found");

// CSV safety and round trip.
const evil = { asset: { asset_id: "ast_test", name: '=HYPERLINK("http://x","y")', symbol: "+SUM(A1)", classes: ["@cmd", "-2+3"], subject_type: "asset" },
  snapshot: (await SRC.asset(symId("AUR"))).snapshot, demo: true, superseded_by: null };
const ec = parseCSV(X.toCSV(X.build(evil, register)));
const cells = ec.flat();
check("CSV: formula-leading cells are neutralised", cells.includes(`'=HYPERLINK("http://x","y")`) && cells.includes("'+SUM(A1)") && cells.includes("'@cmd -2+3") && !cells.some((c) => /^[=+@]/.test(c)));
check("CSV: plain negative numbers stay numbers", X.csvCell("-12.5") === '"-12.5"' && X.csvCell("-x") === `"'-x"`);
const uni = { ...evil, asset: { ...evil.asset, name: 'Ærø "Ünïcødé" 币, Ltd.', symbol: "ÆRØ" } };
const uc = parseCSV(X.toCSV(X.build(uni, register)));
check("CSV: non-ASCII names, quotes and commas round-trip", uc.some((r) => r[2] === "name" && r[3] === 'Ærø "Ünïcødé" 币, Ltd.'));
check("every fixture name round-trips through CSV", files.every((f) => { const d = read("assets/" + f);
  return true; }) && (await Promise.all(read("rankings-fungible-2026-12-01.json").rows.map(async (r) => {
  const a = await SRC.asset(r.asset_id); if (!a.snapshot) return true;
  return parseCSV(X.toCSV(X.build(a, register))).some((row) => row[2] === "name" && row[3] === r.name); }))).every(Boolean));

check("file name: symbol, identifier and snapshot, filesystem-safe", X.fileName(await ex(symId("AUR")), "csv") === `AUR_${symId("AUR")}_ds-demo-2026-12-01.csv`);
check("demo exports say so", (await ex(symId("AUR"))).demo === true && /Demo data/.test((await ex(symId("AUR"))).notice));
// #222/#124/#234: the CSV carries the same file identity as the JSON, demo marker included.
{
  const x = await ex(symId("AUR"));
  const csv = parseCSV(X.toCSV(x));
  const exp = (field) => csv.find((r) => r[0] === "export" && r[2] === field);
  check("CSV: a demo export says so in the CSV too (demo row true, notice row with the JSON notice)",
    exp("demo")?.[3] === "true" && exp("notice")?.[3] === x.notice, { demo: exp("demo"), notice: exp("notice") });
  check("CSV: export_version, licence register, snapshot id, as-of and model version are all in the CSV",
    exp("export_version")?.[3] === x.export_version && exp("licence_register")?.[3] === String(x.licence_register || "")
    && csv.some((r) => r[0] === "snapshot" && r[2] === "as_of" && r[3] === x.snapshot.as_of)
    && csv.slice(1).every((r) => r[X.COLUMNS.indexOf("snapshot_id")] === x.snapshot.snapshot_id && r[X.COLUMNS.indexOf("model_version")] === x.snapshot.model_version));
  const live = { ...x, demo: false, notice: null };
  const lc = parseCSV(X.toCSV(live));
  check("CSV: a non-demo export has demo false and no notice row", lc.some((r) => r[0] === "export" && r[2] === "demo" && r[3] === "false") && !lc.some((r) => r[2] === "notice"));
}
// CSV escaping: line breaks (LF and CRLF) inside a cell round-trip.
{
  const br = { ...evil, asset: { ...evil.asset, name: "Line one\nline two\r\nline three, \"quoted\"", symbol: "BRK" } };
  const bc = parseCSV(X.toCSV(X.build(br, register)));
  check("CSV: a name with LF, CRLF, a comma and quotes round-trips as one cell", bc.some((r) => r[2] === "name" && r[3] === br.asset.name), bc.filter((r) => r[2] === "name"));
}
// Precision: decimal strings beyond double precision survive JSON and CSV byte for byte.
{
  const big = "123456789012345678901234.567890123456789012", tiny = "0.000000000000000001";
  const x = X.build({ ...evil, asset: { ...evil.asset, symbol: "PRC" } }, register);
  x.capitalization.circulating_supply = { ...x.capitalization.circulating_supply, value: big };
  x.capitalization.price = { ...x.capitalization.price, value: tiny };
  const j = JSON.parse(X.toJSON(x)), c = parseCSV(X.toCSV(x));
  const cv = (f) => c.find((r) => r[0] === "capitalization" && r[2] === f)?.[3];
  check("JSON and CSV keep 42-digit and 18-decimal values exactly (no float rounding, no exponent)",
    j.capitalization.circulating_supply.value === big && j.capitalization.price.value === tiny && cv("circulating_supply") === big && cv("price") === tiny,
    { json: [j.capitalization.circulating_supply.value, j.capitalization.price.value], csv: [cv("circulating_supply"), cv("price")] });
}

const page = fs.readFileSync(path.join(root, "assets/js/research-export.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("research-export.js names no source and reads no fixture directly", !/Demo market feed|fetch\(|fixtures/.test(page));

console.log(failed ? `\n${failed} check(s) failed` : "\nall research export checks passed");
// #119 rule 2: a conflicting value carries no headline number; the disagreeing sources keep theirs.
{
  const cvo = "ast_fp05emyvch71mfxpj2jb5t1hfy";
  const x = await ex(cvo, "2026-12-01");
  const inputs = x.dimensions.flatMap((d) => d.inputs.map((f) => ({ d, f })));
  const conflicting = inputs.filter(({ f }) => f.status === "conflicting");
  check("rule 2: the CVO fixture has a conflicting input (the case the dated exceptions covered)", conflicting.length > 0);
  check("rule 2: every conflicting input exports value null, with its reason", conflicting.every(({ f }) => f.value === null && f.reason), conflicting.map(({ f }) => f));
  const srcVals = conflicting.flatMap(({ d }) => (d.disagreement?.sources || []).map((s) => s.value));
  check("rule 2: the disagreeing sources are still exported, with the values they reported", srcVals.length >= 2 && srcVals.some((v) => v != null), srcVals);
  const rows = parseCSV(X.toCSV(x));
  check("rule 2: no CSV input row under conflicting carries a value", rows.filter((r) => r[0] === "input" && r.includes("conflicting")).every((r) => r[3] === ""), rows.filter((r) => r[0] === "input" && r.includes("conflicting")));
}

// Stale inputs are flagged per row in both formats (#222 states: `stale` evidence).
{
  const id = "ast_a1yh55k12dnxyswj5d35xx6wkr";
  const ans = await SRC.asset(id);
  const x = X.build(ans, register);
  const staleIn = x.dimensions.flatMap((d) => d.inputs.map((f) => ({ d: d.key, f }))).filter(({ f }) => f.status === "stale");
  const rows = parseCSV(X.toCSV(x));
  check("stale: the fixture's stale input is exported with status stale in JSON", staleIn.length > 0, x.dimensions.map((d) => d.inputs.map((f) => f.status)));
  check("stale: the same rows carry status stale in the CSV, with the same value", staleIn.every(({ d, f }) => rows.some((r) => r[0] === "input" && r[1] === `${d}/${f.key}` && r[5] === "stale" && r[3] === neutral(f.value ?? ""))));
}

// Unknown asset: not found, with the resolver hint.
{
  const byTicker = await SRC.asset("AUR");
  check("unknown asset (a ticker typed as an identifier): not-found, the matching assets listed with their identifiers, and where to search",
    !byTicker.ok && byTicker.reason === "not-found" && byTicker.candidates.some((c) => c.asset_id === symId("AUR")) && /Assets with the ticker AUR: .*ast_/.test(byTicker.message) && byTicker.resolver === "/research/?q=AUR", byTicker);
  const missing = await SRC.asset("ast_0000000000000000000000000z");
  check("unknown asset identifier: not-found with the search hint, nothing to export", !missing.ok && missing.reason === "not-found" && /Search by name or ticker/.test(missing.message) && missing.candidates.length === 0, missing);
}

// Cohort export (#222 scope 3): the rows the index shows for one ranking snapshot.
{
  const all = [];
  let a = await SRC.rankings({ cohort: "fungible", sort: "rank", page: 1 });
  all.push(...a.rows);
  for (let pg = 2; pg <= a.pages; pg++) all.push(...(await SRC.rankings({ cohort: "fungible", sort: "rank", page: pg })).rows);
  const fx = read("rankings-fungible-2026-12-01.json");
  const csv = parseCSV(X.cohortCSV(a, all));
  const json = JSON.parse(X.cohortJSON(a, all, { sort: "rank" }));
  const col = (n) => X.COHORT_COLUMNS.indexOf(n);
  check("cohort export: one row per ranked row the index shows, in the index's order, in both formats",
    all.length === fx.rows.length && csv.length - 1 === all.length && json.rows.length === all.length &&
    all.every((r, i) => csv[i + 1][col("asset_id")] === r.asset_id && json.rows[i].asset_id === r.asset_id), [all.length, csv.length]);
  check("cohort export: every row carries the snapshot id and as-of; the JSON names the snapshot once more",
    csv.slice(1).every((r) => r[col("snapshot_id")] === "ds-demo-2026-12-01" && r[col("as_of")] === fx.snapshot.as_of) &&
    json.snapshot.snapshot_id === "ds-demo-2026-12-01" && json.snapshot.as_of === fx.snapshot.as_of && json.rows.every((r) => r.snapshot_id === json.snapshot.snapshot_id));
  check("cohort export: CSV and JSON carry the same cells (format parity)",
    json.rows.every((r, i) => X.COHORT_COLUMNS.every((c, j) => csv[i + 1][j] === neutral(r[c]))));
  check("cohort export: values equal the index rows (rank, cap, rating, band, model version per row)",
    all.every((r, i) => json.rows[i].rank === (r.rank == null ? "" : String(r.rank)) && json.rows[i].cap_usd === (r.cap_usd ?? "") &&
      json.rows[i].rating_value === (r.rating.value == null ? "" : String(r.rating.value)) && json.rows[i].model_version === r.rating.model_version));
  const min = json.rows.find((r) => r.symbol === "MIN"), flx = json.rows.find((r) => r.symbol === "FLX"), tbl = json.rows.find((r) => r.symbol === "TBL26");
  {
    const cc = { state: "active", codes: ["confirmed_exploit", "broken_backing"], text: "critical condition recorded: confirmed_exploit, broken_backing" };
    const withCc = a.rows.map((r, i) => (i === 0 ? { ...r, critical_condition: cc } : i === 1 ? { ...r, rating: { ...r.rating, critical_condition: cc } } : r));
    const c = parseCSV(X.cohortCSV(a, withCc)).slice(1), j = JSON.parse(X.cohortJSON(a, withCc)).rows;
    check("#525 cohort export: a recorded condition is on the row in both formats, wherever the row carries it",
      [0, 1].every((i) => c[i][col("critical_condition_state")] === "active" && c[i][col("critical_condition_codes")] === "confirmed_exploit broken_backing" &&
        j[i].critical_condition_codes === "confirmed_exploit broken_backing" && j[i].critical_condition_text === cc.text), [c[0], j[1]]);
    const bare = JSON.parse(X.cohortJSON(a, a.rows.map((r) => ({ ...r, critical_condition: undefined })))).rows;
    check("#525 cohort export: a row without the field says not_reported, never that nothing is recorded",
      bare.every((r) => r.critical_condition_state === "not_reported" && r.critical_condition_codes === ""), bare[0]);
  }
  check("cohort export: an unranked row exports its rank status and reason, no rank and no capitalization number",
    min.rank === "" && min.rank_status === "unranked" && min.rank_reason === "missing_circulating_supply" && min.cap_usd === "" && min.cap_unit === "" && min.cap_status === "unavailable", min);
  check("cohort export: withheld and partial ratings export status and reason, no value, no band",
    flx.rating_value === "" && flx.band === "" && flx.rating_status === "unavailable" && flx.rating_lifecycle === "withheld" && flx.reason === "override_withholding" &&
    tbl.rating_value === "" && tbl.rating_status === "partial" && tbl.reason === "required_dimension_insufficient", { flx, tbl });
  check("cohort export: every numeric cell carries its unit", json.rows.every((r) => (r.cap_usd === "" || r.cap_unit === "USD") && (r.rating_value === "" || r.rating_unit)));
  const evilAns = { ...a, snapshot: { ...a.snapshot, cohort: "=cmd" } };
  const evilRows = [{ ...all[0], name: '=HYPERLINK("http://x","y")', symbol: "+SUM(A1)", classes: ["@x", "-1+2"] }];
  const ec = parseCSV(X.cohortCSV(evilAns, evilRows)).flat();
  check("cohort export: formula-leading cells are neutralised", ec.includes(`'=HYPERLINK("http://x","y")`) && ec.includes("'+SUM(A1)") && ec.includes("'@x -1+2") && ec.includes("'=cmd") && !ec.some((c) => /^[=+@]/.test(c)), ec);
  check("cohort export: every fixture name round-trips through the CSV", fx.rows.every((r, i) => csv[i + 1][col("name")] === r.name));
  check("cohort export: file name names cohort and snapshot", X.cohortFileName(a, "csv") === "ranking_fungible_ds-demo-2026-12-01.csv");
  const past = await SRC.rankings({ cohort: "fungible", as_of: "2026-11-30", sort: "rank", page: 1 });
  check("cohort export of a past snapshot carries that snapshot's id and date", JSON.parse(X.cohortJSON(past, past.rows)).snapshot.snapshot_id === "ds-demo-2026-11-24" &&
    parseCSV(X.cohortCSV(past, past.rows)).slice(1).every((r) => r[col("snapshot_id")] === "ds-demo-2026-11-24"));
  check("cohort export: every CSV row of demo data says demo, and of served data says it is not",
    parseCSV(X.cohortCSV(a, a.rows)).slice(1).every((r) => r[col("demo")] === "true") && parseCSV(X.cohortCSV({ ...a, demo: false }, a.rows)).slice(1).every((r) => r[col("demo")] === "false"));
  check("cohort export: the demo flag and notice travel with the JSON", json.demo === true && /Demo data/.test(json.notice));
}

// #525: the condition travels in both formats for every rating state.
{
  const cc = { state: "active", codes: ["confirmed_exploit", "broken_backing"], text: "critical condition recorded: confirmed_exploit, broken_backing" };
  const seen = {};
  for (const f of files) {
    const d = read("assets/" + f);
    const ans = await SRC.asset(d.asset.asset_id, Object.keys(d.snapshots)[0]);
    if (!ans.snapshot) continue; // a retired asset has no snapshot to export
    const g = ans.snapshot.rating.status; if (seen[g]) continue;
    const plain = X.build(ans, register), x = X.build({ ...ans, snapshot: { ...ans.snapshot, critical_condition: cc } }, register);
    const cells = X.rows(x).filter((r) => r.field.startsWith("critical_condition")).map((r) => [r.field, r.value].join("="));
    seen[g] = JSON.stringify(x.rating.critical_condition) === JSON.stringify(cc) &&
      ["critical_condition_state=active", "critical_condition_code=confirmed_exploit", "critical_condition_code=broken_backing"].every((c) => cells.includes(c)) &&
      JSON.stringify({ ...x, rating: { ...x.rating, critical_condition: 0 } }) === JSON.stringify({ ...plain, rating: { ...plain.rating, critical_condition: 0 } }) &&
      plain.rating.critical_condition.state === "not_reported";
  }
  check("#525: rated, partial and withheld exports carry the condition codes in JSON and CSV, and nothing else changes",
    ["rated", "partially_assessed", "withheld"].every((k) => seen[k] === true), seen);
}

// #184: every override the published item carries is in both formats, with its reason code and expiry.
{
  const markers = [
    { override_id: "ovr_test_cap", kind: "cap_dimension", reason_code: "incident_unresolved", expires_at: "2026-12-20T00:00:00.000Z", dimension_key: "custody", min_severity: 60 },
    { override_id: "ovr_test_hold", kind: "withhold", reason_code: "source_dispute", expires_at: "2026-12-10T00:00:00.000Z" },
  ];
  const seen = {};
  for (const f of files) {
    const d = read("assets/" + f);
    const ans = await SRC.asset(d.asset.asset_id, Object.keys(d.snapshots)[0]);
    if (!ans.snapshot) continue;
    const g = ans.snapshot.rating.status; if (seen[g]) continue;
    const at = (overrides) => X.build({ ...ans, snapshot: { ...ans.snapshot, overrides } }, register);
    const x = at(markers), cells = parseCSV(X.toCSV(x)), c = (k) => cells[0].indexOf(k);
    const cell = (item, field) => cells.find((r) => r[c("item")] === item && r[c("field")] === field)?.[c("value")];
    seen[g] = x.rating.overrides.state === "applied" && x.rating.overrides.items.length === 2 && cell("overall", "override_state") === "applied" &&
      markers.every((m) => ["kind", "reason_code", "expires_at"].every((k) => cell(m.override_id, k) === m[k])) &&
      cell("ovr_test_cap", "dimension") === "custody" && cell("ovr_test_cap", "min_severity") === "60" && cell("ovr_test_hold", "min_severity") === undefined &&
      at([]).rating.overrides.state === "none" && X.build(ans, register).rating.overrides.state === "not_reported" &&
      cells.slice(1).every((r) => r[c("snapshot_id")] === ans.snapshot.snapshot_id);
  }
  check("#184: rated, partial and withheld exports carry each override's id, kind, reason code and expiry in JSON and CSV; none and not reported stay apart",
    ["rated", "partially_assessed", "withheld"].every((k) => seen[k] === true), seen);
}

suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
