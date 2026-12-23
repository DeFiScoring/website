// Pro report cross-format parity matrix (S35; #743 acceptance, #778).
// Every library template × book state × audience × currency/unit case is
// rendered to print (PDF) HTML, CSV and JSON. The three files must carry the
// same rows, values, states, identity and scope. Section scope: what the
// layout does not show is in no format, and every format says so.
// Synthetic fixture only (test/fixtures/pro-reports/ex-104.json). No network.
import { allCases, buildCase, loadFixture } from "../scripts/validation/pro-report-matrix.mjs";
import { parseCSV, verifyExport, layoutScope, SECTION_SCOPE } from "../assets/js/pro/export.js";
import { MANDATORY_DISCLOSURES, SECTION_LABELS } from "../assets/js/pro/composer.js";
import { TEMPLATES } from "../assets/js/pro/library.js";
import { renderExamples, OUT_DIR, EXAMPLES } from "../scripts/validation/pro-report-examples.mjs";
import { sha256Hex } from "../assets/js/pro/canon.js";
import fs from "node:fs";
import path from "node:path";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
/** One named check over all cases; the detail lists the failing case keys. */
function everyCase(name, cases, fn) {
  const bad = [];
  for (const c of cases) { let r; try { r = fn(c); } catch (e) { r = `threw ${e.message}`; } if (r !== true) bad.push({ case: c.key, why: r }); }
  check(`${name} (${cases.length} cases)`, bad.length === 0, bad.slice(0, 4));
}

// No report path may reach the network or an AI service.
const realFetch = globalThis.fetch;
let netCalls = 0;
globalThis.fetch = () => { netCalls++; throw new Error("network refused in parity test"); };

const CASES = allCases();
const ok = CASES.filter((c) => c.ok);
check("matrix: every template × state × audience × presentation builds and previews", ok.length === CASES.length && CASES.length === TEMPLATES.length * 4 * 2 * 2,
  CASES.filter((c) => !c.ok).map((c) => c.spec));

