// Issue #155: a price found by ticker must never be applied to a contract.
//
// The reproduction: two unrelated synthetic contracts share the ticker ABC
// (one spelled `abc`). Neither is in the contract-keyed indexes. The former
// ticker tier searched CoinGecko by symbol, took the first hit and priced
// BOTH contracts at that coin's price. Now both must stay unpriced, add
// nothing to the total, and be counted. All data is synthetic
// (test/fixtures/ticker-collision.json).
import { readFileSync } from "node:fs";
import { KV, D1 } from "./d1.mjs";
import { priceTokensWithFallback, priceMultipleNatives, priceNative, PRICE_CACHE_PREFIX } from "../worker/lib/prices.js";
import { pricingFields, countUnpriced, pricingSummary } from "../worker/handlers/portfolio.js";
import worker from "../worker/index.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/ticker-collision.json", import.meta.url)));
const ORIGIN = "https://defiscoring.com";
const CHAIN = { id: "ethereum", name: "Ethereum", chainId: 1, alchemy: "eth-mainnet",
  coingecko: "ethereum", defillama: "ethereum", nativeSymbol: "ETH", nativeCoingeckoId: "ethereum" };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ---- stubbed network --------------------------------------------------------
let log = [];
const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
const allTokens = [...fx.tokens, ...fx.unknownTokens,
  { ...fx.contractPriced, name: "E", decimals: 18, amount: 1 },
  { ...fx.llamaPriced, name: "F", decimals: 18, amount: 1 }];
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  log.push(u);
  // Route on the parsed hostname, never on a substring of the whole URL.
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not an absolute URL */ }
  const onHost = (domain) => host === domain || host.endsWith("." + domain);
  // CoinGecko by-contract: knows only the contract-priced token.
  if (onHost("coingecko.com") && u.includes("/simple/token_price/")) {
    const asked = (new URL(u).searchParams.get("contract_addresses") || "").toLowerCase().split(",");
    const out = {};
    if (asked.includes(fx.contractPriced.contract)) out[fx.contractPriced.contract] = { usd: fx.contractPriced.usd };
    return J(out);
  }
  // The ticker route that used to be consulted — it would answer with two
  // coins carrying the colliding symbol.
  if (onHost("coingecko.com") && u.includes("/search")) return J(fx.searchResult);
  if (onHost("coingecko.com") && u.includes("/simple/price")) {
    return J({ "synthetic-abc-one": { usd: fx.searchHitPriceUsd }, "synthetic-abc-two": { usd: 1 },
      "synthetic-unknown": { usd: 99 }, ethereum: { usd: 3000 }, "usd-coin": { usd: 1 } });
  }
  if (host === "coins.llama.fi") {
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) {
      if (k.toLowerCase() === `ethereum:${fx.llamaPriced.contract}`) coins[k] = { price: fx.llamaPriced.usd };
      if (k === "coingecko:ethereum") coins[k] = { price: 3000 };
    }
    return J({ coins });
  }
  if (host.endsWith(".g.alchemy.com")) {
    const body = JSON.parse(init.body);
    const answer = (req) => {
      if (req.method === "eth_getBalance") return { jsonrpc: "2.0", id: req.id, result: "0x0" };
      if (req.method === "alchemy_getTokenBalances") {
        return { jsonrpc: "2.0", id: req.id, result: { tokenBalances: allTokens.map((t) => ({
          contractAddress: t.contract,
          tokenBalance: "0x" + (BigInt(t.amount) * 10n ** 18n).toString(16) })) } };
      }
      if (req.method === "alchemy_getTokenMetadata") {
        const t = allTokens.find((x) => x.contract === String(req.params[0]).toLowerCase());
        // An empty symbol comes back as no metadata symbol, which the
        // provider layer defaults to 'UNKNOWN'.
        return { jsonrpc: "2.0", id: req.id, result: { symbol: t.symbol || null, name: t.name, decimals: 18 } };
      }
      return { jsonrpc: "2.0", id: req.id, result: "0x" };
    };
    return J(Array.isArray(body) ? body.map(answer) : answer(body));
  }
  return J({});
};
const searchCalls = () => log.filter((u) => u.includes("/search")).length;

