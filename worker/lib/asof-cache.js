// As-of cache envelope (#198). A variant of worker/lib/cache.js that stores
// when a value was observed, distinguishes the three ways a read can come
// back empty, and refuses to cache a failure as data.
//
// worker/lib/cache.js keeps its signature and behaviour; callers move to this
// variant with their owners (the NFT case is #106/#123).
//
// Envelope: { v, value, as_of, ingested_at, status, source, cohort_id?,
//             evidence_ref?, reason?, soft_expires_at }
//   status        #119 word
//   soft_expires_at  ISO time after which the entry is still returned, but as
//                 soft_expired (the caller decides whether to serve it stale)
// The KV hard TTL is longer than the soft expiry so a stale-but-known value
// outlives its freshness window; once KV drops it, it is a miss by design.

export const ASOF_CACHE_VERSION = 1;

export const CACHE_OUTCOME = Object.freeze({
  HIT: "hit",
  SOFT_EXPIRED: "soft_expired",
  MISS: "miss",
  ERROR: "error",
  NOT_CURRENT: "not_current",
});

// A failure marker lives at most this long, so a recovered provider is
// retried soon (KV's minimum expirationTtl is 60 s).
export const FAILURE_MARKER_MAX_TTL_S = 300;
const KV_MIN_TTL_S = 60;

const STATUSES = new Set(["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function isEmptyish(v) {
  if (v === 0 || v === "0" || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

/**
 * Validate an envelope before it is written. Returns null when acceptable,
 * else a reason code. The rule that matters: an empty-looking value ([], {},
 * 0) is only storable with status observed_zero (the source affirmatively
 * said "none"); an unavailable/insufficient envelope carries value null.
 */
export function envelopeProblem(env) {
  if (!env || typeof env !== "object") return "not_an_object";
  if (!STATUSES.has(env.status)) return "bad_status";
  if (!ISO_RE.test(env.ingested_at || "")) return "bad_ingested_at";
  if (env.as_of !== null && !ISO_RE.test(env.as_of || "")) return "bad_as_of";
  if (!env.source) return "missing_source";
  if (["unavailable", "insufficient"].includes(env.status)) {
    if (env.value !== null && env.value !== undefined) return "failure_with_value";
    if (!env.reason) return "failure_without_reason";
    return null;
  }
  if (env.status === "demo") return "demo_not_cacheable";
  if (env.as_of === null) return "observation_without_as_of";
  if (isEmptyish(env.value) && env.status !== "observed_zero") return "empty_value_not_observed_zero";
  return null;
}

/** A short-lived explicit failure marker: never [], {} or 0. */
export function failureMarker({ reason, source, now }) {
  return { status: "unavailable", value: null, reason, source, as_of: null, ingested_at: now };
}

/**
 * Write an envelope. softTtlMs is the freshness window; hardTtlS the KV
 * lifetime (>= soft). Failure markers are clamped to FAILURE_MARKER_MAX_TTL_S.
 * Returns { ok } or { ok:false, reason } (never throws on a KV error; reports it).
 */
export async function envelopePut(kv, key, env, { now, softTtlMs, hardTtlS }) {
  const problem = envelopeProblem(env);
  if (problem) return { ok: false, reason: problem };
  const nowMs = Date.parse(now);
  const isFailure = env.status === "unavailable" || env.status === "insufficient";
  let ttl = Math.max(KV_MIN_TTL_S, Math.ceil(hardTtlS ?? (softTtlMs / 1000) * 4));
  if (isFailure) ttl = Math.min(ttl, FAILURE_MARKER_MAX_TTL_S);
  const soft = isFailure ? Math.min(softTtlMs ?? ttl * 1000, ttl * 1000) : softTtlMs;
  const stored = { v: ASOF_CACHE_VERSION, ...env, soft_expires_at: new Date(nowMs + soft).toISOString() };
  try {
    await kv.put(key, JSON.stringify(stored), { expirationTtl: ttl });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: "kv_error", error: String(e && e.message || e) };
  }
}

/**
 * Read an envelope. Outcomes:
 *   hit           envelope within its soft expiry
 *   soft_expired  envelope past soft expiry, still stored (serve as stale or refresh)
 *   miss          nothing stored (or KV's hard TTL elapsed)
 *   error         KV threw, or the stored bytes are not a valid envelope
 *   not_current   `expect` was given and the stored envelope is for another publication
 * Returns { outcome, envelope?, error? }.
 */
export async function envelopeGet(kv, key, { now, expect = null }) {
  let raw;
  try {
    raw = await kv.get(key);
  } catch (e) {
    return { outcome: CACHE_OUTCOME.ERROR, error: String(e && e.message || e) };
  }
  if (raw === null || raw === undefined) return { outcome: CACHE_OUTCOME.MISS };
  let env;
  try { env = JSON.parse(raw); } catch { return { outcome: CACHE_OUTCOME.ERROR, error: "not_json" }; }
  if (!env || env.v !== ASOF_CACHE_VERSION || envelopeProblem(env)) {
    return { outcome: CACHE_OUTCOME.ERROR, error: "not_an_envelope" };
  }
  // `expect` (optional): the publication the authority record selects now,
  // e.g. { cohort_id }. A stored envelope for any other publication is not
  // returned: a superseded or withdrawn answer is never served from cache.
  if (expect && Object.entries(expect).some(([k, v]) => env[k] !== v)) {
    return { outcome: CACHE_OUTCOME.NOT_CURRENT, stored: Object.fromEntries(Object.keys(expect).map((k) => [k, env[k] ?? null])) };
  }
  const expired = Date.parse(now) >= Date.parse(env.soft_expires_at);
  return { outcome: expired ? CACHE_OUTCOME.SOFT_EXPIRED : CACHE_OUTCOME.HIT, envelope: env };
}
