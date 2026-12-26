// worker/lib/nft.js
// ----------------------------------------------------------------------------
// NFT collection reader. Provider tiers:
//   1. Alchemy NFT API   — when ALCHEMY_KEY is set (richest metadata)
//   2. Moralis NFT API   — when MORALIS_KEY is set (good chain coverage)
//   3. Reservoir         — keyless free tier, supports the major EVM L2s
//
// Returned shape is identical regardless of provider so handlers/nfts.js
// never branches on which one answered. Each chain is independent — a
// missing Reservoir host or a 4xx from one chain never breaks the rest.
//
// Data status (#123, vocabulary from #119): a chain is `observed` or
// `observed_zero` only when a provider affirmatively answered with a
// structurally valid body. Exhaustion, timeouts and malformed bodies are
// `unavailable` with a reason class — never an empty list, never cached as
// holdings. An unknown floor is `null`, not 0.
// ----------------------------------------------------------------------------

import { cacheGet, cacheSet } from './cache.js';
import { evidenceTypeOf, NFT_FLOOR_SUB_KIND, NFT_FLOOR_TYPE } from './evidence-labels.js';
import { STATUS, STATUS_VERSION } from './data-status.js';

export { STATUS_VERSION };

// Bumped from `nft:` so cached `[]` answers from before #123 are never served.
const NFT_CACHE_PREFIX = 'nft:v2:';
const NFT_TIER_TIMEOUT_MS = 8000;

// A tier failure carries a reason class only: never a URL, key or provider message.
class TierError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

