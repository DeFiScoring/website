// worker/lib/protocols.js
// ----------------------------------------------------------------------------
// Protocols catalog with optional DeFiLlama enrichment. The bundled catalog
// (PROTOCOLS) is the source of truth for slug/category/contracts; DeFiLlama
// adds live TVL + per-chain TVL when a slug match exists.
//
// Two upstream reads, both small enough for a Worker:
//   /tvl/{slug}   one number per protocol
//   /protocols    one list, for audits, links and the current per-chain TVL
// Never /protocol/{slug}: it carries the full daily history (27 MB for one
// protocol), so 15 of them ended the Worker with error 1102, and its `tvl` is
// that history, not a number, so every TVL read as unknown.
//
// Cached 1h in KV: DeFiLlama TVL doesn't move fast enough to need a tighter
// window.
// ----------------------------------------------------------------------------

import { PROTOCOLS, PROTOCOLS_BY_SLUG, RISK_PROFILES } from './protocols-data.js';
import { cacheGet, cacheSet } from './cache.js';

const DEFILLAMA_TVL = 'https://api.llama.fi/tvl/';
const DEFILLAMA_LIST = 'https://api.llama.fi/protocols';
const METADATA_KEY = 'defillama:metadata:v1';
const CATALOG_CACHE_TTL = 3600; // 1h
// A failed DeFiLlama read is tried again after this long (KV's minimum TTL), not
// after an hour (#198). In the catalog, only what failed is read again.
const FAILED_ENRICHMENT_TTL = 60;

export function tvlOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean' || typeof v === 'object') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const NO_METADATA = { chainTvls: null, audits: null, auditLinks: [], url: null, twitter: null, description: null, logo: null };