(async () => {
  // ---- 1. the reproduction, at the pricer --------------------------------
  log = [];
  const env = { DEFI_CACHE: new KV() };
  const px = await priceTokensWithFallback(CHAIN, env, fx.tokens, "USD");
  check("same-ticker contracts missing from the contract indexes get no price",
    !px[fx.tokens[0].contract] && !px[fx.tokens[1].contract], px);
  check("no ticker search is issued for an unpriced contract", searchCalls() === 0, log);

  // ---- 2. UNKNOWN / empty symbols never search ---------------------------
  log = [];
  const pxU = await priceTokensWithFallback(CHAIN, { DEFI_CACHE: new KV() }, fx.unknownTokens, "USD");
  check("UNKNOWN and empty-symbol tokens issue no search and get no price",
    searchCalls() === 0 && Object.keys(pxU).length === 0, { log, pxU });

  // ---- 3. no regression for contract-keyed tiers -------------------------
  log = [];
  const pxK = await priceTokensWithFallback(CHAIN, { DEFI_CACHE: new KV() },
    [fx.contractPriced, fx.llamaPriced, ...fx.tokens], "USD");
  check("a contract in the per-chain index is still priced by contract",
    pxK[fx.contractPriced.contract]?.usd === fx.contractPriced.usd, pxK);
  check("DefiLlama (chain:contract) still prices what CoinGecko missed",
    pxK[fx.llamaPriced.contract]?.usd === fx.llamaPriced.usd, pxK);
  check("only the contract-keyed tokens are in the result",
    Object.keys(pxK).sort().join() === [fx.contractPriced.contract, fx.llamaPriced.contract].sort().join(), pxK);

  // ---- 4. a stale ticker→id cache entry is ignored -----------------------
  const stale = new KV();
  await stale.put("px:cgid:ABC", JSON.stringify("synthetic-abc-one"));
  const pxS = await priceTokensWithFallback(CHAIN, { DEFI_CACHE: stale }, fx.tokens, "USD");
  check("a cached ticker→id answer from the old tier prices nothing", Object.keys(pxS).length === 0, pxS);

  // ---- 5. grep-level: no ticker route left in the pricing module ---------
  const src = readFileSync(new URL("../worker/lib/prices.js", import.meta.url), "utf8")
    .replace(/\/\/.*$/gm, "");
  check("prices.js calls no provider search route and reads no symbol",
    !/\/search\b/.test(src) && !/\.symbol\b/.test(src), src.match(/.*(\/search|\.symbol).*/g));

  // ---- 6. status helpers --------------------------------------------------
  check("pricingFields marks unpriced with a reason",
    pricingFields(false, "r").priceStatus === "unpriced" && pricingFields(false, "r").unpricedReason === "r"
    && pricingFields(true, "r").priceStatus === "priced" && pricingFields(true, "r").unpricedReason === null);
  check("pricingSummary is complete only when nothing is unpriced",
    pricingSummary([{ tokens: [{ priceStatus: "priced" }] }]).pricingStatus === "complete"
    && pricingSummary([{ unpricedCount: 2 }, { tokens: [] }]).unpricedCount === 2
    && pricingSummary([{ unpricedCount: 2 }]).pricingStatus === "partial"
    && countUnpriced(null) === 0);

  // ---- 7. end to end through GET /api/portfolio --------------------------
  log = [];
  const wenv = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALCHEMY_KEY: "stub",
    ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
  const res = await worker.fetch(new Request(`${ORIGIN}/api/portfolio?address=${fx.wallet}&chains=ethereum`,
    { headers: { origin: ORIGIN } }), wenv, { waitUntil() {} });
  const body = await res.json();
  const eth = (body.chains || [])[0] || {};
  const row = (c) => (eth.tokens || []).find((t) => t.contract === c);
  const collided = fx.tokens.map((t) => row(t.contract));
  // #73 (owner decision 2026-12-16): a missing price is null, never 0.
  check("portfolio: both colliding contracts are listed as unpriced with no value (null, not 0)",
    collided.every((r) => r && r.priceStatus === "unpriced" && r.valueFiat === null && r.priceFiat === null && r.unpricedReason), collided);
  check("portfolio: the legacy positions[] rows of unpriced holdings carry null price_usd and value_usd",
    (body.positions || []).filter((p) => p.price_status === "unpriced").every((p) => p.price_usd === null && p.value_usd === null) &&
    (body.positions || []).some((p) => p.price_status === "unpriced"), (body.positions || []).filter((p) => p.price_status === "unpriced"));
  check("portfolio: UNKNOWN/empty-symbol holdings are unpriced",
    fx.unknownTokens.every((t) => row(t.contract)?.priceStatus === "unpriced"), eth.tokens);
  check("portfolio: no ticker search was made during the scan", searchCalls() === 0, log.filter((u) => u.includes("/search")));
  const expectTotal = fx.contractPriced.usd * 1 + fx.llamaPriced.usd * 1;
  check("portfolio: total counts only contract-priced holdings",
    Math.abs(body.portfolioFiat - expectTotal) < 1e-9 && Math.abs(body.total_value_usd - expectTotal) < 1e-9,
    { portfolioFiat: body.portfolioFiat, expectTotal });
  check("portfolio: response states 4 unpriced holdings and partial pricing",
    body.unpricedCount === 4 && body.pricingStatus === "partial" && eth.unpricedCount === 4,
    { unpricedCount: body.unpricedCount, pricingStatus: body.pricingStatus, chain: eth.unpricedCount });
  check("portfolio: priced holdings say so",
    row(fx.contractPriced.contract)?.priceStatus === "priced" && row(fx.llamaPriced.contract)?.priceStatus === "priced",
    eth.tokens);
  check("portfolio: legacy positions carry price_status",
    (body.positions || []).filter((p) => p.price_status === "unpriced").length === 4, body.positions);

  // ---- which token list a chain row is ----
  {
    const prevFetch = globalThis.fetch;
    const scan = async (keys, answers) => {
      globalThis.fetch = async (input) => {
        const u = new URL(String(input?.url || input)), q = u.searchParams, key = u.hostname.endsWith("g.alchemy.com") ? "alchemy" : u.hostname === "api.etherscan.io" ? "explorer" : null;
        if (!key || !answers[key]) return key ? new Response("{}", { status: 500 }) : Response.json({});
        if (key === "alchemy") return Response.json({ jsonrpc: "2.0", id: 1, result: { tokenBalances: [] } });
        return Response.json({ status: "1", message: "OK", result: q.get("action") === "tokentx" ? [] : "0" });
      };
      const r = await worker.fetch(new Request(`${ORIGIN}/api/portfolio?address=0x${"4".repeat(40)}&chains=ethereum`, { headers: { origin: ORIGIN } }),
        { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k", ...keys }, { waitUntil() {} });
      return (await r.json()).chains[0];
    };
    const both = { ALCHEMY_KEY: "stub", ETHERSCAN_API_KEY: "stub" };
    const full = await scan(both, { alchemy: 1, explorer: 1 }), last = await scan(both, { explorer: 1 }), none = await scan(both, {});
    check("portfolio: the list of an indexer is complete, also without a token", full.token_list === "complete" && !full.errors, full);
    check("portfolio: the explorer's list says that it holds recent tokens only, also without a token", last.token_list === "recent_only" && !(last.errors || []).some((e) => e.source === "erc20"), last);
    const lost = (none.errors || []).find((e) => e.source === "erc20") || {};
    check("portfolio: no list at all is an error that names every reader once", none.token_list === null && (lost.message || "").split(" | ").map((m) => m.split(":")[0]).join() === "alchemy,etherscan" && !/not configured/.test(lost.message), none);
    globalThis.fetch = prevFetch;
  }

  // ---- dated price cache (#73/#146, owner decision 2026-12-16) ----
  {
    const prevFetch = globalThis.fetch;
    let calls = 0, px = 2500;
    globalThis.fetch = async (input) => {
      const u = new URL(String(input?.url || input));
      if (u.hostname === "api.coingecko.com" && u.pathname.endsWith("/simple/price")) { calls++; return Response.json({ ethereum: { usd: px } }); }
      return Response.json({});
    };
    const kv = new KV(), env = { DEFI_CACHE: kv };
    const key = PRICE_CACHE_PREFIX + "natives:usd:ethereum";
    const first = await priceMultipleNatives(env, "USD", ["ethereum"]);
    const entry = JSON.parse(kv.m.get(key) || "null");
    check("price cache: an entry records as_of and status with its prices", first.ethereum?.usd === 2500 && entry &&
      typeof entry.as_of === "string" && !Number.isNaN(Date.parse(entry.as_of)) && entry.status === "observed" && entry.prices?.ethereum?.usd === 2500, entry);
    px = 2600;
    const hit = await priceMultipleNatives(env, "USD", ["ethereum"]);
    check("price cache: a fresh entry is served without a fetch", hit.ethereum?.usd === 2500 && calls === 1, { calls, hit });
    kv.m.set(key, JSON.stringify({ ...entry, as_of: new Date(Date.now() - 16 * 60 * 1000).toISOString() }));
    const stale = await priceMultipleNatives(env, "USD", ["ethereum"]);
    check("price cache: an entry past the price_observation budget (15 min) is not served; prices are read again",
      stale.ethereum?.usd === 2600 && calls === 2, { calls, stale });
    kv.m.set(key, JSON.stringify({ prices: { ethereum: { usd: 1 } } }));
    const undated = await priceMultipleNatives(env, "USD", ["ethereum"]);
    check("price cache: an undated entry cannot look current", undated.ethereum?.usd === 2600 && calls === 3, { calls, undated });
    kv.m.set(key, JSON.stringify({ ...entry, as_of: new Date(Date.now() + 60 * 60 * 1000).toISOString(), prices: { ethereum: { usd: 1 } } }));
    const future = await priceMultipleNatives(env, "USD", ["ethereum"]);
    check("price cache: a future-dated entry is not served", future.ethereum?.usd === 2600 && calls === 4, { calls, future });
    kv.m.set("px:natives:usd:ethereum", JSON.stringify({ ethereum: { usd: 1 } }));
    kv.m.delete(key);
    const legacy = await priceMultipleNatives(env, "USD", ["ethereum"]);
    check("price cache: an entry written before this change (old key, no date) is never read", legacy.ethereum?.usd === 2600 && calls === 5, { calls, legacy });
    globalThis.fetch = prevFetch;
  }

  // Provider time is not the time our request or cache write completed.
  {
    const prevFetch = globalThis.fetch, prevNow = Date.now;
    const now = Date.UTC(2026, 11, 21, 0, 0, 0);
    let seconds = now / 1000 - 900, calls = 0, requested = false;
    const kv = new KV(), env = { DEFI_CACHE: kv };
    try {
      Date.now = () => now;
      globalThis.fetch = async (input) => {
        const u = new URL(String(input?.url || input));
        if (u.hostname === "api.coingecko.com" && u.pathname.endsWith("/simple/price")) {
          calls++;
          requested = u.searchParams.get("include_last_updated_at") === "true";
          return Response.json({ ethereum: { usd: 2500, last_updated_at: seconds } });
        }
        return Response.json({});
      };
      check("provider time: exact 15 minute boundary is fresh and a timestamp is requested",
        await priceNative(CHAIN, env, "USD") === 2500 && requested);
      check("provider time: the fresh cached scalar is served without a fetch",
        await priceNative(CHAIN, env, "USD") === 2500 && calls === 1);
      // The provider age crossed the boundary but the cache receipt is fresh.
      Date.now = () => now + 1000;
      check("provider time: fresh cache receipt cannot make a stale scalar observation current",
        await priceNative(CHAIN, env, "USD") === 0 && calls === 2);
      seconds = (now + 3600000) / 1000;
      check("provider time: future-dated native observation is refused",
        await priceNative(CHAIN, env, "USD") === 0 && calls === 3);
      seconds = null;
      check("provider time: a supplied null timestamp does not become a valid observation",
        await priceNative(CHAIN, env, "USD") === 0 && calls === 4);
      seconds = (now + 1000) / 1000;
      const fresh = await priceMultipleNatives(env, "USD", ["ethereum"]);
      check("provider time: current batch quote preserves its actual source timestamp",
        fresh.ethereum?.usd === 2500 && fresh.ethereum?.last_updated_at === seconds, fresh);
    } finally {
      globalThis.fetch = prevFetch;
      Date.now = prevNow;
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