async function tierFetch(url, init) {
  let r;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(NFT_TIER_TIMEOUT_MS) });
  } catch (e) {
    throw new TierError(e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'network_error');
  }
  if (!r.ok) throw new TierError('http_' + r.status);
  let j;
  try { j = await r.json(); } catch { throw new TierError('malformed'); }
  if (!isObj(j)) throw new TierError('malformed');
  return j;
}
function listField(j, field) {
  if (!Array.isArray(j[field])) throw new TierError('malformed');
  return j[field].filter(isObj);
}
// A list that says more pages exist is not the wallet's list (#119, owner
// ruling 2026-12-18: a truncated list is unavailable). That tier's read
// fails with reason `truncated`; the next tier is asked, and if none answers
// in full the chain is `unavailable`. Never labelled observed, never cached.
function completeList(j, field, marker) {
  const v = j[marker];
  if (v != null && v !== '') throw new TierError('truncated');
  return listField(j, field);
}
// A held-token count: a non-negative integer, or null when the provider gave
// none or something unreadable. Never an assumed 0 (S02-066).
function countOf(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
}
function floorOf(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

// Reservoir public hosts. Chains not listed here simply return [] from the
// Reservoir tier — Alchemy/Moralis cover the gaps when keys are present.
// Source: https://docs.reservoir.tools (2024 host map).
const RESERVOIR_HOSTS = {
  ethereum: 'https://api.reservoir.tools',
  polygon:  'https://api-polygon.reservoir.tools',
  optimism: 'https://api-optimism.reservoir.tools',
  arbitrum: 'https://api-arbitrum.reservoir.tools',
  base:     'https://api-base.reservoir.tools',
  bnb:      'https://api-bsc.reservoir.tools',
  linea:    'https://api-linea.reservoir.tools',
  scroll:   'https://api-scroll.reservoir.tools',
  zksync:   'https://api-zksync.reservoir.tools',
};

// Cap collections-per-chain so a wallet that's been airdropped 500 spam NFTs
// doesn't blow the worker CPU budget or the response payload size.
const MAX_COLLECTIONS_PER_CHAIN = 50;
// Cache NFT scans for 5 min — slower-moving than ERC-20 prices, expensive to
// recompute, and the dashboard refreshes manually anyway.
const NFT_CACHE_TTL = 300;

// ----- Tier 1: Alchemy --------------------------------------------------------

async function alchemyNftCollections(chain, env, wallet) {
  if (!env.ALCHEMY_KEY) throw new TierError('not_configured');
  if (!chain.alchemy) throw new TierError('unsupported_chain');
  const url = `https://${chain.alchemy}.g.alchemy.com/nft/v3/${env.ALCHEMY_KEY}` +
              `/getContractsForOwner?owner=${wallet}&pageSize=${MAX_COLLECTIONS_PER_CHAIN}` +
              `&withMetadata=true`;
  const j = await tierFetch(url, { headers: { accept: 'application/json' } });
  return completeList(j, 'contracts', 'pageKey').map((c) => ({
    chain:        chain.id,
    chainName:    chain.name,
    contract:     (c.address || '').toLowerCase(),
    name:         c.name || c.openSeaMetadata?.collectionName || 'Unknown collection',
    symbol:       c.symbol || null,
    standard:     c.tokenType || 'ERC721',
    count:        countOf(c.totalBalance ?? c.numDistinctTokensOwned),
    image:        c.openSeaMetadata?.imageUrl || c.media?.[0]?.thumbnail || null,
    floorEth:     floorOf(c.openSeaMetadata?.floorPrice),
    verified:     c.openSeaMetadata?.safelistRequestStatus === 'verified',
    source:       'alchemy',
  })).filter((c) => c.contract && (c.count == null || c.count > 0));
}

// ----- Tier 2: Moralis --------------------------------------------------------

async function moralisNftCollections(chain, env, wallet) {
  if (!env.MORALIS_KEY) throw new TierError('not_configured');
  if (!chain.moralis) throw new TierError('unsupported_chain');
  const url = `https://deep-index.moralis.io/api/v2.2/${wallet}/nft/collections` +
              `?chain=${chain.moralis}&limit=${MAX_COLLECTIONS_PER_CHAIN}`;
  const j = await tierFetch(url, {
    headers: { 'X-API-Key': env.MORALIS_KEY, accept: 'application/json' },
  });
  return completeList(j, 'result', 'cursor').map((c) => ({
    chain:        chain.id,
    chainName:    chain.name,
    contract:     (c.token_address || '').toLowerCase(),
    name:         c.name || 'Unknown collection',
    symbol:       c.symbol || null,
    standard:     c.contract_type || 'ERC721',
    count:        countOf(c.count),
    image:        null, // Moralis collections endpoint doesn't return imagery
    floorEth:     null, // Not returned by this endpoint: unknown, not zero
    verified:     Boolean(c.verified_collection),
    source:       'moralis',
  })).filter((c) => c.contract && (c.count == null || c.count > 0));
}

// ----- Tier 3: Reservoir (keyless) -------------------------------------------

async function reservoirNftCollections(chain, env, wallet) {
  const host = RESERVOIR_HOSTS[chain.id];
  if (!host) throw new TierError('unsupported_chain');
  const url = `${host}/users/${wallet}/collections/v3` +
              `?limit=${MAX_COLLECTIONS_PER_CHAIN}&includeTopBid=false&includeLiquidCount=false`;
  const headers = { accept: 'application/json' };
  if (env.RESERVOIR_KEY) headers['x-api-key'] = env.RESERVOIR_KEY;
  const j = await tierFetch(url, { headers });
  return completeList(j, 'collections', 'continuation').map((row) => {
    const c = isObj(row.collection) ? row.collection : {};
    return {
      chain:     chain.id,
      chainName: chain.name,
      contract:  (c.id || c.primaryContract || '').toLowerCase(),
      name:      c.name || 'Unknown collection',
      symbol:    c.symbol || null,
      standard:  'ERC721',
      count:     countOf(row.ownership?.tokenCount),
      image:     c.image || null,
      floorEth:  floorOf(c.floorAskPrice?.amount?.decimal),
      verified:  c.openseaVerificationStatus === 'verified',
      source:    'reservoir',
    };
  }).filter((c) => c.contract && (c.count == null || c.count > 0));
}

// =============================================================================
// Public API — try each tier in order; cache only an affirmative answer.
// =============================================================================

const TIERS = [
  ['alchemy', alchemyNftCollections],
  ['moralis', moralisNftCollections],
  ['reservoir', reservoirNftCollections],
];

// A stored entry is replayed only if it is labelled (#124): an observed status,
// a collections array, a known source tier, and an as_of no older than the
// cache window and not in the future. Anything else (an unlabelled or
// hand-written entry, a store that outlived its TTL) is ignored and the
// providers are asked again; it never reads as a value.
const SOURCES = new Set(TIERS.map(([source]) => source));
export function isReplayableNftEntry(e, now = Date.now()) {
  if (!isObj(e)) return false;
  if (e.status !== STATUS.OBSERVED && e.status !== STATUS.OBSERVED_ZERO) return false;
  if (!Array.isArray(e.collections)) return false;
  if (e.status === STATUS.OBSERVED_ZERO ? e.collections.length !== 0 : e.collections.length === 0) return false;
  if (typeof e.source !== 'string' || !SOURCES.has(e.source)) return false;
  const t = typeof e.as_of === 'string' ? Date.parse(e.as_of) : NaN;
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  return age >= 0 && age < NFT_CACHE_TTL * 1000;
}

/**
 * One chain. Returns
 *   { status: observed | observed_zero, collections, as_of, source }  or
 *   { status: unavailable, collections: null, reason, tiers: [{source, reason}] }
 */
export async function getNftCollections(chain, env, wallet) {
  const cacheKey = `${NFT_CACHE_PREFIX}${chain.id}:${wallet.toLowerCase()}`;
  const cached = await cacheGet(env, cacheKey);
  if (isReplayableNftEntry(cached)) {
    return { ...cached, cached: true };
  }

  const tiers = [];
  for (const [source, tier] of TIERS) {
    let list;
    try {
      list = await tier(chain, env, wallet);
    } catch (e) {
      tiers.push({ source, reason: e instanceof TierError ? e.reason : 'internal_error' });
      continue;
    }
    // Sort by floor-implied value desc (unknown floor last), then count desc.
    const v = (x) => (x.floorEth == null || x.count == null ? -1 : x.floorEth * x.count);
    list.sort((a, b) => v(b) - v(a) || (b.count ?? -1) - (a.count ?? -1));
    const collections = list.slice(0, MAX_COLLECTIONS_PER_CHAIN);
    const result = {
      status: collections.length ? STATUS.OBSERVED : STATUS.OBSERVED_ZERO,
      collections,
      as_of: new Date(Date.now()).toISOString(),
      source,
    };
    await cacheSet(env, cacheKey, result, NFT_CACHE_TTL);
    return { ...result, cached: false };
  }
  const configured = tiers.some((t) => t.reason !== 'not_configured' && t.reason !== 'unsupported_chain');
  return {
    status: STATUS.UNAVAILABLE,
    collections: null,
    as_of: null,
    source: null,
    reason: configured ? 'all_providers_failed' : 'no_provider_for_chain',
    tiers,
  };
}

// Totals for one chain: only over an observed answer; floor-implied value
// only over collections whose floor is known, with the excluded count.
function chainTotals(r) {
  if (r.status !== STATUS.OBSERVED && r.status !== STATUS.OBSERVED_ZERO) {
    return { totalCount: null, totalFloorEth: null, floorExcluded: null, countExcluded: null };
  }
  // A collection with no readable count is listed but counted in no total.
  const counted = r.collections.filter((x) => x.count != null);
  const withFloor = counted.filter((x) => x.floorEth != null);
  return {
    totalCount: counted.reduce((s, x) => s + x.count, 0),
    totalFloorEth: withFloor.reduce((s, x) => s + x.floorEth * x.count, 0),
    floorExcluded: r.collections.length - withFloor.length,
    countExcluded: r.collections.length - counted.length,
  };
}

// Fan out to every requested chain in parallel. Per-chain failures are
// isolated and marked: a Reservoir 503 on Linea never stops Ethereum's
// response, and never reads as "no NFTs on Linea".
export async function getAllNftCollections(env, wallet, chains) {
  return Promise.all(chains.map((c) =>
    getNftCollections(c, env, wallet).catch(() => ({
      status: STATUS.UNAVAILABLE, collections: null, as_of: null, source: null,
      reason: 'internal_error', tiers: [],
    })).then((r) => {
      const t = chainTotals(r);
      return {
        chain:     c.id,
        chainName: c.name,
        chainId:   c.chainId,
        status:    r.status,
        as_of:     r.as_of,
        source:    r.source,
        evidence_type: evidenceTypeOf('nft', r.source),
        ...(r.reason ? { reason: r.reason, tiers: r.tiers } : {}),
        cached:    !!r.cached,
        collections: r.collections && r.collections.map((x) => ({
          ...x, evidence_type: evidenceTypeOf('nft', x.source), floor_evidence_type: x.floorEth == null ? null : NFT_FLOOR_TYPE,
          floor_sub_kind: x.floorEth == null ? null : NFT_FLOOR_SUB_KIND,
        })),
        totalCount: t.totalCount,
        totalFloorEth: t.totalFloorEth,
        floor_excluded: t.floorExcluded,
        count_excluded: t.countExcluded,
      };
    })
  ));
}
