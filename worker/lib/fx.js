// worker/lib/fx.js
// ----------------------------------------------------------------------------
// USD → fiat display rate as a data-status value object (#73, vocabulary #119).
//
// usdToFiatRate() used to return 1 on every failure path, so with the rate
// unavailable the DefiLlama pricing tier relabelled dollars as the requested
// currency: $500 of ETH displayed as ¥500. A failed lookup is now
// `unavailable` and callers either price in USD and say so, or leave the
// value unpriced. There is no numeric fallback anywhere in this module.
//
// Display only: the score path is USD-only (test/currency.mjs).
// Known limitation (#168, planning note on #73): the rate is read from a
// USD-stablecoin quote, so a depeg of that coin skews conversions.
// ----------------------------------------------------------------------------

import { scoringFetch } from "./scoring-fetch.js";
import { cacheGet, cacheSet } from './cache.js';
import { STATUS } from './data-status.js';

const CG_FREE = 'https://api.coingecko.com/api/v3';
const CG_PRO  = 'https://pro-api.coingecko.com/api/v3';
const FX_TTL = 600;                 // freshness budget; never served past it
const FX_SOURCE = 'coingecko:usd-coin';

const cgBase = (env) => (env && env.COINGECKO_KEY ? CG_PRO : CG_FREE);
const cgHeaders = (env) => (env && env.COINGECKO_KEY ? { 'x-cg-pro-api-key': env.COINGECKO_KEY } : {});

export const FIAT_RE = /^[A-Z]{3}$/;

/**
 * { status: 'observed', rate, as_of, source }  or
 * { status: 'unavailable', rate: null, as_of: null, source, reason }
 * USD itself is { status: 'observed', rate: 1, source: 'identity' }.
 */
export async function getUsdFxRate(env, fiat) {
  const f = String(fiat || 'USD').toUpperCase();
  if (f === 'USD') return { status: STATUS.OBSERVED, rate: 1, as_of: null, source: 'identity' };
  if (!FIAT_RE.test(f)) return { status: STATUS.UNAVAILABLE, rate: null, as_of: null, source: null, reason: 'invalid_currency' };
  const low = f.toLowerCase();
  const ck = `px:fx:v2:usd:${low}`;
  const cached = await cacheGet(env, ck);
  // The KV TTL is the first guard; the rate's own as_of is the second, so a
  // cache that returns an entry late (or one with no date) never converts.
  const age = cached ? (Date.now() - Date.parse(cached.as_of)) / 1000 : NaN;
  if (cached && typeof cached.rate === 'number' && cached.rate > 0 && age >= -60 && age <= FX_TTL) {
    return { status: STATUS.OBSERVED, rate: cached.rate, as_of: cached.as_of, source: FX_SOURCE, cached: true };
  }
  let reason;
  try {
    const r = await scoringFetch(`${cgBase(env)}/simple/price?ids=usd-coin&vs_currencies=${low}`, { headers: cgHeaders(env) });
    if (!r.ok) {
      reason = 'http_' + r.status;
    } else {
      let j = null;
      try { j = await r.json(); } catch { /* malformed */ }
      const rate = Number(j && j['usd-coin'] && j['usd-coin'][low]);
      if (Number.isFinite(rate) && rate > 0) {
        const as_of = new Date().toISOString();
        await cacheSet(env, ck, { rate, as_of }, FX_TTL);
        return { status: STATUS.OBSERVED, rate, as_of, source: FX_SOURCE, cached: false };
      }
      reason = j && typeof j === 'object' ? 'rate_missing' : 'malformed';
    }
  } catch {
    reason = 'network_error';
  }
  return { status: STATUS.UNAVAILABLE, rate: null, as_of: null, source: FX_SOURCE, reason };
}
