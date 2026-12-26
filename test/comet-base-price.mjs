// Compound v3 base-token valuation (#189).
//
// A Comet position is denominated in the market's base token (USDC for every
// market configured today). It used to be valued at $1 a token. It is now
// valued at the price the market itself uses — getPrice(baseTokenPriceFeed()) —
// and when that price cannot be read the position is reported unpriced: token
// amounts kept, USD values null, never a par fallback.
//
// Fixture-only: fetch is stubbed per scenario and no request leaves the
// process. Run: node test/comet-base-price.mjs
import { KV } from "./d1.mjs";
import { getCompoundV3Positions } from "../worker/lib/defi.js";
import { COMPOUND_V3_MARKETS } from "../worker/lib/defi-protocols.js";
import { CHAINS_BY_ID } from "../worker/lib/chains.js";
import { failedInputs } from "../worker/lib/score-inputs.js";
import { pillarLoanReliability } from "../worker/lib/score.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const chain = CHAINS_BY_ID.ethereum;
const MARKET = COMPOUND_V3_MARKETS.ethereum[0].address.toLowerCase();
const WALLET = "0x00000000000000000000000000000000000000c3";
const BFEED = "0x" + "44".repeat(20);
const CFEED = "0x" + "55".repeat(20);
const CWETH = "0x" + "66".repeat(20);
const w = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, "0");
const R = (hex) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: hex }),
  { headers: { "content-type": "application/json" } });
const addrWord = (a) => "0".repeat(24) + a.slice(2);

// One fixture market. `principal` is userBasic's signed principal; `base` is
// the base feed's answer (null = the feed read fails, 0 = the feed answers 0).
function stub({ principal, amount, base, feedFails = false, only = {} }) {
  const seen = [];
  globalThis.fetch = async (input) => {
    const u = new URL(String(input?.url || input));
    if (u.origin !== "https://api.etherscan.io") throw new Error("unexpected host " + u.origin);
    const q = u.searchParams;
    const to = (q.get("to") || "").toLowerCase();
    const d = q.get("data") || "";
    const sel = d.slice(0, 10);
    seen.push(sel);
    if (to !== MARKET) return R("0x" + w(0));
    const planted = only[sel]?.(d);                                                        // one answer replaced
    if (planted !== undefined) return planted === null ? new Response("bad gateway", { status: 502 }) : R(planted);
    switch (sel) {
      case "0xdc4abafd": return R("0x" + w(principal) + w(0).repeat(4));                 // userBasic
      case "0x70a08231": return R("0x" + w(principal > 0n ? amount : 0n));                // balanceOf
      case "0x374c49b4": return R("0x" + w(principal < 0n ? amount : 0n));                // borrowBalanceOf
      case "0xe7dad6bd": return feedFails ? new Response("bad gateway", { status: 502 })
                                          : R("0x" + addrWord(BFEED));                   // baseTokenPriceFeed
      case "0x41976e09": {                                                                // getPrice(feed)
        const feed = "0x" + d.slice(34, 74);
        if (feed === BFEED) return base == null ? new Response("bad gateway", { status: 502 })
                                                : R("0x" + w(BigInt(Math.round(base * 1e8))));
        return R("0x" + w(3000n * 10n ** 8n));                                             // collateral at $3000
      }
      case "0xa46fe83b": return R("0x" + w(1));                                           // numAssets
      case "0xc8c7fe6b": return R("0x" + w(0) + addrWord(CWETH) + addrWord(CFEED)          // getAssetInfo(0)
        + w(10n ** 18n) + w(8n * 10n ** 17n) + w(85n * 10n ** 16n) + w(0));
      case "0x2b92a07d": return R("0x" + w(2n * 10n ** 18n) + w(0));                      // userCollateral: 2 WETH
      case "0x042e02cf": return R("0x" + w(0));                                           // isLiquidatable
      default: return R("0x" + w(0));
    }
  };
  return seen;
}

