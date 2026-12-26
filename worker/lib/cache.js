// worker/lib/cache.js
// ----------------------------------------------------------------------------
// Thin wrapper over Cloudflare KV with an in-memory fallback so the new
// modules work in `wrangler dev` even before a CACHE binding is provisioned.
//
// We piggyback on the existing DEFI_CACHE namespace (already declared in
// wrangler.jsonc) when no dedicated binding is wired — same TTL semantics,
// just a different key prefix. This avoids forcing a `wrangler kv:namespace
// create` step on every developer.
// ----------------------------------------------------------------------------

const memoryCache = new Map();

function pickKv(env) {
  if (env && env.CACHE) return env.CACHE;
  if (env && env.DEFI_CACHE) return env.DEFI_CACHE;
  return null;
}

/**
 * One read with its outcome (#198):
 *   { state: 'hit', value }          the entry, inside its lifetime
 *   { state: 'miss', value: null }   there is no entry
 *   { state: 'expired', value: null }  the in-memory entry outlived its TTL
 *                                    (KV drops an expired entry itself: 'miss')
 *   { state: 'error', value: null, reason }  the read failed ('read_failed')
 *                                    or the entry is not JSON ('malformed')
 * An error says nothing about whether an entry exists.
 */
export async function cacheRead(env, key) {
  const kv = pickKv(env);
  if (kv) {
    let text;
    try { text = await kv.get(key); } catch { return { state: 'error', value: null, reason: 'read_failed' }; }
    if (text === null || text === undefined) return { state: 'miss', value: null };
    try { return { state: 'hit', value: JSON.parse(text) }; } catch { return { state: 'error', value: null, reason: 'malformed' }; }
  }
  const entry = memoryCache.get(key);
  if (!entry) return { state: 'miss', value: null };
  if (entry.expires < Date.now()) {
    memoryCache.delete(key);
    return { state: 'expired', value: null };
  }
  return { state: 'hit', value: entry.value };
}

/** The value alone, for a caller that asks its source again whatever the reason. A failed read is logged. */
export async function cacheGet(env, key) {
  const r = await cacheRead(env, key);
  // The key prefix only: a full key can hold a wallet address.
  if (r.state === 'error') console.warn(`[cache] ${String(key).split(':')[0]}: ${r.reason}`);
  return r.value;
}

export async function cacheSet(env, key, value, ttlSeconds = 60) {
  const kv = pickKv(env);
  if (kv) {
    try {
      await kv.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttlSeconds) });
    } catch { /* swallow KV errors — cache is best-effort */ }
    return;
  }
  memoryCache.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
}
