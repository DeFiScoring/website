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
  const IN_PART = "The wallet was read only in part. No tracked RWA token was found in the part that was read.";
  check("partial scan, no rows: no format says the wallet has no holdings",
    f.pdf.emptyHoldingsText === IN_PART && f.html.includes(`data-field="holdings_empty" data-status="partial">${IN_PART}<`) &&
    !/None of the tracked/.test(f.html) && !/holdings,total_usd,0,observed_zero/.test(f.csv) &&
    f.json.status === "partial", { pdf: f.pdf.emptyHoldingsText, csv: f.csv.match(/holdings,total_usd[^\n]*/) });
  const some = snap({ wallet: WALLET, holdings: { status: "partial", reason: "some_calls_failed", as_of: AT, source: "wallet:eth_call",
    rows: [{ asset: "FIXT", issuer: "Fixture Issuer", value_usd: 1000, status: "observed" }] } });
  const g = formats(some);
  const FLOOR = "$1,000 (at least: part of the wallet was not read)";
  check("partial scan with rows: total is a floor marked partial in JSON, CSV, HTML and PDF (was presented as complete)",
    some.holdings.total_usd === 1000 && some.holdings.total_status === "partial" &&
    /holdings,total_usd,1000,partial/.test(g.csv) && g.html.includes(`data-field="total" data-status="partial">${FLOOR}<`) &&
    Object.fromEntries(g.pdf.meta)["RWA value in USD"] === FLOOR && g.json.total_status === "partial", g.json);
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
  check("the files explain it the same way: a wallet is named, or the report is a sample",
    /RWA scan of the wallet named in the report/.test(s.methodology) && /names no wallet is a watermarked sample/.test(s.methodology) && !/connected/i.test(s.methodology), s.methodology);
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
  const holdIdx = lines.indexOf("asset,issuer,value_usd,share_pct,status,as_of,source,reason,chain,contract,quantity_raw,amount");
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
const numOrNull = (t) => (t === "" || t == null || /Not available|Not known|Withheld|—/.test(t) ? null : Number(String(t).replace(/[$,]|\s*\([^)]*\)/g, "")));

// The JSON and the CSV carry the codes. The page and the PDF are read by people and
// print these words, written down here a second time on purpose.
const SAYS = { observed: "Scored", observed_zero: "Observed zero", stale: "Stale", partial: "Partial", unavailable: "Unavailable",
  insufficient: "Rating withheld", unpriced: "Unpriced", demo: "Sample data", conflicting: "Sources disagree" };
const SAYS_WHY = {
  module_not_reported: "No answer yet",
  record_undated: "No dated record", no_evidence_record: "No dated record", issuer_profiles_undated: "Issuers not rated yet",
  no_research_record: "No issuer record", no_assigned_issuer: "No issuer record",
  issuer_unassigned: "No dated record", no_asset_selected: "No asset to score",
  record_incomplete: "Record incomplete", evidence_incomplete: "Record incomplete",
  review_expired: "Review date passed", evidence_stale: "Review date passed",
  no_rwa_holdings: "No tracked token found", all_holdings_unpriced: "No token has a price",
  coverage_below_minimum: "Too few tokens can be rated", scan_incomplete: "Wallet partly read",
  render_failed: "Unavailable",
  facts_only: "Facts, no score",
};
const moduleSays = (m) => (m.status !== "observed" && SAYS_WHY[m.reason]) ||
  (m.key === "portfolioAggregate" && m.status === "unavailable" ? "Wallet not read" : SAYS[m.status]);
const holdingSays = (r) => (r.status === "observed" ? "Priced" : SAYS[r.status]);

// What the page and the PDF call each part: the name of its page in the menu. Read from
// the menu itself, so that a page that is renamed there has to be renamed in the export.
const PART_PAGES = { assetRisk: "rwa-asset-score", issuerDueDiligence: "issuer-due-diligence", legalCompliance: "legal-compliance",
  custodyPor: "custody-por", oracleIntegrity: "oracle-integrity", liquidityRedemption: "liquidity-redemption",
  yieldRiskAdjusted: "yield-risk-adjusted", portfolioAggregate: "portfolio-rwa-exposure" };
const NAV_ROWS = read("_data/nav.yml").split("\n");
const PART_NAMES = Object.fromEntries(Object.entries(PART_PAGES).map(([k, slug]) =>
  [k, /label: ([^,]+?),/.exec(NAV_ROWS.find((l) => l.includes(`path: /dashboard/${slug}/,`)))[1]]));

