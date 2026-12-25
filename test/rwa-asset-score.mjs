// #121 — the RWA Asset Risk Score assigns no issuer and publishes no score
// without dated evidence.
//
// Fixtures A–C reproduce the issue: an empty feed rendered "720 A-" for a
// hard-coded leader; unknown issuers in an unknown category were scored as a
// tokenized treasury; a wallet whose every read failed showed "Wallet scanned,
// no RWA tokens". Fixture A must fail on the code before the fix.
// All names and values are synthetic and describe no real issuer.
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(new URL("../assets/js/rwa-asset-score.js", import.meta.url), "utf8");
const GRADES_SRC = fs.readFileSync(new URL("../assets/js/rwa-grade-bands.js", import.meta.url), "utf8");
const EVIDENCE_FILE = JSON.parse(fs.readFileSync(new URL("../assets/data/rwa-evidence.json", import.meta.url), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

const NOW = Date.parse("2026-12-01T00:00:00Z");
const BUIDL = "0x7712c34205737192402172409a8f7ccef8aa2aec";
const fac = (rating, as_of = "2026-10-01", review_by = "2027-06-01") => ({ rating, as_of, review_by, source: "fixture://doc/" + rating });
const FULL = { id: "ast_fixture_full", name: "Fixture Full Fund", issuer: "Fixture Issuer One",
  match: { tokens: [BUIDL], llama_slugs: ["fixture-full"] },
  factors: { issuer: fac("strong"), nav: fac("adequate"), redemption: fac("strong"), custody: fac("adequate"), oracle: fac("weak") } };
const NO_ORACLE = { id: "ast_fixture_no_oracle", name: "Fixture Partial Fund", issuer: "Fixture Issuer Two",
  match: { llama_slugs: ["fixture-partial"] },
  factors: { issuer: fac("strong"), nav: fac("strong"), redemption: fac("strong"), custody: fac("strong") } };
const EXPIRED = { id: "ast_fixture_expired", name: "Fixture Expired Fund", issuer: "Fixture Issuer Three",
  match: { llama_slugs: ["fixture-expired"] },
  factors: { issuer: fac("strong"), nav: fac("strong"), redemption: fac("strong"), custody: fac("strong"),
    oracle: fac("strong", "2025-01-01", "2026-01-01") } };
const EVIDENCE = { schema: "rwa-evidence/1", dataset_version: "fixture", max_age_days: 365, assets: [FULL, NO_ORACLE, EXPIRED] };

function makeEl() { return { innerHTML: "", addEventListener() {} }; }
async function load({ feed, feedStatus = 200, wallet = null, provider = null, evidence = EVIDENCE_FILE, report = false }) {
  const els = { "rwa-score-container": makeEl(), "rwa-protocols-list": makeEl(), "rwa-refresh-btn": makeEl() };
  const events = [];
  const published = { modules: {}, holdings: null };
  const window = {
    console: { warn() {}, log() {} },
    fetch: async (u) => {
      const url = String(u);
      if (url.includes("rwa-evidence.json")) return new Response(JSON.stringify(evidence), { status: 200 });
      if (url.includes("llama.fi")) return new Response(JSON.stringify(feed), { status: feedStatus });
      throw new Error("unexpected fetch " + url);
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    dispatchEvent(e) { events.push(e); return true; },
    document: { readyState: "complete", getElementById: (id) => els[id] || null, addEventListener() {} },
    DefiWallet: wallet ? { address: wallet, provider, on() {} } : undefined,
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, Response, isNaN, isFinite, parseInt,
  };
  if (report) window.DefiRwaReport = {
    publishModule(k, r) { published.modules[k] = r; },
    publishHoldings(h) { published.holdings = h; },
  };
  window.window = window;
  vm.runInNewContext(GRADES_SRC, window);   // #523: the shared grade/tier table loads first, as on the page
  vm.runInNewContext(SRC, window);
  await window.DefiRWAScore.render();
  const html = els["rwa-score-container"].innerHTML + els["rwa-protocols-list"].innerHTML;
  return { window, html, events, published, api: window.DefiRWAScore, lib: window.DefiRWAScoreLib };
}
const rejecting = { request: async () => { throw new Error("rpc rejected"); } };
const zeros = { request: async () => "0x" + "0".repeat(64) };
const holdsBuidl = { request: async ({ params }) => params[0].to === BUIDL ? "0x" + (10n ** 18n).toString(16).padStart(64, "0") : "0x" + "0".repeat(64) };
const GRADE_RE = />\s*(A\+|A-|A|B-|B|C-|C|D)\s*</;

// ---- A: empty successful feed, no wallet -------------------------------------
{
  const A = await load({ feed: [] });
  check("A: no issuer is assigned (activeIssuer null)", A.api.activeIssuer === null, A.api.activeIssuer);
  check("A: no score, grade or tier rendered", !/\b720\b/.test(A.html) && !GRADE_RE.test(A.html) && !/Low Risk|Moderate Risk|Elevated Risk|High Risk/.test(A.html),
    A.html.slice(0, 300));
  check("A: no hard-coded issuer name appears", !/BlackRock|Securitize/.test(A.html.replace(/data-[a-z-]+="[^"]*"/g, "")));
  check("A: renders 'Not scored' and 'No RWA protocols returned'", /Not scored/.test(A.html) && /No RWA protocols returned/.test(A.html));
  const ev = A.events.find((e) => e.type === "defi:rwa:issuer");
  check("A: downstream event carries issuer null", ev && ev.detail.issuer === null, ev && ev.detail);
}

// ---- B: rows with unknown issuers, category "RWA"; one without TVL; one accidental substring ----
{
  const feed = [
    { name: "Fixture Big Credit", slug: "fixture-big", category: "RWA", tvl: 6e9 },
    { name: "Fixture No TVL Fund", slug: "fixture-notvl", category: "RWA" },
    { name: "Fixture Small Credit", slug: "fixture-small", category: "RWA", tvl: 2e7 },
    { name: "Blondo Fixture Pool", slug: "fixture-blondo", category: "RWA", tvl: 4e9 },   // contains "ondo"
  ];
  const B = await load({ feed });
  check("B: no issuer assigned from unknown rows", B.api.activeIssuer === null, B.api.activeIssuer);
  check("B: no issuer produced by substring inference ('ondo' in a protocol name)", !/Ondo Finance/.test(B.html), B.html.match(/Ondo[^<]*/));
  check("B: every table row is 'not scored'", (B.html.match(/>not scored</g) || []).length === 4 && !/\b\d{3} · (A|B|C|D)/.test(B.html), B.html.match(/not scored/gi));
  check("B: missing TVL displays as unavailable, not $0.00", !/\$0\.00/.test(B.html) && /data-status="unavailable">unavailable/.test(B.html));
  const order = B.api.protocols.map((p) => p.slug);
  check("B: ordered by reported TVL, unknown TVL last", order.join(",") === "fixture-big,fixture-blondo,fixture-small,fixture-notvl", order);
  check("B: the ordering basis is stated", /ordered by reported TVL, unknown TVL last/.test(B.html));
  check("B: total TVL excludes and counts the row without TVL", /1 without reported TVL/.test(B.html));
}

// ---- C: empty feed, wallet whose provider rejects every call -----------------
{
  const C = await load({ feed: [], wallet: "0x" + "c".repeat(40), provider: rejecting });
  check("C: wallet scan is unavailable, not 'scanned, nothing found'", C.api.walletScan.status === "unavailable" &&
    C.api.walletScan.reason === "all_calls_failed", C.api.walletScan);
  check("C: page says the scan is unavailable", /Wallet scan unavailable/.test(C.html) && !/No tracked RWA tokens detected/.test(C.html) &&
    !/Wallet scanned</.test(C.html));
  check("C: no score", !GRADE_RE.test(C.html) && C.api.activeIssuer === null);
}
{
  const D = await load({ feed: [], wallet: "0x" + "d".repeat(40), provider: zeros });
  check("wallet scanned with every read answered and no balance is observed_zero", D.api.walletScan.status === "observed_zero" &&
    /No tracked RWA tokens detected/.test(D.html), D.api.walletScan);
}
{
  let n = 0;
  const flaky = { request: async () => { if (n++ % 2) throw new Error("x"); return "0x" + "0".repeat(64); } };
  const P = await load({ feed: [], wallet: "0x" + "e".repeat(40), provider: flaky });
  check("some reads failing is partial, with the failure count shown", P.api.walletScan.status === "partial" &&
    /Wallet partly scanned/.test(P.html) && /4 of 8 token reads failed/.test(P.html), P.api.walletScan);
}

// ---- Feed error keeps its error card -----------------------------------------
{
  const E = await load({ feed: { error: "x" }, feedStatus: 500 });
  check("feed HTTP error: error card, no issuer", /Could not load RWA data/.test(E.html) && E.api.activeIssuer === null);
  const M = await load({ feed: { not: "an array" } });
  check("feed malformed body: error card, not an empty market", /Could not load RWA data/.test(M.html) && !/No RWA protocols returned/.test(M.html));
}

// ---- Evidence rule (pure) ------------------------------------------------------
const { lib } = await load({ feed: [] });
{
  const s = lib.scoreAsset({ record: FULL, tvl: 3e9, tvl_as_of: "2026-11-30T00:00:00Z", now: NOW, max_age_days: 365 });
  // 300 + tvl 115 + issuer 90 + nav 48 + redemption 90 + custody 48 + oracle 20
  check("all five dated factors + TVL: score published", s.status === "observed" && s.score === 711 && s.grade === "A-" &&
    s.coverage === 1, { status: s.status, score: s.score, grade: s.grade });
  check("each factor carries its date and source", s.factors.every((f) => f.as_of && f.source), s.factors);
}
{
  const s = lib.scoreAsset({ record: NO_ORACLE, tvl: 3e9, now: NOW });
  const o = s.factors.find((f) => f.key === "oracle");
  check("missing oracle evidence: oracle insufficient, no points, despite a strong issuer", o.status === "insufficient" && o.points === null, o);
  check("missing oracle evidence: score, grade and tier withheld, missing listed", s.status === "partial" && s.score === null &&
    s.grade === null && s.tier === null && s.missing.map((m) => m.key).join() === "oracle", s);
}
{
  const s = lib.scoreAsset({ record: EXPIRED, tvl: 3e9, now: NOW });
  const o = s.factors.find((f) => f.key === "oracle");
  check("expired review date: factor stale, flagged, not counted", o.status === "stale" && o.reason === "review_expired" && o.points != null, o);
  check("expired review date: overall withheld with reason evidence_stale", s.score === null && s.reason === "evidence_stale", s);
}
{
  const s = lib.scoreAsset({ record: null, tvl: 6e9, now: NOW });
  check("no record: insufficient beyond TVL; category earns no redemption points", s.status === "partial" &&
    s.factors.find((f) => f.key === "redemption").points === null && s.reason === "no_evidence_record", s.status);
  const t = lib.scoreAsset({ record: FULL, tvl: null, now: NOW });
  check("missing TVL: tvl factor unavailable, score withheld", t.factors[0].status === "unavailable" && t.score === null, t.factors[0]);
  const bad = lib.scoreAsset({ record: { factors: { issuer: { rating: "strong", source: "x" } } }, tvl: 1e9, now: NOW });
  check("a record without a date earns nothing", bad.factors.find((f) => f.key === "issuer").reason === "evidence_incomplete");
  const fut = lib.scoreAsset({ record: { factors: { issuer: fac("strong", "2027-12-01") } }, tvl: 1e9, now: NOW });
  check("a future-dated record earns nothing", fut.factors.find((f) => f.key === "issuer").reason === "evidence_future_dated");
}
{
  // S02-35: custody evidence alone never yields oracle diagnostics or points.
  const c = lib.scoreAsset({ record: { issuer: "Fixture Custody Only", factors: { custody: fac("strong") } }, tvl: 3e9, now: NOW });
  const o = c.factors.find((f) => f.key === "oracle"), cu = c.factors.find((f) => f.key === "custody");
  check("custody-only evidence: custody counted, oracle insufficient with no points or rating (S02-35)",
    cu.status === "observed" && cu.points != null && o.status === "insufficient" && o.points === null && !o.rating, { cu, o });
  check("custody-only evidence: score, grade and tier withheld", c.score === null && c.grade === null && c.tier === null, c);
  // S02-36: the redemption factor keeps its own dated citation, not the issuer's.
  const rg = lib.scoreAsset({ record: { issuer: "Fixture Issuer Five", factors: { issuer: fac("strong", "2026-03-01"),
    redemption: { rating: "weak", as_of: "2026-11-15", review_by: "2027-05-15", source: "fixture://doc/redemption-gate-notice" } } },
    tvl: 3e9, now: NOW });
  const rf = rg.factors.find((f) => f.key === "redemption"), isf = rg.factors.find((f) => f.key === "issuer");
  check("redemption restriction keeps its own as_of and source, distinct from the issuer factor (S02-36)",
    rf.source === "fixture://doc/redemption-gate-notice" && String(rf.as_of).startsWith("2026-11-15") &&
    isf.source !== rf.source && !String(isf.as_of).startsWith("2026-11-15"), { rf, isf });
  // S02-N37: an expired redemption review and an active (dated, current) restriction keep separate reasons.
  const base = { issuer: fac("strong"), nav: fac("strong"), custody: fac("strong"), oracle: fac("strong") };
  const exp = lib.scoreAsset({ record: { issuer: "Fixture Issuer Six", factors: { ...base,
    redemption: fac("strong", "2025-01-01", "2026-01-01") } }, tvl: 3e9, now: NOW });
  const act = lib.scoreAsset({ record: { issuer: "Fixture Issuer Six", factors: { ...base,
    redemption: { rating: "weak", as_of: "2026-11-15", review_by: "2027-05-15", source: "fixture://doc/redemption-gate-notice" } } }, tvl: 3e9, now: NOW });
  const er = exp.factors.find((f) => f.key === "redemption"), ar = act.factors.find((f) => f.key === "redemption");
  check("expired redemption review: stale with review_expired, overall withheld as evidence_stale (S02-N37)",
    er.status === "stale" && er.reason === "review_expired" && exp.score === null && exp.reason === "evidence_stale", { er, s: exp.reason });
  check("active redemption restriction: observed and counted at its own rating, not a staleness reason",
    ar.status === "observed" && ar.reason !== "review_expired" && typeof act.score === "number" && ar.points < er.points, { ar, er });
  // S02-N33: a known issuer with no NAV (valuation) evidence withholds the figure.
  const noNav = lib.scoreAsset({ record: { issuer: "Fixture Issuer Seven", factors: { issuer: fac("strong"), redemption: fac("strong"),
    custody: fac("strong"), oracle: fac("strong") } }, tvl: 3e9, now: NOW });
  const nf = noNav.factors.find((f) => f.key === "nav");
  check("known issuer without valuation evidence: NAV insufficient, no points, score/grade/tier withheld (S02-N33)",
    nf.status === "insufficient" && nf.points === null && noNav.score === null && noNav.grade === null && noNav.tier === null &&
    noNav.missing.some((m) => m.key === "nav"), { nf, noNav });
  // S02-37: a known issuer whose observations are all ineligible (expired, future-dated, undated).
  const none = lib.scoreAsset({ record: { issuer: "Fixture Issuer Four", factors: {
    issuer: fac("strong", "2025-01-01", "2026-01-01"), nav: fac("strong", "2027-12-01"),
    redemption: { rating: "strong", source: "fixture://doc/undated" } } }, tvl: 3e9, now: NOW });
  const ev = none.factors.filter((f) => f.from !== "feed" && f.key !== "tvl");
  check("known issuer, no eligible observations: no evidence factor earns points, nothing scored (S02-37)",
    none.score === null && none.grade === null && none.tier === null && none.status !== "observed" &&
    ev.every((f) => f.status !== "observed"), none);
}

// ---- With evidence on file -------------------------------------------------------
{
  const feed = [
    { name: "Fixture Full", slug: "fixture-full", category: "RWA", tvl: 3e9 },
    { name: "Fixture Partial", slug: "fixture-partial", category: "RWA", tvl: 2e9 },
    { name: "Fixture Unknown", slug: "fixture-unknown", category: "RWA", tvl: 9e9 },
  ];
  const R = await load({ feed, evidence: EVIDENCE, report: true });
  check("market view picks the first row with an evidence record, issuer from the record", R.api.activeIssuer === "Fixture Issuer One" &&
    R.api.result.status === "observed", { issuer: R.api.activeIssuer, status: R.api.result && R.api.result.status });
  check("table: evidenced row scored, partial row 'partial evidence', unknown row 'not scored'",
    /711 · A-/.test(R.html) && /partial evidence/.test(R.html) && />not scored</.test(R.html));
  check("assetRisk published to the report as observed with its value", R.published.modules.assetRisk &&
    R.published.modules.assetRisk.status === "observed" && R.published.modules.assetRisk.value === 711, R.published.modules.assetRisk);
  check("no holdings published without a wallet", R.published.holdings === null);

  const H = await load({ feed, evidence: EVIDENCE, report: true, wallet: "0x" + "f".repeat(40), provider: holdsBuidl });
  check("held token: issuer from the token registry, evidence by token address", H.api.activeIssuer === "BlackRock / Securitize" &&
    H.api.result.status === "observed" && H.api.walletScan.status === "observed", { i: H.api.activeIssuer, s: H.api.walletScan.status });
  check("holdings published as unpriced rows (raw balance is not a dollar value)", H.published.holdings &&
    H.published.holdings.status === "observed" && H.published.holdings.rows.length === 1 &&
    H.published.holdings.rows[0].status === "unpriced" && H.published.holdings.rows[0].value_usd === null, H.published.holdings);
  check("walletScan rows feed #122 unchanged (symbol, issuer, no value)", H.api.walletAssets[0].symbol === "BUIDL" && H.api.walletAssets[0].value_usd === null);

  const W = await load({ feed: [], evidence: EVIDENCE, report: true });
  check("withheld score is published as insufficient with value null", W.published.modules.assetRisk.status === "insufficient" &&
    W.published.modules.assetRisk.value === null && W.published.modules.assetRisk.reason === "no_asset_selected", W.published.modules.assetRisk);
  const U = await load({ feed, evidence: { nope: true }, report: true });
  check("malformed evidence file: nothing rated, no issuer", U.api.activeIssuer === null && !/\d{3} · A/.test(U.html));
}

// ---- Shipped dataset and wording ---------------------------------------------------
{
  const e = lib.normEvidence(EVIDENCE_FILE);
  check("shipped rwa-evidence.json is valid and has no unreviewed records (interim: all not rated)",
    EVIDENCE_FILE.schema === "rwa-evidence/1" && e.status === "observed_zero", e);
  check("no source line awards points by issuer name or category", !/CATEGORY_BOOST|TRUSTED_ISSUERS|issuerPts >= 90/.test(SRC));
  check("no default issuer fallback in the source", !/name:\s*"BlackRock BUIDL"|\|\|\s*\{\s*name:\s*"BlackRock/.test(SRC));
  check("no wording implies a guarantee", !/guarantee[sd]? (of )?accura|guaranteed/i.test(SRC));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
