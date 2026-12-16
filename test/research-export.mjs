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
    const bad = rows.filter((r) => isNum(r.value) && r.field !== "missing_input" && !(r.unit && r.status && r.observed_at && r.source && r.snapshot_id && r.model_version));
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
      if (!(x.rating.reason_codes.length || x.rating.status === "partially_assessed") || !x.rating.missing_inputs.length || "value" in x.rating)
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

// #119 rule 3 / #222 owner decision (2026-12-15): rating.status keeps the
// lifecycle word; rating.data_status carries the v1 word beside it, in both formats.
const V1 = ["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting"];
const ratingRows = (x) => X.rows(x).filter((r) => r.section === "rating" && r.item === "overall");
const bothWords = (x, life, word, reason) => {
  const rs = ratingRows(x), st = rs.find((r) => r.field === "status"), ds = rs.find((r) => r.field === "data_status");
  return x.rating.status === life && x.rating.data_status === word && x.rating.data_status_reason === reason &&
    st && st.value === life && st.status === word && st.reason === (reason || "") &&
    ds && ds.value === word && ds.status === word && ds.reason === (reason || "");
};
check("FLX withheld: rating.status stays 'withheld', data_status 'unavailable' with its reason, in JSON and CSV",
  bothWords(x, "withheld", "unavailable", "override_withholding"));
check("MIN withheld: data_status 'unavailable', reason below_onboarding_threshold",
  bothWords(await ex(symId("MIN")), "withheld", "unavailable", "below_onboarding_threshold"));
check("TBL26 partially assessed with no score: data_status 'insufficient', never partial without a value",
  bothWords(await ex(symId("TBL26")), "partially_assessed", "insufficient", "required_dimension_insufficient"));
check("a rated asset: lifecycle 'rated', data_status 'observed', no reason", bothWords(await ex(symId("AUR")), "rated", "observed", null));
{
  const g0 = { snapshot: { snapshot_id: "s", as_of: "2026-12-01T00:00:00Z", model_version: "m", rating: {} }, asset: { asset_id: "a", symbol: "A" } };
  const mk = (rating) => X.build({ ...g0, snapshot: { ...g0.snapshot, rating } }, register).rating;
  const pa = mk({ status: "partially_assessed", value: 40, coverage: 0.6 });
  const pr = mk({ status: "pending_review" });
  check("synthetic: partially assessed with a score is 'partial' and its coverage is in [0, 1); an unknown lifecycle word is 'unavailable' naming it",
    pa.data_status === "partial" && Number(pa.coverage.value) >= 0 && Number(pa.coverage.value) < 1 &&
    pr.status === "pending_review" && pr.data_status === "unavailable" && pr.data_status_reason === "pending_review");
}
let everyV1 = true;
for (const f of fs.readdirSync(path.join(FIX, "assets")).filter((n) => n.endsWith(".json"))) {
  const fx = JSON.parse(fs.readFileSync(path.join(FIX, "assets", f), "utf8"));
  for (const d of Object.keys(fx.snapshots || {})) {
    const r = X.build({ ok: true, asset: fx.asset, snapshot: fx.snapshots[d] }, register).rating;
    if (!V1.includes(r.data_status) || (r.data_status !== "observed" && !r.data_status_reason)) everyV1 = false;
  }
}
check("every fixture rating carries a v1 data_status, with a reason whenever it is not observed", everyV1);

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

suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