// null: the read failed. Otherwise { tvlUsd }, null when the answer is not a number.
async function fetchTvl(slug) {
  try {
    const r = await fetch(DEFILLAMA_TVL + encodeURIComponent(slug), { headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    return { tvlUsd: tvlOrNull(await r.json()) };
  } catch { return null; }
}

// Metadata of the catalog's protocols by slug, or null when the list could not be read.
// Only the catalog's rows are kept, so the cache entry stays small.
async function loadMetadata(env) {
  const cached = await cacheGet(env, METADATA_KEY);
  if (cached) return cached.rows;
  let rows = null;
  try {
    const r = await fetch(DEFILLAMA_LIST, { headers: { accept: 'application/json' } });
    const list = r.ok ? await r.json() : null;
    if (Array.isArray(list)) {
      rows = {};
      for (const j of list) {
        if (!j || !PROTOCOLS_BY_SLUG.has(j.slug)) continue;
        rows[j.slug] = {
          chainTvls:   j.chainTvls || null,
          audits:      tvlOrNull(j.audits), // absent is unknown, not 0 audits
          auditLinks:  j.audit_links || [],
          url:         j.url || null,
          twitter:     j.twitter || null,
          description: j.description || null,
          logo:        j.logo || null,
        };
      }
    }
  } catch { rows = null; }
  await cacheSet(env, METADATA_KEY, { rows }, rows ? CATALOG_CACHE_TTL : FAILED_ENRICHMENT_TTL);
  return rows;
}

// A missing or non-numeric upstream tvl is unknown, not zero (#580). An observed
// 0 stays 0; `missing` names every required input that was absent. `metadata`
// says why the other fields are empty: `not_listed` or `unavailable`.
function defillamaRecord(slug, tvl, rows) {
  if (tvl === null) return null;
  return {
    tvlUsd:   tvl.tvlUsd,
    missing:  tvl.tvlUsd === null ? ['tvl'] : [],
    metadata: rows === null ? 'unavailable' : rows[slug] ? 'read' : 'not_listed',
    ...(rows?.[slug] || NO_METADATA),
  };
}

/** True when an upstream read failed for this row, so it is worth reading again soon. */
export function needsRetry(p) {
  return p.defillama === null || p.defillama?.metadata === 'unavailable';
}

// Reads the TVL of the rows that have none; a row whose TVL was read keeps it.
async function enrichAll(list, env, enrichLimit) {
  const rows = await loadMetadata(env);
  const out = [];
  for (let i = 0; i < list.length; i += enrichLimit) {
    out.push(...await Promise.all(list.slice(i, i + enrichLimit).map(async (p) => ({
      ...p, defillama: defillamaRecord(p.slug, p.defillama || await fetchTvl(p.slug), rows),
    }))));
  }
  return out;
}

// Public: enriched single-protocol record. Catalog row + live TVL/audits.
export async function getProtocolEnriched(slug, env) {
  const base = PROTOCOLS_BY_SLUG.get(slug);
  if (!base) return null;
  const cacheKey = `protocol:${slug}:v2`; // v1 entries hold the full history
  const cached = await cacheGet(env, cacheKey);
  if (cached) return cached;
  const [enriched] = await enrichAll([base], env, 1);
  await cacheSet(env, cacheKey, enriched, needsRetry(enriched) ? FAILED_ENRICHMENT_TTL : CATALOG_CACHE_TTL);
  return enriched;
}

// Public: full catalog, optionally enriched. enrichLimit caps how many
// concurrent DeFiLlama lookups happen (the catalog has ~15 entries today,
// so all-at-once is fine, but the cap exists so a future 200-protocol
// catalog doesn't fan out 200 HTTPs simultaneously).
/**
 * Returns the catalog plus WHEN its TVL figures were actually fetched.
 *
 * The handler used to stamp `new Date()` on every response, so an hour-old
 * cached catalog was presented as if it had just been read. For a tool people
 * make decisions with, a timestamp that always says "now" is worse than none:
 * it converts "we do not know how fresh this is" into a false claim of
 * freshness. `fetched_at` travels with the cached payload so it survives the
 * cache and reports the truth.
 */
export async function getCatalogWithMeta(env, opts = {}) {
  const { enrich = true, enrichLimit = 20 } = opts;
  const cacheKey = `catalog:enriched:v1`;
  if (enrich) {
    const cached = await cacheGet(env, cacheKey);
    if (cached && cached.protocols) {
      if (!cached.retry_at || Date.now() < cached.retry_at) return { protocols: cached.protocols, fetched_at: cached.fetched_at, cached: true };
      const reread = new Map((await enrichAll(cached.protocols.filter(needsRetry), env, enrichLimit)).map((p) => [p.slug, p]));
      const protocols = cached.protocols.map((p) => reread.get(p.slug) || p);
      // fetched_at and the expiry stay those of the first read: the other figures are still that old.
      const left = CATALOG_CACHE_TTL - Math.floor((Date.now() - cached.fetched_at) / 1000);
      if (left >= FAILED_ENRICHMENT_TTL) await cacheSet(env, cacheKey, catalogEntry(protocols, cached.fetched_at), left);
      return { protocols, fetched_at: cached.fetched_at, cached: true };
    }
    // Payload written before this field existed: report unknown, never now.
    if (Array.isArray(cached)) return { protocols: cached, fetched_at: null, cached: true };
  }
  if (!enrich) return { protocols: PROTOCOLS, fetched_at: null, cached: false };

  const fresh = await enrichAll(PROTOCOLS, env, enrichLimit);
  const fetched_at = Date.now();
  await cacheSet(env, cacheKey, catalogEntry(fresh, fetched_at), CATALOG_CACHE_TTL);
  return { protocols: fresh, fetched_at, cached: false };
}

function catalogEntry(protocols, fetched_at) {
  return { protocols, fetched_at, ...(protocols.some(needsRetry) ? { retry_at: Date.now() + FAILED_ENRICHMENT_TTL * 1000 } : {}) };
}

/** Slugs whose DeFiLlama read failed: `defillama: null`, unknown rather than zero. */
export function enrichmentFailed(protocols) {
  return protocols.filter((p) => p.defillama === null).map((p) => p.slug);
}

export async function getCatalog(env, { enrich = true, enrichLimit = 20 } = {}) {
  const r = await getCatalogWithMeta(env, { enrich, enrichLimit });
  return r.protocols;
}

// Public: re-export risk profiles so handlers can resolve `?profile=` params
// without importing from -data.js directly.
export { RISK_PROFILES };
