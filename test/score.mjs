// Exercise the wallet data path (/api/portfolio, /api/wallet-score) against a
// stubbed Etherscan v2 + CoinGecko so we can assert on shape, chain coverage,
// subrequest count, and persistence.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { BANDS, bandForScore, coverageOf, PILLAR_WEIGHTS, pillarLoanReliability, pillarLiquidityProvision, pillarPortfolioHealth, SCORE_MODEL_VERSION } from "../worker/lib/score.js";
import { getUniV3LpCount } from "../worker/lib/defi.js";
import { COMPOUND_V3_MARKETS } from "../worker/lib/defi-protocols.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";

EXPLORER_RETRY.wait = async () => {};   // test/account-age.mjs covers the pauses

const ORIGIN = "https://defiscoring.com";
const WALLET = "0x00000000000000000000000000000000000000aa";
const EMPTY_WALLET = "0x00000000000000000000000000000000000000ee";
// Holds 3 Uniswap V3 position NFTs; only tokenId 1001 still has liquidity.
// The other two are closed positions the wallet never burned.
const LP_WALLET = "0x00000000000000000000000000000000000000c9";
const LP_NFT_COUNT = 3;
const LP_LIVE_TOKEN_ID = 1001;
const LP_TOKEN0 = "0x00000000000000000000000000000000000000f0";
const LP_TOKEN1 = "0x00000000000000000000000000000000000000f1";
const LP_POOL   = "0x00000000000000000000000000000000000000fe";
// Chosen so the position values to a round number: at √price 1 inside
// [-60, 60], amount0 = amount1 = L * (1 - 1/√1.0001^30) ≈ L * 0.0014979.
const LP_LIQUIDITY = 10n ** 22n;
// int24 as a 32-byte two's-complement word.
const twos = (n) => (BigInt(n) < 0n ? (1n << 256n) + BigInt(n) : BigInt(n))
  .toString(16).padStart(64, "0");
// Mirrors the real registry entry (worker/lib/chains.js) — the pricing
// tiers key off `defillama`/`coingecko`, so a chain stub missing them
// silently prices nothing.
const ALCHEMY_CHAIN = { id: "ethereum", name: "Ethereum", chainId: 1, alchemy: "eth-mainnet",
  coingecko: "ethereum", defillama: "ethereum", nativeSymbol: "ETH", nativeCoingeckoId: "ethereum" };
// Borrows on Compound V3 with collateral behind it — the case that used to
// score as "no lending history" because the pillar only matched aave-v3.
const BORROWER = "0x00000000000000000000000000000000000000bb";
// Borrows on Spark only — its Pool shares Aave's ABI, so the stub answers
// getUserAccountData on Spark's pool address and nothing else.
const SPARK_WALLET = "0x00000000000000000000000000000000000000dd";
const SPARK_ETH_POOL = "0xc13e21b648a5ee794902342038ff3adab66be987";

// Comet stub fixtures. Chosen so the derived health factor is exact:
//   5 WETH x $3,000       = $15,000 collateral
//   x 0.85 liquidation CF = $12,750 risk-adjusted
//   / $5,000 borrowed     = HF 2.55 -> the 2.0-3.0 band -> value 85
const CWETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const CFEED = "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419";
// The market's base-token (USDC) feed. Read through Comet's own
// baseTokenPriceFeed()/getPrice() so the borrow is valued at an observed
// price, never at par (#189). 1.0 here keeps the HF arithmetic below exact.
const BFEED = "0x" + "44".repeat(20);
const COMET_ADDRS = new Set(
  Object.values(COMPOUND_V3_MARKETS).flat().map((m) => m.address.toLowerCase()));
const COMET_ETH_MARKET = COMPOUND_V3_MARKETS.ethereum[0].address.toLowerCase();
const COMET_BORROW_USD = 5000;
const COMET_WETH_AMOUNT = 5;
const COMET_WETH_PRICE = 3000;
const COMET_LIQ_CF = 0.85;
const EXPECTED_HF = (COMET_WETH_AMOUNT * COMET_WETH_PRICE * COMET_LIQ_CF) / COMET_BORROW_USD;

const w = (v) => BigInt(v).toString(16).padStart(64, "0");
const addrW = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const cfW = (f) => w(BigInt(Math.round(f * 1e18)));
// AssetInfo: (uint8 offset, address asset, address priceFeed, uint64 scale,
//             uint64 borrowCF, uint64 liquidateCF, uint128 supplyCap)
const assetInfo = (asset, feed, scale, liqCf) =>
  "0x" + w(0) + addrW(asset) + addrW(feed) + w(BigInt(scale)) +
  cfW(liqCf - 0.05) + cfW(liqCf) + w(0);
// Two years of history on Base and nothing on Ethereum — the case that used
// to read as a brand-new wallet because the pillar only queried chainid=1.
const BASE_WALLET = "0x00000000000000000000000000000000000000ba";
const BASE_CHAIN_ID = "8453";
const BASE_AGE_DAYS = 800;
// History on two chains at different ages — proves the OLDEST wins rather
// than whichever chain happens to answer first.
const MULTI_WALLET = "0x00000000000000000000000000000000000000bc";
const MULTI_ETH_AGE_DAYS = 300;
const MULTI_BASE_AGE_DAYS = 900;
// Every first-tx lookup errors — an outage must not read as a new wallet.
const FAIL_WALLET = "0x00000000000000000000000000000000000000fa";
// No history on the first scan, real history on the second — a "no history
// yet" answer must not be cached, or a freshly-used wallet stays age-zero
// until the TTL expires.
const FRESH_WALLET = "0x00000000000000000000000000000000000000fb";
const FRESH_AGE_DAYS = 45;
let freshScans = 0;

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

let calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, txlistChains: [], alchemyHttp: 0, alchemyCalls: 0, other: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });

  if (new URL(u).origin === "https://api.etherscan.io" && new URL(u).pathname === "/v2/api") {
    calls.etherscan++;
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const chainid = q.get("chainid");

    // ---- Base-native wallet ------------------------------------------------
    // History on Base only. Every other read is empty so the wallet's age is
    // the only real signal it has.
    const dataParam = (q.get("data") || "").toLowerCase();
    if ((q.get("address") || "").toLowerCase() === BASE_WALLET ||
        dataParam.includes(BASE_WALLET.slice(2))) {
      if (action === "txlist") {
        calls.txlistChains.push(chainid);
        if (chainid === BASE_CHAIN_ID) {
          return J({ status: "1", message: "OK", result: [{
            timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * BASE_AGE_DAYS) }] });
        }
        return J({ status: "0", message: "No transactions found", result: [] });
      }
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }
    // ---- two-chain wallet: older history on Base than on Ethereum ---------
    if ((q.get("address") || "").toLowerCase() === MULTI_WALLET ||
        dataParam.includes(MULTI_WALLET.slice(2))) {
      if (action === "txlist") {
        calls.txlistChains.push(chainid);
        const days = chainid === "1" ? MULTI_ETH_AGE_DAYS
                   : chainid === BASE_CHAIN_ID ? MULTI_BASE_AGE_DAYS : null;
        if (days == null) return J({ status: "0", message: "No transactions found", result: [] });
        return J({ status: "1", message: "OK", result: [{
          timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * days) }] });
      }
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }

    // ---- wallet whose first-tx lookups all fail ---------------------------
    // status 0 with a non-"No ... found" message is a real error, so
    // etherscanCall throws and getFirstTxTimestamp reports ok:false.
    if ((q.get("address") || "").toLowerCase() === FAIL_WALLET ||
        dataParam.includes(FAIL_WALLET.slice(2))) {
      if (action === "txlist") {
        calls.txlistChains.push(chainid);
        return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
      }
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }

    // ---- wallet that gains history between scans --------------------------
    if ((q.get("address") || "").toLowerCase() === FRESH_WALLET ||
        dataParam.includes(FRESH_WALLET.slice(2))) {
      if (action === "txlist") {
        calls.txlistChains.push(chainid);
        if (freshScans === 0 || chainid !== "1") {
          return J({ status: "0", message: "No transactions found", result: [] });
        }
        return J({ status: "1", message: "OK", result: [{
          timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * FRESH_AGE_DAYS) }] });
      }
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }

    if (action === "txlist") calls.txlistChains.push(chainid);
    // Morpho market discovery: answered, and no borrow found. An unanswered one is a failed input (#124).
    if (action === "getLogs") return J({ status: "0", message: "No records found", result: [] });
    // EMPTY_WALLET: a brand-new address with zero footprint everywhere.
    // For eth_call the wallet is ABI-encoded inside `data`, not in the
    // `address` query param — match both places.
    const target = (q.get("address") || "").toLowerCase();
    const callData = (q.get("data") || "").toLowerCase();
    const emptyInCalldata = callData.includes(EMPTY_WALLET.slice(2));
    if (target === EMPTY_WALLET || emptyInCalldata) {
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "txlist")  return J({ status: "0", message: "No transactions found", result: [] });
      if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }
    // ---- Spark-only wallet -------------------------------------------------
    if (action === "eth_call" && callData.includes(SPARK_WALLET.slice(2))) {
      const to = (q.get("to") || "").toLowerCase();
      if (to === SPARK_ETH_POOL) {
        const w6 = (v) => BigInt(v).toString(16).padStart(64, "0");
        // collateral $20,000, debt $9,000 (8-dec base), HF 1.8e18
        return J({ jsonrpc: "2.0", id: 1, result: "0x" +
          w6(20000n * 10n ** 8n) + w6(9000n * 10n ** 8n) + w6(0n) +
          w6(8000n) + w6(7500n) + w6(1800000000000000000n) });
      }
      return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }
    if (callData === "" && (q.get("address") || "").toLowerCase() === SPARK_WALLET) {
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
      if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
      if (action === "txlist")  return J({ status: "0", message: "No transactions found", result: [] });
    }

    // ---- Compound V3 Comet ------------------------------------------------
    // Intercepted by contract address so Comet's balanceOf (supply) is not
    // answered by the generic ERC-20 balanceOf branch below. Every wallet
    // reads zero here except BORROWER.
    const to = (q.get("to") || "").toLowerCase();
    if (action === "eth_call" && COMET_ADDRS.has(to)) {
      const d = callData;
      const sel = d.slice(0, 10);
      const arg = (n) => "0x" + d.slice(10 + n * 64 + 24, 10 + (n + 1) * 64);
      const Z = J({ jsonrpc: "2.0", id: 1, result: "0x" + w(0) });
      // Only the Ethereum market carries the position, so the multi-chain
      // scan also proves the pillar does not double-count across chains.
      if (to !== COMET_ETH_MARKET) return Z;
      // numAssets/getAssetInfo/getPrice describe the market, not the wallet —
      // their calldata carries no address, so only gate the per-wallet reads.
      const WALLET_SCOPED = new Set(["0xdc4abafd", "0x70a08231", "0x374c49b4", "0x2b92a07d", "0x042e02cf"]);
      if (WALLET_SCOPED.has(sel) && !d.includes(BORROWER.slice(2))) return Z;
      switch (sel) {
        case "0xdc4abafd":                                              // userBasic -> negative principal (borrower)
          return J({ jsonrpc: "2.0", id: 1, result: "0x" + (2n ** 256n - BigInt(COMET_BORROW_USD) * 10n ** 6n).toString(16) + w(0).repeat(4) });
        case "0xe7dad6bd": return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(24) + BFEED.slice(2) }); // baseTokenPriceFeed
        case "0x70a08231": return Z;                                    // balanceOf -> no supply
        case "0x374c49b4":                                              // borrowBalanceOf
          return J({ jsonrpc: "2.0", id: 1, result: "0x" + w(BigInt(COMET_BORROW_USD) * 10n ** 6n) });
        case "0xa46fe83b": return J({ jsonrpc: "2.0", id: 1, result: "0x" + w(2) });  // numAssets
        case "0xc8c7fe6b": {                                            // getAssetInfo(i)
          const i = Number(BigInt("0x" + d.slice(10, 74)));
          if (i === 0) return J({ jsonrpc: "2.0", id: 1, result: assetInfo(CWETH, CFEED, 10n ** 18n, COMET_LIQ_CF) });
          // A second configured asset the wallet holds none of — it must be
          // skipped without costing a getPrice call.
          return J({ jsonrpc: "2.0", id: 1,
            result: assetInfo("0x" + "22".repeat(20), "0x" + "33".repeat(20), 10n ** 8n, 0.7) });
        }
        case "0x2b92a07d":                                              // userCollateral(user, asset)
          return arg(1) === CWETH
            ? J({ jsonrpc: "2.0", id: 1, result: "0x" + w(BigInt(COMET_WETH_AMOUNT) * 10n ** 18n) + w(0) })
            : J({ jsonrpc: "2.0", id: 1, result: "0x" + w(0) + w(0) });
        case "0x41976e09":                                              // getPrice(feed)
          if (arg(0) === BFEED) { calls.cometBasePrice = (calls.cometBasePrice || 0) + 1;
            return J({ jsonrpc: "2.0", id: 1, result: "0x" + w(10n ** 8n) }); }
          calls.cometPrice++;
          return arg(0) === CFEED
            ? J({ jsonrpc: "2.0", id: 1, result: "0x" + w(BigInt(COMET_WETH_PRICE) * 10n ** 8n) })
            : Z;
        case "0x042e02cf": return Z;                                    // isLiquidatable -> false
        default: return Z;
      }
    }

    // LP wallet via the non-Alchemy path: balanceOf on the position manager
    // returns the NFT count, and there is no batch endpoint to refine it.
    if (action === "eth_call" && callData.includes(LP_WALLET.slice(2))) {
      return J({ jsonrpc: "2.0", id: 1, result: "0x" + w(LP_NFT_COUNT) });
    }

    if (action === "balance") return J({ status: "1", message: "OK", result: "1500000000000000000" });
    if (action === "tokentx") {
      return J({ status: "1", message: "OK", result: [{
        contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        tokenSymbol: "USDC", tokenName: "USD Coin", tokenDecimal: "6",
      }] });
    }
    if (action === "eth_call") {
      // balanceOf → 1000 USDC ; Aave getUserAccountData → all zeros
      const data = q.get("data") || "";
      if (data.startsWith("0x70a08231")) {
        return J({ jsonrpc: "2.0", id: 1, result: "0x" + (1000n * 10n ** 6n).toString(16).padStart(64, "0") });
      }
      return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    }
    if (action === "txlist") {
      return J({ status: "1", message: "OK", result: [{ timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * 900) }] });
    }
    return J({ status: "0", message: "NOTOK", result: "unsupported in stub" });
  }
  // ---- Alchemy JSON-RPC (single + batch) ---------------------------------
  if (new URL(u).hostname.endsWith(".g.alchemy.com")) {
    const body = JSON.parse((init && init.body) || "{}");
    const batched = Array.isArray(body);
    const reqs = batched ? body : [body];
    calls.alchemyHttp += 1;
    calls.alchemyCalls += reqs.length;
    const answer = (req) => {
      const pr = (req.params && req.params[0]) || {};
      const d = String(pr.data || "").toLowerCase();
      const sel = d.slice(0, 10);
      if (sel === "0x70a08231") {                       // balanceOf -> NFT count
        return { jsonrpc: "2.0", id: req.id, result: "0x" + w(LP_NFT_COUNT) };
      }
      if (sel === "0x2f745c59") {                       // tokenOfOwnerByIndex
        const idx = Number(BigInt("0x" + d.slice(74, 138)));
        return { jsonrpc: "2.0", id: req.id, result: "0x" + w(1000 + idx) };
      }
      if (sel === "0x99fbab88") {                       // positions(tokenId)
        const tokenId = Number(BigInt("0x" + d.slice(10, 74)));
        // 12 words: 2 token0, 3 token1, 4 fee, 5 tickLower, 6 tickUpper,
        // 7 liquidity. Ticks are int24 and NEGATIVE here on purpose — read
        // unsigned they become ~1e77 and the position values at zero.
        const words = Array.from({ length: 12 }, () => w(0));
        if (tokenId === LP_LIVE_TOKEN_ID) {
          words[2] = w(BigInt(LP_TOKEN0));
          words[3] = w(BigInt(LP_TOKEN1));
          words[4] = w(3000n);                          // 0.3% fee tier
          words[5] = twos(-60);                         // tickLower  (negative!)
          words[6] = twos(60);                          // tickUpper
          words[7] = w(LP_LIQUIDITY);
        }
        return { jsonrpc: "2.0", id: req.id, result: "0x" + words.join("") };
      }
      if (sel === "0x1698ee82") {                       // factory.getPool
        return { jsonrpc: "2.0", id: req.id, result: "0x" + w(BigInt(LP_POOL)) };
      }
      if (sel === "0x3850c7bd") {                       // pool.slot0()
        // √price = 1 → tick 0, inside the [-60, 60] range, so the position
        // holds both tokens.
        const words = Array.from({ length: 7 }, () => w(0));
        words[0] = w(2n ** 96n);
        return { jsonrpc: "2.0", id: req.id, result: "0x" + words.join("") };
      }
      if (sel === "0x313ce567") {                       // token.decimals()
        return { jsonrpc: "2.0", id: req.id, result: "0x" + w(18n) };
      }
      return { jsonrpc: "2.0", id: req.id, result: "0x" };
    };
    const out = reqs.map(answer);
    return J(batched ? out : out[0]);
  }

  // CoinGecko is "down" (429-style empty) for the whole test — the portfolio
  // must still be priced via the DefiLlama fallback tier.
  if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) { calls.coingecko++; return J({}); }
  if (new Set(["api.llama.fi", "coins.llama.fi"]).has(new URL(u).hostname)) {
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) {
      if (k === "coingecko:ethereum") coins[k] = { price: 3000, symbol: "ETH" };
      else if (k.endsWith("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")) coins[k] = { price: 1, symbol: "USDC" };
      // Both legs of the LP position at $1, so the expected value is
      // hand-computable from the position math alone.
      else if (k.toLowerCase().endsWith(LP_TOKEN0)) coins[k] = { price: 1, symbol: "LP0" };
      else if (k.toLowerCase().endsWith(LP_TOKEN1)) coins[k] = { price: 1, symbol: "LP1" };
    }
    return J({ coins });
  }
  if (new URL(u).hostname === "hub.snapshot.org") { calls.snapshot++; return J({ data: { votes: [] } }); }
  calls.other.push(u);
  return J({});
};

