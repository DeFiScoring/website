// worker/handlers/nfts.js
// ----------------------------------------------------------------------------
// GET /api/nfts?wallet=&chains=
//
// Returns NFT collections owned by the wallet across every supported chain.
// Each chain row contains an array of collections sorted by floor-implied
// value. Per-chain failures are isolated AND marked (#123).
//
// Response shape (documented in api.md):
//   {
//     success, address, status, status_version,
//     chains_requested, chains_observed,
//     totalCollections, totalNfts, totalFloorEth, floor_excluded,   // null when no chain observed
//     chains: [
//       { chain, chainName, chainId, status, as_of, source, reason?, tiers?,
//         collections: [...] | null, totalCount, totalFloorEth, floor_excluded }
//     ],
//     updatedAt
//   }
// status: observed | observed_zero (every chain answered) | partial (some
// chains unavailable; totals cover chains_observed only) | unavailable (no
// chain answered; totals null). Only an observed answer is publicly cacheable.
// ----------------------------------------------------------------------------

import { CHAINS } from '../lib/chains.js';
import { getAllNftCollections, STATUS_VERSION } from '../lib/nft.js';

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
const isAddress = (a) => ADDR_RE.test(a || '');

export async function handleNfts(request, env, baseHeaders = {}) {
  const url = new URL(request.url);
  const address = (url.searchParams.get('address') || url.searchParams.get('wallet') || '').toLowerCase();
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

  const perChain = await getAllNftCollections(env, address, chainsToScan);

  const observed = perChain.filter((c) => c.status === 'observed' || c.status === 'observed_zero');
  const sum = (k) => observed.reduce((s, c) => s + (c[k] || 0), 0);
  let status;
  if (!perChain.length || !observed.length) status = 'unavailable';
  else if (observed.length < perChain.length) status = 'partial';
  else status = observed.every((c) => c.status === 'observed_zero') ? 'observed_zero' : 'observed';
  const any = observed.length > 0;

  return jsonRes({
    success: true,
    address,
    status,
    status_version: STATUS_VERSION,
    chains_requested: perChain.length,
    chains_observed: observed.length,
    totalCollections: any ? observed.reduce((s, c) => s + c.collections.length, 0) : null,
    totalNfts:        any ? sum('totalCount') : null,
    totalFloorEth:    any ? sum('totalFloorEth') : null,
    floor_excluded:   any ? sum('floor_excluded') : null,
    chains: perChain,
    updatedAt: new Date().toISOString(),
  }, 200, baseHeaders, status === 'observed' || status === 'observed_zero');
}

function jsonRes(data, status, baseHeaders, publicCache = false) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // A partial or unavailable answer must not be held by shared caches.
      'cache-control': publicCache ? 'public, max-age=120' : 'no-store',
      ...baseHeaders,
    },
  });
}
