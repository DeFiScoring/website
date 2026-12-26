// #120 — the RWA export is rendered from one typed snapshot, never scraped.
//
// Before: assets/js/rwa-audit-toolkit.js regex-matched three-digit numbers out
// of module markup ("HTTP 503" became a custody score of 503) and, for a
// connected wallet whose scan found nothing, exported an invented five-asset
// $346,000 portfolio under that wallet's label. Each fixture below is one of
// the issue's cases; the parity block renders HTML, JSON, CSV and the PDF
// model from the same snapshot and compares them field by field.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATUSES as WORKER_STATUSES, STATUS_VERSION as WORKER_STATUS_VERSION } from "../worker/lib/data-status.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const LIB_SRC = read("assets/js/rwa-report-snapshot.js");
const GRADES_SRC = read("assets/js/rwa-grade-bands.js");   // #523: shared grade/tier table
function loadLib() {
  const m = { exports: {} };
  const ctx = { module: m };
  vm.runInNewContext(GRADES_SRC, ctx);
  vm.runInNewContext(LIB_SRC, ctx);
  return m.exports;
}
const R = loadLib();

const WALLET = "0x0000000000000000000000000000000000000001";
const AT = "2026-12-09T12:00:00.000Z";
const mod = (value, extra = {}) => ({ status: "observed", value, as_of: "2026-11-30", source: "curated-dossier",
  model_version: "fixture-1", coverage: 1, ...extra });
const ALL_HEALTHY = Object.fromEntries(R.MODULES.map(([k], i) => [k, mod(700 + i * 10)]));
const snap = (o) => R.buildSnapshot({ generated_at: AT, ...o });

// --- vocabulary is the #119 one ------------------------------------------------------
check("client vocabulary equals worker/lib/data-status.js",
  JSON.stringify(R.STATUSES) === JSON.stringify([...WORKER_STATUSES]), R.STATUSES);
check("client status_version equals the worker's", R.STATUS_VERSION === WORKER_STATUS_VERSION);
const allStatuses = (s) => {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if ((k === "status" || k.endsWith("_status")) && typeof x === "string") out.push(x);
      walk(x);
    }
  };
  walk(s);
  return out;
};

