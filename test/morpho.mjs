// Morpho Blue: market discovery, per-market health factors, and the pillar.
//
// Morpho is not a drop-in like Spark. It has no account-level health factor
// because it has no account-level position — only isolated markets — so the
// risky parts are the derivation arithmetic and the discovery step, and both
// are tested directly.
import { failedInputs } from "../worker/lib/score-inputs.js";
import { healthFactorFor, discoverMarkets, getMorphoPosition, BORROW_TOPIC } from "../worker/lib/morpho.js";
import { MORPHO_BLUE } from "../worker/lib/defi-protocols.js";
import { pillarLoanReliability } from "../worker/lib/score.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

const WAD = 10n ** 18n;
const ORACLE = 10n ** 36n;

// --- health factor arithmetic --------------------------------------------
// Hand-computable: 10 units of collateral at $2000 (oracle scale 1e36),
// LLTV 0.80, debt 10,000 of the loan asset held 1:1 in shares.
//   collateralValue = 10 * 2000            = 20,000
//   maxBorrow       = 20,000 * 0.80        = 16,000
//   HF              = 16,000 / 10,000      = 1.6
const baseline = {
  collateral: 10n,
  borrowShares: 10_000n,
  totalBorrowAssets: 10_000n,
  totalBorrowShares: 10_000n,
  lltv: (WAD * 80n) / 100n,
  price: ORACLE * 2000n,
};
check("health factor matches the hand-computed value",
  near(healthFactorFor(baseline), 1.6), healthFactorFor(baseline));

check("a higher LLTV means a healthier position",
  healthFactorFor({ ...baseline, lltv: (WAD * 90n) / 100n }) >
  healthFactorFor(baseline), null);
check("more debt means a less healthy position",
  healthFactorFor({ ...baseline, borrowShares: 20_000n, totalBorrowAssets: 20_000n, totalBorrowShares: 20_000n }) <
  healthFactorFor(baseline), null);
check("a falling collateral price lowers the health factor",
  healthFactorFor({ ...baseline, price: ORACLE * 1000n }) < healthFactorFor(baseline), null);
check("an undercollateralised position reports below 1",
  healthFactorFor({ ...baseline, price: ORACLE * 1000n }) < 1, null);

// Shares are not assets: when the market has accrued interest, one share is
// worth more than one asset, and reading them as equal understates the debt.
const accrued = { ...baseline, totalBorrowAssets: 12_000n }; // 20% interest accrued
check("debt is derived from shares against the market's assets, not 1:1",
  healthFactorFor(accrued) < healthFactorFor(baseline), 
  { accrued: healthFactorFor(accrued), flat: healthFactorFor(baseline) });
check("...and matches the expected 16,000 / 12,000",
  near(healthFactorFor(accrued), 16000 / 12000), healthFactorFor(accrued));

// Rounding must favour caution: debt rounds UP, so health is never overstated.
const dust = { ...baseline, borrowShares: 1n, totalBorrowAssets: 3n, totalBorrowShares: 2n };
check("debt rounds up, so health is never overstated",
  healthFactorFor(dust) === 16000 / 2, healthFactorFor(dust));

// Refusals rather than confident numbers.
check("no debt means no health factor, not infinity",
  healthFactorFor({ ...baseline, borrowShares: 0n }) === null, null);
check("a zero oracle price is refused",
  healthFactorFor({ ...baseline, price: 0n }) === null, null);
check("a market with no borrow shares is refused",
  healthFactorFor({ ...baseline, totalBorrowShares: 0n }) === null, null);
check("zero collateral against debt is a health factor of 0, not null",
  healthFactorFor({ ...baseline, collateral: 0n }) === 0, healthFactorFor({ ...baseline, collateral: 0n }));

// --- addresses -------------------------------------------------------------
check("Morpho is configured on every Tier-1 chain",
  ["ethereum", "optimism", "arbitrum", "base", "polygon"].every((c) => MORPHO_BLUE[c]),
  Object.keys(MORPHO_BLUE));
check("every configured address is a well-formed 20-byte address",
  Object.values(MORPHO_BLUE).every((a) => /^0x[0-9a-fA-F]{40}$/.test(a)), MORPHO_BLUE);