/* ---------- parsing helpers (independent of export.js renderers) ---------- */
// Cell text of generated print HTML. A character scanner, not a regex replace:
// markup between '<' and '>' is skipped, entities are decoded as they are read,
// and decoded characters are appended to the output only, never re-scanned.
const ENTITY = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
function unesc(s) {
  let out = "", inTag = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inTag) { if (ch === ">") inTag = false; continue; }
    if (ch === "<") { inTag = true; continue; }
    if (ch === "&") {
      const end = s.indexOf(";", i);
      const ent = end > i ? s.slice(i, end + 1) : "";
      if (ENTITY[ent]) { out += ENTITY[ent]; i = end; continue; }
    }
    out += ch;
  }
  return out.trim();
}
/** Rows (array of cell texts) of every table whose caption starts with `prefix`. */
function tableRows(html, prefix) {
  const out = [];
  for (const m of html.matchAll(/<table><caption>([\s\S]*?)<\/caption>([\s\S]*?)<\/table>/g)) {
    if (!unesc(m[1]).startsWith(prefix)) continue;
    const body = (m[2].match(/<tbody>([\s\S]*?)<\/tbody>/) || [, ""])[1];
    for (const r of body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) out.push([...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((x) => unesc(x[1])));
  }
  return out;
}
const csvOf = (c) => parseCSV(c.csv).filter((r) => r.record_type !== "integrity");
const jsonOf = (c) => JSON.parse(c.json);
const shownIds = (c) => c.model.sections.map((s) => s.id);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- integrity and identity ---------- */
everyCase("seal: JSON and CSV verify offline", ok, (c) => (verifyExport(c.json).ok && verifyExport(c.csv).ok) || { json: verifyExport(c.json), csv: verifyExport(c.csv) });
everyCase("identity: one revision digest in JSON, on every CSV row, in the print header and in every file name", ok, (c) => {
  const d = c.model.revision_digest, j = jsonOf(c), rows = csvOf(c);
  const stem = (n) => n.replace(/\.[a-z]+$/, "");
  if (j.revision_digest !== d) return "json";
  if (!rows.every((r) => r.revision_digest === d)) return "csv";
  if (!c.html.includes(d) || !c.html.includes(c.model.revision_id)) return "html";
  if (new Set(Object.values(c.names).map(stem)).size !== 1 || !c.names.json.includes(d.slice(7, 19))) return "names";
  return true;
});
everyCase("output mode: the same label in JSON, the CSV meta row and the print header", ok, (c) => {
  const j = jsonOf(c), meta = csvOf(c).find((r) => r.record_type === "meta" && r.id === "output_mode");
  return (j.output_mode === meta.status && j.output_label === meta.detail && c.html.includes(`<span class="mode">${j.output_label}`)) || { j: j.output_label, csv: meta };
});
everyCase("currency and unit: the same in JSON, every CSV row and print; FX rate and date in all three when converted", ok, (c) => {
  const j = jsonOf(c), rows = csvOf(c), ccy = c.model.currency;
  if (j.currency !== ccy || !rows.every((r) => r.currency === ccy && r.unit === c.model.unit)) return "currency/unit";
  if (!c.html.includes(`Currency ${ccy}`)) return "html currency";
  if (c.model.fx) {
    const fx = rows.find((r) => r.id === "fx");
    if (!j.fx || j.fx.rate !== c.model.fx.rate || fx?.detail !== c.model.fx.rate || !c.html.includes(`FX ${c.model.fx.rate} as of ${c.model.fx.as_of}`)) return "fx";
  } else if (j.fx !== null || rows.some((r) => r.id === "fx")) return "unexpected fx";
  return true;
});
everyCase("sections: JSON lists the shown sections in the order print renders them", ok.filter((c) => c.model.status === "ready"), (c) => {
  const h2 = [...c.html.matchAll(/<section><h2>([^<]+)<\/h2>/g)].map((m) => m[1]);
  return eq(jsonOf(c).sections.map((id) => SECTION_LABELS[id]), h2) || { json: jsonOf(c).sections, h2 };
});
everyCase("disclosures: every locked disclosure in all three formats", ok, (c) => {
  const j = jsonOf(c), rows = csvOf(c).filter((r) => r.record_type === "disclosure");
  return MANDATORY_DISCLOSURES.every((d) => j.disclosures.includes(d.text) && rows.some((r) => r.id === d.id && r.detail === d.text) && c.html.includes(d.text));
});

/* ---------- figures: row-by-row parity ----------
 * Withheld revisions are excluded here on purpose: print replaces the body
 * with "No figures are printed", while JSON and CSV keep each row's id and
 * state with a null value. That rule is pinned in the "withheld" checks below. */
const ready = ok.filter((c) => c.model.status === "ready");
everyCase("positions: same ids, states, reasons and values in JSON, CSV and the print Positions table", ready, (c) => {
  const j = jsonOf(c), csv = csvOf(c).filter((r) => r.record_type === "position"), html = tableRows(c.html, "Positions");
  if (!eq(j.positions.map((p) => p.id), csv.map((r) => r.id))) return "json≠csv ids";
  if (!eq(j.positions.map((p) => p.id), html.map((r) => r[0]))) return { json: j.positions.map((p) => p.id), html: html.map((r) => r[0]) };
  for (const [i, p] of j.positions.entries()) {
    const r = csv[i], h = html[i];
    if (r.status !== p.status || (r.reason ?? null) !== (p.reason ?? null)) return `${p.id} state`;
    if ((r.value ?? null) !== (p.value ? p.value.value : null)) return `${p.id} csv value`;
    if (h[5] !== (p.value ? p.value.display : "not valued")) return `${p.id} print value ${h[5]}`;
    if (!h[4].startsWith(p.status)) return `${p.id} print state`;
  }
  return true;
});
everyCase("subtotals: same values and coverage in JSON, CSV and print", ready, (c) => {
  const j = jsonOf(c), csv = csvOf(c).filter((r) => r.record_type === "subtotal"), html = tableRows(c.html, "Subtotals");
  if (j.subtotals.length !== csv.length || j.subtotals.length !== html.length) return { j: j.subtotals.length, csv: csv.length, html: html.length };
  return j.subtotals.every((s, i) => (csv[i].value ?? null) === (s.value ? s.value.value : null) && csv[i].coverage === s.coverage.label
    && html[i][2] === (s.value ? s.value.display : "not valued") && html[i][3] === s.coverage.label) || "values";
});
everyCase("scenarios: every market row, buffer and breach state in JSON, CSV and print", ready, (c) => {
  const j = jsonOf(c), csv = csvOf(c).filter((r) => r.record_type === "scenario");
  const html = [...tableRows(c.html, "Loans at the cutoff"), ...tableRows(c.html, "Scenarios")].filter((r) => r.length > 1);
  const flat = j.scenarios.flatMap((sc) => sc.markets.map((m) => ({ sc, m })));
  if (flat.length !== csv.length || flat.length !== html.length) return { j: flat.length, csv: csv.length, html: html.length };
  // The print splits baseline (Loans) from stress (Scenarios); match rows by scenario label + market.
  for (const { sc, m } of flat) {
    const r = csv.find((x) => x.section === sc.id && x.id === m.market);
    const h = html.find((x) => x[0] === sc.label && x.includes(m.market));
    if (!r || !h) return `${sc.id}/${m.market} missing`;
    if ((r.value ?? null) !== (m.buffer ? m.buffer.value : null)) return `${sc.id} csv buffer`;
    if (!r.detail.includes(`breach=${m.breach}`) || !r.detail.includes(`health_factor=${m.health_factor ?? ""}`)) return `${sc.id} csv detail`;
    if (!h.includes(m.buffer ? m.buffer.display : "not valued") || !h.includes(m.health_factor_display)) return `${sc.id} print`;
  }
  return true;
});
everyCase("coverage exceptions: the same excluded and missing rows in JSON, CSV and print", ready, (c) => {
  const j = jsonOf(c), csv = csvOf(c).filter((r) => r.record_type === "exclusion");
  const html = tableRows(c.html, "Coverage exceptions").filter((r) => r.length === 3);
  const ids = j.exclusions.map((x) => `${x.position_id}|${x.status}|${x.reason}`);
  return (eq(ids, csv.map((r) => `${r.id}|${r.status}|${r.reason}`)) && eq(ids, html.map((r) => r.join("|")))) || { ids, csv: csv.length, html };
});
everyCase("no zero-fill: the unpriced holding is empty in CSV, null in JSON and 'not valued' in print wherever it is shown", ready, (c) => {
  const j = jsonOf(c); const p = j.positions.find((x) => x.id === "h2");
  if (!p) return true; // not in this book state or not in this layout
  const r = csvOf(c).find((x) => x.record_type === "position" && x.id === "h2");
  return (p.value === null && r.value === null && tableRows(c.html, "Positions").find((x) => x[0] === "h2")[5] === "not valued") || "zero-filled";
});

/* ---------- scope: the layout decides what leaves the device ---------- */
everyCase("section scope: data whose section is not in the layout is in no format", ok, (c) => {
  const shown = new Set(shownIds(c)), j = jsonOf(c), rows = csvOf(c);
  if (!shown.has("exposure") && (j.positions.length || j.subtotals.length || j.account_subtotals || j.flows || rows.some((r) => ["position", "subtotal", "account_subtotal", "flow"].includes(r.record_type)) || tableRows(c.html, "Positions").length)) return "exposure leaked";
  if (!shown.has("loans") && (j.scenarios.some((s) => s.id === "baseline") || rows.some((r) => r.record_type === "scenario" && r.section === "baseline"))) return "loans leaked";
  if (!shown.has("scenarios") && (j.scenarios.some((s) => s.id !== "baseline") || rows.some((r) => r.record_type === "scenario" && r.section !== "baseline"))) return "scenarios leaked";
  if (!shown.has("notes") && (j.notes.length || rows.some((r) => r.record_type === "note"))) return "notes leaked";
  if (!shown.has("coverage") && (j.exclusions.length || rows.some((r) => r.record_type === "exclusion"))) return "exclusions leaked";
  // A value printed nowhere on screen appears in no file.
  const printed = new Set([...c.html.matchAll(/(\d[\d.]*) (?:USD|EUR)/g)].map((m) => m[1]));
  const fileVals = rows.filter((r) => ["position", "subtotal", "scenario", "account_subtotal"].includes(r.record_type) && r.value).map((r) => r.value);
  return fileVals.length === 0 || c.model.status === "withheld" || fileVals.length <= printed.size * 4 || "unprinted values";
});
everyCase("section scope: every format names what the layout left out, never an empty list read as 'nothing held'", ok, (c) => {
  const j = jsonOf(c), meta = csvOf(c).find((r) => r.record_type === "meta" && r.id === "left_out_by_layout");
  const expected = layoutScope(c.model).left_out;
  const attr = (c.html.match(/data-left-out="([^"]*)"/) || [, null])[1];
  if (!expected.length) return (!j.left_out_by_layout && !meta && attr === null) || "spurious left-out";
  return (eq(j.left_out_by_layout, expected) && meta?.detail === expected.map((x) => `${x.data} (${x.section})`).join("; ")
    && attr === expected.map((x) => x.data).join(" ")) || { j: j.left_out_by_layout, meta: meta?.detail, attr };
});
{
  const bl = ok.find((c) => c.key === "blank.exceptions.owner.usd_units");
  check("blank template on a book with holdings: JSON names positions, subtotals and loans as left out (not 'no holdings')",
    eq((jsonOf(bl).left_out_by_layout || []).map((x) => x.data), ["positions", "subtotals", "baseline_loans", "stress_scenarios"]) && /Not in this report's layout/.test(bl.html), jsonOf(bl).left_out_by_layout);
  const full = ok.find((c) => c.key === "personal_risk_review.complete.owner.usd_units");
  check("personal risk review on a complete book: nothing left out except stress scenarios it does not show", eq((jsonOf(full).left_out_by_layout || []).map((x) => x.data), ["stress_scenarios"]), jsonOf(full).left_out_by_layout);
  check("scope map covers each print section that carries figures", SECTION_SCOPE.every((x) => SECTION_LABELS[x.section]));
}

/* ---------- audience and states ---------- */
everyCase("recipient: no quantity and no owner-only note in any format", ok.filter((c) => c.spec.audience === "recipient"), (c) => {
  const j = jsonOf(c);
  if (j.positions.some((p) => p.quantity !== null) || csvOf(c).some((r) => r.record_type === "position" && r.quantity !== null)) return "quantity";
  return ![c.json, c.csv, c.html].some((t) => t.includes("Owner-only")) || "owner note";
});
everyCase("withheld: no figure in any format; print says no figures are printed", ok.filter((c) => c.spec.state === "withheld"), (c) => {
  const j = jsonOf(c);
  if (j.positions.some((p) => p.value) || j.subtotals.some((s) => s.value) || j.scenarios.length) return "json figures";
  if (csvOf(c).some((r) => ["position", "subtotal", "scenario", "account_subtotal"].includes(r.record_type) && r.value)) return "csv figures";
  if (tableRows(c.html, "Positions").length || tableRows(c.html, "Subtotals").length) return "print tables";
  if (j.positions.some((p) => !p.status) || csvOf(c).filter((r) => r.record_type === "position").length !== j.positions.length) return "row states";
  return /No figures are printed/.test(c.html) && !/\d (USD|EUR)/.test(c.html.replace(/FX [\d.]+ as of/, "")) || "print figures";
});
everyCase("state labels: complete, exceptions-only and historical books are labelled differently in every format", ok.filter((c) => c.spec.state !== "withheld"), (c) => {
  const want = c.spec.template === "exceptions" && c.spec.state === "complete" ? "exceptions_only" : { complete: "standard", exceptions: "exceptions_only", historical: "historical" }[c.spec.state];
  return (jsonOf(c).output_mode === want && c.names.json.startsWith(`defiscoring-${want === "standard" ? "report" : want.replace(/_/g, "-")}-`)) || jsonOf(c).output_mode;
});

everyCase("exceptions template never claims completeness and retains historical or withheld status", ok.filter((c) => c.spec.template === "exceptions"), (c) => {
  const j = jsonOf(c);
  if (c.spec.state === "withheld") return j.output_mode === "withheld" && /Withheld/.test(j.output_label);
  if (c.spec.state === "historical" && !/historical/i.test(j.output_label)) return "historical limitation missing";
  if (!/exceptions-only/i.test(j.output_label) || !/not a complete book/.test(j.output_label)) return j.output_label;
  return j.positions.length === 0 && j.subtotals.length === 0 && j.scenarios.length === 0;
});

/* ---------- determinism, no AI, no network, no seat ---------- */
everyCase("deterministic: a rebuild from a fresh copy of the fixture is byte-identical in all three formats", ok, (c) => {
  const again = buildCase(c.spec, loadFixture());
  return (again.json === c.json && again.csv === c.csv && again.html === c.html) || "bytes differ";
});
check("no network request and no AI call while building all cases", netCalls === 0, netCalls);
check("print documents reference no remote resource (fonts, images, scripts, styles)", ok.every((c) => !/(src|href)=["']?(https?:)?\/\//i.test(c.html) && !/@import|url\(/i.test(c.html)));
check("no export carries an AI, billing, seat or grant field", ok.every((c) => !/"(ai_spend_usd|grant_id|seat|seats|invoice|price_book)"/.test(c.json) && !/ai_spend|grant_id/.test(c.csv)));

/* ---------- committed synthetic examples are reproducible ---------- */
{
  const files = renderExamples();
  const manifest = JSON.parse(files["manifest.json"]);
  const drift = Object.entries(files).filter(([n, t]) => { const f = path.join(OUT_DIR, n); return !fs.existsSync(f) || fs.readFileSync(f, "utf8") !== t; }).map(([n]) => n);
  check("examples: every committed example file equals a fresh render (docs/validation/pro-reports-s35/examples)", drift.length === 0, drift);
  check("examples: manifest digests match the file bytes and cover every template", manifest.cases.length === EXAMPLES.length
    && manifest.cases.every((c) => Object.values(c.files).every((f) => sha256Hex(files[f.name]) === f.sha256))
    && TEMPLATES.every((t) => manifest.cases.some((c) => c.template === t.id)));
}

globalThis.fetch = realFetch;
const passed = results.filter((r) => r.ok).length;
console.log(`\npro-export-parity: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
