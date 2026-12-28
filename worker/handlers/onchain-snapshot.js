/* DeFiScoring – on-chain snapshot for the browser
 *
 *   GET /api/onchain/snapshot?wallet=0x…[&chains=ethereum,arbitrum][&fiat=JPY]
 *
 * Replaces the direct browser→public-RPC calls that assets/js/defi-onchain.js
 * used to make against eth.llamarpc.com, polygon-rpc.com and CoinGecko.
 *
 * WHY A NARROW ENDPOINT RATHER THAN AN RPC PROXY: forwarding arbitrary
 * JSON-RPC on behalf of anonymous callers would make this an open relay
 * against our own provider keys — anyone could point a bot at it and burn
 * their quota, or use us to reach hosts we would rather not be seen calling.
 * So the browser gets exactly the three reads it actually needs, per chain,
 * and nothing else is reachable.
 *
 * It also fixes what the old client path got wrong: those public RPCs are rate
 * limited per client IP and CORS-fragile, so a wallet on a busy network simply
 * saw zeros. Here the reads go through the same tiered provider stack (our
 * node → Moralis → Etherscan) the rest of the worker uses, and a chain that could
 * not be read reports an error instead of a zero balance — "we could not look"
 * and "there is nothing here" are different answers.
 *
 * CURRENCY (#73): positions are priced in USD. `price_usd` / `value_usd` are
 * always dollars. `fiat` names the currency of `price` / `value`: the
 * requested `?fiat=` when its USD→fiat rate is observed (worker/lib/fx.js),
 * otherwise USD, with `requested_fiat` and `fx` saying why — the same contract
 * as /api/portfolio. A holding with no usable price is `price_status:
 * "unpriced"` (with `unpriced_reason`) and null prices and values, never 0;
 * a priced one is `price_status: "priced"`, as on /api/portfolio.
 */

import { evidenceTypeOf } from "../lib/evidence-labels.js";
import { CHAINS } from "../lib/chains.js";
import { getNativeBalance, getTransactionCount, getLatestBlockNumber } from "../lib/providers.js";
import { priceMultipleNatives } from "../lib/prices.js";
import { getUsdFxRate, FIAT_RE } from "../lib/fx.js";
import { STATUS } from "../lib/data-status.js";
import { UNPRICED_NO_NATIVE_PRICE } from "./portfolio.js";
import { chainReader, inputSources } from "../lib/chain/reader.js";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

// The browser dashboard only ever showed these three. Keeping the default
// narrow keeps the subrequest cost of an anonymous call bounded.
const DEFAULT_CHAIN_IDS = ["ethereum", "arbitrum", "polygon"];
const MAX_CHAINS = 5;

/** `readerOptions` is for tests; the route passes none. */
export async function handleOnchainSnapshot(request, env, corsHeaders = {}, readerOptions = {}) {
  const url = new URL(request.url);
  const wallet = (url.searchParams.get("wallet") || url.searchParams.get("address") || "").trim();
  if (!ADDR_RE.test(wallet)) {
    return json({ success: false, error: "invalid_wallet_address" }, 400, corsHeaders);
  }

  const requested = (url.searchParams.get("chains") || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const wanted = (requested.length ? requested : DEFAULT_CHAIN_IDS).slice(0, MAX_CHAINS);

  const chains = wanted
    .map((id) => CHAINS.find((c) => c.id === id))
    .filter(Boolean);
  if (!chains.length) {
    return json({ success: false, error: "no_supported_chains_requested" }, 400, corsHeaders);
  }

  // Off by default (lib/chain/reader.js). Off, nothing below differs.
  const made = await chainReader(env, { ...readerOptions, family: "portfolio" }), reader = made.mode === "off" ? null : made;
  const via = (input) => ({ reader: reader?.input(input) });

  const snapshots = await Promise.all(chains.map(async (chain) => {
    const base = {
      chain: chain.id,
      chainName: chain.name,
      symbol: chain.nativeSymbol || chain.symbol || "ETH",
      explorer: chain.explorer || null,
    };
    try {
      // Balance is the only read we treat as load-bearing. A failed nonce or
      // block number degrades a detail; a failed balance means we do not know
      // the answer and must not imply zero.
      const nativeAmount = await getNativeBalance(chain, env, wallet, via("native_balance"));
      const [txCount, latestBlock] = await Promise.all([
        getTransactionCount(chain, env, wallet, via("transaction_count")).catch(() => null),
        getLatestBlockNumber(chain, env, via("latest_block")).catch(() => null),
      ]);
      return { ...base, nativeAmount, txCount, latestBlock };
    } catch (e) {
      return { ...base, error: String(e?.message || e).slice(0, 160), nativeAmount: null };
    }
  }));

  // One priced call for every distinct native asset across the set, always in
  // USD (#73): the requested currency is a conversion of that, never a quote
  // filed under `price_usd`.
  const ids = [...new Set(chains.map((c) => c.nativeCoingeckoId).filter(Boolean))];
  let prices = {};
  try {
    prices = await priceMultipleNatives(env, "USD", ids);
  } catch { /* priced positions degrade to unpriced, never to an error */ }

  const rawFiat = (url.searchParams.get("fiat") || "USD").toUpperCase();
  const requestedFiat = FIAT_RE.test(rawFiat) ? rawFiat : "USD";
  const fxProbe = await getUsdFxRate(env, requestedFiat);
  const fiat = fxProbe.status === STATUS.OBSERVED ? requestedFiat : "USD";
  const rate = fiat === "USD" ? 1 : fxProbe.rate;
  const fx = { status: fxProbe.status, requested_fiat: requestedFiat, rate: fxProbe.rate,
    as_of: fxProbe.as_of, source: fxProbe.source, evidence_type: evidenceTypeOf("fx", fxProbe.source), ...(fxProbe.reason ? { reason: fxProbe.reason } : {}) };

  const positions = [];
  for (let i = 0; i < chains.length; i++) {
    const s = snapshots[i];
    if (s.error || !s.nativeAmount) continue;
    const id = chains[i].nativeCoingeckoId;
    const usd = Number(id && prices[id] && prices[id].usd);
    const priced = Number.isFinite(usd) && usd > 0;
    positions.push({
      name: "Native " + s.symbol,
      chain: s.chainName,
      chainId: s.chain,
      amount: s.nativeAmount,
      symbol: s.symbol,
      // Same per-position words as /api/portfolio's legacy positions.
      price_status: priced ? "priced" : STATUS.UNPRICED,
      ...(priced ? {} : { unpriced_reason: UNPRICED_NO_NATIVE_PRICE }),
      price_usd: priced ? usd : null,
      value_usd: priced ? s.nativeAmount * usd : null,
      price: priced ? usd * rate : null,
      value: priced ? s.nativeAmount * usd * rate : null,
      source: "rpc",
      evidence_type: evidenceTypeOf("token", "rpc"),
    });
  }

  const sources = reader ? inputSources(reader, ["native_balance", "transaction_count", "latest_block"], chains) : [];
  if (reader) await reader.settle();

  const readable = snapshots.filter((s) => !s.error).length;
  return json({
    success: true,
    wallet: wallet.toLowerCase(),
    // Say plainly how much of the requested set we actually read, so the UI
    // can distinguish an empty wallet from an unreadable one.
    chains_requested: chains.length,
    chains_read: readable,
    partial: readable < chains.length,
    snapshots,
    positions,
    priced: Object.keys(prices).length > 0,
    fiat,
    requested_fiat: requestedFiat,
    fx,
    fetched_at: Date.now(),
    ...(sources.length ? { input_sources: sources } : {}),
  }, 200, corsHeaders);
}