function canonical(fromFmt, s) {
  // Returns {subject, currency, total, unpriced, composite, included, modules:{k:[value,status,source,model,as_of]}, holdings:[[asset,issuer,value,status,contract,quantity_raw,amount]]}
  // "json-in-words" is the JSON as the page and the PDF have to state it: a status as its words,
  // no total where no holding has a price, no count where the wallet was not read.
  // "html" is the page's words, "html-codes" the codes on its rows.
  if (fromFmt === "json" || fromFmt === "json-in-words") {
    const j = JSON.parse(R.toJson(s)), h = j.holdings, words = fromFmt === "json-in-words";
    return {
      subject: j.subject.label, currency: j.currency,
      total: words && h.unpriced_count && !h.priced_count ? null : h.total_usd,
      unpriced: words && (h.status === "unavailable" || h.status === "insufficient") ? null : h.unpriced_count,
      composite: j.composite.value, composite_status: j.composite.status, included: j.composite.included,
      modules: Object.fromEntries(Object.entries(j.modules).map(([k, m]) => [k, [m.value, words ? moduleSays(m) : m.status, m.source, m.model_version, m.as_of]])),
      holdings: h.rows.map((r) => [r.asset, r.issuer, r.value_usd, words ? holdingSays(r) : r.status, r.contract, r.quantity_raw, r.amount ?? null]),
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
      holdings: holdings.map((r) => [r[0], r[1] || null, numOrNull(r[2]), r[4], r[9] || null, r[10] || null, numOrNull(r[11])]),
    };
  }
  if (fromFmt === "pdf") {
    const p = R.toPdfModel(s);
    const meta = Object.fromEntries(p.meta);
    const labelToKey = Object.fromEntries(Object.entries(PART_NAMES).map(([k, l]) => [l, k]));
    const dash = (t) => (t === "—" ? null : t);
    return {
      subject: meta.Subject, currency: meta.Currency, total: numOrNull(meta["RWA value in USD"]),
      unpriced: numOrNull(meta["Holdings without a price"]),
      composite: p.composite.text === "Withheld" ? null : Number(p.composite.text.split(" ")[0]),
      composite_status: p.composite.status, included: Number(p.composite.included.split(" ")[0]),
      modules: Object.fromEntries(p.moduleRows.map((r) => [labelToKey[r[0]], [numOrNull(r[1]), r[3], dash(r[5]), dash(r[6]), dash(r[4])]])),
      holdings: p.holdingRows.map((r) => [r[0], dash(r[1]), numOrNull(r[5]), r[7], dash(r[2]), dash(r[4]), numOrNull(r[3])]),
    };
  }
  if (fromFmt === "html" || fromFmt === "html-codes") {
    const h = R.toHtmlSummary(s), codes = fromFmt === "html-codes";
    const field = (name) => {
      const m = new RegExp(`data-field="${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"(?: data-status="([^"]*)")?>([^<]*)<`).exec(h);
      return m ? { status: m[1] || null, text: unesc(m[2]) } : null;
    };
    const attr = (row, name) => unesc(new RegExp(` ${name}="([^"]*)"`).exec(row)[1]) || null;
    const cells = (row) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => unesc(stripTags(c[1])));
    const modules = {};
    for (const [row] of h.matchAll(/<tr data-module=.*?<\/tr>/g)) {
      const k = attr(row, "data-module"), td = cells(row), value = field("module." + k), as_of = attr(row, "data-as-of");
      // The date in the last cell is the day of data-as-of, and the cell before it is the status.
      const day = td.at(-1) === (as_of ? as_of.slice(0, 10) : "—");
      modules[k] = [value ? numOrNull(value.text) : null, codes ? attr(row, "data-status") : td.at(-2),
        attr(row, "data-source"), attr(row, "data-model"), day ? as_of : "the date cell says " + td.at(-1)];
    }
    const comp = field("composite");
    return {
      subject: field("subject").text, currency: field("currency").text, total: numOrNull(field("total").text),
      unpriced: numOrNull(field("unpriced_count").text),
      composite: comp.text === "Withheld" ? null : Number(comp.text.split(" ")[0]), composite_status: comp.status,
      included: Number(field("composite_included").text.split(" ")[0]),
      modules,
      holdings: [...h.matchAll(/<tr data-holding=.*?<\/tr>/g)].map(([row], i) => {
        const issuer = field(`holding.${i}.issuer`).text;
        return [field(`holding.${i}.asset`).text, issuer === "Issuer not known" ? null : issuer, numOrNull(field("holding." + i).text),
          codes ? attr(row, "data-status") : cells(row).at(-1), attr(row, "data-contract"), attr(row, "data-quantity"), numOrNull(field(`holding.${i}.amount`)?.text)];
      }),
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
  "partial scan": snap({ wallet: WALLET, modules: { portfolioAggregate: { status: "partial", value: 640, reason: "scan_incomplete", as_of: AT, source: "wallet-scan" } },
    holdings: { status: "partial", reason: "some_calls_failed", coverage: 0.5, as_of: AT, source: "wallet-scan", rows: [
      { asset: "AAA", issuer: null, value_usd: 0, contract: "0x" + "c1".repeat(20), quantity_raw: "2500000", amount: 2.5 }, { asset: "BBB", issuer: "I2", value_usd: 12, amount: 1234.56 }] } }),
  "wallet not read": snap({ wallet: WALLET, modules: { assetRisk: { status: "insufficient", reason: "no_asset_selected" },
    portfolioAggregate: { status: "unavailable", reason: "portfolio_http_500" } }, holdings: { status: "unavailable", reason: "portfolio_http_500" } }),
  "demo": snap({ wallet: null }),
  "healthy": snap({ wallet: WALLET, modules: ALL_HEALTHY, holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }] } }),
};
for (const [name, s] of Object.entries(PARITY_FIXTURES)) {
  for (const [fmt, like, label] of [["csv", "json", "CSV agrees with JSON"], ["pdf", "json-in-words", "PDF says in words what JSON says"],
    ["html", "json-in-words", "HTML says in words what JSON says"], ["html-codes", "json", "HTML rows carry the codes of JSON"]]) {
    const json = canonical(like, s), other = canonical(fmt, s);
    // The totals of the page exist only in words.
    if (fmt === "html-codes") Object.assign(json, { total: other.total, unpriced: other.unpriced });
    const diffs = Object.keys(json).filter((k) => JSON.stringify(json[k]) !== JSON.stringify(other[k]));
    check(`parity [${name}]: ${label} on every field`, diffs.length === 0,
      diffs.map((k) => ({ field: k, json: json[k], [fmt]: other[k] })));
  }
}
// --- words for people, codes for programs ------------------------------------------------------------
{
  const labels = { window: {} };
  vm.runInNewContext(read("assets/js/state.js"), labels);
  const STATES = labels.window.DefiStatus.STATES;
  check("status words are the labels of docs/state-vocabulary.md; only a score and the sample have their own",
    R.STATUSES.every((k) => (k === "observed" ? !STATES[k] : k === "demo" ? STATES[k].label === "Demo data" : STATES[k].label === SAYS[k])), SAYS);
  const said = (key, m) => {
    const s = snap({ wallet: WALLET, modules: { [key]: m } });
    return { page: canonical("html", s).modules[key][1], pdf: canonical("pdf", s).modules[key][1], json: s.modules[key], csv: canonical("csv", s).modules[key][1] };
  };
  const wrong = R.STATUSES.map((status) => [status, said("custodyPor", { status, value: 700, reason: "a_code_without_words" })])
    .filter(([status, x]) => x.page !== SAYS[status] || x.pdf !== SAYS[status] || x.json.status !== status || x.csv !== status);
  check("every status: its words on the page and in the PDF, its code in JSON and CSV", wrong.length === 0, wrong);
  const odd = Object.keys(SAYS_WHY).map((reason) => [reason, said("custodyPor", { status: "insufficient", reason })])
    .filter(([reason, x]) => x.page !== SAYS_WHY[reason] || x.pdf !== SAYS_WHY[reason] || x.json.reason !== reason || x.csv !== "insufficient");
  check("every known reason: its words on the page and in the PDF, its code in JSON", odd.length === 0, odd);
  check("a wallet the exposure part could not read is said as such, whatever the scan's code",
    said("portfolioAggregate", { status: "unavailable", reason: "rate_limited" }).page === "Wallet not read");

  const visible = Object.entries(PARITY_FIXTURES).map(([name, s]) => [name, unesc(stripTags(R.toHtmlSummary(s).replace(/<\/(t[hd]|d[dt]|p|h3|span)>/g, " ")))]);
  const leaks = visible.map(([name, t]) => [name, t.match(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b|\brwa-[a-z]+|\b(?:insufficient|observed|unavailable)\b|Module \d|T\d\d:\d\d/g)]).filter(([, m]) => m);
  check("the page shows no status code, reason code, model or schema name", leaks.length === 0, leaks);
  const pdfWords = (s) => [Object.fromEntries(R.toPdfModel(s).meta)["Report status"], R.toPdfModel(s).composite.statusText];
  check("PDF: the report and its composite have their status in words too",
    JSON.stringify([pdfWords(PARITY_FIXTURES.healthy), pdfWords(PARITY_FIXTURES["mixed + C/D modules"]), pdfWords(PARITY_FIXTURES["wallet not read"]), pdfWords(PARITY_FIXTURES.demo)]) ===
    JSON.stringify([["Complete", "Complete"], ["Partial", "Partial"], ["Unavailable", "Rating withheld"], ["Sample data", "Rating withheld"]]),
    [pdfWords(PARITY_FIXTURES.healthy), pdfWords(PARITY_FIXTURES["wallet not read"])]);

  // One name for a figure, wherever a person reads it.
  {
    const s = PARITY_FIXTURES.healthy, pdf = R.toPdfModel(s), html = R.toHtmlSummary(s);
    const names = (m) => R.MODULES.map(([k]) => m(k)), want = names((k) => PART_NAMES[k]);
    const onPage = names((k) => unesc(stripTags(new RegExp(`data-module="${k}"[^>]*>(<th.*?</th>)`).exec(html)[1])));
    check("the parts have the names of their pages in the menu, on the page and in the PDF",
      JSON.stringify([pdf.moduleRows.map((r) => r[0]), onPage]) === JSON.stringify([want, want]), [pdf.moduleRows.map((r) => r[0]), onPage, want]);
    check("JSON keeps the labels that programs may read", names((k) => s.modules[k].label).every((l, i) => l.startsWith(`Module ${i + 1} · `)), s.modules.assetRisk.label);
    const words = unesc(stripTags(html.replace(/<\/(t[hd]|d[dt]|p|h3)>/g, "|")));
    const shared = [pdf.meta[5][0], pdf.meta[6][0], pdf.composite.label, pdf.holdingTitle, pdf.moduleHead[0], pdf.moduleHead[1], pdf.moduleHead[3], pdf.moduleHead[4], pdf.composite.included];
    check("the PDF uses the page's words for the figures and the columns",
      JSON.stringify(shared) === JSON.stringify(["RWA value in USD", "Holdings without a price", "Overall score", "RWA holdings", "Part", "Score", "Status", "Date", "8 of 8 parts included"]) &&
      shared.every((w) => words.includes(w)), [shared, words.slice(0, 400)]);
  }
  // Amounts: in tokens, for people, and never 0 for something that is held.
  {
    const held = snap({ wallet: WALLET, holdings: { status: "observed", as_of: AT, source: "wallet-scan", rows: [
      { asset: "BIG", value_usd: 1, amount: 1234.5678 }, { asset: "TINY", value_usd: null, amount: 0.00000004 }, { asset: "ODD", value_usd: 1, amount: "12" }, { asset: "NONE", value_usd: 1 }] } });
    const pdf = R.toPdfModel(held).holdingRows.map((r) => r[3]), html = unesc(stripTags(R.toHtmlSummary(held)));
    check("an amount is written for people on the page and in the PDF, and exact in JSON and CSV",
      JSON.stringify(pdf) === JSON.stringify(["1,234.57", "<0.000001", "—", "—"]) && html.includes("1,234.57 BIG") && html.includes("<0.000001 TINY") &&
      JSON.stringify(held.holdings.rows.map((r) => r.amount)) === "[1234.5678,4e-8,null,null]" && /^BIG,.*,1234\.5678$/m.test(R.toCsv(held)) && /^ODD,.*,$/m.test(R.toCsv(held)), [pdf, html.slice(-300)]);
    check("the column for amounts is named only where one is known", />Value and amount</.test(R.toHtmlSummary(held)) && !/amount/i.test(R.toHtmlSummary(PARITY_FIXTURES.demo)));
  }

  const total = (name) => { const s = PARITY_FIXTURES[name], t = /data-field="total"[^>]*>([^<]*)</.exec(R.toHtmlSummary(s))[1];
    return t === Object.fromEntries(R.toPdfModel(s).meta)["RWA value in USD"] ? t : ["page and PDF differ", t]; };
  check("a total says what it leaves out, and is no $0 where nothing has a price or nothing was read",
    total("mixed + C/D modules") === "$1,234.5 (at least: 1 holding has no price)" && total("B one unpriced") === "Not available (no holding has a price)" &&
    total("wallet not read") === "Not available" && total("A empty wallet") === "$0" && total("partial scan") === "$12 (at least: part of the wallet was not read)" &&
    total("demo") === "$346,000 (sample)" && total("healthy") === "$1,000", Object.keys(PARITY_FIXTURES).map(total));
  const none = (name) => { const s = PARITY_FIXTURES[name], t = R.toPdfModel(s).emptyHoldingsText; return R.toHtmlSummary(s).includes(`data-field="holdings_empty" data-status="${s.holdings.status}">${t}<`) ? t : ["page and PDF differ", t]; };
  check("no holdings to list: read and none found, or not read, never one for the other",
    none("A empty wallet") === "None of the tracked RWA tokens is in this wallet." && none("wallet not read") === "The wallet was not read, so its RWA holdings are not known.",
    [none("A empty wallet"), none("wallet not read")]);
  check("a score column only where there is a score to put in it",
    /<th scope="col"[^>]*>Score</.test(R.toHtmlSummary(PARITY_FIXTURES.healthy)) && !/>Score</.test(R.toHtmlSummary(PARITY_FIXTURES["wallet not read"])));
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

// What rwa-asset-score.js lends the toolkit: the wallet's states in words.
const SCORE_LIB = (() => {
  const w = { console, document: { readyState: "complete", getElementById: () => null, addEventListener() {} } };
  w.window = w;
  vm.runInNewContext(GRADES_SRC, w);
  vm.runInNewContext(read("assets/js/rwa-asset-score.js"), w);
  return w.DefiRWAScoreLib;
})();
check("the wallet scan hands the amount to the export", (() => {
  const rows = SCORE_LIB.toReportHoldings({ status: "observed", wallet: WALLET, rows: [{ symbol: "AAA", amount: 100, value_usd: 110, status: "observed" }, { symbol: "BBB", value_usd: null }] }).rows;
  return rows[0].amount === 100 && rows[1].amount === null; })());

async function runToolkit({ wallet, publish, proseInContainers, format = "json" }) {
  const downloads = [], names = [];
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
    createElement: () => ({ click() { names.push(this.download); }, remove() {} }),
    addEventListener() {},
  };
  class Blob { constructor(parts, o) { downloads.push({ content: parts.join(""), type: o.type }); } }
  class FakePdf {
    constructor() { this.internal = { pageSize: { getWidth: () => 595, getHeight: () => 842 }, getNumberOfPages: () => 1 }; this.lastAutoTable = { finalY: 400 }; }
    text(t) { pdfText.push(Array.isArray(t) ? t.join(" ") : String(t)); }
    autoTable(o) { o.head.concat(o.body).forEach((r) => pdfText.push(r.join(" | "))); }
    splitTextToSize(t) { return [t]; }
    setFillColor() {} rect() {} setTextColor() {} setFontSize() {} setFont() {} roundedRect() {} addPage() {} setPage() {} save(n) { names.push(n); }
  }
  Object.assign(window, {
    window, document, Blob, URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    setTimeout: (f) => 0, console, jspdf: { jsPDF: FakePdf },
    DefiWallet: wallet ? { address: wallet } : undefined, DefiRWAScoreLib: SCORE_LIB,
    logged: [], logMarketEvent(...a) { window.logged.push(a); },
  });
  vm.runInNewContext(GRADES_SRC, window);
  vm.runInNewContext(LIB_SRC, window);
  if (publish) publish(window.DefiRwaReport);
  vm.runInNewContext(TOOLKIT_SRC, window);
  // Force "settled" without waiting six seconds: publish every module.
  const snapOut = await window.DefiAuditToolkit.generate(format);
  return { snap: snapOut, downloads, names, pdfText, logged: window.logged, status: el("audit-toolkit-status").textContent,
    html: el("audit-toolkit-status").innerHTML + el("audit-toolkit-summary").innerHTML };
}
// The advisor's page: its banner, and the names and the values in its PDF.
{
  const pdf = [], banner = {}, counts = {};
  let chat;
  class Pdf {
    constructor() { this["internal"] = { pageSize: { getWidth: () => 595, getHeight: () => 842 }, getNumberOfPages: () => 1 }; this.lastAutoTable = { finalY: 400 }; }
    text(t) { pdf.push(String(t)); } autoTable(o) { o.head.concat(o.body).forEach((r) => pdf.push(r.join(" | "))); } splitTextToSize(t) { return [t]; }
  }
  for (const m of ["setFillColor", "rect", "setTextColor", "setFontSize", "setFont", "roundedRect", "addPage", "setPage", "save"]) Pdf.prototype[m] = () => {};
  const w = { console, document: { querySelector: () => ({}) }, DefiWallet: { address: WALLET }, DefiRWAScoreLib: SCORE_LIB, DefiAdvisorChat: { mount(o) { chat = o; } },
    DefiRwaProvenance: { usableRecords: (k) => counts[k], setUsableRecords(k, n) { banner[k] = n; } } };
  w.window = w;
  for (const src of [GRADES_SRC, LIB_SRC, read("assets/js/rwa-chatbot.js")]) vm.runInNewContext(src, w);
  const pages = [...w.DefiRwaReportLib.RESEARCH_PAGES, "rwa-asset-score"], told = [banner["rwa-chatbot"]];
  pages.slice(1).forEach((k) => { counts[k] = 0; });
  w.DefiRwaReport.publishModule("custodyPor", { status: "insufficient", reason: "record_undated" }); told.push(banner["rwa-chatbot"]);
  counts[pages[0]] = 0;
  w.DefiRwaReport.publishModule("custodyPor", { status: "insufficient", reason: "record_undated" }); told.push(banner["rwa-chatbot"]);
  counts[pages[0]] = 2;
  w.DefiRwaReport.publishHoldings({ status: "observed", rows: [{ asset: "AAA", issuer: "I1", value_usd: 0.4 }, { asset: "BBB", issuer: "I1", value_usd: 1234.5 }, { asset: "CCC", issuer: "I1", value_usd: null }] }); told.push(banner["rwa-chatbot"]);
  check("advisor: its banner has no review date until every research page has counted, then the number of dated records", JSON.stringify(told) === "[null,null,0,2]", told);
  chat.makePdf(Pdf, {});
  check("advisor PDF: a holding below a dollar is not $0, and the values are written as on the site", ["AAA | I1 | <$1", "BBB | I1 | $1,235", "CCC | I1 | Unpriced"].every((l) => pdf.includes(l)), pdf);
  check("advisor PDF: the parts have the names of their pages in the menu", Object.values(PART_NAMES).every((n) => pdf.some((l) => l.startsWith(n + " | "))) && !pdf.some((l) => /Module \d/.test(l)), pdf);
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
  check("toolkit: status line repeats no invented figures, and says that the file holds no results", r.status === "Downloaded JSON. It holds no results.", r.status);
  // The generation time is left out: its milliseconds are 346 about once in a thousand runs.
  const time = /(data-field="generated_at" datetime=")[^"]*/;
  const invented = (html) => /346|\b5 holdings/.test(html.replace(time, "$1"));
  check("toolkit: status line and summary repeat no invented figures", !invented(r.html), r.html);
  const at346 = r.html.replace(time, "$12026-12-23T20:26:05.346Z");
  check("control: a generation time ending .346Z is not an invented figure, and $346,000 still is",
    at346.includes("05.346Z") && !invented(at346) && invented(at346.replace(">$0<", ">$346,000<")));
}
{
  const r = await runToolkit({ wallet: null, publish: publishAll({}), format: "all" });
  const csv = r.downloads.find((d) => d.type.startsWith("text/csv")).content;
  check("toolkit demo: CSV, JSON and PDF all watermarked",
    csv.startsWith("# SAMPLE DATA") && JSON.parse(r.downloads.find((d) => d.type === "application/json").content).watermark &&
    r.pdfText.some((t) => /SAMPLE DATA/.test(t)), r.pdfText.slice(0, 4));
  check("toolkit demo: no export event logged", r.logged.length === 0, r.logged);
  check("toolkit demo: the three files are named as samples, and the PDF by the name of the page",
    r.names.length === 3 && /^RWA-Research-Export-SAMPLE-\d{4}-\d\d-\d\d\.pdf$/.test(r.names[0]) && /^RWA-Raw-Dataset-SAMPLE-.*\.csv$/.test(r.names[1]) &&
    /^RWA-Research-Export-SAMPLE-.*\.json$/.test(r.names[2]), r.names);
  check("toolkit demo: the status says that they are no wallet's", r.status === "Downloaded PDF, CSV and JSON. They hold sample data, not a wallet.", r.status);
}
{
  const r = await runToolkit({ wallet: WALLET, publish: publishAll(ALL_HEALTHY,
    { status: "observed", as_of: AT, source: "wallet-scan", rows: [{ asset: "AAA", issuer: "I1", value_usd: 1000 }, { asset: "UNP", issuer: "I9", value_usd: null }] }), format: "all" });
  check("toolkit: PDF text layer carries composite, included count, unpriced row",
    r.pdfText.some((t) => /735 A- · Moderate Risk/.test(t)) && r.pdfText.some((t) => /8 of 8 parts included/.test(t)) &&
    r.pdfText.some((t) => /UNP \| I9 \| — \| — \| — \| Not available \| — \| Unpriced/.test(t)), r.pdfText);
  check("toolkit: event logged with statuses, total only when observed",
    r.logged.length === 1 && r.logged[0][3].total_usd === null && r.logged[0][3].total_status === "partial", r.logged);
}
{
  // Nothing published and not yet settled: export is refused, not filled in.
  const r = await runToolkit({ wallet: WALLET, publish: null });
  check("toolkit: before modules settle, export is withheld (no download)", r.snap === null && r.downloads.length === 0, r.status);
  check("toolkit: and says so", r.status === "The export is not ready yet. Nothing was downloaded.", r.status);
}