async function call(path) {
  const res = await worker.fetch(
    new Request(ORIGIN + path, { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
  return { status: res.status, json: await res.json() };
}

(async () => {
  // ---- portfolio
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, txlistChains: [], alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const p = await call("/api/portfolio?wallet=" + WALLET);
  check("GET /api/portfolio succeeds", p.json.success, p.json);
  check("portfolio defaults to the 5 Tier-1 chains", (p.json.chains || []).length === 5,
    (p.json.chains || []).map((c) => c.chain));
  check("native balance decoded", (p.json.positions || []).some((x) => x.symbol === "ETH" && x.amount === 1.5),
    (p.json.positions || []).slice(0, 3));
  check("ERC-20 balance decoded via balanceOf",
    (p.json.positions || []).some((x) => x.symbol === "USDC" && x.amount === 1000),
    (p.json.positions || []).slice(0, 3));
  check("no chain reported an error", (p.json.chains || []).every((c) => !c.errors),
    (p.json.chains || []).map((c) => c.errors).filter(Boolean));
  const portfolioSubrequests = calls.etherscan;

  // ---- wallet score
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, txlistChains: [], alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const s = await call("/api/wallet-score?wallet=" + WALLET);
  check("GET /api/wallet-score succeeds", s.json.success, s.json);
  check("score is in the FICO band", s.json.score >= 300 && s.json.score <= 850, s.json.score);
  check("all five pillars present", Object.keys(s.json.pillars || {}).length === 5, Object.keys(s.json.pillars || {}));
  check("portfolio pillar sees real data", s.json.pillars?.portfolio_health?.real === true,
    s.json.pillars?.portfolio_health);
  check("account_age pillar sees real data", s.json.pillars?.account_age?.real === true,
    s.json.pillars?.account_age);

  // Chain coverage must match the portfolio half of the same score.
  check("wallet-score stays inside the Tier-1 subrequest budget",
    calls.etherscan < 50, { etherscan: calls.etherscan, portfolioAlone: portfolioSubrequests });

  // ---- persistence + badge
  const row = await env.HEALTH_DB
    .prepare("SELECT wallet, score FROM health_scores ORDER BY computed_at DESC LIMIT 1").first();
  check("wallet-score persists a health_scores row", row && row.wallet === WALLET && row.score === s.json.score, row);

  const badge = await worker.fetch(new Request(ORIGIN + "/badge/" + WALLET + ".svg"), env, { waitUntil() {} });
  const svg = await badge.text();
  check("badge renders the persisted score", badge.status === 200 && svg.includes(String(s.json.score)),
    svg.slice(0, 160));

  // ---- coverage on the badge --------------------------------------------
  // The badge is the one public surface: a score computed from partial data
  // must not render identically to a fully-observed one. This wallet's scan
  // resolved four of five pillars (loan_reliability found nothing), so the
  // persisted row carries coverage 0.65 and the badge must say so.
  check("partial-coverage badge appends the observed-data share",
    svg.includes("65% data"), svg.match(/<text[^>]*>[^<]*<\/text>/g));
  const persistedCov = JSON.parse((await env.HEALTH_DB
    .prepare("SELECT source_json FROM health_scores WHERE wallet = ? ORDER BY computed_at DESC LIMIT 1")
    .bind(WALLET).first()).source_json);
  check("coverage persisted alongside the score", persistedCov.coverage === 0.65, persistedCov);
  check("pillar summaries persisted for the explanation endpoint",
    persistedCov.pillars &&
    Object.keys(persistedCov.pillars).length === 5 &&
    typeof persistedCov.pillars.account_age?.rationale === "string" &&
    persistedCov.pillars.loan_reliability?.real === false,
    persistedCov.pillars && Object.keys(persistedCov.pillars));

  // ---- cross-surface parity (#83) ----------------------------------------
  // One stored score must read the same everywhere it is shown: the API
  // payload that produced it, /history, the badge and the share card/page.
  // Each surface is read through worker.fetch against the same D1 row.
  {
    const api = { score: s.json.score, band: s.json.score_band, model: s.json.model, coverage: s.json.coverage };
    const bandLabel = BANDS.find((b) => b.key === api.band)?.label;
    const pct = Math.round(api.coverage * 100);
    const get = (p) => worker.fetch(new Request(ORIGIN + p, { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
    const hist = await (await get(`/api/health-score/${WALLET}/history?days=1`)).json();
    const last = hist.history?.[hist.history.length - 1];
    const badgeSvg = await (await get(`/badge/${WALLET}.svg`)).text();
    const cardSvgText = await (await get(`/card/${WALLET}.svg`)).text();
    const page = await (await get(`/share/${WALLET}`)).text();
    const surfaces = {
      api,
      history: last && { score: last.score, band: bandForScore(last.score), model: last.model },
      badge: { score: badgeSvg.includes(`>${api.score}<`), band: badgeSvg.includes(bandLabel), coverage: badgeSvg.includes(`${pct}% data`) },
      card: { score: cardSvgText.includes(`>${api.score}<`), band: cardSvgText.includes(`>${bandLabel}<`), model: cardSvgText.includes(`Model ${api.model}`), coverage: cardSvgText.includes(`Coverage ${pct}%`) },
      share: { title: page.includes(`DeFi credit score ${api.score} · ${bandLabel}`), coverage: page.includes(`on ${pct}% live on-chain data`) },
    };
    check("parity: the API payload carries score, band, model and partial coverage",
      Number.isInteger(api.score) && bandLabel && api.model === SCORE_MODEL_VERSION && api.coverage > 0 && api.coverage < 1, api);
    check("parity: API, history, badge and share card show the same score, band, model and coverage",
      surfaces.history?.score === api.score && surfaces.history.band === api.band && surfaces.history.model === api.model &&
      Object.values(surfaces.badge).every(Boolean) && Object.values(surfaces.card).every(Boolean) && Object.values(surfaces.share).every(Boolean),
      surfaces);

    // Negative: a newer stored row from another model is what every stored
    // surface shows, under its own model id. Today's model is never stamped
    // on it, and its band follows its own score.
    const OTHER = "0x00000000000000000000000000000000000000a7";
    const t0 = Date.now() - 60_000;
    await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
      .bind(OTHER, 735, JSON.stringify({ model: SCORE_MODEL_VERSION, coverage: 1, score_band: "excellent" }), t0).run();
    await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
      .bind(OTHER, 610, JSON.stringify({ model: "2026.05", coverage: 0.8, score_band: "excellent" }), t0 + 1000).run();
    const oh = await (await get(`/api/health-score/${OTHER}/history?days=1`)).json();
    const ol = oh.history?.[oh.history.length - 1];
    const ob = await (await get(`/badge/${OTHER}.svg`)).text();
    const oc = await (await get(`/card/${OTHER}.svg`)).text();
    check("parity: a newer row from another model shows as that model on history and the card, never as the current one",
      ol?.score === 610 && ol.model === "2026.05" && oc.includes("Model 2026.05") && !oc.includes(`Model ${SCORE_MODEL_VERSION}`),
      { last: ol, card: oc.match(/Model [0-9.]+/g) });
    check("parity: its band is derived from its score (Fair), not read back from a stale stored score_band",
      ob.includes("Fair") && !ob.includes("Excellent") && oc.includes(">Fair<") && bandForScore(610) === "fair" && ob.includes("80% data"),
      ob.match(/<text[^>]*>[^<]*<\/text>/g));
  }

  // A row written before coverage existed (no key) must render the plain
  // band label — unknown coverage is not zero coverage.
  const LEGACY = "0x00000000000000000000000000000000000000f0";
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
  ).bind(LEGACY, 700, JSON.stringify({ source: "wallet-score" }), Date.now()).run();
  const legacyBadge = await worker.fetch(new Request(ORIGIN + "/badge/" + LEGACY + ".svg"), env, { waitUntil() {} });
  const legacySvg = await legacyBadge.text();
  check("pre-coverage row renders the plain band, not a data suffix",
    legacyBadge.status === 200 && !legacySvg.includes("% data") && legacySvg.includes("700"),
    legacySvg.match(/<text[^>]*>[^<]*<\/text>/g));

  // Full coverage stays plain too — the suffix marks the exception, and a
  // malformed blob must not take the badge down.
  const FULLCOV = "0x00000000000000000000000000000000000000f1";
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
  ).bind(FULLCOV, 810, JSON.stringify({ coverage: 1 }), Date.now()).run();
  const fullSvg = await (await worker.fetch(new Request(ORIGIN + "/badge/" + FULLCOV + ".svg"), env, { waitUntil() {} })).text();
  check("full-coverage badge renders the plain band", !fullSvg.includes("% data") && fullSvg.includes("810"), null);
  const CORRUPT = "0x00000000000000000000000000000000000000f2";
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
  ).bind(CORRUPT, 640, "{not json", Date.now()).run();
  const corruptBadge = await worker.fetch(new Request(ORIGIN + "/badge/" + CORRUPT + ".svg"), env, { waitUntil() {} });
  const corruptSvg = await corruptBadge.text();
  check("a corrupt source_json still renders the badge (coverage just omitted)",
    corruptBadge.status === 200 && corruptSvg.includes("640") && !corruptSvg.includes("% data"),
    corruptBadge.status);

  // ---- band-threshold boundary: badge must agree with the score payload
  //
  // Regression test for the drift documented in worker/lib/score.js's BANDS
  // comment: the badge and the score payload used to redeclare 720/660/580
  // independently, and the dashboard had its own copy at 750/670/580 — the
  // same wallet could show a different band on its badge than on its score.
  // 720 is the exact floor of "excellent"; one point below it (719) must
  // fall to "good", proving the boundary itself — not just the interior of
  // a band — is shared correctly.
  check("BANDS floor for 'excellent' is exactly 720 (canonical value)",
    BANDS.find((b) => b.key === "excellent")?.floor === 720, BANDS);
  check("bandForScore(720) === 'excellent'", bandForScore(720) === "excellent", bandForScore(720));
  check("bandForScore(719) === 'good' (one point under the floor)",
    bandForScore(719) === "good", bandForScore(719));

  const BOUNDARY_WALLET = "0x00000000000000000000000000000000000000bb";
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 720, ?)"
  ).bind(BOUNDARY_WALLET, Date.now()).run();
  const boundaryBadge = await worker.fetch(
    new Request(ORIGIN + "/badge/" + BOUNDARY_WALLET + ".svg"), env, { waitUntil() {} });
  const boundarySvg = await boundaryBadge.text();
  // computeWalletScore uses the same bandForScore the badge does, so at the
  // exact floor both must land on the same label ("Excellent"), not one
  // rounding down to "Good" while the other reads the boundary inclusively.
  const expectedLabel = bandForScore(720)[0].toUpperCase() + bandForScore(720).slice(1);
  check("badge band at score=720 matches computeWalletScore's score_band ('excellent')",
    boundaryBadge.status === 200 && boundarySvg.includes(">" + expectedLabel + "<"),
    { expectedLabel, svg: boundarySvg.slice(0, 200) });

  // ---- latestScoreFor reads the blob field by field ------------------------
  //
  // source_json has two writers with two shapes, so a reader that trusts the
  // blob as a whole ("if it parsed, use it") breaks on every legacy row. Each
  // field is independently optional, and `model` in particular must degrade to
  // null rather than to the current version: a row produced by an unknown
  // older model stamped with today's is a fabrication, and it defeats the
  // reason the version is persisted at all.
  const { latestScoreFor } = await import("../worker/handlers/badge.js");
  const BLOB_CASES = [
    ["wallet-score shaped", JSON.stringify({ source: "wallet-score", model: "2026.11", coverage: 0.8, score_band: "good" }), 0.8, "2026.11"],
    ["legacy signals",      JSON.stringify({ aave: {}, uniswap: {} }),  null, null],
    ["corrupt",             "{not json",                                 null, null],
    ["null blob",           null,                                        null, null],
    ["model of the wrong type", JSON.stringify({ model: 12345 }),        null, null],
    ["model of the wrong shape", JSON.stringify({ model: "banana" }),    null, null],
    ["coverage out of range",  JSON.stringify({ coverage: 4, model: "2026.11" }), null, "2026.11"],
  ];
  for (let i = 0; i < BLOB_CASES.length; i++) {
    const [name, blob, wantCov, wantModel] = BLOB_CASES[i];
    const w = "0x000000000000000000000000000000000000e" + String(i).padStart(3, "0");
    await env.HEALTH_DB.prepare(
      "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?,?,?,?)"
    ).bind(w, 700, blob, Date.now()).run();
    const got = await latestScoreFor(env, w);
    check("latestScoreFor: a " + name + " blob yields coverage " + JSON.stringify(wantCov) +
      " and model " + JSON.stringify(wantModel),
      got && got.coverage === wantCov && got.model === wantModel, got);
  }
  check("latestScoreFor returns null for a wallet with no row",
    (await latestScoreFor(env, "0x000000000000000000000000000000000000eeee")) === null, null);

  // ---- a read that could not be made is not an empty history (#591) --------
  //
  // The badge used to turn three different facts into one picture: no row, no
  // database binding and a failed query all rendered "no scan yet" with a
  // 60-second shared cache lifetime. `null` now means only "read succeeded, no
  // row"; anything else is reported as unavailable and never cached.
  const { readLatestScore } = await import("../worker/handlers/badge.js");
  const NOROW = "0x000000000000000000000000000000000000eeee";
  const STATUS_HEADER = "x-defiscoring-data-status";
  const badgeFor = async (e, w) => {
    const res = await worker.fetch(new Request(ORIGIN + "/badge/" + w + ".svg"), e, { waitUntil() {} });
    const text = await res.text();
    return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"),
      marker: res.headers.get(STATUS_HEADER), label: (text.match(/aria-label="([^"]*)"/) || [])[1],
      title: (text.match(/<title>([^<]*)<\/title>/) || [])[1] };
  };
  const faultyDb = (how) => ({
    prepare(sql) {
      if (!/FROM health_scores/i.test(sql)) return env.HEALTH_DB.prepare(sql);
      if (how === "throws") throw new Error("synthetic D1 read failure");
      return { bind: () => ({ first: async () => { throw new Error("synthetic D1 rejection"); } }) };
    },
  });
  const emptyRead = await badgeFor(env, NOROW);
  check("badge: a successful read with no row says \"no scan yet\" with the 60-second cache",
    emptyRead.label === "DeFi Score — no scan yet" && emptyRead.cache === "public, max-age=60, s-maxage=60" && emptyRead.marker === null, emptyRead);
  const storedRead = await badgeFor(env, LEGACY);
  check("badge: a stored 700 reads back with the five-minute cache",
    storedRead.label === "DeFi Score 700 Good" && storedRead.cache === "public, max-age=300, s-maxage=300" && storedRead.marker === null, storedRead);
  for (const [name, db] of [["the read throws", faultyDb("throws")], ["the read rejects", faultyDb("rejects")], ["the database is not bound", undefined]]) {
    const broken = { ...env, HEALTH_DB: db };
    for (const [which, w] of [["a scored wallet", LEGACY], ["a wallet with no row", NOROW]]) {
      const got = await badgeFor(broken, w);
      check("badge: " + name + " for " + which + " — an SVG that says unavailable, not \"no scan yet\", in the label and the title alike",
        /^image\/svg\+xml/.test(got.type) && got.label === "DeFi Score — unavailable" && got.title === got.label, got);
      check("badge: " + name + " for " + which + " — not cacheable, and marked for a monitor",
        got.cache === "no-store" && got.marker === "unavailable", got);
    }
    const read = await readLatestScore(broken, LEGACY);
    check("readLatestScore: " + name + " — reported as unavailable, with no row", read.unavailable === true && read.row === null, read);
  }
  check("latestScoreFor: a missing binding is an error, not the null that means \"no row\"",
    await latestScoreFor({}, LEGACY).then(() => false, (e) => /HEALTH_DB/.test(e.message)), null);
  const okRead = await readLatestScore(env, LEGACY);
  check("readLatestScore: a working read returns the row and is not unavailable",
    okRead.unavailable === false && okRead.row && okRead.row.score === 700, okRead);
  const okEmpty = await readLatestScore(env, NOROW);
  check("readLatestScore: a working read with no row is null and is not unavailable",
    okEmpty.unavailable === false && okEmpty.row === null, okEmpty);
  const recovered = await badgeFor(env, LEGACY);
  check("badge: after the fault the same wallet reads 700 again with the normal cache header",
    recovered.label === "DeFi Score 700 Good" && recovered.cache === "public, max-age=300, s-maxage=300" && recovered.marker === null, recovered);

  /* ---- the ledger identity ------------------------------------------------
   *
   * worker/lib/score.js does:
   *
   *     base  = round(300 + Hs/100 * 550)
   *     total = base + Σ adjustment deltas
   *     score = clamp(total, 300, 850)
   *
   * The score page now renders that as a ledger, so every published payload
   * has to reconcile — otherwise a user reads a column of numbers that does
   * not add up to the number above it. Nothing pinned this before: `-150`
   * could have become `-100`, an adjustment could have been dropped from the
   * array while still moving the score, or the clamp could have been removed,
   * and every suite would still have passed.
   */
  const ADJ_DELTAS = {
    aave_safe_lender: 50, multichain_user: 30,
    liquidation_risk: -150, over_concentrated: -50,
  };
  function checkLedger(label, payload) {
    if (!payload || payload.scored === false) return;
    const adj = payload.adjustments || [];
    const base = Math.round(300 + (payload.raw_h_s / 100) * 550);
    const total = adj.reduce((sum, a) => sum + a.delta, base);
    const clamped = Math.max(300, Math.min(850, total));
    check(`ledger reconciles for ${label}: round(300 + ${payload.raw_h_s}*5.5) + Σdeltas, clamped === score`,
      clamped === payload.score, { base, deltas: adj.map((a) => a.delta), total, clamped, score: payload.score });
    check(`${label}: every adjustment is a known name with its documented delta`,
      adj.every((a) => ADJ_DELTAS[a.name] === a.delta),
      adj.map((a) => [a.name, a.delta]));
    check(`${label}: every adjustment carries a reason`,
      adj.every((a) => typeof a.reason === "string" && a.reason.length > 0),
      adj.map((a) => a.reason));
  }

  // ---- all-chain opt-in
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, txlistChains: [], alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const all = await call("/api/wallet-score?wallet=" + WALLET + "&tier=all");
  check("?tier=all is honoured end to end", all.json.success, all.json.error);

  const bad = await call("/api/wallet-score?wallet=0xnope");
  check("invalid address rejected", bad.status === 400, bad.json);

  // ---- honest unscored state for a wallet with no footprint
  const rowsBefore = (await env.HEALTH_DB
    .prepare("SELECT COUNT(*) c FROM health_scores").first()).c;
  const es = await call("/api/wallet-score?wallet=" + EMPTY_WALLET);
  check("empty wallet returns scored:false (not a fabricated number)",
    es.json.success && es.json.scored === false && es.json.score === null &&
    es.json.reason === "no_onchain_history", es.json);
  check("unscored payload still explains what was checked",
    !!es.json.explanation && Object.keys(es.json.pillars || {}).length === 5,
    { explanation: es.json.explanation });
  const rowsAfter = (await env.HEALTH_DB
    .prepare("SELECT COUNT(*) c FROM health_scores").first()).c;
  check("unscored result is not persisted to health_scores",
    rowsAfter === rowsBefore, { rowsBefore, rowsAfter });

  // ---- Compound V3 folded into loan reliability -------------------------
  // Regression: pillarLoanReliability only matched protocol === 'aave-v3',
  // so a wallet managing a Compound borrow scored as if it had never
  // borrowed at all (real:false, neutral 50).
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const b = await call("/api/wallet-score?wallet=" + BORROWER);
  const lr = b.json.pillars?.loan_reliability;
  check("Compound-only borrower is scored, not treated as no lending history",
    b.json.success && lr?.real === true, lr);
  check("Compound borrow yields an Aave-comparable health factor",
    Math.abs((lr?.lowestHealthFactor ?? 0) - EXPECTED_HF) < 1e-9,
    { got: lr?.lowestHealthFactor, expected: EXPECTED_HF });
  check("derived health factor lands in the same band as an Aave HF of 2.55",
    lr?.value === 85, lr?.value);
  check("Compound collateral is valued from Comet's own price feed",
    lr?.totalCollateralUsd === COMET_WETH_AMOUNT * COMET_WETH_PRICE, lr?.totalCollateralUsd);
  check("Compound borrow counts toward total debt",
    lr?.totalDebtUsd === COMET_BORROW_USD, lr?.totalDebtUsd);
  check("rationale names the protocol the risk came from",
    /Compound V3/.test(lr?.rationale || ""), lr?.rationale);
  check("pillar reports which protocols it saw",
    Array.isArray(lr?.protocols) && lr.protocols.includes("Compound V3"), lr?.protocols);
  check("collateral is not double-counted across chains",
    lr?.totalCollateralUsd === COMET_WETH_AMOUNT * COMET_WETH_PRICE,
    { chains: 5, got: lr?.totalCollateralUsd });
  check("only held collateral assets cost a price lookup",
    calls.cometPrice === 1, calls.cometPrice);
  // Cloudflare's free plan allows 50 subrequests per invocation. This scan was
  // at 48 before Morpho Blue, and Morpho discovery costs one getLogs per chain
  // that cannot be avoided (it publishes no on-chain index of a user's
  // markets), so it is limited to the chains in MORPHO_SCAN_CHAINS. The exact
  // ceiling is asserted, not just "< 50": a silent drift to 49 would leave the
  // next protocol with nothing and would surface as a broken scan in
  // production rather than a failed test here.
  check("borrower stays inside the subrequest budget", calls.etherscan < 50, calls.etherscan);
  // 46, not 49: userBasic gates each Comet market (one read when empty, one
  // per side when not), which saves a read per market and pays for the two
  // base-price reads (#189). Base is not asked for Uniswap positions either:
  // its position manager has another address, which is not read yet.
  check("the scan's remaining subrequest headroom is known, not assumed",
    calls.etherscan === 46, { got: calls.etherscan, budget: 50,
      note: "Morpho discovery on ethereum only; widening it needs headroom first" });
  check("the borrowed base token is priced once, from the market's own feed (#189)",
    calls.cometBasePrice === 1, calls.cometBasePrice);
  {
    const comp = (b.json.pillars?.loan_reliability?.unpricedDebtPositions);
    check("a priced Compound borrow is not reported as unpriced debt", comp === 0, comp);
  }

  // ---- pillar-level banding, both protocols on one scale -----------------
  const aaveRow = (hf, coll = 10000, debt = 5000) => ({ protocols: [{
    protocol: "aave-v3", hasPosition: true, healthFactor: hf, collateralUsd: coll, debtUsd: debt }] });
  const compRow = (hf, borrow = 5000, coll = 15000) => ({ protocols: [{
    protocol: "compound-v3", hasPosition: true, borrowUsd: borrow, supplyUsd: 0,
    collateralUsd: coll, healthFactor: hf }] });

  check("identical health factors score identically across protocols",
    pillarLoanReliability([aaveRow(1.4)]).value === pillarLoanReliability([compRow(1.4)]).value,
    { aave: pillarLoanReliability([aaveRow(1.4)]).value, compound: pillarLoanReliability([compRow(1.4)]).value });
  check("the riskier of the two protocols sets the score",
    pillarLoanReliability([aaveRow(3.5), compRow(1.1)]).value === 20,
    pillarLoanReliability([aaveRow(3.5), compRow(1.1)]));
  check("a liquidatable Compound position scores zero",
    pillarLoanReliability([compRow(0.9)]).value === 0, pillarLoanReliability([compRow(0.9)]).value);

  const saver = pillarLoanReliability([{ protocols: [{
    protocol: "compound-v3", hasPosition: true, supplyUsd: 2500, borrowUsd: 0 }] }]);
  check("Compound supply with no debt is the saver case", saver.real === true && saver.value === 80, saver);
  check("saver rationale names Compound", /Compound V3/.test(saver.rationale), saver.rationale);

  const both = pillarLoanReliability([aaveRow(2.5, 10000, 0), { protocols: [{
    protocol: "compound-v3", hasPosition: true, supplyUsd: 2500, borrowUsd: 0 }] }]);
  check("saver rationale names both protocols when both are present",
    /Aave V3/.test(both.rationale) && /Compound V3/.test(both.rationale), both.rationale);

  // Debt we can see but cannot assess must not be scored as if it were safe.
  const blind = pillarLoanReliability([{ protocols: [{
    protocol: "compound-v3", hasPosition: true, supplyUsd: 0, borrowUsd: 8000,
    collateralUsd: null, healthFactor: null }] }]);
  check("unreadable Compound collateral is neutral, not a guess",
    blind.real === true && blind.value === 50 && blind.unassessableDebtUsd === 8000, blind);
  check("unreadable collateral is stated in the rationale",
    /could not be read/.test(blind.rationale), blind.rationale);

  const none = pillarLoanReliability([]);
  check("no lending anywhere still reads real:false and names every protocol checked",
    none.real === false && /Aave V3, Spark, Compound V3 or Morpho Blue/.test(none.rationale), none);

  // ---- Spark folded into loan reliability --------------------------------
  // Spark is an Aave V3 fork with an unchanged Pool ABI, so its positions
  // must flow through the same branch as Aave's — same bands, only the label
  // differs. A wallet that borrows exclusively on Spark used to score
  // real:false neutral 50, exactly the gap Compound had before it.
  const sparkRow = (hf, coll = 20000, debt = 9000) => [{ protocols: [{
    protocol: "spark", hasPosition: true, healthFactor: hf,
    collateralUsd: coll, debtUsd: debt }] }];
  const sp = pillarLoanReliability(sparkRow(1.4));
  check("a Spark borrower is scored, not treated as no lending history",
    sp.real === true && sp.value === 40, sp);
  check("Spark and Aave land in the same band at the same health factor",
    sp.value === pillarLoanReliability([{ protocols: [{
      protocol: "aave-v3", hasPosition: true, healthFactor: 1.4,
      collateralUsd: 20000, debtUsd: 9000 }] }]).value, sp.value);
  check("Spark is named in the rationale and protocol list",
    /Spark/.test(sp.rationale) && sp.protocols.includes("Spark") &&
    sp.lowestHealthFactorProtocol === "Spark", sp);
  const sparkAndAave = pillarLoanReliability([
    ...sparkRow(2.6),
    { protocols: [{ protocol: "aave-v3", hasPosition: true, healthFactor: 1.1,
      collateralUsd: 5000, debtUsd: 4000 }] },
  ]);
  check("the riskier protocol still sets the band with Spark in the mix",
    sparkAndAave.value === 20 && sparkAndAave.lowestHealthFactorProtocol === "Aave V3",
    sparkAndAave);

  // End to end: a wallet whose only footprint is a Spark borrow must be
  // scored (the honest-score gate counts the position as real signal), with
  // the pillar reading the health factor off Spark's pool.
  const sw = await call("/api/wallet-score?wallet=" + SPARK_WALLET);
  const slr = sw.json.pillars?.loan_reliability;
  check("Spark-only wallet is scored end to end",
    sw.json.scored === true && slr?.real === true, { scored: sw.json.scored, slr });
  check("Spark HF read from the pool and banded like Aave's",
    slr?.lowestHealthFactor === 1.8 && slr?.value === 65, slr);
  check("end-to-end rationale names Spark",
    /Spark/.test(slr?.rationale || "") && slr?.lowestHealthFactorProtocol === "Spark", slr?.rationale);
  // ---- model versioning --------------------------------------------------
  check("scored payload carries the model version",
    s.json.model === SCORE_MODEL_VERSION, { got: s.json.model, expected: SCORE_MODEL_VERSION });
  check("unscored payload carries the model version too",
    es.json.model === SCORE_MODEL_VERSION, { got: es.json.model, expected: SCORE_MODEL_VERSION });

  const persisted = await env.HEALTH_DB
    .prepare("SELECT source_json FROM health_scores WHERE wallet = ? ORDER BY computed_at DESC LIMIT 1")
    .bind(WALLET).first();
  let blob = null;
  try { blob = JSON.parse(persisted?.source_json || "null"); } catch { /* asserted below */ }
  check("persisted row records the model inside source_json",
    blob?.model === SCORE_MODEL_VERSION, { got: blob?.model, expected: SCORE_MODEL_VERSION });

  // The history endpoint must surface it, and must not fall over on rows
  // written before versioning existed (no `model` key) or on a corrupt blob.
  const HIST = "0x00000000000000000000000000000000000000c1";
  const now = Date.now();
  const seed = async (offsetMs, score, sourceJson) => env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, " +
    "governance, account_age, raw_h_s, source_json, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(HIST, score, 50, 50, 50, 50, 50, sourceJson, now - offsetMs).run();

  await seed(3 * 86400000, 700, JSON.stringify({ source: "wallet-score", score_band: "good" }));   // pre-versioning
  await seed(2 * 86400000, 710, "{not valid json");                                                 // corrupt
  await seed(1 * 86400000, 720, JSON.stringify({ source: "wallet-score", model: "2026.07" }));
  await seed(0,             730, JSON.stringify({ source: "wallet-score", model: SCORE_MODEL_VERSION }));

  const hist = await call("/api/health-score/" + HIST + "/history");
  const rows = hist.json.history || [];
  check("history endpoint returns every row despite a corrupt source_json",
    hist.json.success && rows.length === 4, { count: rows.length, error: hist.json.error });
  check("history is ordered oldest first", rows.map((r) => r.score).join(",") === "700,710,720,730",
    rows.map((r) => r.score));
  check("history surfaces the model for versioned rows",
    rows[2]?.model === "2026.07" && rows[3]?.model === SCORE_MODEL_VERSION,
    rows.map((r) => r.model));
  check("pre-versioning row reports model null, not undefined or a guess",
    rows[0]?.model === null, { got: rows[0]?.model });
  check("corrupt source_json degrades to null instead of throwing",
    rows[1]?.model === null && rows[1]?.score === 710, rows[1]);
  check("history does not leak the raw source_json blob",
    rows.every((r) => !("source_json" in r)), Object.keys(rows[0] || {}));
  // ---- multichain account age -------------------------------------------
  // Regression: pillarAccountAge hardcoded chainid=1, so this wallet's two
  // years of Base history were invisible and it scored 25/100 as "brand new"
  // on a pillar carrying 15% of the composite.
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, txlistChains: [], other: [] };
  const bw = await call("/api/wallet-score?wallet=" + BASE_WALLET);
  const ag = bw.json.pillars?.account_age;
  check("Base-only history is found, not read as a new wallet",
    ag?.real === true && ag?.firstTxAt != null, ag);
  check("age comes from the Base first tx",
    Math.abs((ag?.ageDays ?? 0) - BASE_AGE_DAYS) <= 1, ag?.ageDays);
  check("a two-year-old Base wallet scores the 1-3 year band, not the <30d band",
    ag?.value === 85, { value: ag?.value, ageDays: ag?.ageDays });
  check("the rationale names the chain the age came from",
    /Base/.test(ag?.rationale || ""), ag?.rationale);
  check("firstTxChain is reported", ag?.firstTxChain === "Base", ag?.firstTxChain);

  // Exactly one first-tx lookup per Tier-1 chain, no more.
  const tier1Ids = ["1", "10", "42161", "8453", "137"];
  const uniqueTxlistChains = [...new Set(calls.txlistChains)].sort();
  check("queries every Tier-1 chain for first-tx",
    tier1Ids.slice().sort().every((c) => uniqueTxlistChains.includes(c)),
    uniqueTxlistChains);
  check("first-tx costs exactly 5 subrequests, one per Tier-1 chain",
    calls.txlistChains.length === 5, calls.txlistChains);
  check("Base wallet stays inside the subrequest budget", calls.etherscan < 50, calls.etherscan);

  // The wallet has no balances anywhere, so age is what keeps it scorable —
  // it must not fall through the honest-score gate as "no on-chain history".
  check("a Base-native wallet with age but no balances is still scored",
    bw.json.scored === true && typeof bw.json.score === "number", 
    { scored: bw.json.scored, score: bw.json.score, reason: bw.json.reason });

  // Second call: the cached timestamp means no repeat first-tx lookups.
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, txlistChains: [], other: [] };
  const bw2 = await call("/api/wallet-score?wallet=" + BASE_WALLET);
  const ag2 = bw2.json.pillars?.account_age;
  check("cached first-tx costs zero further lookups",
    calls.txlistChains.length === 0, calls.txlistChains);
  check("cached age matches the uncached age", ag2?.ageDays === ag?.ageDays,
    { cached: ag2?.ageDays, fresh: ag?.ageDays });
  check("cache hit is flagged and keeps the chain name",
    ag2?.cached === true && ag2?.firstTxChain === "Base", ag2);

  // Oldest across chains wins, not first-to-answer or most-recent.
  const mw = await call("/api/wallet-score?wallet=" + MULTI_WALLET);
  const mag = mw.json.pillars?.account_age;
  check("with history on two chains the OLDEST first-tx wins",
    Math.abs((mag?.ageDays ?? 0) - MULTI_BASE_AGE_DAYS) <= 1,
    { ageDays: mag?.ageDays, base: MULTI_BASE_AGE_DAYS, ethereum: MULTI_ETH_AGE_DAYS });
  check("the oldest chain is the one named",
    mag?.firstTxChain === "Base", { firstTxChain: mag?.firstTxChain, rationale: mag?.rationale });
  check("bridging to Ethereum later does not reset the wallet's age",
    (mag?.ageDays ?? 0) > MULTI_ETH_AGE_DAYS, mag?.ageDays);

  // A total lookup failure grades our infrastructure, not the wallet — it
  // must stay neutral rather than scoring as a brand-new address.
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, txlistChains: [], other: [] };
  const fw = await call("/api/wallet-score?wallet=" + FAIL_WALLET);
  const fag = fw.json.pillars?.account_age;
  check("first-tx lookups all failing yields neutral 50, not an age of zero",
    fag?.real === false && fag?.value === 50, fag);
  check("the failed-lookup rationale says that no chain answered and that the age is unknown",
    fag?.rationale === "No chain gave this wallet's transaction history. The age is unknown — neutral score.", fag?.rationale);
  // A busy explorer is asked twice more, one chain after the other, and no more than that.
  check("a failed lookup is not cached as a result",
    JSON.stringify(calls.txlistChains) === JSON.stringify([...tier1Ids, ...tier1Ids, ...tier1Ids]), calls.txlistChains);

  // "No history yet" must not be cached: it is the one answer that can change
  // to something else within the TTL.
  const f1 = await call("/api/wallet-score?wallet=" + FRESH_WALLET);
  check("a wallet with no history reads as observed-empty",
    f1.json.pillars?.account_age?.real === true &&
    f1.json.pillars?.account_age?.firstTxAt === null,
    f1.json.pillars?.account_age);
  freshScans = 1;  // the wallet now has an Ethereum transaction
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, txlistChains: [], other: [] };
  const f2 = await call("/api/wallet-score?wallet=" + FRESH_WALLET);
  check("a later scan re-queries instead of serving a cached 'no history'",
    calls.txlistChains.length === 5, calls.txlistChains);
  check("newly-acquired history is picked up, not frozen at age zero",
    Math.abs((f2.json.pillars?.account_age?.ageDays ?? -1) - FRESH_AGE_DAYS) <= 1,
    f2.json.pillars?.account_age);

  // Distinguishing "no history" from "lookup failed" — the pillar must not
  // score an outage as a brand-new wallet.
  const NOHIST = "0x00000000000000000000000000000000000000ee";
  const nh = await call("/api/wallet-score?wallet=" + NOHIST);
  check("a wallet with no history on any chain is observed, not neutral",
    nh.json.pillars?.account_age?.real === true &&
    nh.json.pillars?.account_age?.value === 20,
    nh.json.pillars?.account_age);

  // ---- score coverage ----------------------------------------------------
  const pl = s.json.pillars || {};
  const expectedCoverage = Number(
    [["loan_reliability", 0.35], ["portfolio_health", 0.25], ["liquidity_provision", 0.15],
     ["governance", 0.10], ["account_age", 0.15]]
      .reduce((sum, [k, w]) => sum + (pl[k]?.real ? w : 0), 0).toFixed(4));
  check("scored payload reports coverage",
    typeof s.json.coverage === "number", s.json.coverage);
  check("coverage is the summed weight of pillars with real data",
    s.json.coverage === expectedCoverage,
    { got: s.json.coverage, expected: expectedCoverage,
      real: Object.fromEntries(Object.entries(pl).map(([k, v]) => [k, v.real])) });
  check("this wallet is the mixed real/estimated case, not all-or-nothing",
    s.json.coverage > 0 && s.json.coverage < 1, s.json.coverage);
  check("coverage stays within 0..1", s.json.coverage >= 0 && s.json.coverage <= 1, s.json.coverage);
  check("mixed pillar set yields 0.65 coverage", s.json.coverage === 0.65,
    { coverage: s.json.coverage,
      real: Object.entries(pl).filter(([, v]) => v.real).map(([k]) => k) });
  check("the one estimated pillar is loan_reliability, worth .35",
    pl.loan_reliability?.real === false && pl.loan_reliability?.weight === 0.35,
    { real: pl.loan_reliability?.real, weight: pl.loan_reliability?.weight });

  // ---- coverageOf across every real/estimated combination ----------------
  // Exhaustive rather than sampled: with 5 pillars there are only 32 states,
  // and exactly one of them (loan_reliability + governance) is the float-drift
  // case the rounding guard exists for. A spot-check would likely miss it.
  const keys = Object.keys(PILLAR_WEIGHTS);
  const drifty = [];
  let allSubsetsClean = true;
  for (let mask = 0; mask < 32; mask++) {
    const pillars = {};
    let raw = 0;
    keys.forEach((k, i) => {
      const real = !!(mask & (1 << i));
      pillars[k] = { real };
      if (real) raw += PILLAR_WEIGHTS[k];
    });
    const got = coverageOf(pillars);
    if (Math.abs(got - raw) > 1e-9 || !Number.isInteger(Math.round(got * 10000)) ||
        got !== Number(got.toFixed(4))) allSubsetsClean = false;
    if (got !== raw) drifty.push({ mask, raw, got });
  }
  check("coverageOf is drift-free for all 32 pillar combinations", allSubsetsClean, drifty);
  check("the known float-drift combination is corrected",
    coverageOf({ loan_reliability: { real: true }, governance: { real: true } }) === 0.45,
    { got: coverageOf({ loan_reliability: { real: true }, governance: { real: true } }),
      unrounded: 0.35 + 0.10 });
  check("all pillars real is exactly 1",
    coverageOf(Object.fromEntries(keys.map((k) => [k, { real: true }]))) === 1);
  check("no pillars real is exactly 0",
    coverageOf(Object.fromEntries(keys.map((k) => [k, { real: false }]))) === 0);
  check("coverageOf tolerates a missing/degenerate pillar map",
    coverageOf({}) === 0 && coverageOf(null) === 0 && coverageOf(undefined) === 0);
  check("PILLAR_WEIGHTS sums to 1",
    Number(Object.values(PILLAR_WEIGHTS).reduce((a, b) => a + b, 0).toFixed(4)) === 1,
    Object.values(PILLAR_WEIGHTS));
  check("coverage weights match the weights published in the pillars",
    Object.entries(pl).reduce((sum, [, v]) => sum + (v.weight || 0), 0).toFixed(4) === "1.0000",
    Object.entries(pl).map(([k, v]) => [k, v.weight]));
  // ---- Uniswap V3: live positions, not NFT count -------------------------
  // Regression: getUniV3LpCount was a balanceOf on the position manager, so
  // a wallet holding three closed positions scored as a three-position LP.
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const lp = await getUniV3LpCount(ALCHEMY_CHAIN, { ALCHEMY_KEY: "stub" }, LP_WALLET);
  check("holds 3 position NFTs", lp.lpCount === LP_NFT_COUNT, lp);
  check("only the position with liquidity counts as active",
    lp.activeLpCount === 1, { activeLpCount: lp.activeLpCount, lpCount: lp.lpCount });
  check("all 3 positions were actually read", lp.positionsRead === 3, lp.positionsRead);
  check("hasPosition follows the live count, not the NFT count",
    lp.hasPosition === true, lp);
  check("not flagged truncated below the 20-position cap",
    lp.lpCountTruncated === false, lp.lpCountTruncated);
  // Reading AND valuing costs a FIXED number of HTTP subrequests:
  //   1 balanceOf + 1 tokenOfOwnerByIndex batch + 1 positions batch
  //   + 1 getPool batch + 1 slot0 batch + 1 decimals batch = 6
  // The RPC-call count grows with positions; the HTTP count does not. That is
  // the property worth guarding — on a 50-subrequest budget, per-position HTTP
  // would blow the whole invocation on one chain.
  const LP_HTTP_BUDGET = 6;
  check("reading and valuing positions costs a fixed number of HTTP subrequests",
    calls.alchemyHttp === LP_HTTP_BUDGET, { http: calls.alchemyHttp, rpcCalls: calls.alchemyCalls });
  check("the per-position reads are batched, not serial",
    calls.alchemyCalls > calls.alchemyHttp && calls.alchemyCalls >= 1 + LP_NFT_COUNT * 2,
    { http: calls.alchemyHttp, rpcCalls: calls.alchemyCalls });

  // ---- value, not count --------------------------------------------------
  // The defect this replaces: a wallet holding twenty dust NFTs outscored a
  // wallet holding one seven-figure position, because only the count was read.
  check("the live position carries a USD value, not just a count",
    typeof lp.lpValueUsd === "number" && lp.lpValueUsd > 0, lp.lpValueUsd);
  check("only the position with liquidity is valued",
    lp.lpValuedCount === 1, { valued: lp.lpValuedCount, unvalued: lp.lpUnvaluedCount });
  // Derived independently of the implementation. At √P = 1 inside [-60, 60]:
  //   √upper = 1.0001^(60/2) = 1.0001^30,  √lower = 1.0001^-30
  //   amount0 = L(1/√P − 1/√upper) = L(1 − 1.0001^-30)
  //   amount1 = L(√P − √lower)     = L(1 − 1.0001^-30)   ← symmetric here
  // Both legs priced at $1 with 18 decimals.
  const expectedLeg = (Number(LP_LIQUIDITY) * (1 - Math.pow(1.0001, -30))) / 1e18;
  check("the valuation matches the position math",
    Math.abs(lp.lpValueUsd - expectedLeg * 2) < expectedLeg * 0.02,
    { got: lp.lpValueUsd, expected: expectedLeg * 2 });
  // The sharp edge: tickLower is negative in this fixture. Read unsigned it
  // becomes ~1e77, the range degenerates, and the value silently collapses.
  check("negative ticks are read signed, so the position does not value at zero",
    lp.lpValueUsd > 1, lp.lpValueUsd);

  // Without an Alchemy key there is no batch endpoint, so the raw count
  // stands — but the pillar must say so rather than implying it is live.
  calls = { etherscan: 0, coingecko: 0, snapshot: 0, cometPrice: 0, alchemyHttp: 0, alchemyCalls: 0, other: [] };
  const lpNoKey = await getUniV3LpCount(ALCHEMY_CHAIN, { ETHERSCAN_API_KEY: "stub" }, LP_WALLET);
  // On Base and BNB Chain, Uniswap V3 is at other addresses. Both used to be asked at
  // the Ethereum address, where there is no contract, and "0x" was read as no positions.
  {
    const before = calls.alchemyHttp + calls.etherscan;
    const rows = await Promise.all(["base", "bnb"].map((id) => getUniV3LpCount({ ...ALCHEMY_CHAIN, id }, { ALCHEMY_KEY: "stub", ETHERSCAN_API_KEY: "stub" }, LP_WALLET)));
    check("Base and BNB Chain: nobody asks the wrong address, and the row says the chain was not checked",
      calls.alchemyHttp + calls.etherscan === before && rows.every((r) => r.unknown === true && r.reason === "chain_not_scanned" && !("lpCount" in r)), rows);
    const none = await getUniV3LpCount({ ...ALCHEMY_CHAIN, id: "gnosis" }, { ALCHEMY_KEY: "stub" }, LP_WALLET);
    check("a chain without these contracts still reads as not deployed", none.deployed === false && !none.unknown, none);
  }
  check("without Alchemy the raw NFT count still comes back",
    lpNoKey.lpCount === LP_NFT_COUNT, lpNoKey);
  check("without Alchemy the active count is null, not a guessed zero",
    lpNoKey.activeLpCount === null, lpNoKey);
  check("without Alchemy no batch calls are made", calls.alchemyHttp === 0, calls.alchemyHttp);

  // ---- pillar prefers activeLpCount --------------------------------------
  const chainRow = (row) => [{ protocols: [{ protocol: "uniswap-v3-lp", ...row }] }];

  // A chain without an answer about the count is named, and never read as "none".
  const lpRow = (chain, row) => ({ chain: chain.toLowerCase(), chainName: chain, protocols: [{ protocol: "uniswap-v3-lp", deployed: true, hasPosition: false, ...row }] });
  const says = (...rows) => pillarLiquidityProvision(rows).rationale;
  const same = ({ rationale, ...rest }) => JSON.stringify(rest);
  const zero = lpRow("Ethereum", { lpCount: 0 }), failedCount = lpRow("Base", { lpCountFailed: true }), noNode = lpRow("Polygon", { lpCountUnread: true });
  check("LP sentence: every chain answered, none found", says(zero) === "No Uniswap V3 LP positions found — neutral score.", says(zero));
  check("LP sentence: a chain without an answer is named",
    says(zero, failedCount, noNode) === "No Uniswap V3 LP positions found where they could be read; positions on Base and Polygon could not be read — neutral score.", says(zero, failedCount, noNode));
  check("LP sentence: nobody answered, so nothing is said to be missing", says(failedCount, { chain: "polygon", chainName: "Polygon", protocols: [], error: "x" }) === "Uniswap V3 LP positions on Base and Polygon could not be read — neutral score.",
    says(failedCount, { chain: "polygon", chainName: "Polygon", protocols: [], error: "x" }));
  check("LP sentence: a chain without Uniswap is no answer beside one that failed",
    says(lpRow("Base", { deployed: false }), lpRow("Polygon", { lpCountFailed: true })) === "Uniswap V3 LP positions on Polygon could not be read — neutral score.", says(lpRow("Base", { deployed: false }), lpRow("Polygon", { lpCountFailed: true })));
  check("LP sentence: closed positions beyond the first 20 are not said to be empty",
    says(lpRow("Ethereum", { lpCount: 30, activeLpCount: 0, lpCountTruncated: true })) === "30 Uniswap V3 position NFT(s) held, but none of those checked (the first 20 per chain) hold liquidity — neutral score.", says(lpRow("Ethereum", { lpCount: 30, activeLpCount: 0, lpCountTruncated: true })));

  {
    // Lending and balances: the same rule, and only the sentence differs.
    const lend = (chain, ...rows) => ({ chain: chain.toLowerCase(), chainName: chain, protocols: rows });
    const loan = (...rows) => pillarLoanReliability(rows), none = { protocol: "aave-v3", deployed: true, hasPosition: false }, dead = { protocol: "spark", error: "x" };
    const LENDING = "Aave V3, Spark, Compound V3 or Morpho Blue";
    for (const [name, rows, want] of [
      ["all answered", [lend("Ethereum", none)], `No ${LENDING} positions found across any chain — neutral score.`],
      ["one without an answer", [lend("Ethereum", none), lend("Base", none, dead)], `No ${LENDING} positions found where they could be read; not every position on Base could be read — neutral score.`],
      ["a read that broke off", [lend("Ethereum", none), lend("Base", { ...none, readFailed: true })], `No ${LENDING} positions found where they could be read; not every position on Base could be read — neutral score.`],
      ["no answer at all", [{ chain: "base", chainName: "Base", protocols: [], error: "x" }, lend("Polygon", dead, { protocol: "compound-v3", deployed: false })], "Aave V3, Spark, Compound V3 and Morpho Blue positions on Base and Polygon could not be read — neutral score."],
    ]) check(`lending sentence, ${name}`, loan(...rows).rationale === want && same(loan(...rows)) === same(loan(lend("Ethereum", none))), loan(...rows));
    const saver = { protocol: "aave-v3", deployed: true, hasPosition: true, collateralUsd: 500, debtUsd: 0, healthFactor: null };
    check("lending sentence, a supplier: no debt is only said of what was read",
      loan(lend("Ethereum", saver)).rationale === "Aave V3 supplier with no outstanding debt." &&
      loan(lend("Ethereum", saver), lend("Base", dead)).rationale === "Aave V3 supplier; no debt found where it could be read. Not every position on Base could be read." &&
      same(loan(lend("Ethereum", saver), lend("Base", dead))) === same(loan(lend("Ethereum", saver))), loan(lend("Ethereum", saver), lend("Base", dead)));
    const held = (chain, o = {}) => ({ chain: chain.toLowerCase(), chainName: chain, tokens: [], errors: [], totalFiat: 0, ...o }), broke = { errors: [{ source: "erc20", message: "x" }] };
    const worth = (...chains) => pillarPortfolioHealth({ success: true, portfolioFiat: 0, chains });
    for (const [name, got, want] of [
      ["empty", worth(held("Ethereum")), "No portfolio value detected — neutral score."],
      ["one chain without an answer", worth(held("Ethereum"), held("Base", broke)), "No portfolio value detected where balances could be read; not every balance on Base could be read — neutral score."],
      ["no chain in full", worth(held("Ethereum", broke), held("Base", broke)), "Token balances on Ethereum and Base could not be read in full — neutral score."],
      ["tokens without a price", worth(held("Ethereum", { tokens: [{ priceStatus: "unpriced" }] })), "Tokens found, but no price for them could be read — neutral score."],
      ["no answer", pillarPortfolioHealth({ success: false }), "Token balances could not be read — neutral score."],
    ]) check(`balances sentence, ${name}`, got.rationale === want && same(got) === same(worth(held("Ethereum"))), got);
  }
  const some = lpRow("Ethereum", { hasPosition: true, lpCount: 1, activeLpCount: 1, lpValueUsd: 5000, lpValuedCount: 1 });
  check("LP sentence: a value read on some chains says which are not in it", /across 1 chain\(s\), .* Positions on Base could not be read, so they are not counted\.$/.test(says(some, failedCount)), says(some, failedCount));
  check("only the sentence differs: value, flag and counts are those of the chains that answered",
    same(pillarLiquidityProvision([zero, failedCount])) === same(pillarLiquidityProvision([zero])) && same(pillarLiquidityProvision([some, failedCount])) === same(pillarLiquidityProvision([some])));

  const live1of3 = pillarLiquidityProvision(chainRow(
    { lpCount: 3, activeLpCount: 1, positionsRead: 3, lpCountTruncated: false }));
  check("pillar scores the live count, not the NFT count",
    live1of3.lpCount === 1 && live1of3.value === 50,
    { lpCount: live1of3.lpCount, value: live1of3.value });
  check("pillar says how many NFTs were discounted",
    /2 further position NFT\(s\) hold no liquidity/.test(live1of3.rationale), live1of3.rationale);
  check("the same wallet scored on raw NFT count would have ranked higher",
    pillarLiquidityProvision(chainRow({ lpCount: 3 })).value > live1of3.value,
    { byNftCount: pillarLiquidityProvision(chainRow({ lpCount: 3 })).value, byLive: live1of3.value });

  const allClosed = pillarLiquidityProvision(chainRow(
    { lpCount: 4, activeLpCount: 0, positionsRead: 4, lpCountTruncated: false }));
  check("a wallet whose positions are all closed is not an LP",
    allClosed.real === false && allClosed.value === 50, allClosed);
  check("all-closed is reported as observed, not as 'never provided liquidity'",
    /none currently hold liquidity/.test(allClosed.rationale), allClosed.rationale);

  const unresolved = pillarLiquidityProvision(chainRow({ lpCount: 3, activeLpCount: null }));
  check("unresolved counts still score, using the raw count",
    unresolved.real === true && unresolved.lpCount === 3, unresolved);
  check("unresolved counts are labelled as possibly including closed positions",
    /may include closed positions/.test(unresolved.rationale), unresolved.rationale);
  check("unresolved pillar does not claim a verified active count",
    unresolved.activeLpCount === null, unresolved.activeLpCount);

  const truncatedPillar = pillarLiquidityProvision(chainRow(
    { lpCount: 40, activeLpCount: 20, positionsRead: 20, lpCountTruncated: true }));
  check("a truncated enumeration is reported as a floor",
    /floor/.test(truncatedPillar.rationale), truncatedPillar.rationale);

  // ---- every scored payload the suite produced must reconcile ------------
  for (const [label, payload] of [
    ["the main wallet", s.json], ["the borrower", b.json], ["the Spark wallet", sw.json],
    ["the Base wallet", bw.json], ["the multichain wallet", mw.json], ["the failed-lookup wallet", fw.json],
  ]) checkLedger(label, payload);

  // Both clamp ends, computed the way score.js computes them. The reachable
  // pre-clamp range is [195, 920] — Hs bottoms out at 17.25 and tops out at
  // 98.25, deltas span -200..+80 — so the clamp is load-bearing at both ends,
  // and the ceiling is the easy one to reach.
  const clampTo = (n) => Math.max(300, Math.min(850, n));
  check("the ceiling bites: a top wallet with both bonuses exceeds 850 before clamping",
    Math.round(300 + (98.25 / 100) * 550) + 50 + 30 === 920 && clampTo(920) === 850, null);
  check("the floor bites: a liquidated, concentrated wallet falls under 300 before clamping",
    Math.round(300 + (17.25 / 100) * 550) - 150 - 50 === 195 && clampTo(195) === 300, null);

  globalThis.fetch = realFetch;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
