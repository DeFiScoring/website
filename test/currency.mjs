// The score must not depend on the currency the caller asks to see it in.
//
// GET /api/wallet-score accepted ?fiat= and forwarded it into the portfolio it
// scored. pillarPortfolioHealth then held that total against fixed DOLLAR
// thresholds ($50 / $250 / $1,000 / $10,000), so the same holdings priced in
// yen landed two buckets higher: about $100 of ETH scored portfolio pillar 28
// in USD and 58 in JPY, and the rationale called ¥15,000 "$15,000". The
// inflated result was then persisted, so it reached the history chart, the
// public badge and the share card.
//
// No dashboard path sends ?fiat= to this route — the dashboard passes it only
// to /api/portfolio, for display. The exposed callers are direct API users,
// the keyless public endpoint and API-key integrations.
//
// One token (native ETH), one chain (Ethereum), identical holdings and prices
// in every scenario; only the requested currency changes.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { handleWalletScore } from "../worker/handlers/wallet-score.js";

const ORIGIN = "https://defiscoring.com";
const ETH_USD = 2500;
const FX = { usd: 1, jpy: 150, eur: 0.92 };
// wei per $1 of ETH at ETH_USD: 1e18 / 2500.
const WEI_PER_USD = 400000000000000n;

// Every wallet holds only native ETH on Ethereum. Its dollar value is the
// whole point of the scenario, so it is keyed by address.
const holdingsUsd = new Map();
let nextAddr = 1;
function walletWorth(usd) {
  const addr = "0x" + (0xc0000 + nextAddr++).toString(16).padStart(40, "0");
  holdingsUsd.set(addr, usd);
  return addr;
}

let fxDown = false;      // the USD→fiat rate and non-USD quotes are unavailable
const seen = { vs: new Set() };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN,
  SESSION_HMAC_KEY: "k",
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });

  if (new URL(u).origin === "https://api.etherscan.io" && new URL(u).pathname === "/v2/api") {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const chainid = q.get("chainid");
    const addr = (q.get("address") || "").toLowerCase();
    if (action === "balance") {
      const usd = chainid === "1" ? (holdingsUsd.get(addr) || 0) : 0;
      return J({ status: "1", message: "OK", result: String(BigInt(Math.round(usd)) * WEI_PER_USD) });
    }
    if (action === "txlist") {
      if (chainid !== "1") return J({ status: "0", message: "No transactions found", result: [] });
      return J({ status: "1", message: "OK", result: [{
        timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * 400) }] });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }

  if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) {
    const q = new URL(u).searchParams;
    const vs = (q.get("vs_currencies") || "").toLowerCase();
    seen.vs.add(vs);
    if (fxDown && vs !== "usd") return new Response("rate limited", { status: 429 });
    const rate = FX[vs];
    if (!rate) return J({});
    const ids = (q.get("ids") || "").split(",");
    const out = {};
    if (ids.includes("ethereum")) out.ethereum = { [vs]: ETH_USD * rate };
    if (ids.includes("usd-coin")) out["usd-coin"] = { [vs]: rate };
    return J(out);
  }
  if (new Set(["api.llama.fi", "coins.llama.fi"]).has(new URL(u).hostname)) {
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) if (k === "coingecko:ethereum") coins[k] = { price: ETH_USD, symbol: "ETH" };
    return J({ coins });
  }
  if (new URL(u).hostname === "hub.snapshot.org") return J({ data: { votes: [] } });
  // Any JSON-RPC call (DeFi position reads): an empty but well-formed answer.
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

