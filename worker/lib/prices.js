// worker/lib/prices.js
// ----------------------------------------------------------------------------
// CoinGecko price layer. Routes to the Pro API when COINGECKO_KEY is set,
// otherwise hits the free tier. All responses are cached in KV to stay under
// the free-tier rate limit (~30 req/min) when many wallets are scored at once.
// ----------------------------------------------------------------------------

import { scoringFetch } from "./scoring-fetch.js";
import { cacheGet, cacheSet } from './cache.js';
import { getUsdFxRate } from './fx.js';
import { freshness } from './freshness.js';

const CG_FREE = 'https://api.coingecko.com/api/v3';
const CG_PRO  = 'https://pro-api.coingecko.com/api/v3';

function cgBase(env)    { return env && env.COINGECKO_KEY ? CG_PRO : CG_FREE; }
function cgHeaders(env) { return env && env.COINGECKO_KEY ? { 'x-cg-pro-api-key': env.COINGECKO_KEY } : {}; }

// 60s for spot prices keeps the dashboard near-real-time without hammering
// CoinGecko. Token-price requests with 100+ contracts are deduplicated by the
// sorted-contract cache key below, so a refresh on the same wallet is a
// guaranteed cache hit.
const PRICE_TTL = 60;

// Price cache entries (#73/#146, owner decision 2026-12-16). Each entry records
// when its prices were observed, and is served only while the
// price_observation budget calls it fresh; anything older, undated or
// future-dated is a miss and is fetched again, so a stale entry never reads
// as current. Keys carry a version so entries written before this change, which
// have no date, are never read.
// v3 also drops entries cached before provider timestamps were checked; v4,
// entries cached before each price named its tier.
export const PRICE_CACHE_PREFIX = 'px:v4:';

// The tier that priced an entry (#119). Every entry of a price map names one, so
// a map merged from two tiers still says where each price came from.
export const PRICE_SOURCES = Object.freeze({ coingecko: 'coingecko', defillama: 'defillama' });

async function readPriceCache(env, key, now = Date.now()) {
  const entry = await cacheGet(env, PRICE_CACHE_PREFIX + key);
  if (!entry || typeof entry !== 'object' || !entry.prices || typeof entry.prices !== 'object') return null;
  const f = freshness('price_observation', entry.as_of, now);
  if (f.freshness !== 'fresh') return null;
  // Cache receipt age must not renew a provider's own observation time.
  const rows = Object.hasOwn(entry.prices, 'price') ? [entry.prices] : Object.values(entry.prices);
  if (rows.some(row => !providerTimeFresh(row, 'last_updated_at', now) || !providerTimeFresh(row, 'timestamp', now))) return null;
  return entry.prices;
}

async function writePriceCache(env, key, prices, now = Date.now()) {
  await cacheSet(env, PRICE_CACHE_PREFIX + key, { as_of: new Date(now).toISOString(), status: 'observed', prices }, PRICE_TTL);
}

// Hash a sorted contract list into a short cache key suffix. Avoids blowing
// past KV's 512-byte key limit when wallets hold dozens of tokens. Uses
// SHA-256 (truncated) — collisions are computationally infeasible, so two
// distinct token sets can never serve each other's cached prices. Both
// Cloudflare Workers and Node 18+ expose crypto.subtle globally.
async function hashContracts(contracts) {
  const joined = contracts.slice().sort().join(',');
  if (joined.length <= 200) return joined;
  const data = new TextEncoder().encode(joined);
  const buf = await crypto.subtle.digest('SHA-256', data);
  // 16 hex chars (64 bits) is plenty for a price-cache key — collision
  // probability is ~2^-32 even at 10^9 distinct token sets, which we'll
  // never see, and it keeps KV keys under 64 bytes total.
  const bytes = new Uint8Array(buf, 0, 8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return 'h' + hex + '_' + contracts.length;
}

// Keep only well-formed price entries from a CoinGecko /simple answer: an
// object with a finite, non-negative number under the requested currency.
// CoinGecko's error body ({status: {error_code, error_message}}) arrives with
// HTTP 200 on some plans; without this it was returned — and cached — as a
// price map whose one "token" was `status` (#119).
// CoinGecko last_updated_at and DefiLlama timestamp are Unix seconds.
// A supplied but malformed or stale observation may not be used as a spot
// price. An omitted timestamp remains the legacy request-time observation
// contract; do not invent an actual provider timestamp for it.
function providerTimeFresh(row, field, now = Date.now()) {
  if (!row || typeof row !== 'object') return false;
  if (!Object.hasOwn(row, field)) return true;
  const seconds = row[field];
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 ||
      seconds > 8.64e12) return false;
  return freshness('price_observation', seconds * 1000, now).freshness === 'fresh';
}

function cgPriceMap(j, fiatLow, lowerKeys) {
  const out = {};
  if (!j || typeof j !== 'object' || Array.isArray(j)) return out;
  for (const [k, v] of Object.entries(j)) {
    if (!v || typeof v !== 'object') continue;
    const n = v[fiatLow];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || !providerTimeFresh(v, 'last_updated_at')) continue;
    out[lowerKeys ? k.toLowerCase() : k] = { ...v, source: PRICE_SOURCES.coingecko };
  }
  return out;
}