// --- A: connected wallet, scan returned zero assets -----------------------------------
{
  const s = snap({ wallet: WALLET, holdings: { status: "observed_zero", rows: [], as_of: AT, source: "wallet-scan" } });
  check("A: zero rows, total 0, unpriced 0 (was 5 invented rows, $346,000)",
    s.holdings.rows.length === 0 && s.holdings.total_usd === 0 && s.holdings.unpriced_count === 0 &&
    s.holdings.status === "observed_zero", s.holdings);
  check("A: subject is the wallet, not demo, no watermark", s.subject.kind === "wallet" && s.watermark === null, s.subject);
  check("A: CSV total is 0 and contains none of the sample assets",
    /holdings,total_usd,0,observed_zero/.test(R.toCsv(s)) && !/BUIDL|OUSG|346000/.test(R.toCsv(s)));
}
// --- holdings not reported at all, wallet connected ---------------------------------------
{
  const s = snap({ wallet: WALLET });
  check("wallet connected, scan never reported: unavailable, total null, no rows",
    s.holdings.status === "unavailable" && s.holdings.total_usd === null && s.holdings.rows.length === 0, s.holdings);
}
// --- partial / stale scan keeps its status in every format (#124 causal fixture) -----------
{
  const formats = (s) => ({ json: JSON.parse(R.toJson(s)).holdings, csv: R.toCsv(s), pdf: R.toPdfModel(s), html: R.toHtmlSummary(s) });
  const empty = snap({ wallet: WALLET, holdings: { status: "partial", reason: "some_calls_failed", rows: [], as_of: AT, source: "wallet:eth_call" } });
  const f = formats(empty);
  check("partial scan, no rows: holdings partial, not observed_zero (was: 'no RWA holdings found', $0)",
    empty.holdings.status === "partial" && empty.holdings.total_status === "partial" && empty.holdings.reason === "some_calls_failed", empty.holdings);
  check("partial scan, no rows: no format says the wallet has no holdings",
    !/no RWA holdings found\./.test(f.pdf.emptyHoldingsText) && /partly scanned/.test(f.pdf.emptyHoldingsText) &&
    !/Wallet scanned: no RWA holdings found/.test(f.html) && !/holdings,total_usd,0,observed_zero/.test(f.csv) &&
    f.json.status === "partial", { pdf: f.pdf.emptyHoldingsText, csv: f.csv.match(/holdings,total_usd[^\n]*/) });
  const some = snap({ wallet: WALLET, holdings: { status: "partial", reason: "some_calls_failed", as_of: AT, source: "wallet:eth_call",
    rows: [{ asset: "FIXT", issuer: "Fixture Issuer", value_usd: 1000, status: "observed" }] } });
  const g = formats(some);
  check("partial scan with rows: total is a floor marked partial in JSON, CSV and HTML (was presented as complete)",
    some.holdings.total_usd === 1000 && some.holdings.total_status === "partial" &&
    /holdings,total_usd,1000,partial/.test(g.csv) && /partial: a floor/.test(g.html) && g.json.total_status === "partial", g.json);
  check("partial scan: the report is not marked complete", some.status !== "observed", some.status);
  // #119: a partial value states its coverage. The scan's own share of answered reads is kept;
  // a partial scan that did not say is null (unknown), never assumed complete.
  const half = snap({ wallet: WALLET, holdings: { status: "partial", reason: "some_calls_failed", coverage: 0.5, rows: [], as_of: AT, source: "wallet:eth_call" } });
  check("partial scan: coverage carried into the frozen record and JSON (0.5)",
    half.holdings.coverage === 0.5 && JSON.parse(R.toJson(half)).holdings.coverage === 0.5, { half: half.holdings.coverage, some: some.holdings.coverage });
  const full = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet:eth_call", rows: [{ asset: "FIXT", value_usd: 1, status: "observed" }] } });
  check("complete scan: coverage 1", full.holdings.coverage === 1, full.holdings);
  // #416 findings: a partial without stated coverage, and a total that is partial for unpriced rows.
  check("partial scan without stated coverage: lower bound 0, marked, never complete (#119 ruling)",
    some.holdings.coverage === 0 && some.holdings.coverage_basis === "lower_bound_not_reported", some.holdings);
  const mixed = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet:eth_call", rows: [
    { asset: "A", value_usd: 100, status: "observed" }, { asset: "B", status: "unpriced", reason: "no_price" },
    { asset: "C", value_usd: 50, status: "observed" }, { asset: "D", status: "unpriced", reason: "no_price" }] } });
  check("unpriced rows: total partial, excludes them, counts them in total_coverage 0.5 (S02-043)",
    mixed.holdings.total_usd === 150 && mixed.holdings.total_status === "partial" && mixed.holdings.unpriced_count === 2 &&
    mixed.holdings.total_coverage === 0.5 && JSON.parse(R.toJson(mixed)).holdings.total_coverage === 0.5, mixed.holdings);
  const halfMixed = snap({ wallet: WALLET, holdings: { status: "partial", coverage: 0.5, reason: "some_calls_failed", as_of: AT, source: "wallet:eth_call",
    rows: [{ asset: "A", value_usd: 100, status: "observed" }, { asset: "B", status: "unpriced", reason: "no_price" }] } });
  check("partial scan with unpriced rows: total_coverage = scan coverage × priced share (0.25)",
    halfMixed.holdings.total_coverage === 0.25 && halfMixed.holdings.coverage === 0.5, halfMixed.holdings);
  check("complete priced scan: total_coverage 1", full.holdings.total_coverage === 1, full.holdings);
  // S02-042 / S02-048: identity and native quantity survive into every format.
  const A1 = "0x" + "a1".repeat(20), A2 = "0x" + "a2".repeat(20);
  const dup = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet:eth_call", rows: [
    { asset: "USDX", issuer: "Issuer One", contract: A1, chain: "ethereum", rawBalance: "0x" + (10n ** 18n).toString(16), status: "unpriced", reason: "no_price" },
    { asset: "USDX", issuer: "Issuer Two", contract: A2, chain: "ethereum", quantity_raw: "2500000", status: "unpriced", reason: "no_price" }] } });
  const dj = JSON.parse(R.toJson(dup)).holdings.rows, dc = R.toCsv(dup), dh = R.toHtmlSummary(dup), dp = R.toPdfModel(dup);
  check("same symbol, two contracts: two distinct rows with their own contract in JSON, CSV, PDF and HTML",
    dj.length === 2 && dj[0].contract === A1 && dj[1].contract === A2 &&
    dc.includes(A1) && dc.includes(A2) && dh.includes(`data-contract="${A1}"`) && dh.includes(`data-contract="${A2}"`) &&
    dp.holdingRows[0][2] === A1 && dp.holdingRows[1][2] === A2, dj);
  check("unpriced holding keeps its native quantity in base units, exact, with no USD value",
    dj[0].quantity_raw === "1000000000000000000" && dj[1].quantity_raw === "2500000" && dj[0].value_usd === null &&
    dup.holdings.total_usd === 0 && dup.holdings.total_status === "partial" && dup.holdings.total_coverage === 0, dj);
  const bad = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "x", rows: [
    { asset: "Z", rawBalance: "not-hex", contract: "0x123", status: "unpriced" }] } });
  check("an unreadable quantity or contract is null, never 0 or a guessed address",
    bad.holdings.rows[0].quantity_raw === null && bad.holdings.rows[0].contract === null, bad.holdings.rows[0]);
  check("CSV carries total_coverage from the same record", /holdings,total_coverage,0.5,partial,share/.test(R.toCsv(mixed)), R.toCsv(mixed).split("\n").filter((l) => l.startsWith("holdings")));
  const dated = snap({ wallet: WALLET, modules: { assetRisk: { status: "observed", value: 700, as_of: "2026-10-01", source: "fixture" } } });
  check("a module dated by day gets an ISO as_of at the start of that UTC day (#119), not a later time",
    dated.modules.assetRisk.as_of === "2026-10-01T00:00:00.000Z", dated.modules.assetRisk);
  const stale = snap({ wallet: WALLET, holdings: { status: "stale", reason: "scan_failed_serving_last", as_of: "2026-12-08T12:00:00.000Z",
    source: "wallet:eth_call", rows: [{ asset: "FIXT", value_usd: 1000, status: "observed" }] } });
  check("stale scan: status and total stale, own as_of kept", stale.holdings.status === "stale" && stale.holdings.total_status === "stale" &&
    stale.holdings.as_of === "2026-12-08T12:00:00.000Z" && /holdings,total_usd,1000,stale/.test(R.toCsv(stale)), stale.holdings);
}
// --- one frozen record behind every format -------------------------------------------------
{
  const s = snap({ wallet: WALLET, modules: ALL_HEALTHY,
    holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "FIXT", value_usd: 500, status: "observed" }] } });
  const render = () => [R.toJson(s), R.toCsv(s), JSON.stringify(R.toPdfModel(s)), R.toHtmlSummary(s)];
  const before = render();
  let threw = false;
  try { s.holdings.rows[0].value_usd = 999; s.modules.assetRisk.value = 1; } catch { threw = true; }
  check("the snapshot is deeply frozen: a consumer cannot change it between formats", Object.isFrozen(s) &&
    Object.isFrozen(s.holdings.rows[0]) && Object.isFrozen(s.modules.assetRisk) && threw, { threw });
  check("rendering is pure: the four formats are identical before and after an attempted change",
    JSON.stringify(render()) === JSON.stringify(before));
  check("every format names the same record (generated_at and schema_version)",
    before.every((t) => t.includes(AT) && t.includes(s.schema_version)), before.map((t) => t.includes(AT)));
}
// --- B: one detected holding with no price ------------------------------------------------
{
  const s = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet-scan",
    rows: [{ asset: "TKN", issuer: "Fixture Issuer", value_usd: null }] } });
  check("B: one row, unpriced, total not a number invented from it (was 100000)",
    s.holdings.rows.length === 1 && s.holdings.rows[0].status === "unpriced" && s.holdings.rows[0].value_usd === null &&
    s.holdings.total_usd === 0 && s.holdings.unpriced_count === 1 && s.holdings.total_status === "partial", s.holdings);
  check("B: unpriced row has no share", s.holdings.rows[0].share_pct === null);
}
// --- mixed priced and unpriced --------------------------------------------------------------
{
  const s = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [
    { asset: "AAA", issuer: "I1", value_usd: 300 }, { asset: "BBB", issuer: "I2", value_usd: 100 },
    { asset: "CCC", issuer: "I3", value_usd: null, reason: "no_price_feed" }] } });
  check("mixed: total excludes unpriced; count beside it",
    s.holdings.total_usd === 400 && s.holdings.priced_count === 2 && s.holdings.unpriced_count === 1, s.holdings);
  check("mixed: shares sum to 100 over priced rows only",
    s.holdings.rows[0].share_pct === 75 && s.holdings.rows[1].share_pct === 25 && s.holdings.rows[2].share_pct === null);
}
// --- C: module withholds its score ------------------------------------------------------------
{
  const s = snap({ wallet: WALLET, modules: { ...ALL_HEALTHY, assetRisk: { status: "insufficient", reason: "unknown_issuer" } } });
  check("C: withheld module has no score (was 425 scraped from prose)",
    s.modules.assetRisk.value === null && s.modules.assetRisk.status === "insufficient", s.modules.assetRisk);
  check("C: composite from the 7 observed modules, says so",
    s.composite.included === 7 && s.composite.of === 8 && s.composite.status === "partial" &&
    !s.composite.included_modules.includes("assetRisk"), s.composite);
}
// --- D: module in error ----------------------------------------------------------------------
{
  const s = snap({ wallet: WALLET, modules: { custodyPor: { status: "unavailable", reason: "http_503" } } });
  check("D: errored module has no score (was 503 from 'HTTP 503')",
    s.modules.custodyPor.value === null && s.modules.custodyPor.reason === "http_503");
  check("D: nothing observed → composite withheld, no grade",
    s.composite.value === null && s.composite.grade === null && s.composite.status === "insufficient" && s.composite.included === 0, s.composite);
}
// --- out-of-range / unknown status from a module is not trusted ---------------------------------
{
  const s = snap({ wallet: WALLET, modules: { assetRisk: mod(503 * 10), issuerDueDiligence: { status: "great", value: 700 } } });
  check("an out-of-range value is unavailable (invalid_value)", s.modules.assetRisk.status === "unavailable" && s.modules.assetRisk.reason === "invalid_value");
  check("a status outside the vocabulary is unavailable (invalid_status)", s.modules.issuerDueDiligence.status === "unavailable" && s.modules.issuerDueDiligence.reason === "invalid_status");
}
// --- no wallet: demo ----------------------------------------------------------------------------
{
  const s = snap({ wallet: null, holdings: { status: "observed", rows: [{ asset: "REAL", value_usd: 5 }] } });
  check("demo: no wallet → subject demo, wallet null, watermark set",
    s.subject.kind === "demo" && s.subject.wallet === null && typeof s.watermark === "string" && s.status === "demo", s.subject);
  check("demo: rows are the sample, each status demo; published rows are ignored",
    s.holdings.rows.every((r) => r.status === "demo") && !s.holdings.rows.some((r) => r.asset === "REAL"));
  check("demo: watermark in every format",
    R.toCsv(s).startsWith("# SAMPLE DATA") && /SAMPLE DATA/.test(R.toHtmlSummary(s)) &&
    R.toPdfModel(s).watermark === s.watermark && JSON.parse(R.toJson(s)).watermark === s.watermark);
  check("demo: never an export event", R.eventFor(s) === null);
}
// --- all healthy ------------------------------------------------------------------------------------
{
  const s = snap({ wallet: WALLET, modules: ALL_HEALTHY,
    holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }] } });
  check("healthy: composite observed from 8 of 8 with grade", s.composite.status === "observed" && s.composite.included === 8 &&
    s.composite.value === 735 && s.composite.grade === "A-", s.composite);
  check("healthy: report status observed", s.status === "observed");
  const ev = R.eventFor(s);
  check("healthy: event carries statuses and the observed total", ev.total_usd === 1000 && ev.report_status === "observed" && ev.composite === 735, ev);
  check("every status in every fixture is in the vocabulary",
    [s, snap({ wallet: null }), snap({ wallet: WALLET })].flatMap(allStatuses).every((x) => R.STATUSES.includes(x)));
}
// --- schema shape -------------------------------------------------------------------------------------
{
  const s = snap({ wallet: WALLET, modules: ALL_HEALTHY });
  check("schema: version, generated_at, subject, currency", s.schema_version === "rwa-report/1" && s.generated_at === AT &&
    s.subject.wallet === WALLET && s.currency === "USD");
  check("schema: every module has value, unit, status, as_of, source, model_version, coverage",
    Object.values(s.modules).every((m) => ["value", "unit", "status", "as_of", "source", "model_version", "coverage"].every((k) => k in m)));
}