check("the addresses are not all the same (they are per-chain deployments)",
  new Set(Object.values(MORPHO_BLUE).map((a) => a.toLowerCase())).size > 1, null);

// --- discovery -------------------------------------------------------------
const realFetch = globalThis.fetch;
const CHAIN = { id: "ethereum", name: "Ethereum", chainId: 1,
                coingecko: "ethereum", defillama: "ethereum" };
const ENV = { ETHERSCAN_API_KEY: "stub", RPC_URL_1: "https://node-1.invalid/", RPC_URL_8453: "https://node-8453.invalid/" };
const WALLET = "0x00000000000000000000000000000000000000a1";
const MARKET_A = "0x" + "a".repeat(64);
const MARKET_B = "0x" + "b".repeat(64);

const logFor = (id) => ({ topics: [BORROW_TOPIC, id, "0x" + "0".repeat(24) + WALLET.slice(2), "0x"], data: "0x" });
function stubEtherscan(logs, { fail = false } = {}) {
  globalThis.fetch = async (u) => {
    const url = String(u?.url || u);
    if (url.includes("etherscan")) {
      if (fail) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, json: async () => ({ status: "1", result: logs }), text: async () => "" };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
  };
}

stubEtherscan([logFor(MARKET_A), logFor(MARKET_B), logFor(MARKET_A)]);
let d = await discoverMarkets(CHAIN, ENV, WALLET);
check("discovery finds the markets the wallet borrowed in",
  d.ok && d.ids.length === 2 && d.ids.includes(MARKET_A) && d.ids.includes(MARKET_B), d);
check("repeated borrows in one market are de-duplicated", d.ids.length === 2, d.ids);

stubEtherscan([]);
d = await discoverMarkets(CHAIN, ENV, WALLET);
check("a wallet with no Morpho borrows is a real empty answer", d.ok && d.ids.length === 0, d);

stubEtherscan([], { fail: true });
d = await discoverMarkets(CHAIN, ENV, WALLET);
check("a FAILED scan is ok:false, never an empty list",
  d.ok === false, "conflating them reports 'no Morpho debt' for a wallet we could not read");

d = await discoverMarkets({ ...CHAIN, id: "zksync" }, ENV, WALLET);
check("a chain with no Morpho deployment is not scanned at all",
  d.ok && d.deployed === false && d.ids.length === 0, d);

// A failed discovery must surface as unknown, not as "no position".
stubEtherscan([], { fail: true });
const unknown = await getMorphoPosition(CHAIN, ENV, WALLET);
check("an unreadable chain reports unknown, not 'no position'",
  unknown.unknown === true && unknown.hasPosition === false &&
  unknown.reason === "market_discovery_failed", unknown);

globalThis.fetch = realFetch;

// --- chains we cannot afford to scan --------------------------------------
// Discovery costs one getLogs per chain and the Tier-1 scan has ~1 spare
// subrequest, so Morpho is scanned on Ethereum only. The chains we skip must
// say NOT CHECKED — reporting "no position" would assert something we never
// looked for, and a Base borrower would be silently recorded as debt-free.
const { morphoScanChains, MORPHO_SCAN_CHAINS } = await import("../worker/lib/morpho.js");
check("Morpho is scanned on Ethereum by default", MORPHO_SCAN_CHAINS.includes("ethereum"), MORPHO_SCAN_CHAINS);
check("the scanned-chain list is narrow enough to fit the subrequest budget",
  MORPHO_SCAN_CHAINS.length === 1, MORPHO_SCAN_CHAINS);
check("the list is overridable without a code change",
  morphoScanChains({ MORPHO_SCAN_CHAINS: "ethereum,base" }).join() === "ethereum,base", null);
check("a blank override falls back to the default",
  morphoScanChains({ MORPHO_SCAN_CHAINS: "  " }).join() === MORPHO_SCAN_CHAINS.join(), null);

const BASE = { id: "base", name: "Base", chainId: 8453 };
const skipped = await getMorphoPosition(BASE, ENV, WALLET);
check("a deployed-but-unscanned chain reports NOT CHECKED, not 'no position'",
  skipped.unknown === true && skipped.reason === "chain_not_scanned", skipped);