const env = () => ({ ETHERSCAN_API_KEY: "stub", DEFI_CACHE: new KV() });
const USDC = (n) => BigInt(n) * 10n ** 6n;

// 1. Priced borrow at par-ish ($1.00): USD = amount × observed price.
{
  stub({ principal: -USDC(4000), amount: USDC(4000), base: 1.0 });
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check("priced borrow: priced is true", p.priced === true, p);
  check("priced borrow: borrowUsd = amount × observed price", p.borrowUsd === 4000 * 1.0, p.borrowUsd);
  check("priced borrow: the price and its source are reported",
    p.basePriceUsd === 1 && p.basePriceSource === "comet:getPrice(baseTokenPriceFeed)", p);
  check("priced borrow: no price error", p.priceError === undefined, p.priceError);
}

// 2. Depeg: the base token trades at $0.98. Face value would say 4000.
{
  stub({ principal: -USDC(4000), amount: USDC(4000), base: 0.98 });
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check("depeg: borrow is valued at the observed $0.98, not par",
    Math.abs(p.borrowUsd - 3920) < 1e-9, p.borrowUsd);
  check("depeg: the health factor uses the observed debt value",
    Math.abs(p.healthFactor - (2 * 3000 * 0.85) / 3920) < 1e-9, p.healthFactor);
  check("depeg: netUsd follows the observed price", Math.abs(p.netUsd + 3920) < 1e-9, p.netUsd);
}

// 3. Supplier at a depeg: supply side uses the same observed price.
{
  const seen = stub({ principal: USDC(1000), amount: USDC(1000), base: 1.02 });
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check("supplier: supplyUsd = amount × observed price", Math.abs(p.supplyUsd - 1020) < 1e-9, p.supplyUsd);
  check("supplier: only the supply side is read (userBasic gate)",
    seen.includes("0x70a08231") && !seen.includes("0x374c49b4"), seen);
}

// 4. The feed read fails: unpriced, never $1.
for (const [label, opts] of [["feed address unreadable", { feedFails: true, base: 1 }],
                             ["price read fails", { base: null }],
                             ["price reads zero", { base: 0 }]]) {
  stub({ principal: -USDC(4000), amount: USDC(4000), ...opts });
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check(`${label}: position reported unpriced`, p.priced === false && p.priceError === "base_price_unavailable", p);
  check(`${label}: USD values are null, not par`, p.borrowUsd === null && p.netUsd === null, p);
  check(`${label}: token amount is still reported`, p.borrowAmount === 4000, p.borrowAmount);

  const defiByChain = [{ chain: "ethereum", protocols: [p] }];
  const failed = failedInputs({ defiByChain });
  check(`${label}: score inputs name compound-v3:price as failed`,
    failed.some((f) => f.input === "defi" && f.source === "compound-v3:price"), failed);
  const lr = pillarLoanReliability(defiByChain);
  check(`${label}: unpriced debt is not scored as a debt-free supplier (80)`, lr.value !== 80, lr);
  check(`${label}: the pillar counts the unpriced debt position`, lr.unpricedDebtPositions === 1, lr);
}

// 5. Empty market: one read, no price lookup.
{
  const seen = stub({ principal: 0n, amount: 0n, base: 1 });
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check("empty market: no position, priced (nothing to value)", p.hasPosition === false && p.priced === true, p);
  check("empty market: costs one read and no price lookup",
    seen.length === 1 && seen[0] === "0xdc4abafd", seen);
}

// 6. userBasic unreadable: falls back to reading both balances.
{
  const seen = [];
  globalThis.fetch = async (input) => {
    const d = new URL(String(input?.url || input)).searchParams.get("data") || "";
    seen.push(d.slice(0, 10));
    if (d.startsWith("0xdc4abafd")) return new Response("bad gateway", { status: 502 });
    return R("0x" + w(0));
  };
  const [p] = await getCompoundV3Positions(chain, env(), WALLET);
  check("userBasic failure: both balances are still read",
    seen.includes("0x70a08231") && seen.includes("0x374c49b4"), seen);
  check("userBasic failure with zero balances: no position", p.hasPosition === false, p);
}

