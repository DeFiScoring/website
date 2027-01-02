// worker/handlers/portfolio.js
// ----------------------------------------------------------------------------
// THE wallet fix.
//
// Scans every chain in the registry, returns native + ERC-20 holdings with
// fiat values. Designed to never return $0 just because one provider failed:
// each chain is independent, each token is independent, and any error is
// surfaced as { error } on the chain row instead of bubbling out.
//
// Response shape is intentionally dual:
//   - The new structured fields (address, fiat, portfolioFiat, activeChains,
//     totalTokens, chains[]) are what the upcoming SPA rewrite (T7) consumes.
//   - The legacy fields (wallet, total_value_usd, positions[]) keep the
//     existing dashboard.js / dashboard-portfolio.js working today without
//     any front-end edits.
//
// Once the SPA rewrite lands we delete the legacy fields. Until then, both
// surfaces are populated from the same scan so they can never disagree.
// ----------------------------------------------------------------------------

import { evidenceTypeOf } from '../lib/evidence-labels.js';
import { CHAINS, CHAINS_BY_ID, TIER1_IDS } from '../lib/chains.js';
import { getNativeBalance, getErc20Balances, hiddenTokenCount } from '../lib/providers.js';
import { priceTokensWithFallback, priceMultipleNatives } from '../lib/prices.js';
import { getUsdFxRate, FIAT_RE } from '../lib/fx.js';
import { chainReader, inputSources } from '../lib/chain/reader.js';

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
const isAddress = (a) => ADDR_RE.test(a || '');

// ---------------------------------------------------------------------------
// Price status per holding (#155). A holding is `priced` only when a
// contract-keyed source returned a positive price; otherwise it is `unpriced`
// with a reason and contributes nothing to any total. An unpriced holding's
// `priceFiat`/`valueFiat` (and the legacy `price_usd`/`value_usd`) are null,
// never 0 (#73, owner decision 2026-12-16): a missing price is not a price of
// zero. Read `priceStatus` for the reason.
// ---------------------------------------------------------------------------
export const UNPRICED_NO_CONTRACT_PRICE = 'no_contract_keyed_price';
export const UNPRICED_NO_NATIVE_PRICE = 'native_price_unavailable';

export function pricingFields(priced, reason) {
  return priced
    ? { priceStatus: 'priced', unpricedReason: null }
    : { priceStatus: 'unpriced', unpricedReason: reason };
}

export function countUnpriced(rows) {
  return (rows || []).filter((t) => t && t.priceStatus === 'unpriced').length;
}

// `complete` when every holding is priced, `partial` otherwise.
export function pricingSummary(chainRows) {
  const unpricedCount = (chainRows || []).reduce((n, c) => n + (c.unpricedCount ?? countUnpriced(c.tokens)), 0);
  return { unpricedCount, pricingStatus: unpricedCount ? 'partial' : 'complete' };
}

// Tokens the spam filter left out (worker/lib/spam-filter.js), so that a holding
// that is not listed is explained. The count covers the chains where it is known;
// `partial` says that at least one chain has none (null there, never 0).
export function hiddenSummary(chainRows) {
  const counts = (chainRows || []).map((c) => c.hiddenTokenCount ?? null);
  const known = counts.filter((n) => n !== null);
  return {
    hiddenTokenCount: known.length ? known.reduce((s, n) => s + n, 0) : null,
    hiddenTokenStatus: !known.length ? 'unavailable' : known.length < counts.length ? 'partial' : 'complete',
  };
}

// The indexer lists every token of a wallet. The explorer finds only tokens that
// moved recently, and reads the balance of a few of them. It is asked alone, so
// the answer can say which list it is, also when no token was found.
// The chain reader's own answer is the indexer's list. `list` follows whichever
// path gave the tokens.
async function readTokens(chain, env, address, reader) {
  let list = 'complete';
  const present = async (served) => {
    let first;
    try {
      return await getErc20Balances(chain, { ...env, ETHERSCAN_API_KEY: '' }, address, { served });
    } catch (e) { first = String(e.message || e).split(' | ').filter((m) => !m.startsWith('etherscan:')); }
    try {
      const recent = await getErc20Balances(chain, { ...env, MORALIS_KEY: '' }, address, { served });
      list = 'recent_only';
      return recent;
    } catch (e) { throw new Error([...first, String(e.message || e)].join(' | ')); }
  };
  const tokens = await (reader ? getErc20Balances(chain, env, address, { reader, present }) : present());
  return { tokens, list };
}

