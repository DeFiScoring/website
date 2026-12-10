// #73 — a missing FX rate never relabels USD as the requested currency.
//
// Before: usdToFiatRate() returned 1 on every failure, so with the USD→JPY
// rate unavailable the DefiLlama tier priced $500 of ETH at "500" and
// /api/portfolio labelled it JPY — about 150× too low, with no flag.
// Now the portfolio is priced in USD and says so (fiat, requested_fiat,
// fx.status), and the dashboards format in the response's currency.
import fs from "node:fs";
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
// ethereum quoted) | "natives-down" (ethereum fails in fiat, usd-coin ok)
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
