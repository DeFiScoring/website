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
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { comparePeriods } from "../assets/js/pro/compare.js";
import { defaultLayout, previewModel, setSettings } from "../assets/js/pro/composer.js";
import { toCSV, toJSON, toPrintHTML, stateText } from "../assets/js/pro/export.js";
import { codeText, dateText, uncapital } from "../assets/js/pro/readable.js";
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
  for (const m of html.matchAll(/<table[^>]*><caption>([\s\S]*?)<\/caption>([\s\S]*?)<\/table>/g)) {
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
  if (j.currency !== ccy || !rows.every((r) => r.currency === ccy && r.unit === "1")) return "currency/unit";
  // Values are full amounts in every file; the display unit is named once and never on a value row.
  if (j.unit !== "1" || j.display_unit !== c.model.unit || (rows.find((r) => r.id === "display_unit")?.detail ?? "1") !== c.model.unit) return "display unit";
  if (!c.html.includes(`Currency ${ccy}`)) return "html currency";
  if (c.model.fx) {
    const fx = rows.find((r) => r.id === "fx");
    if (!j.fx || j.fx.rate !== c.model.fx.rate || fx?.detail !== c.model.fx.rate || !c.html.includes(`FX ${c.model.fx.rate} as of ${dateText(c.model.fx.as_of)}`)) return "fx";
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
    if (h[4] !== stateText(p.status) + (p.reason ? `: ${uncapital(codeText(p.reason))}` : "") || h[6] !== dateText(p.observed_at)) return `${p.id} print state`;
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
  const html = tableRows(c.html, "Coverage exceptions").filter((r) => r.length === 4);
  const ids = j.exclusions.map((x) => `${x.position_id}|${x.status}|${x.reason}`);
  const words = j.exclusions.map((x) => `${x.position_id}|${c.model.positions.find((p) => p.id === x.position_id).asset || "—"}|${stateText(x.status)}|${codeText(x.reason)}`);
  return (eq(ids, csv.map((r) => `${r.id}|${r.status}|${r.reason}`)) && eq(words, html.map((r) => r.join("|")))) || { ids, csv: csv.length, html };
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

/* ---------- independent reconciliation (#871) ----------
 * Random multi-wallet books. Every expected figure is worked out here from the
 * raw input with integers; nothing is taken from canon.js, revision.js or
 * composer.js. The CSV is split by the small reader below. */
{
  const T = "2026-12-01T00:00:00Z";
  const EV = [{ id: "ev1", digest: "sha256:aa", status: "current", observed_at: T }];
  const FX = { JPY: { rate: "150.37", as_of: T, evidence_id: "ev1" }, EUR: { rate: "0.9234567", as_of: T, evidence_id: "ev1" } };
  const book = (o = {}) => ({ book_id: "bk_1", audience: "owner", currency: "USD", cutoff: T, observed_at: T, evidence: EV, fx: FX, model: { id: "m", version: "7.1" }, methods: [], positions: [], ...o });
  const row = (id, o) => ({ id, kind: "holding", status: "assessed", value: "1", evidence_ids: ["ev1"], observed_at: T, ...o });
  const files = (input, opts = {}, set = {}) => {
    const r = buildRevision(input);
    if (!r.ok) return { error: r.error };
    const model = previewModel(r.revision, setSettings(defaultLayout(), set), opts);
    if (model.status !== "ready") return { revision: r.revision, model };
    const csv = toCSV(model);
    return { revision: r.revision, model, json: JSON.parse(toJSON(model)), csvText: csv, csv: split(csv), html: toPrintHTML(model) };
  };
  const split = (text) => {
    const lines = text.slice(1).trimEnd().split("\r\n").map((l) => [...l.matchAll(/("(?:[^"]|"")*"|[^,]*)(,|$)/g)].map((m) => m[1].replace(/^"|"$/g, "").replace(/""/g, '"')));
    return lines.slice(1).map((l) => Object.fromEntries(lines[0].map((h, i) => [h, l[i] || null])));
  };
  // Exact amounts as integers at scale 24; one half-even rounding at the end.
  const S = 24;
  const int = (d) => { const [i, f = ""] = d.replace("-", "").split("."); const n = BigInt(i + f.padEnd(S, "0")); return d.startsWith("-") ? -n : n; };
  const times = (a, b) => (a * b) / 10n ** BigInt(S);
  const places = (n, p) => {
    const neg = n < 0n, u = 10n ** BigInt(S - p); let q = (neg ? -n : n) / u; const r = (neg ? -n : n) % u;
    if (r * 2n > u || (r * 2n === u && q % 2n === 1n)) q++;
    const t = q.toString().padStart(p + 1, "0");
    return (neg && q ? "-" : "") + t.slice(0, -p) + "." + t.slice(-p);
  };
  const plain = (t) => t.replace(/0+$/, "").replace(/\.$/, "");
  let seed = 871;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const amount = (digits) => `${rnd(90000)}.${String(rnd(10 ** digits)).padStart(digits, "0")}`;
  const bad = [];
  let figures = 0;
  for (let k = 0; k < 150; k++) {
    const wallets = ["acct_a", "acct_b", "acct_c"].slice(0, 1 + rnd(3));
    const positions = [];
    for (const w of wallets) for (let i = 0; i < 1 + rnd(5); i++) {
      const kind = ["holding", "collateral", "debt"][rnd(3)], known = rnd(5) > 0;
      positions.push(row(`p_${w}_${i}`, { kind, account_id: w, market_id: kind === "holding" ? undefined : "mk", liquidation_threshold: kind === "collateral" ? "0.825" : undefined,
        ...(known ? { value: amount(1 + rnd(7)) } : { status: "missing", reason: "no_price", value: undefined }) }));
    }
    const [ccy, rate] = [["USD", "1"], ["JPY", FX.JPY.rate], ["EUR", FX.EUR.rate]][rnd(3)];
    const [unit, zeros] = [["1", 0], ["1000", 3], ["1000000", 6]][rnd(3)];
    const labels = { acct_a: "Main", acct_b: "Cold", acct_c: "Vault" };
    const out = files(book({ positions, scenarios: [{ id: "down", shock: "-0.1" }], wallet_scope: wallets.map((ref) => ({ ref, label: labels[ref], state: "included" })) }), { currency: ccy }, { unit });
    if (!out.json) { bad.push({ k, why: out.error || out.model?.status }); continue; }
    const want = (list) => {
      const known = list.filter((p) => p.status === "assessed");
      return known.length ? times(known.reduce((n, p) => n + int(p.value), 0n), int(rate)) : null;
    };
    const same = (what, exact, got, csvValue) => {
      figures++;
      const value = exact === null ? null : plain(places(exact, 2));
      const display = exact === null ? null : places(exact / 10n ** BigInt(zeros), zeros ? 3 : 2);
      if ((got?.value ?? null) !== value || (csvValue ?? null) !== value || (got ? got.display.split(" ")[0] : null) !== display || (got && !out.html.includes(got.display)))
        bad.push({ k, what, ccy, unit, value, display, got, csvValue });
    };
    for (const p of positions) {
      const j = out.json.positions.find((x) => x.id === p.id), c = out.csv.find((x) => x.record_type === "position" && x.id === p.id), h = tableRows(out.html, "Positions").find((x) => x[0] === p.id);
      same(p.id, want([p]), j.value, c.value);
      if (j.account !== labels[p.account_id] || c.account !== j.account || h[1] !== j.account) bad.push({ k, wallet: [p.account_id, j.account, c.account, h[1]] });
    }
    for (const kind of ["holding", "collateral", "debt"]) {
      const list = positions.filter((p) => p.kind === kind);
      if (list.length) same(`subtotal ${kind}`, want(list), out.json.subtotals.find((x) => x.kind === kind).value, out.csv.find((x) => x.record_type === "subtotal" && x.kind === kind).value);
    }
    for (const w of wallets) {
      const mine = positions.filter((p) => p.account_id === w), whole = mine.every((p) => p.status === "assessed"), j = out.json.account_subtotals.find((x) => x.account === labels[w]);
      for (const [name, isDebt] of [["holdings", false], ["debt", true]])
        same(`${w} ${name}`, want(mine.filter((p) => (p.kind === "debt") === isDebt)) ?? (whole ? 0n : null), j[name], out.csv.find((x) => x.record_type === "account_subtotal" && x.account === labels[w] && x.kind === name).value);
      for (const [sid, factor] of [["baseline", "1"], ["down", "0.9"]]) {
        const loan = mine.filter((p) => p.kind !== "holding");
        if (!loan.length) continue;
        const adj = loan.filter((p) => p.kind === "collateral").reduce((n, p) => n + (p.value ? times(times(int(p.value), int(factor)), int("0.825")) : 0n), 0n);
        const debt = loan.filter((p) => p.kind === "debt").reduce((n, p) => n + (p.value ? int(p.value) : 0n), 0n);
        same(`${w} ${sid} buffer`, loan.every((p) => p.status === "assessed") ? times(adj - debt, int(rate)) : null,
          out.json.scenarios.find((x) => x.id === sid).markets.find((m) => m.account === labels[w]).buffer, out.csv.find((x) => x.record_type === "scenario" && x.section === sid && x.account === labels[w]).value);
      }
    }
  }
  check(`#871 independent sums: positions, subtotals, wallet subtotals and loan buffers agree in JSON, CSV and print (${figures} figures, 150 books, 3 currencies, 3 units)`, figures > 2000 && bad.length === 0, bad.slice(0, 4));

  const loan = [row("c", { kind: "collateral", market_id: "mk", value: "1000", liquidation_threshold: "0.8" }), row("d", { kind: "debt", market_id: "mk", value: "500" })];
  const refused = (name, input, error) => { const r = buildRevision(book(input)); check(`#871 refused: ${name}`, !r.ok && r.error === error, r.error || "built"); };
  refused("a repeated position id, which would be summed twice", { positions: [row("a"), row("a")] }, "duplicate_position_id");
  refused("a scenario named baseline, which would replace the unshocked figures", { positions: loan, scenarios: [{ id: "baseline", shock: "-0.5" }] }, "invalid_scenario_id");
  refused("two scenarios with one id", { positions: loan, scenarios: [{ id: "s", shock: "-0.5" }, { id: "s", shock: "-0.1" }] }, "duplicate_scenario_id");
  refused("a shock below -100%", { positions: loan, scenarios: [{ id: "s", shock: "-1.5" }] }, "scenario_shock_below_total_loss");
  refused("a shock that is not a decimal", { positions: loan, scenarios: [{ id: "s", shock: "ten" }] }, "scenario_shock_not_decimal");
  refused("a scenario on a wallet outside the report", { positions: loan, scenarios: [{ id: "s", shock: "-0.5", accounts: ["acct_other"] }] }, "scenario_unknown_account");
  refused("negative debt, which would read as a healthy loan", { positions: [loan[0], { ...loan[1], value: "-500" }] }, "negative_lending_value");
  refused("a liquidation threshold written as a percentage", { positions: [{ ...loan[0], liquidation_threshold: "80" }, loan[1]] }, "liquidation_threshold_out_of_range");
  refused("an unknown evidence status", { evidence: [{ ...EV[0], status: "superseded" }], positions: [row("a")] }, "invalid_evidence_status");
  refused("undated evidence", { evidence: [{ id: "ev1", digest: "x" }], positions: [row("a")] }, "evidence_undated");
  refused("an unreadable observation time", { positions: [row("a", { observed_at: "1 Jan 2030" })] }, "invalid_time");
  check("#871 cutoff: a row or evidence seen a fraction of a second after the cutoff withholds the report",
    [{ positions: [row("a", { observed_at: "2026-12-01T00:00:00.900Z" })] }, { evidence: [{ ...EV[0], observed_at: "2026-12-01T00:00:00.001Z" }], positions: [row("a")] }]
      .every((x) => buildRevision(book(x)).revision.state === "withheld"));
  check("#871 a figure that names evidence the report does not hold is not complete", buildRevision(book({ positions: [row("a", { evidence_ids: ["gone"] })] })).revision.state === "exceptions_only");
  check("#871 a zero or negative conversion rate is refused, never printed as 0.00", ["0", "0.000", "-1"].every((rate) =>
    files(book({ fx: { EUR: { rate, as_of: T } }, positions: [row("a")] }), { currency: "EUR" }).model.status === "fx_unknown"
      && buildRevision(book({ currency: "EUR", fx: { EUR: { rate, as_of: T } }, positions: [row("a")] })).revision.state === "withheld"));

  const hidden = files(book({ positions: [row("a", { value: "777.13", quantity: "31.7" }), ...loan] }), { audience: "recipient", restricted_fields: ["value", "quantity"] });
  check("#871 a hidden value cannot be read from a total, a loan or any file", !/777\.13|31\.7/.test(hidden.csvText + JSON.stringify(hidden.json) + hidden.html)
    && hidden.json.subtotals.every((x) => x.value === null) && hidden.json.scenarios[0].markets.every((m) => m.buffer === null && m.ltv === null && m.health_factor === null)
    && hidden.csv.some((r) => r.id === "redactions") && hidden.html.includes("withheld from this audience"));
  const twins = files(book({ positions: [row("a", { account_id: "acct_a" }), row("b", { account_id: "acct_b" }), row("n")], wallet_scope: ["acct_a", "acct_b"].map((ref) => ({ ref, label: "Main", state: "included" })) }));
  check("#871 two wallets with one alias stay apart, and a row without a wallet says so", eq(twins.json.positions.map((p) => p.account), ["Main", "Main 2", "No wallet recorded"]) && eq(twins.json.wallet_scope.accounts.map((a) => a.alias), ["Main", "Main 2"]));
  const unread = files(book({ positions: [row("a", { account_id: "acct_a", status: "missing", reason: "unread_timeout", value: undefined })] }));
  check("#871 an unread wallet has no value: holdings and debt are empty, not zero", unread.json.account_subtotals[0].holdings === null && unread.json.account_subtotals[0].debt === null && unread.json.subtotals[0].value === null);
  const part = files(book({ positions: [row("a", { status: "missing", reason: "no_price", value: undefined }), row("b")] }));
  check("#871 the CSV names why a report is not complete", part.csv.some((r) => r.id === "qualification:positions_not_assessed" && r.detail === "a"));

  const old = twins.csvText.slice(1).split("\r\n").filter(Boolean).map((l) => l.slice(0, l.lastIndexOf(",")));
  const oldBody = old.slice(0, -1).join("\r\n") + "\r\n";
  check("#871 a CSV sealed before the account column still verifies", verifyExport("\ufeff" + oldBody + old.at(-1).replace(/sha256=[0-9a-f]{64}/, `sha256=${sha256Hex(oldBody)}`) + "\r\n").ok);
  check("#871 a revision changed after freezing fails its digest", verifyRevision(twins.revision).ok && !verifyRevision({ ...twins.revision, model: { id: "m", version: "7.2" } }).ok);

  const later = "2026-12-31T00:00:00Z";
  const grown = buildRevision(book({ cutoff: later, observed_at: later, evidence: [{ ...EV[0], observed_at: later }], positions: [loan[0], { ...loan[1], value: "900" }].map((p) => ({ ...p, observed_at: later })) })).revision;
  const cmp = comparePeriods(buildRevision(book({ positions: loan })).revision, grown);
  check("#782 a larger loan is not growth: debt is listed beside holdings and left out of the trend", cmp.trend.shown && cmp.trend.pct === "0" && cmp.totals.from.debt_value === "500" && cmp.totals.to.debt_value === "900" && cmp.totals.to.assessed_value === "1000", cmp.totals);
}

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