async function scanChain(chain, env, address, fiat, nativePxMap, reader) {
  // Capture per-source errors so we can surface "Polygon: rate limited" in
  // the UI instead of the user staring at $0 with no explanation.
  const errors = [];
  const [native, { tokens, list }] = await Promise.all([
    getNativeBalance(chain, env, address, { reader: reader?.input('native_balance') }).catch((e) => {
      errors.push({ source: 'native', message: String(e.message || e) });
      return 0;
    }),
    readTokens(chain, env, address, reader?.input('token_balances')).catch((e) => {
      errors.push({ source: 'erc20', message: String(e.message || e) });
      return { tokens: [], list: null };
    }),
  ]);

  // Contract-keyed pricing only: CoinGecko by contract → DefiLlama by
  // chain:contract. A symbol never prices a contract (#155).
  const tokenPxs = tokens.length
    ? await priceTokensWithFallback(chain, env, tokens, fiat).catch(() => ({}))
    : {};

  const fiatLow = fiat.toLowerCase();
  const tokenRows = tokens.map((t) => {
    const raw = Number(tokenPxs[t.contract.toLowerCase()]?.[fiatLow]);
    const priced = Number.isFinite(raw) && raw > 0;
    const px = priced ? raw : null;
    return {
      contract: t.contract,
      symbol: t.symbol,
      name: t.name,
      logo: t.logo,
      decimals: t.decimals,
      chain: chain.id,
      amount: t.amount,
      priceFiat: px,
      valueFiat: priced ? px * t.amount : null,
      ...pricingFields(priced, UNPRICED_NO_CONTRACT_PRICE),
      source: t.source,
      evidence_type: evidenceTypeOf('token', t.source),
    };
  });

  const nativeRaw = Number(nativePxMap[chain.nativeCoingeckoId]?.[fiatLow]);
  const nativePriced = Number.isFinite(nativeRaw) && nativeRaw > 0;
  const nativePx = nativePriced ? nativeRaw : null;
  const nativeRow = native > 0 ? [{
    contract: 'native',
    symbol: chain.nativeSymbol,
    name: `${chain.name} ${chain.nativeSymbol}`,
    logo: null,
    decimals: 18,
    chain: chain.id,
    amount: native,
    priceFiat: nativePx,
    valueFiat: nativePriced ? nativePx * native : null,
    ...pricingFields(nativePriced, UNPRICED_NO_NATIVE_PRICE),
    source: 'native',
    evidence_type: evidenceTypeOf('token', 'native'),
  }] : [];

  const allTokens = [...nativeRow, ...tokenRows];
  // Pick the most informative source label for the chain: moralis
  // beats etherscan beats native-only. Useful for the diag UI so the user
  // can see "Polygon scanned via etherscan" when their plan limits us.
  const sources = new Set(allTokens.map((t) => t.source).filter(Boolean));
  return {
    chain: chain.id,
    chainName: chain.name,
    chainId: chain.chainId,
    tier: chain.tier,
    tokens: allTokens.sort((a, b) => (b.valueFiat || 0) - (a.valueFiat || 0)),
    totalFiat: allTokens.reduce((s, t) => s + (t.valueFiat || 0), 0),
    unpricedCount: countUnpriced(allTokens),
    hiddenTokenCount: hiddenTokenCount(tokens),
    sources: Array.from(sources),
    // 'complete', 'recent_only' (a token that is not listed may still be held) or null (not read).
    token_list: list,
    errors: errors.length ? errors : null,
  };
}