// --- parity: HTML / JSON / CSV / PDF from one snapshot ------------------------------------------------
function parseCsv(text) {
  const lines = text.split("\n");
  const cells = (line) => {
    const out = []; let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const sumIdx = lines.indexOf("section,key,value,status,unit,as_of,source,model_version,coverage,reason");
  const holdIdx = lines.indexOf("asset,issuer,value_usd,share_pct,status,as_of,source,reason,chain,contract,quantity_raw");
  const summary = lines.slice(sumIdx + 1, holdIdx).filter(Boolean).map(cells);
  const holdings = lines.slice(holdIdx + 1).filter(Boolean).map(cells);
  return { summary, holdings };
}
// Keep only text outside angle brackets. A character scan, not a regex replace, so no partial
// tag can survive (CodeQL js/incomplete-multi-character-sanitization).
const stripTags = (t) => {
  let out = "", depth = 0;
  for (const ch of String(t)) {
    if (ch === "<") depth++;
    else if (ch === ">") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
};
const unesc = (t) => String(t).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const numOrNull = (t) => (t === "" || t == null || /not available|withheld|—/.test(t) ? null : Number(String(t).replace(/[$,]|\s*\([^)]*\)/g, "")));

function canonical(fromFmt, s) {
  // Returns {subject, currency, total, unpriced, composite, included, modules:{k:[value,status,source,model,as_of]}, holdings:[[asset,issuer,value,status,contract,quantity_raw]]}
  if (fromFmt === "json") {
    const j = JSON.parse(R.toJson(s));
    return {
      subject: j.subject.label, currency: j.currency, total: j.holdings.total_usd, unpriced: j.holdings.unpriced_count,
      composite: j.composite.value, composite_status: j.composite.status, included: j.composite.included,
      modules: Object.fromEntries(Object.entries(j.modules).map(([k, m]) => [k, [m.value, m.status, m.source, m.model_version, m.as_of]])),
      holdings: j.holdings.rows.map((r) => [r.asset, r.issuer, r.value_usd, r.status, r.contract, r.quantity_raw]),
    };
  }
  if (fromFmt === "csv") {
    const { summary, holdings } = parseCsv(R.toCsv(s));
    const get = (sec, key) => summary.find((r) => r[0] === sec && r[1] === key);
    return {
      subject: get("meta", "subject")[2], currency: get("meta", "currency")[2],
      total: numOrNull(get("holdings", "total_usd")[2]), unpriced: Number(get("holdings", "unpriced_count")[2]),
      composite: numOrNull(get("composite", "score")[2]), composite_status: get("composite", "score")[3],
      included: Number(get("composite", "score")[8].split("/")[0]),
      modules: Object.fromEntries(summary.filter((r) => r[0] === "module").map((r) =>
        [r[1], [numOrNull(r[2]), r[3], r[6] || null, r[7] || null, r[5] || null]])),
      holdings: holdings.map((r) => [r[0], r[1] || null, numOrNull(r[2]), r[4], r[9] || null, r[10] || null]),
    };
  }
  if (fromFmt === "pdf") {
    const p = R.toPdfModel(s);
    const meta = Object.fromEntries(p.meta);
    const labelToKey = Object.fromEntries(R.MODULES.map(([k, l]) => [l, k]));
    const dash = (t) => (t === "—" ? null : t);
    return {
      subject: meta.Subject, currency: meta.Currency, total: numOrNull(meta["Total RWA exposure"]),
      unpriced: Number(meta["Unpriced holdings"]),
      composite: p.composite.text === "withheld" ? null : Number(p.composite.text.split(" ")[0]),
      composite_status: p.composite.status, included: Number(p.composite.included.split(" ")[0]),
      modules: Object.fromEntries(p.moduleRows.map((r) => [labelToKey[r[0]], [numOrNull(r[1]), r[3], dash(r[5]), dash(r[6]), dash(r[4])]])),
      holdings: p.holdingRows.map((r) => [r[0], dash(r[1]), numOrNull(r[4]), r[6], dash(r[2]), dash(r[3])]),
    };
  }
  if (fromFmt === "html") {
    const h = R.toHtmlSummary(s);
    const field = (name) => {
      const m = new RegExp(`data-field="${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"(?: data-status="([^"]*)")?>([^<]*)<`).exec(h);
      return m ? { status: m[1] || null, text: unesc(m[2]) } : null;
    };
    const cells = (rowRe) => [...h.matchAll(rowRe)].map((m) => [...m[0].matchAll(/<td>(.*?)<\/td>/g)].map((c) => unesc(stripTags(c[1]))));
    const modules = {};
    for (const m of h.matchAll(/<tr data-module="([^"]+)">(.*?)<\/tr>/g)) {
      const td = [...m[2].matchAll(/<td>(.*?)<\/td>/g)].map((c) => stripTags(c[1]));
      const dash = (t) => (t === "—" ? null : t);
      modules[m[1]] = [numOrNull(td[1]), td[2], dash(td[3]), dash(td[4]), dash(td[5])];
    }
    const comp = field("composite");
    return {
      subject: field("subject").text, currency: field("currency").text, total: numOrNull(field("total").text),
      unpriced: Number(field("unpriced_count").text),
      composite: comp.text === "withheld" ? null : Number(comp.text.split(" ")[0]), composite_status: comp.status,
      included: Number(field("composite_included").text.split(" ")[0]),
      modules,
      holdings: cells(/<tr data-holding="\d+" data-contract="[^"]*">.*?<\/tr>/g).map((td) => [td[0], td[1] === "—" ? null : td[1], numOrNull(td[4]), td[5], td[2] === "—" ? null : td[2], td[3] === "—" ? null : td[3]]),
    };
  }
}
const PARITY_FIXTURES = {
  "A empty wallet": snap({ wallet: WALLET, holdings: { status: "observed_zero", rows: [], as_of: AT, source: "wallet-scan" } }),
  "B one unpriced": snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "TKN", issuer: "Fixture, \"Issuer\"", value_usd: null }] } }),
  "mixed + C/D modules": snap({ wallet: WALLET,
    modules: { ...ALL_HEALTHY, assetRisk: { status: "insufficient", reason: "unknown_issuer" }, custodyPor: { status: "unavailable", reason: "http_503" } },
    holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [
      { asset: "AAA", issuer: "I1", value_usd: 1234.5 }, { asset: "CCC", issuer: "I3", value_usd: null }] } }),
  "demo": snap({ wallet: null }),
  "healthy": snap({ wallet: WALLET, modules: ALL_HEALTHY, holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }] } }),
};
for (const [name, s] of Object.entries(PARITY_FIXTURES)) {
  const json = canonical("json", s);
  for (const fmt of ["csv", "pdf", "html"]) {
    const other = canonical(fmt, s);
    const diffs = Object.keys(json).filter((k) => JSON.stringify(json[k]) !== JSON.stringify(other[k]));
    check(`parity [${name}]: ${fmt.toUpperCase()} agrees with JSON on every field`, diffs.length === 0,
      diffs.map((k) => ({ field: k, json: json[k], [fmt]: other[k] })));
  }
}

