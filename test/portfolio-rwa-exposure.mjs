// #122 — portfolio RWA exposure: no invented holding values, no default score.
//
// Before: a connected wallet with zero RWA holdings was shown the five-row
// sample at 850 / A+ ($346k); a detected token with no value was given
// $100,000 from a position ladder and scored (487 D unknown issuer, 762 A
// known issuer) under a "Live wallet" chip; an unknown issuer got a fallback
// profile (540, BTC corr 0.45); an empty list would have scored 650 / B.
// Each fixture runs the real module under node:vm with a DOM shim.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHARTS = fs.readFileSync(new URL("../assets/js/charts.js", import.meta.url), "utf8");
const SRC = fs.readFileSync(path.join(root, "assets/js/portfolio-rwa-exposure.js"), "utf8");
const LIB = fs.readFileSync(path.join(root, "assets/js/rwa-report-snapshot.js"), "utf8");
const GRADES = fs.readFileSync(path.join(root, "assets/js/rwa-grade-bands.js"), "utf8");   // #523: shared grade/tier table
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const WALLET = "0x0000000000000000000000000000000000000001";
async function run({ wallet, walletAssets, walletScan, charts }) {
  const els = {};
  const el = (id) => (els[id] ||= { id, innerHTML: "", addEventListener() {}, style: {} });
  const document = { readyState: "complete", getElementById: (id) => {
    if (id.includes("chart")) {
      if (!charts || !el("portfolio-rwa-exposure-container").innerHTML.includes('id="' + id + '"')) return null;
      const node = el(id);
      node.parentElement ||= { style: {} };
      return node;
    }
    return el(id);
  }, addEventListener() {} };
  const window = { document, console, addEventListener() {} };
  window.window = window;
  const specs = {}, plotted = {}, fallbacks = new Set();
  if (charts) {
    window.DefiChartTable = {
      attach(canvas, spec) { specs[canvas.id] = spec; },
      fallback(canvas) { fallbacks.add(canvas.id); },
    };
    if (charts !== "blocked") window.Chart = function (canvas, config) {
      if (charts === "throw") throw new Error("fixture init failure");
      plotted[canvas.id] = config.data;
      this.destroy = () => {};
    };
  }
  if (wallet) window.DefiWallet = { address: wallet };
  if (walletAssets !== undefined || walletScan !== undefined) window.DefiRWAScore = { walletAssets, walletScan };
  vm.runInNewContext(GRADES, window);
  vm.runInNewContext(LIB, window);
  vm.runInNewContext(CHARTS, window);
  vm.runInNewContext(SRC, window);
  await window.DefiPortfolioRWA.refresh();
  return { r: window.DefiPortfolioRWA.result(), html: el("portfolio-rwa-exposure-container").innerHTML,
    specs, plotted, fallbacks, els,
    snap: window.DefiRwaReport.snapshot({ wallet: wallet || null, generated_at: "2026-12-09T00:00:00Z" }), window };
}
const noScore = (html) => !/data-portfolio-score>/.test(html) && !/\b(A\+|A-|B-|C-)\b/.test(html.replace(/defi-chip[^>]*>[^<]*/g, ""));