// `reader` is the chain reader of the wallet score (lib/chain/reader.js), or null when it has none. The routes
// pass nothing: then the portfolio makes its own (family `portfolio`, off by default). `readerOptions` is for tests.
export async function handlePortfolio(request, env, baseHeaders = {}, { reader: given, readerOptions = {} } = {}) {
  const url = new URL(request.url);
  // Accept both `wallet` (legacy front-end) and `address` (new SPA + plan).
  const address = (url.searchParams.get('address') || url.searchParams.get('wallet') || '').toLowerCase();
  // #73: `fiat` is the currency the figures are actually in. If the USD→fiat
  // rate is unavailable the whole portfolio is priced in USD and says so
  // (requested_fiat, fx.status) instead of relabelling dollars.
  const rawFiat = (url.searchParams.get('fiat') || 'USD').toUpperCase();
  const requestedFiat = FIAT_RE.test(rawFiat) ? rawFiat : 'USD';
  let fiat = requestedFiat;
  const chainFilter = url.searchParams.get('chains'); // optional CSV
  // Default to Tier 1 chains (Ethereum, OP, Arb, Base, Polygon — 5 chains).
  // Cloudflare Workers free tier caps a single invocation at 50 subrequests;
  // a full 11-chain scan blows past that budget and randomly truncates the
  // later chains. Users who really want every chain pass `?tier=all`.
  const tierParam = url.searchParams.get('tier');
  const tier1Only = tierParam !== 'all';

  if (!isAddress(address)) {
    return jsonRes({ success: false, error: 'invalid wallet address' }, 400, baseHeaders);
  }

  let chainsToScan = CHAINS;
  if (chainFilter) {
    const wanted = new Set(chainFilter.split(',').map((s) => s.trim()).filter(Boolean));
    chainsToScan = CHAINS.filter((c) => wanted.has(c.id));
  } else if (tier1Only) {
    chainsToScan = CHAINS.filter((c) => c.tier === 1);
  }

  const made = given === undefined ? await chainReader(env, { ...readerOptions, family: 'portfolio' }) : null;
  const own = made && made.mode !== 'off' ? made : null, reader = given || own;

  const fxProbe = await getUsdFxRate(env, requestedFiat);
  if (fxProbe.status !== 'observed') fiat = 'USD';
  const fx = { status: fxProbe.status, requested_fiat: requestedFiat, rate: fxProbe.rate,
    as_of: fxProbe.as_of, source: fxProbe.source, evidence_type: evidenceTypeOf('fx', fxProbe.source), ...(fxProbe.reason ? { reason: fxProbe.reason } : {}) };

  // Batch every native price into one CoinGecko call. The per-chain scan reads
  // out of this map so we never fan out 11 separate /simple/price requests.
  const nativeIds = Array.from(new Set(chainsToScan.map((c) => c.nativeCoingeckoId)));
  const nativePxMap = await priceMultipleNatives(env, fiat, nativeIds).catch(() => ({}));

  const perChain = await Promise.all(chainsToScan.map((c) =>
    scanChain(c, env, address, fiat, nativePxMap, reader).catch((err) => ({
      chain: c.id, chainName: c.name, chainId: c.chainId, tier: c.tier,
      tokens: [], totalFiat: 0, hiddenTokenCount: null, sources: [],
      errors: [{ source: 'scan', message: String(err.message || err) }],
    }))
  ));

  // Diagnostic header: which providers answered, and which chains had
  // partial failures. Lets the front-end show a banner like
  //   "5 of 11 chains scanned · 2 rate-limited · upgrade for full coverage"
  // without it having to inspect every chain row.
  const providerHealth = {};
  for (const row of perChain) {
    for (const src of (row.sources || [])) {
      providerHealth[src] = (providerHealth[src] || 0) + 1;
    }
  }

  const portfolioFiat = perChain.reduce((s, c) => s + (c.totalFiat || 0), 0);
  const activeChains = perChain.filter((c) => (c.totalFiat || 0) > 0).length;
  const totalTokens = perChain.reduce((s, c) => s + (c.tokens?.length || 0), 0);
  const { unpricedCount, pricingStatus } = pricingSummary(perChain);

  // ----- Legacy shape (for current dashboard.js) ---------------------------
  const positions = [];
  const legacyChains = [];
  for (const row of perChain) {
    // Surface the first error message in the legacy `error` field so the
    // current dashboard renders a useful tooltip; full structured errors
    // are on the new `chains[]` rows.
    const firstErr = row.errors && row.errors[0];
    legacyChains.push({
      chain: row.chain,
      chainName: row.chainName,
      chainId: row.chainId,
      tier: row.tier,
      total_value_usd: row.totalFiat,
      token_count: row.tokens.length,
      error: firstErr ? `${firstErr.source}: ${firstErr.message}` : null,
    });
    for (const t of row.tokens) {
      positions.push({
        name: t.contract === 'native' ? `Native ${t.symbol}` : (t.symbol || t.name || 'Token'),
        chain: row.chainName,
        chainId: row.chain,
        amount: t.amount,
        symbol: t.symbol,
        price_usd: t.priceFiat,        // legacy field name is `_usd` regardless of fiat
        value_usd: t.valueFiat,
        price_status: t.priceStatus,
        contract: t.contract,
        source: t.source,
      evidence_type: evidenceTypeOf('token', t.source),
      });
    }
  }
  positions.sort((a, b) => (b.value_usd || 0) - (a.value_usd || 0));

  const sources = own ? inputSources(own, ['native_balance', 'token_balances'], chainsToScan) : [];
  if (own) await own.settle();

  return jsonRes({
    success: true,

    // New structured fields (T5 score engine + T7 SPA consume these):
    address,
    fiat,
    portfolioFiat,
    activeChains,
    totalTokens,
    // Holdings no contract-keyed source priced. They are listed with
    // priceStatus 'unpriced' and excluded from portfolioFiat.
    unpricedCount,
    pricingStatus,
    // Held tokens left out as likely spam: in no list and no total above.
    ...hiddenSummary(perChain),
    chains: perChain,
    providerHealth, // { moralis: 5, etherscan: 6, native: 1, ... }

    // Legacy fields (kept until T7 SPA rewrite lands):
    wallet: address,
    total_value_usd: portfolioFiat,
    positions,
    chainSummaries: legacyChains,

    updatedAt: new Date().toISOString(),
    requested_fiat: requestedFiat,
    fx,
    ...(sources.length ? { input_sources: sources } : {}),
  }, 200, baseHeaders);
}

function jsonRes(data, status, baseHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=30',
      ...baseHeaders,
    },
  });
}
