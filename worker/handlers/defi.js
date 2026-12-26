// worker/handlers/defi.js
// ----------------------------------------------------------------------------
// GET /api/defi?wallet=&chains=&fiat=
//
// Returns per-chain DeFi position summary (Aave V3, Compound V3, Uniswap V3
// LP count) for the wallet. Each chain is scanned in parallel; per-chain
// failures are isolated.
//
// Response shape:
//   {
//     success, address, fiat: "USD", requested_fiat, fx,
//     totalCollateralUsd, totalDebtUsd, totalNetUsd, healthSummary,
//     chains: [
//       { chain, chainName, chainId, protocols: [...], collateralUsd, debtUsd, netUsd,
//         source?, unverified_source? }
//     ],
//     updatedAt
//   }
//
// #73: every figure here is USD (protocol reads are dollar-denominated and
// this route never converts). `fiat` is therefore always "USD"; the currency
// the caller asked for is echoed as `requested_fiat`, and `fx` says the
// conversion did not happen (status `unavailable`, reason `usd_only`) in the
// same shape /api/portfolio uses. A malformed `?fiat=` is not reflected.
//
// `source` and `unverified_source` appear only on a chain whose contract reads
// go through the chain reader (lib/chain/reader.js, off by default):
// source.effective names the endpoint or the legacy tier that answered, and
// unverified_source: true marks a chain with an answer from the public RPC,
// which has no credential and no network identity check.
// ----------------------------------------------------------------------------

import { CHAINS } from '../lib/chains.js';
import { getAllDeFiPositions } from '../lib/defi.js';
import { chainReader } from '../lib/chain/reader.js';
import { FIAT_RE } from '../lib/fx.js';
import { STATUS } from '../lib/data-status.js';
import { failedInputs } from '../lib/score-inputs.js';

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
const isAddress = (a) => ADDR_RE.test(a || '');

// `readerOptions` is for tests; the route passes none.
export async function handleDeFi(request, env, baseHeaders = {}, readerOptions = {}) {
  const url = new URL(request.url);
  const address = (url.searchParams.get('address') || url.searchParams.get('wallet') || '').toLowerCase();
  const rawFiat = (url.searchParams.get('fiat') || 'USD').toUpperCase();
  const requestedFiat = FIAT_RE.test(rawFiat) ? rawFiat : 'USD';
  const chainFilter = url.searchParams.get('chains');
  const tier1Only = url.searchParams.get('tier') === '1';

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

  // One reader per request. Off, the scan gets none and nothing below differs.
  const made = await chainReader(env, { ...readerOptions, family: 'lending' });
  const reader = made.mode === 'off' ? null : made;
  const scanned = await getAllDeFiPositions(env, address, chainsToScan, reader ? { reader } : {});
  if (reader) await reader.settle();
  const perChain = reader ? scanned.map((c) => ({ ...c, ...reader.sourceOf(c.chain) })) : scanned;

  const totalCollateralUsd = perChain.reduce((s, c) => s + (c.collateralUsd || 0), 0);
  const totalDebtUsd       = perChain.reduce((s, c) => s + (c.debtUsd || 0), 0);
  const totalNetUsd        = totalCollateralUsd - totalDebtUsd;

  // Surface the lowest health factor across all Aave positions — that's the
  // one a liquidator will hit first, so it's what the dashboard should warn on.
  let lowestHealth = null;
  for (const c of perChain) {
    for (const p of c.protocols || []) {
      if (typeof p.healthFactor === 'number' && (lowestHealth == null || p.healthFactor < lowestHealth)) {
        lowestHealth = p.healthFactor;
      }
    }
  }

  // "No debt" needs lending reads that answered. After a failed one, or a debt without a health factor, it is a guess.
  const unread = failedInputs({ defiByChain: perChain }).filter((f) => !f.source.startsWith('uniswap'));
  const borrows = perChain.some((c) => (c.protocols || []).some((p) => p.debtUsd > 0 || p.borrowAmount > 0));

  // More Morpho markets than the reader takes: the ones left out may be worse.
  const truncated = perChain.some((c) => (c.protocols || []).some((p) => p.truncated));

  return jsonRes({
    success: true,
    address,
    fiat: 'USD',
    requested_fiat: requestedFiat,
    fx: usdOnlyFx(requestedFiat),
    totalCollateralUsd,
    totalDebtUsd,
    totalNetUsd,
    healthSummary: {
      lowestHealthFactor: lowestHealth,
      // Aave convention: <1 = liquidatable, 1-1.5 = risky, 1.5-2 = caution, >2 = safe
      // `unknown`: a lending read failed, so a debt may be missing here.
      band: lowestHealth == null ? (unread.length || borrows ? 'unknown' : 'no-debt')
          : lowestHealth < 1   ? 'liquidatable'
          : lowestHealth < 1.5 ? 'risky'
          : lowestHealth < 2   ? 'caution'
                                : 'safe',
      // False when a lending read failed or was cut short: a lower health factor may exist.
      complete: unread.length === 0 && !truncated,
    },
    chains: perChain,
    updatedAt: new Date().toISOString(),
  }, 200, baseHeaders);
}

// Same shape as /api/portfolio's `fx`. USD needs no rate; any other currency
// was not converted on this route, so its figure is unavailable here.
function usdOnlyFx(requestedFiat) {
  if (requestedFiat === 'USD') {
    return { status: STATUS.OBSERVED, requested_fiat: 'USD', rate: 1, as_of: null, source: 'identity', evidence_type: null };
  }
  return { status: STATUS.UNAVAILABLE, requested_fiat: requestedFiat, rate: null, as_of: null, source: null, evidence_type: null, reason: 'usd_only' };
}

function jsonRes(data, status, baseHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      ...baseHeaders,
    },
  });
}