// --- toolkit end to end: no scraping, prose numbers never become scores ----------------------------------
const TOOLKIT_SRC = read("assets/js/rwa-audit-toolkit.js");
const CHATBOT_SRC = read("assets/js/rwa-chatbot.js");
for (const [file, src] of [["rwa-audit-toolkit.js", TOOLKIT_SRC], ["rwa-chatbot.js", CHATBOT_SRC]]) {
  check(`${file}: no textContent number scraping`, !/textContent\s*&&|textContent\.match|readScoreFromContainer|\[3-8\]\\d\{2\}/.test(src));
}
check("rwa-audit-toolkit.js: no invented holding values or sample fallback",
  !/Math\.max\(10000|value:\s*124000|walletShort[^\n]*"demo"/.test(TOOLKIT_SRC));
check("audit-toolkit page and chatbot page load the snapshot library",
  ["dashboard/audit-toolkit.html", "dashboard/rwa-chatbot.html"].every((p) => read(p).includes("rwa-report-snapshot.js")));

// The wallet a snapshot is about: the page's answer (DefiWallet.pageWallet()).
{
  const OTHER = "0x" + "9".repeat(40);
  const about = (window, holdings) => {
    vm.runInNewContext(GRADES_SRC, window);
    vm.runInNewContext(LIB_SRC, window);
    const reg = window.DefiRwaReport;
    if (holdings) reg.publishHoldings(holdings);
    return JSON.parse(JSON.stringify(reg.snapshot()));
  };
  const site = (page, address, userWallet) => { const w = { console, setTimeout, userWallet, DefiWallet: { address, pageWallet: () => page } }; w.window = w; return w; };
  const rows = (wallet) => ({ status: "observed", wallet, as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }] });
  const mine = about(site({ status: "wallet", wallet: WALLET, signedIn: true }, OTHER, OTHER), rows(WALLET));
  check("snapshot: the page's wallet, not an address another script left", mine.subject.kind === "wallet" && mine.subject.wallet === WALLET && mine.holdings.rows.length === 1, mine.subject);
  const none = ["none-linked", "unreadable", "checking"].map((status) => about(site({ status, wallet: null, signedIn: true }, OTHER, OTHER)).subject);
  check("snapshot: signed in without a readable wallet, no other address stands in for it", none.every((s) => s.wallet === null), none);
  const guest = [about(site({ status: "signed-out", wallet: null }, OTHER)), about(site({ status: "signed-out", wallet: null }, null, OTHER))].map((s) => s.subject.wallet);
  check("snapshot: signed out, an address the page was given still counts", guest.every((w) => w === OTHER), guest);
  const stale = about(site({ status: "wallet", wallet: WALLET, signedIn: true }), rows(OTHER)), same = about(site({ status: "wallet", wallet: WALLET, signedIn: true }), rows(WALLET.toUpperCase().replace("0X", "0x")));
  check("snapshot: holdings read for another wallet are not this wallet's", stale.holdings.rows.length === 0 && stale.holdings.status === "unavailable" && stale.holdings.total_usd === null &&
    same.holdings.rows.length === 1, stale.holdings);
}