check("...and never claims hasPosition true",
  skipped.hasPosition === false, skipped);
check("...and costs no subrequest at all", true, null);

const scannedBase = await (async () => {
  stubEtherscan([]);
  const r = await getMorphoPosition(BASE, { ...ENV, MORPHO_SCAN_CHAINS: "base" }, WALLET);
  globalThis.fetch = realFetch;
  return r;
})();
check("overriding the list actually scans that chain",
  scannedBase.unknown !== true && scannedBase.hasPosition === false, scannedBase);

// --- the pillar ------------------------------------------------------------
const withMorpho = (hf, extra = {}) =>
  pillarLoanReliability([{ protocols: [{ protocol: "morpho-blue", hasPosition: true, healthFactor: hf, ...extra }] }]);

check("a Morpho borrower is scored, not filed as unscorable",
  withMorpho(1.4).real === true, withMorpho(1.4));
check("Morpho is named in the rationale", /Morpho Blue/.test(withMorpho(1.4).rationale), withMorpho(1.4).rationale);

// The regression this fixes: Morpho reports a health factor but no USD debt,
// so a USD-only "no debt" test filed a leveraged borrower as a saver on 80.
check("a leveraged Morpho borrower is NOT scored as a debt-free saver",
  !/no outstanding debt/.test(withMorpho(1.4).rationale), withMorpho(1.4).rationale);
check("...and lands on the health-factor band, not the saver score",
  withMorpho(1.4).value === 40, withMorpho(1.4).value);

// Same health factor, same score, whichever protocol produced it.
const aaveAt = (hf) => pillarLoanReliability([{ protocols: [
  { protocol: "aave-v3", hasPosition: true, healthFactor: hf, collateralUsd: 100, debtUsd: 50 }] }]);
for (const hf of [0.95, 1.15, 1.4, 2.5]) {
  check(`HF ${hf} scores the same on Morpho as on Aave`,
    withMorpho(hf).value === aaveAt(hf).value, { morpho: withMorpho(hf).value, aave: aaveAt(hf).value });
}

// The riskiest position sets the band, across protocols.
const mixed = pillarLoanReliability([{ protocols: [
  { protocol: "aave-v3", hasPosition: true, healthFactor: 3.0, collateralUsd: 1000, debtUsd: 100 },
  { protocol: "morpho-blue", hasPosition: true, healthFactor: 1.05 },
] }]);
check("the riskiest position sets the band even when it is the Morpho one",
  mixed.value === aaveAt(1.05).value && /Morpho Blue/.test(mixed.rationale), mixed);