export async function priceTokens(chain, env, contracts, fiat) {
  if (!contracts || !contracts.length) return {};
  if (!chain.coingecko) return {};
  const fiatLow = String(fiat || 'USD').toLowerCase();
  const cacheKey = `tok:${chain.id}:${fiatLow}:${await hashContracts(contracts)}`;
  const cached = await readPriceCache(env, cacheKey);
  // Empty objects ARE truthy in JS — never serve a cached empty as a hit.
  // A real "no tokens are priced" response is rare and cheap to recompute,
  // and caching empties traps the wallet at $0 for 60s.
  if (cached && Object.keys(cached).length > 0) return cached;

  const url = `${cgBase(env)}/simple/token_price/${chain.coingecko}` +
              `?contract_addresses=${contracts.join(',')}&vs_currencies=${fiatLow}&include_last_updated_at=true`;
  try {
    const r = await scoringFetch(url, { headers: cgHeaders(env) });
    if (!r.ok) return {};
    const j = await r.json();
    // Normalise keys to lowercase so callers can look up by lowercased contract.
    const out = cgPriceMap(j, fiatLow, true);
    // An empty map is never cached (see the read guard above). Dated entries
    // only: a stale or undated cache value is not served as a current price.
    if (Object.keys(out).length > 0) await writePriceCache(env, cacheKey, out);
    return out;
  } catch {
    return {};
  }
}

export async function priceNative(chain, env, fiat) {
  const fiatLow = String(fiat || 'USD').toLowerCase();
  const cacheKey = `native:${chain.nativeCoingeckoId}:${fiatLow}`;
  const cached = await readPriceCache(env, cacheKey);
  if (cached && typeof cached.price === 'number' && Number.isFinite(cached.price) && cached.price > 0) return cached.price;

  const url = `${cgBase(env)}/simple/price?ids=${chain.nativeCoingeckoId}&vs_currencies=${fiatLow}&include_last_updated_at=true`;
  try {
    const r = await scoringFetch(url, { headers: cgHeaders(env) });
    if (!r.ok) return 0;
    const j = await r.json();
    const row = cgPriceMap(j, fiatLow, false)[chain.nativeCoingeckoId];
    const price = row?.[fiatLow];
    // Keep the scalar compatibility sentinel for no usable price. A positive
    // price may enter the cache only with its original timestamp if supplied.
    if (!(price > 0)) return 0;
    await writePriceCache(env, cacheKey, { price,
      ...(Object.hasOwn(row, 'last_updated_at') ? { last_updated_at: row.last_updated_at } : {}) });
    return price;
  } catch {
    return 0;
  }
}

// Batch-price every native asset across all chains in one request. Used by
// the portfolio handler so we don't fan out 11 separate /simple/price calls.
// ----------------------------------------------------------------------------
// Token pricing with fallbacks. Real-world failure modes we cover:
//   - CoinGecko `/simple/token_price/<chain>?contract=<addr>` returns {} when
//     the token isn't in their per-chain index (extremely common on Polygon
//     for migrated/bridged tokens like RNDR→RENDER).
//   - Free-tier rate limits intermittently 429.
//
// Fallback order — every tier is keyed by the token's own contract:
//   1. CoinGecko per-chain by contract           (cheapest, batched)
//   2. DefiLlama coins.llama.fi by chain:contract (free, no auth, batched)
//
// There is deliberately no ticker tier. A former tier 2 looked an unpriced
// contract up by its symbol and took the first search hit with that ticker,
// so any token calling itself "ABC" (or defaulted to "UNKNOWN") inherited an
// unrelated asset's price and inflated the portfolio total (issue #155). A
// symbol is an attribute, never an identity: a token no contract-keyed tier
// prices stays unpriced, and callers report it as such. Once the registry
// crosswalk (#154) exists, a steward-approved mapping is the only other path
// from a contract to a provider price id.
//
// Returns { [contract]: { [fiat]: number, source } } with lowercased keys, identical
// shape to priceTokens() so callers don't have to branch on which tier won.
// ----------------------------------------------------------------------------

const LLAMA_PRICES = 'https://coins.llama.fi/prices/current';

// USD→<fiat> cross-rate, cached. DefiLlama quotes in USD only, so every
// non-USD portfolio needs one. This used to be refetched on every call (and
// with a `cacheGet` whose result was assigned to an unused variable), which
// meant an 11-chain scan in EUR spent 11 subrequests re-asking CoinGecko for
// the same number.
async function usdToFiatRate(env, fiatLow) {
  // #73: null when the rate is unavailable — never 1. A USD price times a
  // made-up rate of 1 relabelled dollars as the requested currency.
  const fx = await getUsdFxRate(env, fiatLow);
  return fx.status === 'observed' ? fx.rate : null;
}

