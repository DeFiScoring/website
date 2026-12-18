// #551: brief, labelled, numeric-free negative cache; never a last-good score.
export const PROTOCOL_ABSTAIN_TTL_SECONDS = 300;
const key = (slug) => "score:abstain:v2:" + slug.toLowerCase();
const eligible = (body, status) => body && body.score === null && body.band == null &&
  typeof body.reason === "string" && body.reason.length > 0 &&
  ((body.status === "unavailable" && status === 502) || (body.status === "insufficient" && status === 200));

export async function cacheProtocolAbstention(env, slug, body, status) {
  if (!env.DEFI_CACHE || !eligible(body, status)) return;
  // Cache failures must not turn an abstention into an HTTP 500.
  try {
    await env.DEFI_CACHE.put(key(slug), JSON.stringify({ body, http_status: status, stored_at: Date.now() }),
      { expirationTtl: PROTOCOL_ABSTAIN_TTL_SECONDS });
  } catch { /* negative caching is best effort */ }
}

export async function readProtocolAbstention(env, slug) {
  if (!env.DEFI_CACHE) return null;
  let entry;
  try { entry = await env.DEFI_CACHE.get(key(slug), "json"); } catch { return null; }
  const age = Date.now() - entry?.stored_at;
  if (!entry || !Number.isFinite(entry.stored_at) || age < 0 || age >= PROTOCOL_ABSTAIN_TTL_SECONDS * 1000 ||
      !eligible(entry.body, entry.http_status)) return null;
  return entry;
}