// 7. The feed address is cached; the price is not.
{
  const e = env();
  stub({ principal: -USDC(10), amount: USDC(10), base: 1 });
  await getCompoundV3Positions(chain, e, WALLET);
  const seen = stub({ principal: -USDC(10), amount: USDC(10), base: 0.5 });
  const [p] = await getCompoundV3Positions(chain, e, WALLET);
  check("second scan reuses the cached feed address", !seen.includes("0xe7dad6bd"), seen);
  check("second scan reads a fresh price", p.basePriceUsd === 0.5, p.basePriceUsd);
}

// 8. A read that did not answer is a failed input, never a zero balance or a lower health factor (#124).
{
  const run = async (only, e = env()) => {
    stub({ principal: -USDC(1000), amount: USDC(1000), base: 1, only });
    const [p] = await getCompoundV3Positions(chain, e, WALLET);
    return { p, failed: failedInputs({ defiByChain: [{ chain: "ethereum", protocols: [p] }] }).map((f) => f.source).join(), pillar: pillarLoanReliability([{ protocols: [p] }]) };
  };
  const ok = await run({});
  check("every read answered: health factor 2 × 3000 × 0.85 / 1000 = 5.1, no failed input", ok.p.healthFactor === 5.1 && ok.failed === "", ok);
  const gone = await run({ "0x374c49b4": () => null });
  check("an unread borrow balance is a failed input", gone.p.readFailed === true && gone.failed === "compound-v3:read", gone);
  stub({ principal: USDC(1000), amount: USDC(1000), base: 1, only: { "0x70a08231": () => null } });
  const [unseen] = await getCompoundV3Positions(chain, env(), WALLET);
  check("an unread supply balance is marked too", unseen.hasPosition === false && unseen.readFailed === true, unseen);
  // Two collateral assets: the wallet holds 2 WETH of each. Losing one would halve the health factor.
  const SECOND = "0x" + "77".repeat(20);
  const two = { "0xa46fe83b": () => "0x" + w(2), "0xc8c7fe6b": (d) => "0x" + w(0) + addrWord(BigInt("0x" + d.slice(10, 74)) ? SECOND : CWETH) + addrWord(CFEED) + w(10n ** 18n) + w(8n * 10n ** 17n) + w(85n * 10n ** 16n) + w(0) };
  check("two assets read: 10.2", (await run(two)).p.healthFactor === 10.2);
  for (const [what, only] of [["balance", { "0x2b92a07d": (d) => (d.toLowerCase().includes("77".repeat(20)) ? null : undefined) }], ["price", { "0x41976e09": (d) => (d.includes(CFEED.slice(2)) ? null : undefined) }], ["price of zero", { "0x41976e09": (d) => (d.includes(CFEED.slice(2)) ? "0x" + w(0) : undefined) }]]) {
    const x = await run({ ...two, ...only });
    check(`collateral with an unread ${what}: no health factor, a failed input, a neutral pillar`, x.p.healthFactor === null && x.p.collateralUsd === null && x.failed === "compound-v3:collateral" && x.pillar.value === 50, x);
  }
  const liq = await run({ ...two, "0x2b92a07d": () => null, "0x042e02cf": () => "0x" + w(1) });
  check("the protocol's own 'liquidatable' still counts when collateral is unread, and the read is still named", liq.p.healthFactor === 0.99 && liq.pillar.value === 0 && liq.failed === "compound-v3:collateral", liq);
  const e = env();
  const half = await run({ ...two, "0xc8c7fe6b": (d) => (BigInt("0x" + d.slice(10, 74)) ? null : two["0xc8c7fe6b"](d)) }, e);
  const next = await run(two, e);
  check("an asset list read in part is not used and not cached: the next scan is whole", half.p.healthFactor === null && half.failed === "compound-v3:collateral" && next.p.healthFactor === 10.2, [half.p, next.p]);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
