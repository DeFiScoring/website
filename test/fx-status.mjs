// #73 — a missing FX rate never relabels USD as the requested currency.
//
// Before: usdToFiatRate() returned 1 on every failure, so with the USD→JPY
// rate unavailable the DefiLlama tier priced $500 of ETH at "500" and
// /api/portfolio labelled it JPY — about 150× too low, with no flag.
// Now the portfolio is priced in USD and says so (fiat, requested_fiat,
// fx.status), and the dashboards format in the response's currency.
import fs from "node:fs";
import vm from "node:vm";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { getUsdFxRate } from "../worker/lib/fx.js";
import { findVocabularyViolations } from "../worker/lib/data-status.js";

const ORIGIN = "https://defiscoring.com";
const ETH_USD = 2500;
const FX = { usd: 1, jpy: 150, eur: 0.92 };
const WEI_PER_USD = 400000000000000n; // 1e18 / 2500
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// fx: "up" | "down" (non-USD CoinGecko quotes 429) | "rate-only-down" (usd-coin fails,
// ethereum quoted) | "natives-down" (ethereum fails in fiat, usd-coin ok) |
// "prices-down" (every price feed fails, in any currency; the rate still answers)
let mode = "up";
let nextAddr = 1;
const holdings = new Map();
const wallet = (usd) => { const a = "0x" + (0xf0000 + nextAddr++).toString(16).padStart(40, "0"); holdings.set(a, usd); return a; };

globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    if (action === "balance") {
      const usd = q.get("chainid") === "1" ? (holdings.get((q.get("address") || "").toLowerCase()) || 0) : 0;
      return J({ status: "1", message: "OK", result: String(BigInt(Math.round(usd)) * WEI_PER_USD) });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (host === "api.coingecko.com" || host === "pro-api.coingecko.com") {
    const q = new URL(u).searchParams;
    const vs = (q.get("vs_currencies") || "").toLowerCase();
    const ids = (q.get("ids") || "").split(",");
    if (mode === "prices-down" && !ids.includes("usd-coin")) return new Response("down", { status: 503 });
    if (vs !== "usd" && mode === "down") return new Response("rate limited", { status: 429 });
    if (vs !== "usd" && mode === "rate-only-down" && ids.includes("usd-coin")) return new Response("oops", { status: 503 });
    if (vs !== "usd" && mode === "natives-down" && ids.includes("ethereum")) return J({});
    const rate = FX[vs];
    if (!rate) return J({});
    const out = {};
    if (ids.includes("ethereum")) out.ethereum = { [vs]: ETH_USD * rate };
    if (ids.includes("usd-coin")) out["usd-coin"] = { [vs]: rate };
    return J(out);
  }
  if (host === "llama.fi" || host.endsWith(".llama.fi")) {
    if (mode === "prices-down") return new Response("down", { status: 503 });
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) if (k === "coingecko:ethereum") coins[k] = { price: ETH_USD, symbol: "ETH" };
    return J({ coins });
  }
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

