// worker/lib/read-envelope.js — the /api/v1 read envelope (#157, shared by #166).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md; schema:
// docs/data-contracts/schemas/read-api-v1.schema.json.
//
// Every v1 response is { data, meta, status, links }:
//   meta   { as_of, known_at, generated_at, schema_version, policy_version,
//            methodology_url, license_notice, coverage }
//   status one of LIST_STATUS / ITEM-level words below, or 'error'
//   links  { self, next }
// Absent values are null with a reason (never 0). Times are ISO-8601 UTC.
//
// The cache key is the response minus generated_at: two reads of the same
// as-of and known-at give the same ETag.
// ----------------------------------------------------------------------------

export const SCHEMA_VERSION = '1.0.0-beta';
export const METHODOLOGY_URL = '/methodology/';
export const LICENSE_NOTICE =
  'Directory data is published for reference. Fields withheld under a source licence are null with reason "licence".';

/**
 * #119 data-status words (STATUS_VERSION "1"), pinned until #265 merges
 * worker/lib/data-status.js; test/read-api-v1.mjs compares them with that
 * module whenever it exists. Then this becomes an import.
 */
export const DATA_STATUS = Object.freeze([
  'observed', 'observed_zero', 'stale', 'partial', 'unavailable', 'insufficient', 'unpriced', 'demo', 'conflicting',
]);

/** Response-level status. */
export const LIST_STATUS = Object.freeze(['populated', 'empty', 'none-yet', 'partial', 'stale', 'unavailable', 'error']);
/** Item-level status of a directory subject. `provisional` is never published. */
export const ITEM_STATUS = Object.freeze(['active', 'unranked', 'excluded', 'pending', 'tombstoned', 'delisted', 'disputed']);
/** Resolution outcomes. */
export const RESOLVE_STATUS = Object.freeze(['resolved', 'resolved-historical', 'ambiguous', 'tombstoned', 'not-found']);
/** Reasons a field is null. */
export const NULL_REASONS = Object.freeze(['not-recorded', 'licence', 'not-applicable', 'not-available', 'unknown']);

export const ERROR_CODES = Object.freeze({
  invalid_id: 400, invalid_parameter: 400, invalid_cursor: 400, invalid_as_of: 400,
  not_found: 404, method_not_allowed: 405, payload_too_large: 413, rate_limited: 429, registry_unavailable: 503,
});

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * Parse ?as_of= (ISO-8601 or unix ms). Returns { ok, ms, explicit, clamped }
 * or { ok: false }. A time after `now` is read as `now` and reported as
 * clamped: it names the present, which moves, not a fixed moment.
 */
export function parseAsOf(v, now) {
  if (v == null || v === '') return { ok: true, ms: now, explicit: false, clamped: false };
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isSafeInteger(ms) || ms < 0) return { ok: false };
  return { ok: true, ms: Math.min(ms, now), explicit: true, clamped: ms > now };
}

// Cursors pin the known-at time of the first page so a subject recorded
// mid-walk neither appears nor shifts the order: each page reads the
// registry as it was known when the walk started.
export function encodeCursor(c) {
  return btoa(JSON.stringify(c)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeCursor(s) {
  try {
    const c = JSON.parse(atob(s.replace(/-/g, '+').replace(/_/g, '/')));
    if (!c || typeof c.after !== 'string' || !Number.isSafeInteger(c.known_at) || !Number.isSafeInteger(c.as_of)) return null;
    return c;
  } catch { return null; }
}

/** Sorted-key JSON, the hashed form for ETags. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Build the envelope object. */
export function envelope({ data, status, asOf, knownAt, now, policyVersion = null, coverage = null, self, next = null, methodologyUrl = METHODOLOGY_URL }) {
  return {
    data,
    meta: {
      as_of: iso(asOf), known_at: iso(knownAt), generated_at: iso(now),
      schema_version: SCHEMA_VERSION, policy_version: policyVersion,
      methodology_url: methodologyUrl, license_notice: LICENSE_NOTICE, coverage,
    },
    status,
    links: { self, next },
  };
}

/** How long a cache may keep a body pinned to the past, in seconds. */
export const REVOCABLE_MAX_AGE_S = 300;

/** A JSON Response with ETag and as-of cache semantics.
 *
 * `authority` (optional, #754): the publication-authority verdict for the
 * package this body carries. When given and it does not allow a current
 * answer, the response is never a 304 and never shared-cacheable, so a
 * conditional read cannot endorse a withdrawn or superseded package. Callers
 * that pass nothing keep the previous behaviour.
 * `noStore` (optional): an answer no cache may store or confirm with a 304: a
 * write's answer, such as a corrections receipt that names one reporter's
 * request_id, or a body that carries a withdrawn model's rating (#754).
 */
export async function respond(body, { httpStatus = 200, explicitAsOf = false, request, authority = null, noStore = false } = {}) {
  const { generated_at, ...metaRest } = body.meta;
  const etag = `"${(await sha256Hex(canonicalJson({ ...body, meta: metaRest }))).slice(0, 32)}"`;
  const endorses = authority == null || authority.verdict === 'serve_current' || authority.verdict === 'revalidate';
  // A read pinned to the past keeps its data, but not for ever its permission:
  // a source licence can end and a model can be withdrawn (#754, #195). It is
  // cached for REVOCABLE_MAX_AGE_S, which is therefore the longest a cache can
  // go on answering with a value that was withdrawn at the source.
  // A current read is a hot read: short, revalidated by ETag.
  // A private (per-tenant) variant never goes to a shared cache.
  // Never stored by any cache: a server error, a rate-limit refusal (it says
  // nothing about the resource), a write (noStore), or a verdict that does
  // not endorse the current package.
  const cache = httpStatus >= 500 || httpStatus === 429 || noStore || !endorses ? 'no-store'
    : authority?.private === true ? 'private, max-age=0, must-revalidate'
    : explicitAsOf ? `public, max-age=${REVOCABLE_MAX_AGE_S}, must-revalidate` : 'public, max-age=60, must-revalidate';
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache, etag, 'x-content-type-options': 'nosniff' };
  if (authority?.private === true) headers.vary = 'Authorization, Cookie';
  if (request && httpStatus === 200 && endorses && !noStore && request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(JSON.stringify(body), { status: httpStatus, headers });
}

/** Error envelope. */
export function errorBody(code, message, { now, self }) {
  const status = ERROR_CODES[code] === 503 ? 'unavailable' : 'error';
  return envelope({ data: { error: { code, message } }, status, asOf: null, knownAt: null, now, self });
}