// A: connected wallet, zero scanned assets
{
  const { r, html, snap } = await run({ wallet: WALLET, walletAssets: [] });
  check("A: empty scan → observed_zero, no score, no sample rows (was 850 A+, $346k)",
    r.status === "observed_zero" && r.score === null && !/BUIDL|346k|Sample data/.test(html) && /No RWA holdings detected/.test(html), { r, html });
  check("A: published as observed_zero with no value", snap.modules.portfolioAggregate.status === "observed_zero" &&
    snap.modules.portfolioAggregate.value === null, snap.modules.portfolioAggregate);
}
// B: one holding, no value, unknown issuer
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [{ symbol: "TKN", issuer: "Fixture Unknown Fund" }] });
  check("B: unpriced, not $100k; total 0; unpriced count 1", r.holdings[0].value === null && r.totalValue === 0 &&
    r.unpricedCount === 1 && /unpriced: 1/.test(html) && !/\$100k/.test(html), { r, html: html.slice(0, 400) });
  check("B: unknown issuer unassigned, not rated (no 540 fallback)", r.holdings[0].profile === null &&
    /Unassigned \(Fixture Unknown Fund\)/.test(html) && /not scored/.test(html) && !/\b540\b|0\.45/.test(html));
  check("B: score withheld (was 487 D)", r.score === null && r.status === "insufficient" && /Score withheld/.test(html) && noScore(html), r);
}
// C: one holding, known issuer, no value
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize" }] });
  check("C: known issuer but unpriced → withheld (was 762 A on an invented $100k)",
    r.score === null && r.reason === "all_holdings_unpriced" && !/\$100k/.test(html), r);
  check("C: connected-wallet chip, not a live-value claim", /Connected wallet · 0x0000…0001/.test(html) && !/Live wallet/.test(html));
}
// mixed priced and unpriced
{
  const { r, html, snap } = await run({ wallet: WALLET, walletAssets: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 3000 },
    { symbol: "USDC", issuer: "Circle", value: 1000 },
    { symbol: "OUSG", issuer: "Ondo Finance" }] });
  check("mixed: total and weights from priced only; unpriced counted", r.totalValue === 4000 && r.unpricedCount === 1 &&
    r.basisCount === 2 && r.coverage_by_count === 0.6667, r);
  check("mixed: partial score with basis stated", r.status === "partial" && typeof r.score === "number" &&
    /Computed on 2 of 3 holdings/.test(html), r);
  check("mixed: HHI computed on priced basis only (75/25 → 6250)", r.hhi === 6250, r.hhi);
  check("mixed: published partial with coverage", snap.modules.portfolioAggregate.status === "partial" &&
    snap.modules.portfolioAggregate.value === r.score && snap.modules.portfolioAggregate.coverage === 0.6667, snap.modules.portfolioAggregate);
  // S02-39: the export carries the partial warning, not just the in-page chip.
  const mod = { exports: {} }; const mctx = { module: mod }; vm.runInNewContext(GRADES, mctx); vm.runInNewContext(LIB, mctx);
  const R = mod.exports, csv = R.toCsv(snap), json = JSON.parse(R.toJson(snap)), html2 = R.toHtmlSummary(snap);
  const row = csv.split("\n").find((l) => /portfolioAggregate/.test(l)) || "";
  check("mixed: CSV export marks the portfolio aggregate partial with its coverage (S02-39)",
    /,partial\b/.test(row) && /0\.6667/.test(row) && !/,observed\b/.test(row), row);
  check("mixed: HTML summary export says partial for the aggregate", /data-field="module\.portfolioAggregate" data-status="partial"/.test(html2), html2.slice(0, 300));
  check("mixed: JSON export keeps status partial and the report is not complete",
    json.modules.portfolioAggregate.status === "partial" && json.status !== "observed", { m: json.modules.portfolioAggregate, s: json.status });
}
// S02-43: noncanonical tickers. The consumer scores by issuer, never by ticker (pricing by ticker is #260, Session 04).
{
  const canon = (await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 }] })).r;
  const lower = (await run({ wallet: WALLET, walletAssets: [{ symbol: " buidl ", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "usdc", issuer: "Circle", value: 1000 }] })).r;
  check("ticker case/space variants score the same as canonical (S02-43)", lower.score === canon.score && lower.status === canon.status &&
    lower.basisCount === 2, { canon, lower });
  const bare = (await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", value: 1000 }, { symbol: "USDC", value: 1000 }] })).r;
  check("a canonical ticker with no issuer assigns none: insufficient, no score", bare.score === null && bare.status === "insufficient" &&
    bare.reason === "no_assigned_issuer" && bare.unassignedCount === 2, bare);
  const look = (await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "Fixture Lookalike", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 }] })).r;
  check("a canonical ticker under an unknown issuer is excluded, partial (not scored as the known issuer)",
    look.status === "partial" && look.unassignedCount === 1 && look.basisCount === 1 && look.reason === "unassigned_issuers_excluded", look);
}
// S02-N43: an observed zero-value holding stays visible as $0 (not "unpriced", not dropped) and is priced.
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 0 }, { symbol: "USDC", issuer: "Circle", value: 1000 }] });
  const row = (html.match(/BUIDL[\s\S]{0,900}?<\/tr>/) || [""])[0];
  check("observed zero holding: listed with $0, counted as priced, not unpriced (S02-N43)",
    r.unpricedCount === 0 && r.totalValue === 1000 && r.holdings.some((h) => h.value === 0) && />\$0</.test(row) && !/unpriced/.test(row),
    { unpriced: r.unpricedCount, row: row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160) });
}
// all unpriced
{
  const { r } = await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize" }, { symbol: "USDC", issuer: "Circle" }] });
  check("all unpriced: no HHI, no score, total 0", r.score === null && r.hhi === null && r.totalValue === 0 && r.unpricedCount === 2, r);
}
// unknown issuer among known ones
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 },
    { symbol: "XYZ", issuer: "Fixture Big Credit", value: 1000 }] });
  check("unknown among known: excluded from the average, count shown, partial", r.unassignedCount === 1 &&
    r.basisCount === 2 && r.status === "partial" && r.reason === "unassigned_issuers_excluded" && /Unassigned issuers/.test(html), r);
  check("unknown among known: priced unknown still counted in the total", r.totalValue === 3000, r.totalValue);
}
// scan error (#121 walletScan) and scan not yet run
{
  const { r, html, snap } = await run({ wallet: WALLET, walletScan: { status: "unavailable", reason: "provider_rejected", rows: [] } });
  check("scan unavailable: distinct from empty, no score", r.status === "unavailable" && /Wallet scan unavailable/.test(html) &&
    !/No RWA holdings detected/.test(html), { r, html });
  check("scan unavailable: published unavailable", snap.modules.portfolioAggregate.status === "unavailable");
  const p = await run({ wallet: WALLET });
  check("scan not run yet: pending, no score", p.r.status === "pending" && /Waiting for the wallet scan/.test(p.html));
}
// no wallet: demo
{
  const { r, html, snap } = await run({ wallet: null });
  check("demo: sample only with no wallet, status demo", r.source === "demo" && r.status === "demo" && r.holdings.length === 5, r.status);
  const cards = (html.match(/defi-card__title/g) || []).length;
  const marks = (html.match(/data-demo-mark/g) || []).length;
  check("demo: every card that uses the sample carries the mark", marks >= cards - 0 && marks >= 6, { cards, marks });
  check("demo: never enters a report as a score", snap.modules.portfolioAggregate.value === null &&
    snap.modules.portfolioAggregate.status === "demo", snap.modules.portfolioAggregate);
}
// compute() directly: empty list never scores
{
  const { window } = await run({ wallet: null });
  const r = window.DefiPortfolioRWA.compute({ wallet: WALLET, scan: { status: "observed", rows: [] } });
  check("an empty holdings list never yields a numeric score (650 / B default removed)", r.score === null && r.status === "observed_zero", r);
}
check("source: no value ladder, no fallback profile", !/Math\.max\(10000|FALLBACK_PROFILE|score: 650/.test(SRC));

// #137: the accessibility table receives the same labels and values as the
// chart, independently of Chart.js. The real DOM/disclosure is exercised by
// test/chart-tables-a11y.cjs.
{
  const div = "portfolio-diversification-chart", corr = "portfolio-correlation-chart";
  const as_of = "2026-12-17T12:00:00Z";
  const walletScan = { status: "observed", as_of, rows: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 3000 },
    { symbol: "USDC", issuer: "Circle", value: 1000 },
    { symbol: "ZERO", issuer: "Circle", value: 0 },
    { symbol: "MISSING", issuer: "Ondo Finance" },
    { symbol: "UNKNOWN", issuer: "Unknown Issuer", value: 500 },
  ] };
  const { specs, plotted, fallbacks } = await run({ wallet: WALLET, walletScan, charts: "drawn" });
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [id, key] of [[div, "value"], [corr, "correlation"]]) {
    check(id + ": exact plotted labels and values reach the table",
      equal(specs[id].rows.map((r) => r.asset), plotted[id].labels) &&
      equal(specs[id].rows.map((r) => r[key]), plotted[id].datasets[0].data), specs[id]);
  }
  check("diversification: observed zero kept; unpriced excluded and counted",
    specs[div].rows.some((r) => r.asset === "ZERO" && r.value === 0 && r.share === 0) &&
    !specs[div].rows.some((r) => r.asset === "MISSING") && /1 unpriced/.test(specs[div].summary));
  check("diversification: observed scan date preserved", specs[div].asOf === as_of);
  check("correlation: unassigned excluded and counted; static measurement date not invented",
    !specs[corr].rows.some((r) => r.asset === "UNKNOWN") && /1 unassigned/.test(specs[corr].summary) &&
    specs[corr].asOf == null && /measurement date unavailable/.test(specs[corr].universe));
  check("valid charts need no fallback", fallbacks.size === 0);
  for (const mode of ["blocked", "throw"]) {
    const tested = await run({ wallet: WALLET, walletScan, charts: mode });
    check(mode + ": tables unchanged and chart wrappers hidden",
      equal(tested.specs, specs) && [div, corr].every((id) => tested.fallbacks.has(id) &&
        tested.els[id].parentElement.style.display === "none"));
  }
  const demo = await run({ charts: "drawn" });
  check("signed-out chart summaries say sample, and not a fabricated observation date",
    [div, corr].every((id) => /Sample data, not your wallet/.test(demo.specs[id].summary) && demo.specs[id].asOf == null));
  const zero = await run({ wallet: WALLET, walletAssets: [{ symbol: "ZERO", issuer: "Circle", value: 0 }], charts: "drawn" });
  check("zero priced total: zero value, unavailable share; no empty doughnut",
    zero.specs[div].rows[0].value === 0 && zero.specs[div].rows[0].share === null && zero.fallbacks.has(div));
  const unknown = await run({ wallet: WALLET, walletAssets: [{ symbol: "UNKNOWN", issuer: "Unknown Issuer" }], charts: "drawn" });
  check("no priced or assigned holdings: explanatory empty alternatives, not zeroes",
    [div, corr].every((id) => unknown.specs[id].rows.length === 0 && unknown.specs[id].empty && unknown.fallbacks.has(id)));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
