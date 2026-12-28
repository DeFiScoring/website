// #122 — portfolio RWA exposure: no invented holding values, no default score.
//
// Before: a connected wallet with zero RWA holdings was shown the five-row
// sample at 850 / A+ ($346k); a detected token with no value was given
// $100,000 from a position ladder and scored (487 D unknown issuer, 762 A
// known issuer) under a "Live wallet" chip; an unknown issuer got a fallback
// profile (540, BTC corr 0.45); an empty list would have scored 650 / B.
// Each fixture runs the real module under node:vm with a DOM shim.
//
// The issuer profiles have no review date or source yet, so a wallet gets no
// score from them. The scoring rules are checked with the same profiles dated
// by a fixture (`dated: true`); the checks without it read the shipped table.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHARTS = fs.readFileSync(new URL("../assets/js/charts.js", import.meta.url), "utf8");
const SRC = fs.readFileSync(path.join(root, "assets/js/portfolio-rwa-exposure.js"), "utf8");
const LIB = fs.readFileSync(path.join(root, "assets/js/rwa-report-snapshot.js"), "utf8");
const GRADES = fs.readFileSync(path.join(root, "assets/js/rwa-grade-bands.js"), "utf8");   // #523: shared grade/tier table
const SCORES = fs.readFileSync(path.join(root, "assets/js/rwa-asset-score.js"), "utf8");   // reads the wallet, and has the words for what it found
const STATES = fs.readFileSync(path.join(root, "assets/js/state.js"), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const WALLET = "0x0000000000000000000000000000000000000001";
const OTHER = "0x" + "2".repeat(40);
/**
 * page: a DefiWallet.pageWallet() answer, for the states a bare address does not
 * have. Change it with the returned `go(page, scan)`.
 */
async function run({ wallet, walletAssets, walletScan, charts, dated, page }) {
  const els = {};
  const el = (id) => (els[id] ||= { id, innerHTML: "", addEventListener() {}, style: {} });
  const document = { readyState: "complete", getElementById: (id) => {
    if (id === "rwa-score-container") return null;   // the score module only lends its functions here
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
  let now = page, follow = () => {};
  if (page) window.DefiWallet = { pageWallet: () => now, onPageWallet(cb) { follow = cb; cb(now); } };
  const banner = {};
  window.DefiRwaProvenance = { setUsableRecords: (key, count) => { banner[key] = count; } };
  for (const src of [GRADES, STATES, LIB, CHARTS, SCORES]) vm.runInNewContext(src, window);
  if (walletAssets !== undefined || walletScan !== undefined) window.DefiRWAScore = { walletAssets, walletScan };
  vm.runInNewContext(SRC, window);
  if (dated) for (const p of Object.values(window.DefiPortfolioRWA.profiles)) Object.assign(p, { as_of: "2026-01-15", source: "Fixture dossier" });
  await window.DefiPortfolioRWA.refresh();
  const see = () => ({ r: window.DefiPortfolioRWA.result(), html: el("portfolio-rwa-exposure-container").innerHTML,
    snap: window.DefiRwaReport.snapshot({ wallet: (now ? now.wallet : wallet) || null, generated_at: "2026-12-09T00:00:00Z" }) });
  const go = (next, scan) => { now = next; window.DefiRWAScore = { walletScan: scan || null }; follow(now); return see(); };
  return { ...see(), specs, plotted, fallbacks, els, window, banner, go };
}
const at = (status, wallet) => ({ status, wallet: wallet || null, signedIn: status !== "signed-out" });
const noScore = (html) => !/data-portfolio-score>/.test(html) && !/\b(A\+|A-|B-|C-)\b/.test(html.replace(/defi-chip[^>]*>[^<]*/g, ""));

// A: connected wallet, zero scanned assets
{
  const { r, html, snap } = await run({ wallet: WALLET, walletAssets: [] });
  check("A: empty scan → observed_zero, no score, no sample rows (was 850 A+, $346k)",
    r.status === "observed_zero" && r.score === null && !/BUIDL|346k|Sample data/.test(html) &&
    /data-state="no-holdings"/.test(html) && /None of the tracked RWA tokens is in this wallet/.test(html), { r, html });
  check("A: published as observed_zero with no value", snap.modules.portfolioAggregate.status === "observed_zero" &&
    snap.modules.portfolioAggregate.value === null, snap.modules.portfolioAggregate);
}
// The registry and the issuer table speak of the same issuers and classes.
{
  const { window } = await run({ wallet: WALLET, walletAssets: [] });
  const tokens = Object.values(window.DefiRWAScoreLib.RWA_TOKENS), profiles = window.DefiPortfolioRWA.profiles;
  const without = [...new Set(tokens.filter((t) => !profiles[t.issuer]).map((t) => t.issuer))].sort();
  check("every issuer in the token registry has a profile, except the two known ones without", without.join() === "Angle Labs,STASIS", without);
  const differ = tokens.filter((t) => profiles[t.issuer] && profiles[t.issuer].assetClass !== t.category).map((t) => [t.symbol, t.category, profiles[t.issuer].assetClass]);
  check("a token's class is the class of its issuer's profile", differ.length === 0, differ);
}
// B: one holding, no value, unknown issuer
{
  const { r, html } = await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "TKN", issuer: "Fixture Unknown Fund" }] });
  check("B: unpriced, not $100k; total 0; unpriced count 1", r.holdings[0].value === null && r.totalValue === 0 &&
    r.unpricedCount === 1 && /unpriced: 1/.test(html) && !/\$100k/.test(html), { r, html: html.slice(0, 400) });
  check("B: a sum over no priced token is not printed as $0", /data-portfolio-total>Not available</.test(html) && !/\$0\b/.test(html), html.slice(0, 900));
  check("B: unknown issuer unassigned, not rated (no 540 fallback)", r.holdings[0].profile === null &&
    /Unassigned \(Fixture Unknown Fund\)/.test(html) && /not scored/.test(html) && !/\b540\b|0\.45/.test(html));
  check("B: score withheld (was 487 D)", r.score === null && r.status === "insufficient" && /Score withheld/.test(html) && noScore(html), r);
}
// C: one holding, known issuer, no value
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize" }] });
  check("C: known issuer but unpriced → withheld (was 762 A on an invented $100k)",
    r.score === null && r.reason === "all_holdings_unpriced" && !/\$100k/.test(html), r);
  check("C: wallet chip, not a live-value claim", /Your wallet · 0x0000…0001/.test(html) && !/Live wallet/.test(html));
}
// one priced holding of three
{
  const { r, html } = await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 3000 }, { symbol: "USDC", issuer: "Circle" }, { symbol: "OUSG", issuer: "Ondo Finance" }] });
  check("spread over issuers: withheld when fewer than half of the holdings are priced", r.hhi === null && /Withheld/.test(html), { hhi: r.hhi });
}
// mixed priced and unpriced
{
  const { r, html, snap } = await run({ dated: true, wallet: WALLET, walletAssets: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 3000 },
    { symbol: "USDC", issuer: "Circle", value: 1000 },
    { symbol: "OUSG", issuer: "Ondo Finance" }] });
  check("mixed: total and weights from priced only; unpriced counted", r.totalValue === 4000 && r.unpricedCount === 1 &&
    r.basisCount === 2 && r.coverage_by_count === 0.6667, r);
  check("mixed: partial score with basis stated", r.status === "partial" && typeof r.score === "number" &&
    /Computed on 2 of 3 holdings/.test(html), r);
  check("mixed: HHI computed on priced basis only (75/25 → 6250)", r.hhi === 6250, r.hhi);
  check("mixed: the concentration says that it is of the priced tokens only", />Concentration by issuer \(HHI\), priced tokens only</.test(html), html.slice(0, 200));
  const undated = await run({ wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 3000 }, { symbol: "USDC", issuer: "Circle", value: 1000 }, { symbol: "OUSG", issuer: "Ondo Finance" }] });
  check("mixed, no score: the note leaves unpriced tokens out of the concentration too, and so does its name", />Concentration by issuer \(HHI\), priced tokens only</.test(undated.html) &&
    /left out of totals, shares and concentration\./.test(undated.html), undated.html.slice(-900));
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
  const canon = (await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 }] })).r;
  const lower = (await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: " buidl ", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "usdc", issuer: "Circle", value: 1000 }] })).r;
  check("ticker case/space variants score the same as canonical (S02-43)", typeof canon.score === "number" && lower.score === canon.score && lower.status === canon.status &&
    lower.basisCount === 2, { canon, lower });
  const bare = (await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "BUIDL", value: 1000 }, { symbol: "USDC", value: 1000 }] })).r;
  check("a canonical ticker with no issuer assigns none: insufficient, no score", bare.score === null && bare.status === "insufficient" &&
    bare.reason === "no_assigned_issuer" && bare.unassignedCount === 2, bare);
  const look = (await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "BUIDL", issuer: "Fixture Lookalike", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 }] })).r;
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
  const { r, html } = await run({ dated: true, wallet: WALLET, walletAssets: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", value: 1000 }, { symbol: "USDC", issuer: "Circle", value: 1000 },
    { symbol: "XYZ", issuer: "Fixture Big Credit", value: 1000 }] });
  check("unknown among known: excluded from the average, count shown, partial", r.unassignedCount === 1 &&
    r.basisCount === 2 && r.status === "partial" && r.reason === "unassigned_issuers_excluded" && /Unassigned issuers/.test(html), r);
  check("unknown among known: priced unknown still counted in the total", r.totalValue === 3000, r.totalValue);
}
// scan error (#121 walletScan) and scan not yet run
{
  const { r, html, snap } = await run({ wallet: WALLET, walletScan: { status: "unavailable", reason: "provider_rejected", rows: [] } });
  check("scan unavailable: distinct from empty, no score, no raw reason", r.status === "unavailable" && /data-state="unavailable"/.test(html) &&
    /The wallet scan did not answer\. That does not mean the wallet is empty\./.test(html) && /data-rwa-refresh>Try again</.test(html) &&
    !/None of the tracked|provider_rejected/.test(html), { r, html });
  check("scan unavailable: published unavailable", snap.modules.portfolioAggregate.status === "unavailable");
  const p = await run({ wallet: WALLET });
  check("scan not run yet: pending, no score", p.r.status === "pending" && /data-state="loading"/.test(p.html) && /Waiting for the wallet scan/.test(p.html));
  const early = await run({ wallet: WALLET, walletScan: null, walletAssets: [] });
  check("the score module starts with an empty list: that is not an answer yet", early.r.status === "pending" && !/None of the tracked/.test(early.html), early.r);
  const other = await run({ wallet: WALLET, walletScan: { status: "observed", wallet: OTHER, rows: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value_usd: 900 }] } });
  check("the scan of another wallet is not shown as this one's", other.r.status === "pending" && !/BUIDL|\$900/.test(other.html), other.r);
}
// A scan that could not read everything
{
  const rows = [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", category: "Tokenized Treasury", amount: 3000, value_usd: 3000 }];
  const scan = { status: "partial", reason: "some_chains_unread", unread_chains: ["Ethereum"], wallet: WALLET, rows };
  const part = await run({ dated: true, wallet: WALLET, walletScan: scan });
  check("partial scan: the holdings read so far, a block that names the chain, never \"observed\"", part.r.status === "partial" &&
    part.r.reason === "scan_incomplete" && part.r.totalValue === 3000 && /data-state="partial"/.test(part.html) &&
    /Some token balances on Ethereum/.test(part.html) && part.snap.modules.portfolioAggregate.status === "partial", { r: part.r, html: part.html.slice(0, 600) });
  const none = await run({ wallet: WALLET, walletScan: { ...scan, rows: [] } });
  check("partial scan without a tracked token: incomplete, not \"none in this wallet\"", none.r.status === "insufficient" && none.r.totalValue === null &&
    /data-state="partial"/.test(none.html) && /There may be some in the rest/.test(none.html) && !/None of the tracked|\$0/.test(none.html) &&
    none.snap.modules.portfolioAggregate.status === "insufficient", { r: none.r, html: none.html });
}
// The shipped profiles: no date, no source, so no rating for a wallet
{
  const walletScan = { status: "observed", wallet: WALLET, as_of: "2026-12-17T12:00:00Z", rows: [
    { symbol: "BUIDL", issuer: "BlackRock / Securitize", category: "Tokenized Treasury", amount: 25000, value_usd: 25000 },
    { symbol: "EURC", issuer: "Circle", category: "Stablecoin", amount: 5000.5, value_usd: 5000 },
    { symbol: "EURS", issuer: "STASIS", category: "Stablecoin", amount: 12, value_usd: null },
  ] };
  const { r, html, snap, specs, banner, window } = await run({ wallet: WALLET, walletScan, charts: "drawn" });
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  check("shipped profiles carry no review date and no source; the banner is told that none is published",
    Object.values(window.DefiPortfolioRWA.profiles).every((p) => !p.as_of && !p.source) && banner["portfolio-rwa-exposure"] === 0, banner);
  const page = fs.readFileSync(new URL("../dashboard/portfolio-rwa-exposure.html", import.meta.url), "utf8");
  const subtitle = (page.match(/^dashboard_subtitle:\s*(.*)$/m) || [])[1] || "";
  const texts = JSON.parse(fs.readFileSync(new URL("../assets/data/rwa-provenance.json", import.meta.url), "utf8")).modules["portfolio-rwa-exposure"];
  check("the subtitle and the banner say the score is withheld exactly while no profile is dated", banner["portfolio-rwa-exposure"] === 0 &&
    /The portfolio risk score is withheld while the issuer profiles behind it are under review\./.test(subtitle) &&
    /None has a review date and a source yet, so no wallet gets a score from them\./.test(texts.detail_without_records) && !/None has a review date/.test(texts.detail) &&
    /The issuer figures behind the sample portfolio are sample figures, not reviewed research\./.test(texts.summary_without_records) && /curated research/.test(texts.summary) &&
    page.includes('data-usable-records=""'), { subtitle, texts });
  check("undated profiles: score withheld and said why, not taken from the undated number", r.status === "insufficient" && r.score === null &&
    r.reason === "issuer_profiles_undated" && noScore(html) && /Score withheld\. The issuer profiles behind this score have no review date or source yet\./.test(text) &&
    snap.modules.portfolioAggregate.status === "insufficient" && snap.modules.portfolioAggregate.value === null, { r, text: text.slice(0, 500) });
  check("undated profiles: none of their numbers reaches the page", r.holdings.every((h) => h.profile === null) &&
    !/Weighted risk score|Diversification bonus|BTC|>Score</.test(html) && !specs["portfolio-correlation-chart"] && !/\b(815|770|800)\b/.test(text), text);
  check("undated profiles: what the wallet itself says still stands (value, class, concentration)", /data-portfolio-total>\$30,000</.test(html) &&
    r.unpricedCount === 1 && r.hhi === 7222 && /Tokenized Treasury \$25,000 · 83\.3%/.test(text) && /Stablecoin \$5,000 · 16\.7%/.test(text), { hhi: r.hhi, text });
  check("undated profiles: a row has amount and value, an unpriced one no figure", /BUIDL 25,000 \$25,000 BlackRock \/ Securitize/.test(text) &&
    /EURC 5,000\.5 \$5,000 Circle/.test(text) && /EURS 12 Unpriced STASIS/.test(text), text.slice(-700));
  const future = await run({ wallet: WALLET, walletScan });
  Object.assign(future.window.DefiPortfolioRWA.profiles["BlackRock / Securitize"], { as_of: "2999-01-01", source: "Fixture dossier" });
  Object.assign(future.window.DefiPortfolioRWA.profiles.Circle, { as_of: "2026-01-15", source: " " });
  const again = future.window.DefiPortfolioRWA.compute({ wallet: WALLET, scan: walletScan });
  check("a profile dated in the future, or without a source, rates nothing", again.score === null && again.holdings.every((h) => h.profile === null), again.reason);
  const bare = await run({ wallet: WALLET, walletScan: { ...walletScan, rows: [walletScan.rows[2]] }, charts: "drawn" });
  check("nothing priced: no total, no empty chart", /data-portfolio-total>Not available</.test(bare.html) && !/<canvas/.test(bare.html) && !/\$0/.test(bare.html), bare.html.slice(0, 700));
}
// Which wallet, and what the page says without one
{
  const scan = { status: "observed", wallet: WALLET, rows: [{ symbol: "BUIDL", issuer: "BlackRock / Securitize", value_usd: 900 }] };
  const p = await run({ page: at("checking") });
  check("session being checked: loading, neither sample nor wallet, nothing reported", /data-state="loading"/.test(p.html) &&
    /Checking whether you are signed in/.test(p.html) && !/Sample data|data-demo-mark/.test(p.html) &&
    p.snap.modules.portfolioAggregate.reason === "module_not_reported", { html: p.html, m: p.snap.modules.portfolioAggregate });
  const seen = p.go(at("wallet", WALLET), scan);
  check("then the wallet's holdings", seen.r.source === "wallet" && seen.r.totalValue === 900, seen.r);
  const left = p.go(at("signed-out"));
  check("signed out after a wallet was shown: the way back in, not the sample", !/data-demo-mark/.test(left.html) && /data-state="signed-out"/.test(left.html) &&
    /href="\/account\/[^"]*" class="defi-btn defi-btn--primary">Sign in</.test(left.html) && left.snap.modules.portfolioAggregate.status === "unavailable", left.html);
  const link = await run({ page: at("none-linked") });
  check("no linked wallet: a button to link one, not the sample", /data-state="empty"/.test(link.html) && /data-link-wallet>Link a wallet</.test(link.html) &&
    !/data-demo-mark/.test(link.html) && link.r.reason === "no_linked_wallet", link.html);
  const lost = await run({ page: at("unreadable") });
  check("account not readable: said so, not \"signed out\" and not empty", /data-state="unavailable"/.test(lost.html) &&
    /We could not check your account/.test(lost.html) && /data-rwa-refresh>Try again</.test(lost.html) && !/data-demo-mark|Sign in|None of the tracked/.test(lost.html), lost.html);
  const out = await run({ page: at("signed-out") });
  check("signed out from the start: the sample, marked as invented, with the way in", out.r.source === "demo" && /data-state="demo"/.test(out.html) &&
    /are invented/.test(out.html) && />Sign in</.test(out.html), out.html.slice(0, 600));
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
  const { specs, plotted, fallbacks } = await run({ dated: true, wallet: WALLET, walletScan, charts: "drawn" });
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
  check("correlation: a wallet's dated profiles are named as such", specs[corr].source === "curated issuer profiles" && specs[corr].period === "90-day estimates", specs[corr]);
  {
    const sample = await run({ charts: "drawn" }), c = sample.specs[corr];
    const said = [c.source, c.period, c.summary, c.universe, c.empty, sample.html.replace(/<[^>]+>/g, " ")].join(" | ");
    check("sample: its issuer numbers are called sample figures, not research or a measurement over 90 days", c.source === "sample figures" && /sample figures, not measurements/.test(c.summary) &&
      /average of sample issuer scores/.test(said) && !/curated|90-day/i.test(said), said);
    check("a wallet with every token priced: the concentration needs no restriction", !/priced tokens only/.test(sample.html));
  }
  check("valid charts need no fallback", fallbacks.size === 0);
  for (const mode of ["blocked", "throw"]) {
    const tested = await run({ dated: true, wallet: WALLET, walletScan, charts: mode });
    check(mode + ": tables unchanged and chart wrappers hidden",
      equal(tested.specs, specs) && [div, corr].every((id) => tested.fallbacks.has(id) &&
        tested.els[id].parentElement.style.display === "none"));
  }
  const demo = await run({ charts: "drawn" });
  check("the sample's diversification chart does not say that a wallet was scanned; a wallet's does",
    demo.specs[div].period === "none, no wallet was scanned" && demo.specs[div].source === "sample data" && specs[div].period === "one wallet scan", [demo.specs[div].period, specs[div].period]);
  check("signed-out chart summaries say sample, and not a fabricated observation date",
    [div, corr].every((id) => /Sample data, not your wallet/.test(demo.specs[id].summary) && demo.specs[id].asOf == null));
  const zero = await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "ZERO", issuer: "Circle", value: 0 }], charts: "drawn" });
  check("zero priced total: zero value, unavailable share; no empty doughnut",
    zero.specs[div].rows[0].value === 0 && zero.specs[div].rows[0].share === null && zero.fallbacks.has(div));
  const unknown = await run({ dated: true, wallet: WALLET, walletAssets: [{ symbol: "UNKNOWN", issuer: "Unknown Issuer" }], charts: "drawn" });
  check("no priced or assigned holdings: explanatory empty alternatives, not zeroes",
    [div, corr].every((id) => unknown.specs[id].rows.length === 0 && unknown.specs[id].empty && unknown.fallbacks.has(id)));
}

// The result says which wallet it is about, so a report about another one does not take it.
{
  const { window } = await run({ page: at("wallet", WALLET), walletScan: { status: "observed_zero", wallet: WALLET, rows: [], as_of: "2026-12-09T00:00:00Z" } });
  const [mine, other] = [WALLET, OTHER].map((wallet) => window.DefiRwaReport.snapshot({ wallet }).modules.portfolioAggregate.reason);
  check("published for the wallet that was read, and for no other", mine === "no_rwa_holdings" && other === "module_not_reported", [mine, other]);
}
// Without the script that reads the wallet there is nothing to add up.
{
  const box = { innerHTML: "" };
  const window = { console, document: { readyState: "complete", getElementById: () => box, addEventListener() {} } };
  window.window = window;
  for (const src of [GRADES, STATES, SRC]) vm.runInNewContext(src, window);
  check("rwa-asset-score.js did not load: the page says that the wallet was not read, and is not left empty",
    /data-state="error"/.test(box.innerHTML) && /Part of this page did not load, so your wallet was not read\. Reload the page to try again\./.test(box.innerHTML), box.innerHTML);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