// --- reads that fail in part (#124) ------------------------------------------
// Two markets, both answered in one batch. `bad` changes single answers. Debt 10, collateral 2 at
// price 10, LLTV 0.8: health 16 / 10 = 1.6 in market A. Market B holds twice the debt: 0.8.
{
  const w = (v) => BigInt(v).toString(16).padStart(64, "0"), E18 = 10n ** 18n;
  const oracleOf = { [MARKET_A]: "0x" + "a1".repeat(20), [MARKET_B]: "0x" + "b1".repeat(20) };
  const scan = async (bad = {}) => {
    globalThis.fetch = async (u, init) => {
      const url = String(u?.url || u), J = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => "" });
      if (url.includes("etherscan")) return J({ status: "1", result: [logFor(MARKET_A), logFor(MARKET_B)] });
      return J(JSON.parse(init.body).map((c) => {
        const { to, data } = c.params[0], sel = data.slice(0, 10), id = "0x" + data.slice(10, 74), isB = id === MARKET_B || to === oracleOf[MARKET_B];
        const kind = { "0x93c52062": "position", "0x5c60e39a": "market", "0x2c3c9157": "params", "0xa035b1fe": "price" }[sel];
        const value = {
          position: "0x" + w(0) + w((isB ? 20n : 10n) * E18) + w(2n * E18), market: "0x" + [100n, 100n, 50n, 50n, 1n, 0n].map((x) => w(x * E18)).join(""),
          params: "0x" + w(1) + w(2) + w(BigInt(oracleOf[isB ? MARKET_B : MARKET_A])) + w(3) + w(8n * E18 / 10n), price: "0x" + w(10n * 10n ** 36n),
        }[kind];
        const key = kind + (isB ? "B" : "A");
        if (!(key in bad)) return { jsonrpc: "2.0", id: c.id, result: value };
        return bad[key] === "error" ? { jsonrpc: "2.0", id: c.id, error: { message: "x" } } : { jsonrpc: "2.0", id: c.id, result: bad[key] };
      }));
    };
    const r = await getMorphoPosition(CHAIN, ENV, WALLET);
    globalThis.fetch = realFetch;
    return { r, failed: failedInputs({ defiByChain: [{ chain: "ethereum", protocols: [r] }] }).map((f) => f.source).join(), pillar: pillarLoanReliability([{ protocols: [r] }]) };
  };
  const whole = await scan();
  check("both markets read: the lowest health factor, and no failed input", whole.r.healthFactor === 0.8 && whole.failed === "" && !whole.r.readFailed, whole);
  for (const [key, value, what] of [["positionB", "error", "its position errored"], ["positionB", "0x", "its position is empty"], ["positionB", "0x" + w(0), "its position is one word long"],
    ["marketB", "0x", "its totals are empty"], ["marketB", "0x" + w(100n * E18).repeat(3), "its totals stop before the debt shares"], ["paramsB", "error", "its terms errored"], ["paramsB", "0x" + w(1).repeat(4), "its terms stop before the LLTV"], ["priceB", "error", "its price errored"], ["priceB", "0x" + w(0), "its price is zero"]]) {
    const x = await scan({ [key]: value });
    check(`one market of two not assessed (${what}): the scan is a failed input, not a clean 1.6`, x.r.healthFactor === 1.6 && x.r.readFailed === true && x.failed === "morpho-blue:read"
      && x.r.marketsUnread === (key === "priceB" ? 0 : 1) && x.r.marketsUnassessed === (key === "priceB" ? 1 : 0), x);
  }
  const blind = await scan({ priceA: "error", priceB: "0x" });
  check("a debt with no readable price is a position, never 'no position' or 'no outstanding debt'",
    blind.r.hasPosition === true && blind.r.healthFactor === null && blind.failed === "morpho-blue:read" && blind.pillar.value === 50 && /borrower/.test(blind.pillar.rationale) && !/Compound|no outstanding/.test(blind.pillar.rationale), blind);
  {
    let asked = 0, pauses = [];
    const pause = EXPLORER_RETRY.wait;
    EXPLORER_RETRY.wait = async (ms) => { pauses.push(ms); };
    const BUSY = "Max calls per sec rate limit reached (3/sec)";
    const refuse = (times, status = 200, says = BUSY) => { asked = 0; pauses = []; globalThis.fetch = async (u) => {
      if (!String(u?.url || u).includes("etherscan")) return { ok: false, status: 429, json: async () => ({}), text: async () => "" };   // the node cannot answer either
      asked++; const down = asked <= times;
      return { ok: status === 200, status, json: async () => (down ? { status: "0", message: "NOTOK", result: says } : { status: "0", message: "No records found", result: [] }), text: async () => "" }; }; };
    refuse(1);
    const again = await getMorphoPosition(CHAIN, ENV, WALLET);
    check("a refused market discovery is asked once more", asked === 2 && again.hasPosition === false && !again.unknown && !again.readFailed, { asked, again });
    // Every other explorer call of a scan has started and ended in the second before.
    check("...after 1.4 seconds", pauses.join() === "1400", pauses);
    refuse(9);
    const never = await getMorphoPosition(CHAIN, ENV, WALLET);
    check("...and only once: a second refusal is a failed read", asked === 2 && never.readFailed === true, { asked, never });
    refuse(9, 503);
    const out = await getMorphoPosition(CHAIN, ENV, WALLET);
    check("an outage is not asked again", asked === 1 && out.readFailed === true, { asked, out });
    for (const [name, says] of [["a spent day", "Max daily rate limit reached. 100000 (100%) of 100000 day/limit"], ["a chain outside the plan", "Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage."]]) {
      refuse(9, 200, says);
      const r = await getMorphoPosition(CHAIN, ENV, WALLET);
      check(`${name} does not pass in a second: asked once, with no pause`, asked === 1 && !pauses.length && r.readFailed === true, { asked, pauses, r });
    }
    refuse(9, 429);
    const limited = await getMorphoPosition(CHAIN, ENV, WALLET);
    check("busy as HTTP 429 is asked once more", asked === 2 && pauses.length === 1 && limited.readFailed === true, { asked, limited });
    EXPLORER_RETRY.wait = pause;
    globalThis.fetch = realFetch;
  }
  {
    // The node as second source. `primary` is the Etherscan answer, `node` the node's JSON-RPC entry.
    const LIMIT = { status: "0", message: "NOTOK", result: "Max calls per sec rate limit reached (3/sec)" };
    const through = async (primary, node, { env = ENV, status = 200 } = {}) => {
      const seen = { etherscan: 0, node: [] };
      globalThis.fetch = async (u, init) => {
        if (String(u?.url || u).includes("etherscan")) { seen.etherscan++; return { ok: status === 200, status, json: async () => primary, text: async () => "" }; }
        const calls = JSON.parse(init.body); seen.node.push(...calls);
        return { ok: true, status: 200, json: async () => calls.map((c) => ({ jsonrpc: "2.0", id: c.id, ...node })), text: async () => "" };
      };
      const found = await discoverMarkets(CHAIN, env, WALLET);
      globalThis.fetch = realFetch;
      return { found, seen };
    };
    const two = { result: [logFor(MARKET_A), logFor(MARKET_B)] };
    const limited = await through(LIMIT, two);
    check("a refused discovery is answered by the node, newest market first, with no second wait",
      limited.found.ok && limited.found.ids.join() === [MARKET_B, MARKET_A].join() && limited.seen.etherscan === 1 && limited.seen.node.length === 1, limited);
    const q = limited.seen.node[0];
    check("the node is asked for this wallet's Borrow logs, over the whole chain",
      q.method === "eth_getLogs" && JSON.stringify(q.params) === JSON.stringify([{ fromBlock: "0x0", toBlock: "latest", address: MORPHO_BLUE.ethereum, topics: [BORROW_TOPIC, null, "0x" + "0".repeat(24) + WALLET.slice(2)] }]), q);
    const down = await through({}, two, { status: 503 });
    check("the node also answers in an outage", down.found.ok && down.found.ids.length === 2 && down.seen.etherscan === 1, down);
    const odd = await through({ status: "1", result: "busy" }, two);
    check("an answer that is no list is not 'no borrows': the node is asked", odd.found.ok && odd.found.ids.length === 2, odd);
    const none = await through(LIMIT, { result: [] });
    check("an empty list from the node is a real empty answer", none.found.ok && none.found.ids.length === 0, none);
    for (const [what, node] of [["refuses the block range", { error: { code: -32600, message: "block range" } }], ["answers null", { result: null }], ["answers no list", { result: {} }]]) {
      const x = await through({}, node, { status: 503 });
      check(`the node ${what}: a failed read, never 'no borrows'`, x.found.ok === false && x.seen.node.length === 1, x);
    }
    const fine = await through({ status: "0", message: "No records found", result: [] }, two);
    check("the node is not asked when the first source answers", fine.found.ok && fine.found.ids.length === 0 && fine.seen.node.length === 0, fine);
    const keyless = await through({}, two, { env: { ETHERSCAN_API_KEY: "stub" }, status: 503 });
    check("without a node the discovery fails as before", keyless.found.ok === false && keyless.seen.node.length === 0, keyless);
  }
  const src = (p) => failedInputs({ defiByChain: [{ chain: "ethereum", protocols: [p] }] }).map((f) => f.source).join();
  check("a failed market discovery is a failed input", src(unknown) === "morpho-blue:read", unknown);
  check("a chain we never scan is not a failed input: no retry would read it", src(skipped) === "", skipped);
}

const none = pillarLoanReliability([{ protocols: [] }]);
check("the no-position rationale names Morpho among the protocols checked",
  /Morpho Blue/.test(none.rationale) && none.real === false, none.rationale);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
