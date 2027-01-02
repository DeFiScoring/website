// The airdrop-spam filter of the portfolio, in both directions: a real token
// that looks like spam is kept, by chain and contract only, and a copy of it or
// a phishing token is still dropped. Then the count of what was left out, from
// the providers to the API answer and the line on the portfolio page.
//
// The token rows are public contracts, as read from the chain. Their sources
// are in docs/data-contracts/spam-filter-allowlist.md. Balances and prices are
// synthetic.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { isLikelySpamToken, dropSpamTokens, LEGIT_OVERRIDES } from "../worker/lib/spam-filter.js";
import { getErc20Balances, hiddenTokenCount } from "../worker/lib/providers.js";
import { handlePortfolio, hiddenSummary } from "../worker/handlers/portfolio.js";
import { pillarPortfolioHealth } from "../worker/lib/score.js";
import { CHAINS } from "../worker/lib/chains.js";
import { KV } from "./d1.mjs";

let failed = 0, total = 0;
function check(name, ok, detail) {
  total++;
  if (!ok) failed++;
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

const ALLOWED = JSON.parse(readFileSync(new URL("./fixtures/spam-filter/allowed.json", import.meta.url))).tokens;
const COPY = "0x" + "ab".repeat(20);
const LURES = [
  { name: "Visit yearn-claim.com to claim", symbol: "YFI" },
  { name: "ether.fi airdrop: claim now", symbol: "ETHFI" },
  { name: "$ 5000 Reward at t.me/crvusd", symbol: "crvUSD" },
  { name: "https://curve-bonus.fi", symbol: "3Crv" },
  { name: "Free voucher", symbol: "GIFT" },
  { name: "USDC", symbol: "🎁USDC" },
];

// ---- the list itself -------------------------------------------------------
{
  const key = (t) => `${t.chainId}:${t.contract}`;
  eq("the allowed contracts are exactly the ones in the fixture, with the same decimals",
    [...LEGIT_OVERRIDES].map(([k, d]) => `${k} ${d}`).sort(), ALLOWED.map((t) => `${key(t)} ${t.decimals}`).sort());
  check("every key is a scanned chain and a lower-case contract",
    [...LEGIT_OVERRIDES.keys()].every((k) => /^\d+:0x[0-9a-f]{40}$/.test(k) && CHAINS.some((c) => c.chainId === Number(k.split(":")[0]))), [...LEGIT_OVERRIDES.keys()]);
  const doc = readFileSync(new URL("../docs/data-contracts/spam-filter-allowlist.md", import.meta.url), "utf8").toLowerCase();
  eq("every allowed contract has its row in the source table", ALLOWED.filter((t) => !doc.includes(`| ${t.chainId} | \`${t.contract}\` |`)).map(key), []);
}
for (const t of ALLOWED) {
  const label = `${t.chainId} ${t.symbol} (${t.name})`;
  check(`kept: ${label}`, !isLikelySpamToken(t, t.chainId), t);
  check(`kept with a mixed-case address: ${label}`, !isLikelySpamToken({ ...t, contract: "0x" + t.contract.slice(2).toUpperCase() }, t.chainId));
  check(`dropped at another address: ${label}`, isLikelySpamToken({ ...t, contract: COPY }, t.chainId));
  check(`dropped at the same address on a chain that is not listed: ${label}`, isLikelySpamToken(t, 999999));
}
{
  const t = ALLOWED.find((x) => x.decimals === 18);
  check("an allowed token whose decimals were read as 0 is dropped, not shown 10^18 times too high", isLikelySpamToken({ ...t, decimals: 0 }, t.chainId));
}
for (const l of LURES) check(`lure dropped: ${l.name} / ${l.symbol}`, isLikelySpamToken({ ...l, contract: COPY, decimals: 18 }, 1));
eq("ordinary tokens are kept", dropSpamTokens([
  { name: "USD Coin", symbol: "USDC", contract: COPY, decimals: 6 }, { name: "Wrapped eETH", symbol: "weETH", contract: COPY, decimals: 18 }], 1).map((t) => t.symbol), ["USDC", "weETH"]);

// ---- the count, per provider ----------------------------------------------
const WALLET = "0x" + "11".repeat(20), ETH = CHAINS.find((c) => c.chainId === 1);
const YFI = ALLOWED.find((t) => t.chainId === 1 && t.symbol === "YFI");
const FAKE = { ...YFI, contract: COPY };
const PLAIN = { name: "Plain", symbol: "PLN", contract: "0x" + "cd".repeat(20), decimals: 18 };
const UNIT = 10n ** 18n, word = (n) => "0x" + n.toString(16).padStart(64, "0");
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const moralisRow = (t, raw = UNIT) => ({ token_address: t.contract, name: t.name, symbol: t.symbol, decimals: String(t.decimals), balance: String(raw) });
const transfer = (t) => ({ contractAddress: t.contract, tokenName: t.name, tokenSymbol: t.symbol, tokenDecimal: String(t.decimals) });
let world = {};
globalThis.fetch = async (input) => {
  const u = new URL(String(input?.url || input));
  if (u.hostname === "deep-index.moralis.io") {
    if (u.pathname.endsWith("/erc20")) return world.moralis ? json(world.moralis) : json({ message: "down" }, 500);
    return json({ balance: "0" });
  }
  if (u.hostname === "api.etherscan.io") {
    const a = u.searchParams.get("action");
    if (a === "tokentx" && world.transfers) return json({ status: "1", message: "OK", result: world.transfers });
    if (a === "eth_call") return json({ jsonrpc: "2.0", id: 1, result: word(UNIT) });
    return json({ status: "0", message: "NOTOK", result: "Invalid API Key" });
  }
  if (u.hostname.endsWith("coingecko.com") && u.pathname.includes("/simple/token_price/")) {
    const asked = (u.searchParams.get("contract_addresses") || "").toLowerCase().split(",");
    return json(Object.fromEntries(asked.map((c) => [c, { usd: c === YFI.contract ? 5000 : 100 }])));
  }
  return json({}, 404);
};
const env = (key) => ({ CACHE: new KV(), [key]: "test-key" });
const read = async (key, w) => {
  world = w;
  const tokens = await getErc20Balances(ETH, env(key), WALLET).catch(() => null);
  return [tokens && tokens.map((t) => t.contract), hiddenTokenCount(tokens)];
};
eq("a list with balances: the real YFI is kept, its copy is left out and counted",
  await read("MORALIS_KEY", { moralis: [moralisRow(YFI), moralisRow(FAKE)] }), [[YFI.contract], 1]);
eq("a spam token that the wallet no longer holds is not counted",
  await read("MORALIS_KEY", { moralis: [moralisRow(PLAIN), moralisRow(FAKE, 0n)] }), [[PLAIN.contract], 0]);
eq("transfers only: what was left out was never asked for its balance, so there is no count",
  await read("ETHERSCAN_API_KEY", { transfers: [transfer(YFI), transfer(FAKE)] }), [[YFI.contract], null]);
eq("transfers only, with nothing left out: the count is a real 0",
  await read("ETHERSCAN_API_KEY", { transfers: [transfer(YFI)] }), [[YFI.contract], 0]);
{
  const row = (t, amount = UNIT) => ({ token: t.contract, name: t.name, symbol: t.symbol, decimals: t.decimals, amount: String(amount) });
  const reader = { readAs: async (_chain, _op, _params, adapt) => adapt([row(YFI), row(FAKE), row({ ...FAKE, contract: "0x" + "ac".repeat(20) }, 0n)]) };
  const tokens = await getErc20Balances(ETH, {}, WALLET, { reader });
  eq("the chain reader's list: the same rule and the same count", [tokens.map((t) => t.contract), hiddenTokenCount(tokens)], [[YFI.contract], 1]);
}
eq("a failed read has no count", await read("MORALIS_KEY", {}), [null, null]);

// ---- the API answer ---------------------------------------------------------
eq("the summary never turns an unknown count into 0", [
  hiddenSummary([{ hiddenTokenCount: 2 }, { hiddenTokenCount: 0 }]), hiddenSummary([{ hiddenTokenCount: 2 }, { hiddenTokenCount: null }]),
  hiddenSummary([{ hiddenTokenCount: null }]), hiddenSummary([])],
[{ hiddenTokenCount: 2, hiddenTokenStatus: "complete" }, { hiddenTokenCount: 2, hiddenTokenStatus: "partial" },
  { hiddenTokenCount: null, hiddenTokenStatus: "unavailable" }, { hiddenTokenCount: null, hiddenTokenStatus: "unavailable" }]);
const portfolio = async (w) => {
  world = w;
  return (await handlePortfolio(new Request(`https://defiscoring.com/api/portfolio?wallet=${WALLET}&chains=ethereum`), env("MORALIS_KEY"))).json();
};
const answer = await portfolio({ moralis: [moralisRow(PLAIN), moralisRow(YFI), moralisRow(FAKE)] });
eq("GET /api/portfolio: YFI is listed and in the total, its copy is only counted",
  [answer.positions.map((p) => p.contract), answer.portfolioFiat, answer.hiddenTokenCount, answer.hiddenTokenStatus, answer.chains[0].hiddenTokenCount],
  [[YFI.contract, PLAIN.contract], 5100, 1, "complete", 1]);

// ---- the wallet score -------------------------------------------------------
{
  // What the score read before: the same wallet without the YFI row.
  const before = pillarPortfolioHealth(await portfolio({ moralis: [moralisRow(PLAIN)] })), after = pillarPortfolioHealth(answer);
  eq("wallet score: the portfolio pillar now sees the token's value", [before.totalUsd, after.totalUsd, before.value, after.value], [100, 5100, 28, 50]);
}

// ---- the page ---------------------------------------------------------------
const pageNotice = async (data) => {
  const els = {}, on = {};
  const document = { getElementById: (id) => (els[id] ||= { style: {}, textContent: "", innerHTML: "" }),
    addEventListener: (type, fn) => { on[type] = fn; }, dispatchEvent() {} };
  const window = { DefiState: { wallet: WALLET }, DefiAPI: { getPortfolio: async () => data } };
  vm.runInNewContext(readFileSync(new URL("../assets/js/dashboard-portfolio.js", import.meta.url), "utf8"),
    { window, document, console, Intl, CustomEvent: class { constructor(type, o) { Object.assign(this, { type }, o); } } });
  await on.DOMContentLoaded();
  return els["port-notice"].textContent;
};
const page = (hiddenTokenCount, chains) => ({ fiat: "USD", requested_fiat: "USD", portfolioFiat: 1, positions: [], hiddenTokenCount, chains });
eq("page: the count of the API answer is one line", await pageNotice(answer), "1 token was left out as likely spam and is not in the total.");
eq("page: several tokens", await pageNotice(page(3, [])), "3 tokens were left out as likely spam and are not in the total.");
eq("page: nothing left out, nothing said", await pageNotice(page(0, [{ chainName: "Base", hiddenTokenCount: 0 }])), "");
eq("page: a chain without a count is named, never 0; a failed chain is not",
  await pageNotice(page(null, [{ chainName: "Base", hiddenTokenCount: null, errors: null }, { chainName: "Polygon", hiddenTokenCount: null, errors: [{ source: "erc20" }] }])),
  "On Base, tokens that look like spam were left out without being counted.");
eq("page: an answer without the field says nothing", await pageNotice({ fiat: "USD", total_value_usd: 1, positions: [], chains: [{}] }), "");

console.log(`\n${total - failed}/${total} checks passed`);
process.exit(failed ? 1 : 0);