const mkEnv = () => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" });
async function portfolio(addr, fiat, env = mkEnv()) {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/portfolio?wallet=${addr}&chains=ethereum${fiat ? "&fiat=" + fiat : ""}`), env, { waitUntil() {} });
  return res.json();
}

// --- the defect: rate unavailable ---------------------------------------------------------
{
  mode = "down";
  const a = wallet(500);
  const p = await portfolio(a, "JPY");
  check("rate unavailable: figures are labelled USD, not JPY", p.fiat === "USD" && p.requested_fiat === "JPY", { fiat: p.fiat, requested: p.requested_fiat });
  check("rate unavailable: $500 of ETH is 500 USD (was '¥500')", Math.round(p.portfolioFiat) === 500, p.portfolioFiat);
  check("rate unavailable: fx is unavailable with a reason, no rate", p.fx.status === "unavailable" && p.fx.rate === null &&
    p.fx.reason === "http_429" && p.fx.requested_fiat === "JPY", p.fx);
  check("fx object is in the status vocabulary", findVocabularyViolations({ fx: p.fx }).length === 0);
  mode = "up";
}
{
  // usd-coin fails but CoinGecko still quotes ETH in JPY: still falls back, never mixes.
  mode = "rate-only-down";
  const p = await portfolio(wallet(500), "JPY");
  check("rate unavailable while other JPY quotes answer: whole portfolio in USD, no mixing",
    p.fiat === "USD" && Math.round(p.portfolioFiat) === 500 && p.fx.status === "unavailable" && p.fx.reason === "http_503", p);
  mode = "up";
}
// --- rate available ----------------------------------------------------------------------------
{
  const env = mkEnv();
  const p = await portfolio(wallet(500), "JPY", env);
  check("evidence types: the rate is a market feed and a native balance is chain state (#194)",
    p.fx.evidence_type === "market_feed" && p.positions.length > 0 && p.chains.flatMap((c) => c.tokens).every((t) => t.source !== "native" || t.evidence_type === "chain_state"), { fx: p.fx, tokens: p.chains.flatMap((c) => c.tokens).slice(0, 2) });
  check("rate available: JPY figures, fx observed with rate, as_of and source",
    p.fiat === "JPY" && Math.round(p.portfolioFiat) === 75000 && p.fx.status === "observed" && p.fx.rate === 150 &&
    !!p.fx.as_of && p.fx.source === "coingecko:usd-coin", { fiat: p.fiat, total: p.portfolioFiat, fx: p.fx });
}
{
  // Natives fall through to DefiLlama (USD) and are converted with the observed rate.
  mode = "natives-down";
  const p = await portfolio(wallet(500), "JPY");
  check("DefiLlama tier converts with the observed rate (not 1)", p.fiat === "JPY" && Math.round(p.portfolioFiat) === 75000, p.portfolioFiat);
  mode = "up";
}
{
  const p = await portfolio(wallet(500), null);
  check("USD request: fiat USD, requested_fiat USD, fx identity", p.fiat === "USD" && p.requested_fiat === "USD" &&
    p.fx.status === "observed" && p.fx.rate === 1 && p.fx.source === "identity" && Math.round(p.portfolioFiat) === 500, p.fx);
  const junk = await portfolio(wallet(500), "J<P");
  check("a malformed ?fiat= is not reflected and prices in USD", junk.fiat === "USD" && junk.requested_fiat === "USD", { fiat: junk.fiat });
}

// --- getUsdFxRate never returns a numeric fallback -------------------------------------------------
for (const [name, stub, reason] of [
  ["HTTP 500", () => new Response("x", { status: 500 }), "http_500"],
  ["network error", () => { throw new TypeError("fetch failed"); }, "network_error"],
  ["non-JSON 200", () => new Response("<html>", { status: 200 }), "malformed"],
  ["rate missing", () => new Response(JSON.stringify({ "usd-coin": {} }), { status: 200 }), "rate_missing"],
  ["rate zero", () => new Response(JSON.stringify({ "usd-coin": { jpy: 0 } }), { status: 200 }), "rate_missing"],
]) {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => stub();
  const fx = await getUsdFxRate({ DEFI_CACHE: new KV() }, "JPY");
  globalThis.fetch = saved;
  check(`getUsdFxRate ${name}: unavailable (${reason}), rate null`, fx.status === "unavailable" && fx.rate === null && fx.reason === reason, fx);
}
{
  const env = { DEFI_CACHE: new KV() };
  await env.DEFI_CACHE.put("px:fx:usd:jpy", "1"); // a pre-#73 cache entry
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response("x", { status: 503 });
  const fx = await getUsdFxRate(env, "JPY");
  globalThis.fetch = saved;
  check("an old px:fx:usd:* entry is not read as a rate", fx.status === "unavailable", fx);
  const ok = await getUsdFxRate(env, "JPY");
  const again = await getUsdFxRate(env, "JPY");
  check("a fetched rate is cached with its as_of and replayed as observed", ok.status === "observed" && again.cached === true && again.as_of === ok.as_of, { ok, again });
}
// S02-N26: a cached rate past its 600 s budget is never converted with, even if the cache still returns it.
{
  const env = { DEFI_CACHE: new KV() };
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response("x", { status: 503 });
  const old = new Date(Date.now() - 601 * 1000).toISOString(), fresh = new Date(Date.now() - 599 * 1000).toISOString();
  await env.DEFI_CACHE.put("px:fx:v2:usd:jpy", JSON.stringify({ rate: 150, as_of: old }));
  const expired = await getUsdFxRate(env, "JPY");
  await env.DEFI_CACHE.put("px:fx:v2:usd:jpy", JSON.stringify({ rate: 150, as_of: fresh }));
  const inside = await getUsdFxRate(env, "JPY");
  await env.DEFI_CACHE.put("px:fx:v2:usd:jpy", JSON.stringify({ rate: 150 }));
  const undated = await getUsdFxRate(env, "JPY");
  globalThis.fetch = saved;
  check("FX: a cached rate one second past its 600 s budget is unavailable, never a conversion (S02-N26)",
    expired.status === "unavailable" && expired.rate === null, expired);
  check("FX: a cached rate one second inside the budget is replayed as observed with its own as_of",
    inside.status === "observed" && inside.rate === 150 && inside.as_of === fresh, inside);
  check("FX: a cached rate without an as_of is not used", undated.status === "unavailable", undated);
}

// --- dashboards format in the response currency ------------------------------------------------------
{
  const home = fs.readFileSync(new URL("../assets/js/dashboard-home.js", import.meta.url), "utf8");
  const calls = [...home.matchAll(/fmtFiat\(([^)]*)\)/g)].map((m) => m[1]).filter((a) => !/^n, currency$/.test(a));
  check("dashboard-home: every fmtFiat call passes the response currency", calls.every((a) => /,\s*(ccyOf\(portfolio|fiat)\s*$/.test(a)), calls);
  const port = fs.readFileSync(new URL("../assets/js/dashboard-portfolio.js", import.meta.url), "utf8");
  check("dashboard-portfolio: formats with data.fiat and notes a USD fallback",
    /data\.fiat/.test(port) && /rate is unavailable/.test(port) && /requested_fiat/.test(port));
  const dash = fs.readFileSync(new URL("../assets/js/dashboard.js", import.meta.url), "utf8");
  check("dashboard.js: the USD snapshot fallback declares fiat USD", /fiat:\s*"USD",\s*\n\s*total_value_usd: snap\.total_native_value_usd/.test(dash));
}

// --- the reverse mislabel: requested-currency figures shown as "$" (S01 audit, #73) ----------
// charts-forms.js heatmap() used to hard-code "$" on value_usd while the risk profiler
// fetched the portfolio in the preferred currency, so ¥ figures rendered as $.
function loadCharts() {
  const el = () => ({ className: "", style: {}, title: "", innerHTML: "", children: [],
    classList: { add() {} }, appendChild(c) { this.children.push(c); return c; } });
  const sb = { window: {}, document: { createElement: el }, console, Intl, Number, Math, String };
  vm.createContext(sb);
  for (const f of ["charts.js", "charts-forms.js"]) vm.runInContext(fs.readFileSync(new URL("../assets/js/" + f, import.meta.url), "utf8"), sb);
  return { charts: sb.window.DefiCharts, el };
}
{
  const { charts, el } = loadCharts();
  const draw = (positions, opts) => { const c = el(); charts.heatmap(c, positions, opts); return c.children.map((x) => x.title + " " + x.children.map((k) => k.textContent).join(" ")); };
  const pos = [{ name: "Native ETH", chain: "Ethereum", risk: 40, value_usd: 75000 }];
  const jpy = draw(pos, { currency: "JPY" });
  check("charts.heatmap formats with the response currency (JPY → ¥), never a literal $",
    jpy.length === 1 && /[¥￥]/.test(jpy[0]) && !jpy[0].includes("$") && jpy[0].includes("75,000"), jpy);
  const usd = draw(pos, { currency: "USD" });
  check("charts.heatmap: FX unavailable (response fiat USD) shows $", /\$75,000/.test(usd[0]) && !/[¥￥]/.test(usd[0]), usd);
  const none = draw(pos);
  check("charts.heatmap: no currency given is USD, not a preference", /\$75,000/.test(none[0]), none);
  const junk = draw(pos, { currency: "J<P" });
  check("charts.heatmap: a malformed currency formats as USD", /\$75,000/.test(junk[0]) && !junk[0].includes("J<P"), junk);
  const unpriced = draw([{ name: "X", chain: "Ethereum", risk: 10, value_usd: null }], { currency: "JPY" });
  check("charts.heatmap: an unpriced position says unpriced, not 0", /unpriced/.test(unpriced[0]) && !/[¥￥$]\s*0/.test(unpriced[0]), unpriced);
}
{
  const risk = fs.readFileSync(new URL("../assets/js/dashboard-risk.js", import.meta.url), "utf8");
  check("dashboard-risk: the heatmap is drawn in the portfolio response's currency",
    /DefiCharts\.heatmap\(c, positions, \{ currency: portfolioCurrency\(lastPortfolio\) \}\)/.test(risk) &&
    /\(p && p\.fiat\) \|\| "USD"/.test(risk), null);
  check("dashboard-risk: notes when the requested currency's rate was unavailable",
    /rate is unavailable right now/.test(risk) && /requested_fiat/.test(risk) &&
    /id="risk-fx-note"/.test(fs.readFileSync(new URL("../dashboard/risk-profiler.html", import.meta.url), "utf8")), null);
  for (const f of ["dashboard-home.js", "dashboard-portfolio.js", "dashboard-risk.js"]) {
    const src = fs.readFileSync(new URL("../assets/js/" + f, import.meta.url), "utf8");
    check(`${f}: a response without fiat is USD, never the local preference`,
      !/fiatPref\(\)/.test(src) && !/\.fiat \|\| (?!"USD")/.test(src) && !/localStorage/.test(src), null);
  }
}
{
  // The holdings feed has no risk figure, so most tiles have none to show.
  const { charts, el } = loadCharts();
  const tiles = (positions) => { const c = el(); charts.heatmap(c, positions, {}); return c.children; };
  const words = (t) => t.children.map((k) => k.textContent).join(" | ");
  for (const risk of [undefined, null, NaN, "40"]) {
    const [t] = tiles([{ name: "stETH", chain: "Ethereum", risk, value_usd: 5 }]);
    check(`charts.heatmap: a holding whose risk is ${JSON.stringify(risk) ?? "undefined"}${Number.isNaN(risk) ? " (NaN)" : ""} says "not scored" and takes no colour from the risk scale`,
      t.children[2].textContent === "not scored" && t.title === "stETH (Ethereum) – not scored, $5.00" && !t.style.background && t.className === "defi-heat-cell defi-heat-cell--unrated", [t.title, words(t), t.style]);
  }
  const [zero] = tiles([{ name: "A", chain: "Base", risk: 0, value_usd: 5 }]);
  check("charts.heatmap: a risk of 0 is a rating and keeps its colour", zero.children[2].textContent === "risk 0/100" && /^hsl\(/.test(zero.style.background) && zero.className === "defi-heat-cell", [words(zero), zero.style]);
  const [html] = tiles([{ name: "<img src=x onerror=alert(1)>", chain: "<b>C</b>", value_usd: null }]);
  check("charts.heatmap: names are written as text, never as markup", html.innerHTML === "" && html.children[0].textContent === "<img src=x onerror=alert(1)>" && html.children[1].textContent === "<b>C</b> · unpriced", words(html));
  const css = fs.readFileSync(new URL("../assets/css/dashboard.css", import.meta.url), "utf8");
  check("charts.heatmap: the unrated tile has its own readable colours", /\.defi-heat-cell--unrated \{[^}]*background: var\(--defi-bg-3\);[^}]*color: var\(--defi-text\);/.test(css));
  const page = fs.readFileSync(new URL("../dashboard/risk-profiler.html", import.meta.url), "utf8");
  const risk = fs.readFileSync(new URL("../assets/js/dashboard-risk.js", import.meta.url), "utf8");
  check("dashboard-risk: the card promises risk only when a holding is rated",
    /id="risk-heatmap-title">Holdings by value</.test(page) && /rated \? "Portfolio risk heatmap" : "Holdings by value"/.test(risk) && /positions\.some\(\(p\) => Number\.isFinite\(p\.risk\)\)/.test(risk));
}

// --- /api/defi: every figure is USD, so it says USD --------------------------------------------
async function defi(fiat) {
  const a = wallet(0);
  const res = await worker.fetch(new Request(`${ORIGIN}/api/defi?wallet=${a}&chains=ethereum${fiat ? "&fiat=" + encodeURIComponent(fiat) : ""}`), mkEnv(), { waitUntil() {} });
  return res.json();
}
{
  const d = await defi("JPY");
  check("/api/defi?fiat=JPY reports fiat USD (its totals are USD), requested_fiat JPY",
    d.success === true && d.fiat === "USD" && d.requested_fiat === "JPY" && typeof d.totalNetUsd === "number", { fiat: d.fiat, requested: d.requested_fiat });
  check("/api/defi?fiat=JPY: fx says the conversion did not happen (unavailable, usd_only), rate null",
    d.fx && d.fx.status === "unavailable" && d.fx.reason === "usd_only" && d.fx.rate === null && d.fx.requested_fiat === "JPY", d.fx);
  check("/api/defi fx object is in the status vocabulary", findVocabularyViolations({ fx: d.fx }).length === 0, d.fx);
  const u = await defi(null);
  check("/api/defi USD: fiat USD, fx identity", u.fiat === "USD" && u.requested_fiat === "USD" && u.fx.status === "observed" &&
    u.fx.rate === 1 && u.fx.source === "identity", u.fx);
  const j = await defi("J<P");
  check("/api/defi: a malformed ?fiat= is not reflected", j.fiat === "USD" && j.requested_fiat === "USD" && !JSON.stringify(j).includes("J<P"), j.requested_fiat);
}

// --- /api/onchain/snapshot?fiat=: price_usd is dollars; unavailable is unpriced, never 0 -----
async function snapshot(addr, fiat) {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/onchain/snapshot?wallet=${addr}&chains=ethereum${fiat ? "&fiat=" + fiat : ""}`), mkEnv(), { waitUntil() {} });
  return res.json();
}
{
  const s = await snapshot(wallet(500), "JPY");
  const p = s.positions[0] || {};
  check("snapshot ?fiat=JPY, rate observed: price_usd/value_usd stay USD, price/value are JPY under fiat JPY",
    s.fiat === "JPY" && s.requested_fiat === "JPY" && s.fx.status === "observed" && s.fx.rate === 150 &&
    p.price_usd === ETH_USD && Math.round(p.value_usd) === 500 && Math.round(p.price) === ETH_USD * 150 && Math.round(p.value) === 75000 &&
    p.price_status === "priced", { fiat: s.fiat, fx: s.fx, p });
}
{
  mode = "down";
  const s = await snapshot(wallet(500), "JPY");
  const p = s.positions[0] || {};
  check("snapshot ?fiat=JPY, rate unavailable: labelled USD with requested_fiat and fx unavailable",
    s.fiat === "USD" && s.requested_fiat === "JPY" && s.fx.status === "unavailable" && s.fx.rate === null && s.fx.reason === "http_429",
    { fiat: s.fiat, fx: s.fx });
  check("snapshot ?fiat=JPY, rate unavailable: $500 of ETH is 500 in both price fields, never ¥500 or 0",
    Math.round(p.value_usd) === 500 && Math.round(p.value) === 500 && p.price === p.price_usd, p);
  check("snapshot fx object is in the status vocabulary", findVocabularyViolations({ fx: s.fx }).length === 0, s.fx);
  mode = "up";
}
{
  mode = "prices-down";
  const s = await snapshot(wallet(500), "JPY");
  const p = s.positions[0] || {};
  check("snapshot: no usable price leaves the holding unpriced (null + status), never 0",
    s.positions.length === 1 && p.price_status === "unpriced" && p.unpriced_reason === "native_price_unavailable" && p.price_usd === null && p.value_usd === null &&
    p.price === null && p.value === null && s.priced === false, p);
  mode = "up";
}
{
  const s = await snapshot(wallet(500), null);
  const p = s.positions[0] || {};
  check("snapshot without ?fiat (the browser client): USD, fx identity, unchanged price_usd/value_usd",
    s.fiat === "USD" && s.requested_fiat === "USD" && s.fx.source === "identity" && p.price_usd === ETH_USD &&
    Math.round(p.value_usd) === 500 && p.value === p.value_usd, { fiat: s.fiat, p });
}

