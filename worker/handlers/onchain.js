import { CHAIN_IDS, etherscanCall } from "../lib/etherscan-legacy.js";
import { json } from "../lib/json-response.js";
import { chainReader, inputSources } from "../lib/chain/reader.js";

// CoinGecko platform IDs for the chains in CHAIN_IDS — used to batch-price
// ERC-20 tokens by contract address. Keys must match the CHAIN_IDS values.
const COINGECKO_PLATFORM = { 1: "ethereum", 42161: "arbitrum-one", 137: "polygon-pos" };

// ERC-20 balanceOf(address) selector. Used with Etherscan's proxy/eth_call to
// read current token balances without needing a separate RPC binding.
const ERC20_BALANCE_OF_SELECTOR = "0x70a08231";
function pad32Hex(addr) {
  return addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}
// One page of transactions. A full page may leave older ones out.
const TX_PAGE = 100;

// Read balanceOf(wallet) for a list of token contracts on a single chain.
// With a chain reader (`via`), each balance may come from it. Sequential to stay under Etherscan's free-tier 5 calls/sec limit; for the
// typical EOA this is < 20 tokens. One token that cannot be read does not blank
// the whole portfolio: it is counted as `unread`, never taken for zero.
async function getErc20BalancesViaEtherscan(env, chainId, wallet, tokens, via) {
  const out = [];
  let unread = 0;
  const data = ERC20_BALANCE_OF_SELECTOR + pad32Hex(wallet);
  for (const t of tokens) {
    try {
      const ask = async (served) => {
        const answer = await etherscanCall(env, chainId, {
          module: "proxy", action: "eth_call",
          to: t.contract, data, tag: "latest",
        });
        served("legacy_etherscan");
        return answer;
      };
      const hex = await (via ? via(t.contract, data, ask) : ask(() => {}));
      if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) throw new Error("no balance in the answer");
      const raw = hex === "0x" ? 0n : BigInt(hex);
      if (raw === 0n) continue;
      // Without its decimals an amount cannot be told, and they are not guessed.
      if (!/^[0-9]+$/.test(String(t.decimals ?? ""))) throw new Error("no decimals");
      const decimals = Number(t.decimals);
      const amount = Number(raw) / Math.pow(10, decimals);
      if (!Number.isFinite(amount) || amount === 0) continue;
      out.push({ ...t, decimals, balance_raw: raw.toString(), balance: amount });
    } catch (_e) { unread += 1; }
  }
  return { held: out, unread };
}

// Best-effort CoinGecko price fetch — returns { contract: priceUsd }. Free
// tier is rate-limited; failures degrade to no-price, the dashboard still
// shows the token + amount.
async function getTokenPricesByContract(platform, contracts) {
  if (!platform || !contracts.length) return {};
  try {
    const url = "https://api.coingecko.com/api/v3/simple/token_price/" + platform +
      "?contract_addresses=" + contracts.join(",") + "&vs_currencies=usd";
    const res = await fetch(url, { headers: { "Accept": "application/json" } });
    if (!res.ok) return {};
    const j = await res.json();
    const map = {};
    Object.keys(j || {}).forEach((k) => { if (j[k] && typeof j[k].usd === "number") map[k.toLowerCase()] = j[k].usd; });
    return map;
  } catch (_e) { return {}; }
}

/** `readerOptions` is for tests; the route passes none. */
export async function handleOnchain(wallet, env, readerOptions = {}) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(wallet)) {
    return json({ success: false, error: "Invalid wallet address" }, 400);
  }
  // Off by default (lib/chain/reader.js). It can read the balances; the transaction lists need an index.
  const made = await chainReader(env, { ...readerOptions, family: "portfolio" }), reader = made.mode === "off" ? null : made;
  const balances = reader?.input("token_balances");
  const out = { wallet, chains: {} };
  for (const [name, chainId] of Object.entries(CHAIN_IDS)) {
    try {
      const [txs, tokenTxs] = await Promise.all([
        etherscanCall(env, chainId, { module: "account", action: "txlist", address: wallet, page: 1, offset: TX_PAGE, sort: "desc" }),
        // Bumped from 100 -> 1000 so token discovery covers wallets with
        // moderate ERC-20 history. Etherscan caps a single page at 10000.
        etherscanCall(env, chainId, { module: "account", action: "tokentx", address: wallet, page: 1, offset: 1000, sort: "desc" }),
      ]);
      // An answer that is no list is a failed read, not an empty history.
      if (!Array.isArray(txs) || !Array.isArray(tokenTxs)) throw new Error("Etherscan answered no transaction list");
      const txsArr = txs, tokArr = tokenTxs;
      const uniqueContracts = new Set(txsArr.filter((t) => t.to).map((t) => t.to.toLowerCase()));
      const uniqueTokens = new Set(tokArr.map((t) => (t.contractAddress || "").toLowerCase()).filter(Boolean));
      // The newest transactions come first, so only a page that is not full ends with the wallet's first one.
      const firstTx = txsArr.length && txsArr.length < TX_PAGE ? Number(txsArr[txsArr.length - 1].timeStamp) * 1000 : null;
      const lastTx = txsArr.length ? Number(txsArr[0].timeStamp) * 1000 : null;

      // Build a deduped token catalog from tokentx (which conveniently carries
      // tokenName/tokenSymbol/tokenDecimal alongside contractAddress), then
      // read live balances for each. Drop tokens whose current balance is 0
      // so the heatmap isn't polluted by historical-only positions.
      const catalog = new Map();
      for (const t of tokArr) {
        const c = (t.contractAddress || "").toLowerCase();
        if (!c || catalog.has(c)) continue;
        catalog.set(c, {
          contract: c,
          symbol: t.tokenSymbol || "",
          name:   t.tokenName   || "",
          decimals: t.tokenDecimal,
        });
      }
      const { held, unread } = await getErc20BalancesViaEtherscan(env, chainId, wallet, Array.from(catalog.values()),
        balances && ((to, data, legacy) => balances.call(name, to, data, legacy)));
      // Price lookup is best-effort; tokens without a price still surface
      // (with value_usd = 0) so the user sees them in the heatmap.
      const prices = await getTokenPricesByContract(COINGECKO_PLATFORM[chainId], held.map((b) => b.contract));
      const tokens = held.map((b) => {
        const price = prices[b.contract] || 0;
        return { ...b, price_usd: price, value_usd: b.balance * price };
      });

      out.chains[name] = {
        chain_id: chainId,
        tx_count: txsArr.length,
        token_tx_count: tokArr.length,
        unique_contracts: uniqueContracts.size,
        unique_tokens: uniqueTokens.size,
        first_tx_at: firstTx,
        last_tx_at: lastTx,
        wallet_age_days: firstTx ? Math.floor((Date.now() - firstTx) / 86400000) : null, // null: not known here
        tokens_unread: unread, // held or not, nobody knows; they are not in `tokens`
        tokens, // current ERC-20 holdings with amount + USD value (best-effort)
      };
    } catch (e) {
      out.chains[name] = { chain_id: chainId, error: e.message };
    }
  }
  const sources = reader ? inputSources(reader, ["token_balances"], Object.keys(CHAIN_IDS).map((id) => ({ id }))) : [];
  if (reader) await reader.settle();
  return json({ success: true, data: out, timestamp: new Date().toISOString(), ...(sources.length ? { input_sources: sources } : {}) });
}