// --- the page around the files: what it says and offers at each moment -----------------------------------
const OTHER_WALLET = "0x" + "9".repeat(40);
/** The export page without a browser, with a clock the test moves. `page` is a DefiWallet.pageWallet() answer, change it with go(). */
function openPage({ page, scan = null, holdings, silent = [], dated = 0, without = [] }) {
  let clock = Date.parse(AT), now = page;
  const els = {}, timers = [], follow = [], spoken = [], banner = {};
  class Clock extends Date { constructor(...a) { super(...(a.length ? a : [clock])); } static now() { return clock; } }
  const el = (id) => (els[id] ||= { id, innerHTML: "", textContent: "", className: "", style: {}, disabled: false, attrs: {}, addEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; } });
  const w = { console, Date: Clock, setTimeout: (f, ms) => { timers.push({ at: clock + ms, f }); return 0; },
    document: { readyState: "complete", body: {}, getElementById: el, addEventListener() {} }, addEventListener() {},
    DefiWallet: { pageWallet: () => now, onPageWallet(cb) { follow.push(cb); cb(now); } },
    DefiRWAScore: { walletScan: scan }, DefiRWAScoreLib: SCORE_LIB,
    DefiRwaProvenance: { usableRecords: () => dated, setUsableRecords(k, n) { banner[k] = n; } } };
  w.window = w;
  vm.runInNewContext(GRADES_SRC, w);
  vm.runInNewContext(LIB_SRC, w);
  vm.runInNewContext(read("assets/js/state.js"), w);
  w.DefiStatus.announce = (_, text) => spoken.push(text);
  const reg = w.DefiRwaReport;
  // The two parts that rate a wallet name it, as the modules do.
  const RATES = ["assetRisk", "portfolioAggregate"];
  reg.MODULE_KEYS.filter((k) => !silent.includes(k)).forEach((k) =>
    reg.publishModule(k, { status: "insufficient", reason: "record_undated", ...(RATES.includes(k) ? { wallet: page.wallet } : {}) }));
  if (holdings) reg.publishHoldings(holdings);
  without.forEach((name) => { w[name] = undefined; });
  vm.runInNewContext(TOOLKIT_SRC, w);
  const BUTTONS = ["audit-btn-all", "audit-btn-pdf", "audit-btn-csv", "audit-btn-json"];
  return {
    get title() { return els["audit-toolkit-title"].textContent; },
    get said() { return els["audit-toolkit-state"].innerHTML; },
    get summary() { return els["audit-toolkit-summary"].innerHTML; },
    get markup() { return els["audit-toolkit-container"].innerHTML; },
    /** "Download … (primary)", "off" when no file can be made, "hidden" when the buttons are not there. */
    get button() {
      const all = els["audit-btn-all"], off = BUTTONS.map((id) => els[id].disabled);
      if (new Set(off).size !== 1) return "the buttons differ";
      if (els["audit-toolkit-files"].style.display === "none") return off[0] ? "hidden" : "hidden but on";
      return off[0] ? "off" : all.textContent + (/defi-btn--primary/.test(all.className) ? " (primary)" : "");
    },
    busy: () => els["audit-toolkit-container"].attrs["aria-busy"], spoken, banner, reg, w,
    go(next) { now = next; follow.forEach((cb) => cb(now)); },
    later(ms) { clock += ms; timers.filter((t) => t.at <= clock && !t.done).forEach((t) => { t.done = true; t.f(); }); },
  };
}
{
  const MINE = { status: "wallet", wallet: WALLET, signedIn: true };
  const read = (rows, status) => ({ status: status || (rows.length ? "observed" : "observed_zero"), wallet: WALLET, as_of: AT, source: "wallet-scan", rows });
  const ONE = read([{ asset: "AAA", issuer: "I1", value_usd: 1000 }]), NONE = read([]), FAILED = { ...read([], "unavailable"), reason: "portfolio_http_500" };

  let p = openPage({ page: { status: "checking", wallet: null } });
  check("page: while the session is unknown it loads: no sample, no summary, no button to press",
    p.title === "Getting the export ready" && /data-state="loading"/.test(p.said) && p.summary === "" && p.button === "off" && p.busy() === "true", [p.title, p.button]);
  check("page: the summary stands above the buttons", p.markup.indexOf('id="audit-toolkit-summary"') > 0 && p.markup.indexOf('id="audit-toolkit-summary"') < p.markup.indexOf('id="audit-btn-all"'));
  p.go({ status: "signed-out", wallet: null });
  check("page: signed out, a marked sample, never as the main action; that is Sign in",
    p.title === "Sample export" && /data-state="demo"/.test(p.said) && /SAMPLE DATA/.test(p.summary) && p.button === "Download sample files" &&
    /<a href="\/account\/" class="defi-btn defi-btn--primary">Sign in</.test(p.said) && p.busy() === "false", [p.title, p.button, p.said]);
  check("page: the end of loading is announced once", p.spoken.length === 1 && p.spoken[0].startsWith("Sample export. "), p.spoken);

  p = openPage({ page: MINE, scan: ONE, holdings: ONE });
  check("page: a wallet with a tracked token: ready, downloading is the main action, nothing else to say",
    p.title === "Ready to export" && p.said === "" && p.button === "Download PDF, CSV and JSON (primary)" && /data-field="holding\.0"[^>]*>\$1,000</.test(p.summary), [p.title, p.button, p.said]);
  p.go({ status: "wallet", wallet: OTHER_WALLET, signedIn: true });
  check("page: another wallet: loading again, and nothing of the first one stays", p.title === "Getting the export ready" && p.summary === "" && p.button === "off", [p.title, p.button]);

  p = openPage({ page: MINE, scan: NONE, holdings: NONE });
  check("page: no tracked token and no dated record: nothing to export yet, files still possible but not the main action",
    p.title === "Nothing to export yet" && /No issuer has a dated research record yet/.test(p.said) && /none of the tracked RWA tokens is in this wallet/.test(p.said) &&
    p.button === "Download files without results", [p.title, p.button, p.said]);
  check("page: then the banner is told that no record is dated", p.banner["audit-toolkit"] === 0, p.banner);
  p = openPage({ page: MINE, scan: NONE, holdings: NONE, dated: 2 });
  check("page: with dated records it does not say that there are none", p.title === "Nothing to export yet" && !/dated research record/.test(p.said) && /None of the tracked RWA tokens is in this wallet/.test(p.said), p.said);

  p = openPage({ page: MINE, scan: NONE, holdings: NONE, dated: null });
  check("page: while the research pages have not reported, it does not say that there is no dated record", !/dated research record/.test(p.said) && p.banner["audit-toolkit"] == null, [p.said, p.banner]);

  p = openPage({ page: MINE, scan: FAILED, holdings: FAILED });
  check("page: a scan that failed: says so with Try again, and neither 'none of the tokens' nor a code",
    p.title === "Nothing to export yet" && /did not answer\. That does not mean the wallet is empty\./.test(p.said) && /data-rwa-refresh/.test(p.said) &&
    !/None of the tracked|http_500/.test(p.said + p.summary) && p.button === "Download files without results", [p.title, p.said]);

  p = openPage({ page: { status: "none-linked", wallet: null, signedIn: true } });
  check("page: signed in without a linked wallet: Link a wallet, no sample and no buttons",
    p.title === "Nothing to export yet" && /data-link-wallet/.test(p.said) && p.summary === "" && p.button === "hidden", [p.title, p.button]);
  p = openPage({ page: { status: "unreadable", wallet: null } });
  check("page: the account could not be checked: Try again, no sample and no buttons",
    p.title === "Export not available" && /We could not check your account/.test(p.said) && /data-rwa-refresh/.test(p.said) && p.summary === "" && p.button === "hidden", [p.title, p.button]);
  p = openPage({ page: MINE, scan: ONE, holdings: ONE });
  p.go({ status: "signed-out", wallet: null });
  check("page: signed out after a wallet was shown: Sign in, and no sample in its place",
    p.title === "Nothing to export yet" && />Sign in</.test(p.said) && p.summary === "" && p.button === "hidden", [p.title, p.button, p.said]);

  p = openPage({ page: MINE, scan: ONE, holdings: ONE, silent: ["oracleIntegrity"] });
  const before = p.title; p.later(5000); const still = p.title; p.later(1100);
  check("page: a part that never reports does not keep it loading: after 6 s it is ready and names the gap",
    before === "Getting the export ready" && still === before && p.title === "Ready to export" && /data-module="oracleIntegrity".*?No answer yet/.test(p.summary), [before, still, p.title]);
  p = openPage({ page: MINE, silent: ["assetRisk", "portfolioAggregate"] });
  p.later(6100); const reading = p.title; p.later(60000);
  check("page: while the wallet is still being read it goes on loading, and ends when the read had its time",
    reading === "Getting the export ready" && p.title === "Nothing to export yet" && /The wallet was not read/.test(p.summary) && p.button === "Download files without results", [reading, p.title]);

  for (const name of ["DefiRwaReportLib", "DefiRWAScoreLib"]) {
    p = openPage({ page: MINE, scan: ONE, holdings: ONE, without: [name] });
    check(`page: without ${name} it says that part of the page is missing instead of offering files`,
      p.title === "Export not available" && /Part of this page did not load/.test(p.said) && p.button === "hidden", [p.title, p.button]);
  }
}
// A part that rates a wallet names it: what it said about another one is neither used nor counted.
{
  const p = openPage({ page: { status: "wallet", wallet: WALLET, signedIn: true }, silent: R.MODULES.map(([k]) => k) });
  const at = (wallet) => { p.reg.publishModule("portfolioAggregate", { status: "observed", value: 700, as_of: AT, source: "wallet-scan", ...(wallet === undefined ? {} : { wallet }) });
    return [p.reg.reported().includes("portfolioAggregate"), p.reg.snapshot().modules.portfolioAggregate.value]; };
  check("snapshot: a result of another wallet, or of none, is not this wallet's", JSON.stringify([at(OTHER_WALLET), at(null)]) === "[[false,null],[false,null]]", [at(OTHER_WALLET), at(null)]);
  check("snapshot: a result of this wallet, or one that names no wallet, counts", JSON.stringify([at(WALLET.toUpperCase().replace("0X", "0x")), at(undefined)]) === "[[true,700],[true,700]]", [at(WALLET), at(undefined)]);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