async function runToolkit({ wallet, publish, proseInContainers, format = "json" }) {
  const downloads = [];
  const pdfText = [];
  const containers = {};
  const el = (id) => (containers[id] ||= {
    id, innerHTML: "", textContent: proseInContainers && id.endsWith("-container") && id !== "audit-toolkit-container"
      ? "Review 425 records. Score: 810. Upstream HTTP 503" : "",
    style: {}, disabled: false, attrs: {},
    addEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; }, remove() {}, click() {},
  });
  const window = {};
  const document = {
    readyState: "complete", body: { appendChild() {} },
    getElementById: (id) => el(id),
    createElement: () => ({ click() {}, remove() {} }),
    addEventListener() {},
  };
  class Blob { constructor(parts, o) { downloads.push({ content: parts.join(""), type: o.type }); } }
  class FakePdf {
    constructor() { this.internal = { pageSize: { getWidth: () => 595, getHeight: () => 842 }, getNumberOfPages: () => 1 }; this.lastAutoTable = { finalY: 400 }; }
    text(t) { pdfText.push(Array.isArray(t) ? t.join(" ") : String(t)); }
    autoTable(o) { o.head.concat(o.body).forEach((r) => pdfText.push(r.join(" | "))); }
    splitTextToSize(t) { return [t]; }
    setFillColor() {} rect() {} setTextColor() {} setFontSize() {} setFont() {} roundedRect() {} addPage() {} setPage() {} save() {}
  }
  Object.assign(window, {
    window, document, Blob, URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    setTimeout: (f) => 0, console, jspdf: { jsPDF: FakePdf },
    DefiWallet: wallet ? { address: wallet } : undefined,
    logged: [], logMarketEvent(...a) { window.logged.push(a); },
  });
  vm.runInNewContext(GRADES_SRC, window);
  vm.runInNewContext(LIB_SRC, window);
  if (publish) publish(window.DefiRwaReport);
  vm.runInNewContext(TOOLKIT_SRC, window);
  // Force "settled" without waiting six seconds: publish every module.
  const snapOut = await window.DefiAuditToolkit.generate(format);
  return { snap: snapOut, downloads, pdfText, logged: window.logged, status: el("audit-toolkit-status").innerHTML };
}
const publishAll = (mods, holdings) => (reg) => {
  reg.MODULE_KEYS.forEach((k) => reg.publishModule(k, mods[k] || { status: "unavailable", reason: "fixture_unreported" }));
  if (holdings) reg.publishHoldings(holdings);
};
{
  const r = await runToolkit({ wallet: WALLET, proseInContainers: true,
    publish: publishAll({}, { status: "observed_zero", rows: [], as_of: AT, source: "wallet-scan" }) });
  const j = JSON.parse(r.downloads[0].content);
  check("toolkit: prose '425 … 810 … HTTP 503' in module markup yields no module score",
    Object.values(j.modules).every((m) => m.value === null) && j.composite.value === null, j.modules);
  check("toolkit: connected wallet with empty scan exports zero holdings and total 0",
    j.holdings.rows.length === 0 && j.holdings.total_usd === 0 && j.subject.wallet === WALLET);
  check("toolkit: status line repeats no invented figures", !/346|\b5 holdings/.test(r.status), r.status);
}
{
  const r = await runToolkit({ wallet: null, publish: publishAll({}), format: "all" });
  const csv = r.downloads.find((d) => d.type.startsWith("text/csv")).content;
  check("toolkit demo: CSV, JSON and PDF all watermarked",
    csv.startsWith("# SAMPLE DATA") && JSON.parse(r.downloads.find((d) => d.type === "application/json").content).watermark &&
    r.pdfText.some((t) => /SAMPLE DATA/.test(t)), r.pdfText.slice(0, 4));
  check("toolkit demo: no export event logged", r.logged.length === 0, r.logged);
}
{
  const r = await runToolkit({ wallet: WALLET, publish: publishAll(ALL_HEALTHY,
    { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }, { asset: "UNP", issuer: "I9", value_usd: null }] }), format: "all" });
  check("toolkit: PDF text layer carries composite, included count, unpriced row",
    r.pdfText.some((t) => /735 A- · Moderate Risk/.test(t)) && r.pdfText.some((t) => /8 of 8 modules included/.test(t)) &&
    r.pdfText.some((t) => /UNP \| I9 \| — \| — \| not available \| — \| unpriced/.test(t)), r.pdfText);
  check("toolkit: event logged with statuses, total only when observed",
    r.logged.length === 1 && r.logged[0][3].total_usd === null && r.logged[0][3].total_status === "partial", r.logged);
}
{
  // Nothing published and not yet settled: export is refused, not filled in.
  const r = await runToolkit({ wallet: WALLET, publish: null });
  check("toolkit: before modules settle, export is withheld (no download)", r.snap === null && r.downloads.length === 0, r.status);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