async function priceByLlama(chain, env, tokens, fiat) {
  if (!chain.defillama || !tokens.length) return {};
  const fiatLow = String(fiat).toLowerCase();
  const keys = tokens.map((t) => `${chain.defillama}:${t.contract.toLowerCase()}`);
  const url = `${LLAMA_PRICES}/${keys.join(',')}`;
  try {
    const r = await scoringFetch(url);
    if (!r.ok) return {};
    const j = await r.json();
    const coins = j.coins || {};
    const usdToFiat = await usdToFiatRate(env, fiatLow);
    if (usdToFiat == null) return {}; // left unpriced in this currency, never relabelled
    const out = {};
    for (const [k, v] of Object.entries(coins)) {
      const contract = k.split(':')[1]?.toLowerCase();
      if (!contract || !keys.includes(k) || typeof v?.price !== 'number' || !Number.isFinite(v.price) ||
          v.price < 0 || !providerTimeFresh(v, 'timestamp')) continue;
      const price = v.price * usdToFiat;
      if (!Number.isFinite(price)) continue;
      out[contract] = { [fiatLow]: price, source: PRICE_SOURCES.defillama, ...(Object.hasOwn(v, 'timestamp') ? { timestamp: v.timestamp } : {}) };
    }
    return out;
  } catch { return {}; }
}

// Native-coin prices from DefiLlama, keyed by CoinGecko id. Same shape as the
// CoinGecko /simple/price response so it can be merged straight in.
async function nativesByLlama(env, fiatLow, ids) {
  if (!ids.length) return {};
  const url = `${LLAMA_PRICES}/${ids.map((id) => `coingecko:${id}`).join(',')}`;
  try {
    const r = await scoringFetch(url);
    if (!r.ok) return {};
    const j = await r.json();
    const coins = j.coins || {};
    const usdToFiat = await usdToFiatRate(env, fiatLow);
    if (usdToFiat == null) return {}; // left unpriced in this currency, never relabelled
    const out = {};
    for (const [k, v] of Object.entries(coins)) {
      const id = k.slice('coingecko:'.length);
      if (!id || k !== 'coingecko:' + id || !ids.includes(id) || typeof v?.price !== 'number' ||
          !Number.isFinite(v.price) || v.price < 0 || !providerTimeFresh(v, 'timestamp')) continue;
      const price = v.price * usdToFiat;
      if (!Number.isFinite(price)) continue;
      out[id] = { [fiatLow]: price, source: PRICE_SOURCES.defillama, ...(Object.hasOwn(v, 'timestamp') ? { timestamp: v.timestamp } : {}) };
    }
    return out;
  } catch { return {}; }
}

export async function priceTokensWithFallback(chain, env, tokens, fiat) {
  if (!tokens || !tokens.length) return {};
  const fiatLow = String(fiat || 'USD').toLowerCase();

  // Tier 1 — CoinGecko by contract (existing path).
  const contracts = tokens.map((t) => (t.contract || '').toLowerCase()).filter(Boolean);
  const tier1 = await priceTokens(chain, env, contracts, fiat).catch(() => ({}));
  const have = (c) => tier1[c.toLowerCase()] && Number(tier1[c.toLowerCase()][fiatLow]) > 0;

  // Tier 2 — DefiLlama, keyed by chain:contract, for what's still missing.
  const missing2 = tokens.filter((t) => t.contract && !have(t.contract));
  const tier2 = missing2.length ? await priceByLlama(chain, env, missing2, fiat).catch(() => ({})) : {};

  return { ...tier1, ...tier2 };
}

export async function priceMultipleNatives(env, fiat, ids) {
  const fiatLow = String(fiat || 'USD').toLowerCase();
  const idList = Array.from(new Set(ids)).sort();
  if (!idList.length) return {};
  const cacheKey = `natives:${fiatLow}:${idList.join(',')}`;
  const cached = await readPriceCache(env, cacheKey);
  // Same empty-cache guard as priceTokens. A native-price miss costs us
  // showing $0 for the chain header — strictly worse than refetching.
  if (cached && Object.keys(cached).length > 0) return cached;

  let out = {};
  const url = `${cgBase(env)}/simple/price?ids=${idList.join(',')}&vs_currencies=${fiatLow}&include_last_updated_at=true`;
  try {
    const r = await scoringFetch(url, { headers: cgHeaders(env) });
    if (r.ok) {
      const j = await r.json();
      out = cgPriceMap(j, fiatLow, false);
    }
  } catch { /* fall through to the DefiLlama tier */ }

  // ERC-20s already had a three-tier price fallback; native coins had none, so
  // a single CoinGecko 429 (routine on the keyless free tier) priced ETH at 0
  // and the whole wallet reported $0 — which then made the portfolio_health
  // pillar report `real: false` and quietly dropped 25% of the score to a
  // neutral 50. Fill whatever CoinGecko missed from DefiLlama.
  const missing = idList.filter((id) => !(Number(out[id]?.[fiatLow]) > 0));
  if (missing.length) {
    const llama = await nativesByLlama(env, fiatLow, missing).catch(() => ({}));
    out = { ...out, ...llama };
  }

  if (Object.keys(out).length > 0) {
    await writePriceCache(env, cacheKey, out);
  }
  return out;
}