// --- FX-unavailable row of the #124 matrix: API · UI · alert · export ---------------------------
{
  mode = "down";
  const p = await portfolio(wallet(500), "JPY");
  mode = "up";
  const port = fs.readFileSync(new URL("../assets/js/dashboard-portfolio.js", import.meta.url), "utf8");
  const home = fs.readFileSync(new URL("../assets/js/dashboard-home.js", import.meta.url), "utf8");
  const cron = fs.readFileSync(new URL("../worker/handlers/cron.js", import.meta.url), "utf8");
  const rwa = fs.readFileSync(new URL("../assets/js/rwa-report-snapshot.js", import.meta.url), "utf8");
  const exposure = fs.readFileSync(new URL("../assets/js/portfolio-rwa-exposure.js", import.meta.url), "utf8");
  check("matrix FX-unavailable · API: /api/portfolio fiat USD, requested_fiat JPY, fx.status unavailable",
    p.fiat === "USD" && p.requested_fiat === "JPY" && p.fx.status === "unavailable", p.fx);
  check("matrix FX-unavailable · UI: portfolio page notes the USD fallback; home formats in the response currency",
    /rate is unavailable right now/.test(port) && /function ccyOf\(portfolio\)\s*\{\s*return \(\(portfolio && portfolio\.fiat\) \|\| "USD"\)/.test(home), null);
  check("matrix FX-unavailable · alert: price rules are priced in USD, so FX cannot reach them",
    /priceTokensWithFallback\(\s*chain, env, \[\.\.\.tokens\]\.map\(\(t\) => \(\{ contract: t \}\)\), "USD",?\s*\)/.test(cron) && /Number\(priced\[t\]\.usd\)/.test(cron), null);
  check("matrix FX-unavailable · export: RWA report and exposure declare currency USD",
    /currency: "USD"/.test(rwa) && /currency: "USD"/.test(exposure), null);
}

// --- Portfolio page: an unpriced position is "unpriced", never 0 in any currency (#73, #124) -----
{
  const port = fs.readFileSync(new URL("../assets/js/dashboard-portfolio.js", import.meta.url), "utf8");
  const src = port.match(/function fmtFiat\(n, currency\) \{[\s\S]*?\n  \}/);
  const fmtFiat = src ? new Function(src[0] + "; return fmtFiat;")() : null;
  check("dashboard-portfolio fmtFiat: null, NaN and undefined are 'unpriced', not 0",
    !!fmtFiat && ["unpriced", "unpriced", "unpriced"].every((v, i) => fmtFiat([null, NaN, undefined][i], "JPY") === v),
    fmtFiat && [fmtFiat(null, "JPY"), fmtFiat(NaN, "JPY")]);
  check("dashboard-portfolio fmtFiat: a real 0 still formats as 0 in the response currency",
    !!fmtFiat && /0/.test(fmtFiat(0, "JPY")) && fmtFiat(0, "JPY") !== "unpriced", fmtFiat && fmtFiat(0, "JPY"));
  check("dashboard-portfolio: a missing total is not coerced to 0",
    !/total_value_usd \|\| 0/.test(port) && /rawTotal == null \? null/.test(port), null);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