async function score(addr, fiat) {
  const q = fiat ? `&fiat=${fiat}` : "";
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/wallet-score?wallet=${addr}${q}`, { headers: { origin: ORIGIN } }),
    env, { waitUntil() {} });
  return { status: res.status, json: await res.json() };
}
async function latestRow(addr) {
  return env.HEALTH_DB.prepare(
    "SELECT score, source_json FROM health_scores WHERE wallet = ? ORDER BY computed_at DESC, rowid DESC LIMIT 1"
  ).bind(addr).first();
}
const ph = (r) => r.json && r.json.pillars && r.json.pillars.portfolio_health;

(async () => {
  // ---- the reported case: about $100 of ETH, asked for in USD and in JPY
  const usdW = walletWorth(100);
  const jpyW = walletWorth(100);
  const usd = await score(usdW, "USD");
  const jpy = await score(jpyW, "JPY");
  check("both requests succeed", usd.json.success && jpy.json.success, { usd: usd.json.error, jpy: jpy.json.error });
  check("$100 of ETH scores portfolio pillar 28 in USD (the USD reading is the correct one)",
    ph(usd) && ph(usd).value === 28, ph(usd));
  check("the same holdings asked for in JPY score the same portfolio pillar",
    ph(jpy) && ph(usd) && ph(jpy).value === ph(usd).value, { usd: ph(usd)?.value, jpy: ph(jpy)?.value });
  check("and the same overall score",
    jpy.json.score === usd.json.score, { usd: usd.json.score, jpy: jpy.json.score });
  check("totalUsd is dollars whatever currency was requested",
    ph(jpy) && Math.round(ph(jpy).totalUsd) === 100, ph(jpy)?.totalUsd);
  check("the rationale does not call ¥15,000 \"$15,000\"",
    ph(jpy) && /\$100\b/.test(ph(jpy).rationale) && !/15,000/.test(ph(jpy).rationale), ph(jpy)?.rationale);
  check("the response states the scoring currency", jpy.json.scoring_currency === "USD", jpy.json.scoring_currency);
  check("and echoes what was asked for, so the caller can see it did not apply to the score",
    jpy.json.requested_fiat === "JPY", jpy.json.requested_fiat);
  check("a USD request does not echo a redundant requested_fiat",
    usd.json.requested_fiat === undefined, usd.json.requested_fiat);
  const junk = await score(walletWorth(100), encodeURIComponent("<b>x</b>"));
  check("a malformed ?fiat= is not reflected back",
    junk.json.success && junk.json.requested_fiat === undefined, junk.json.requested_fiat);
  check("and still scores the same as USD", junk.json.score === usd.json.score,
    { junk: junk.json.score, usd: usd.json.score });

  // ---- each side of every size threshold, in three currencies
  // ($50 / $250 / $1,000 / $10,000 in pillarPortfolioHealth)
  for (const dollars of [45, 55, 240, 260, 990, 1010, 9900, 10100]) {
    const ref = await score(walletWorth(dollars), "USD");
    for (const cur of ["JPY", "EUR"]) {
      const r = await score(walletWorth(dollars), cur);
      check(`$${dollars} asked for in ${cur} lands in the same portfolio band as in USD`,
        ph(r) && ph(ref) && ph(r).value === ph(ref).value && r.json.score === ref.json.score,
        { usd: [ph(ref)?.value, ref.json.score], [cur]: [ph(r)?.value, r.json.score] });
    }
  }

  // ---- the scoring path prices in dollars and nothing else
  // The mechanism-level check. Every equality above could in principle hold by
  // coincidence; this one cannot: a non-USD request must not cause a single
  // non-USD price lookup on the way to a score.
  //
  // It needs a COLD price cache. With JPY quotes already cached from the
  // requests above, no lookup happens at all, the set stays empty, and
  // [].every(...) is true — a pass that observes nothing. So: fresh cache, and
  // the lookup is required to have happened before its currency is judged.
  const warmCache = env.DEFI_CACHE;
  env.DEFI_CACHE = new KV();
  seen.vs.clear();
  await score(walletWorth(300), "JPY");
  env.DEFI_CACHE = warmCache;
  const asked = [...seen.vs];
  check("a cold-cache JPY score request does look prices up (so the next check observes something)",
    asked.length > 0, asked);
  check("and every price it looks up is in USD",
    asked.length > 0 && asked.every((v) => v === "usd"), asked);

  // ---- the requested currency's quotes are unavailable
  // GBP: never requested earlier in this run, so neither its quotes nor its
  // USD→GBP rate can be sitting in the price cache. (A currency already asked
  // for — JPY above — would be served from cache and never actually go
  // missing, which is how this scenario first passed by accident.)
  //
  // Note this pair ALSO passes against the unfixed code, for a bad reason:
  // prices.js usdToFiatRate() returns 1 when the rate lookup fails, so a USD
  // price is relabelled GBP at 1:1 — which happens to equal the dollar value
  // the score wants. It is kept as a guard that scoring stays independent of
  // FX; the 1:1 relabel itself is a display-path defect, tracked separately.
  fxDown = true;
  const fxRef = await score(walletWorth(500), "USD");
  const fxMiss = await score(walletWorth(500), "GBP");
  fxDown = false;
  check("with GBP quotes and the USD→GBP rate down, a GBP request still scores the observed holdings",
    ph(fxMiss) && ph(fxMiss).real === true && ph(fxMiss).value === ph(fxRef).value,
    { ref: ph(fxRef), miss: ph(fxMiss) });
  check("and the overall score does not move", fxMiss.json.score === fxRef.json.score,
    { ref: fxRef.json.score, miss: fxMiss.json.score });

  // ---- persistence: history, badge and share card read these rows
  const usdRow = await latestRow(usdW);
  const jpyRow = await latestRow(jpyW);
  check("a JPY-requested scan persists the same score as the USD one",
    usdRow && jpyRow && usdRow.score === jpyRow.score, { usd: usdRow?.score, jpy: jpyRow?.score });
  const meta = jpyRow ? JSON.parse(jpyRow.source_json) : {};
  check("the persisted row records that it was scored in USD", meta.scoring_currency === "USD", meta.scoring_currency);
  check("and its stored portfolio total is dollars",
    meta.portfolio_health && Math.round(meta.portfolio_health.totalUsd) === 100, meta.portfolio_health);

  const badge = async (a) => (await worker.fetch(new Request(`${ORIGIN}/badge/${a}.svg`), env, { waitUntil() {} })).text();
  const [bUsd, bJpy] = [await badge(usdW), await badge(jpyW)];
  const num = (svg) => (svg.match(/>(\d{3})</) || [])[1];
  check("the public badge shows the same number for both wallets",
    num(bUsd) && num(bUsd) === num(bJpy), { usd: num(bUsd), jpy: num(bJpy) });

  // ---- the scheduled re-score calls the handler with no fiat at all
  const cronW = walletWorth(100);
  await handleWalletScore(new Request(`https://internal/api/wallet-score?wallet=${cronW}`), env);
  const cronRow = await latestRow(cronW);
  check("a cron-path rescore persists the same score as a USD request",
    cronRow && cronRow.score === usdRow.score, { cron: cronRow?.score, usd: usdRow?.score });
  check("and marks it USD", cronRow && JSON.parse(cronRow.source_json).scoring_currency === "USD", cronRow?.source_json);

  // ---- the display path is untouched: /api/portfolio still answers in the chosen currency
  const pf = await worker.fetch(
    new Request(`${ORIGIN}/api/portfolio?wallet=${walletWorth(100)}&fiat=JPY`, { headers: { origin: ORIGIN } }),
    env, { waitUntil() {} });
  const pj = await pf.json();
  check("/api/portfolio still reports in the requested display currency",
    pj.fiat === "JPY" && Math.round(pj.portfolioFiat) === 15000, { fiat: pj.fiat, total: pj.portfolioFiat });

  globalThis.fetch = realFetch;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
