// worker/handlers/v1/ratings.js — the published rating of every asset, /api/v1 (#217).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Ratings in force (#217)".
//
//   GET /api/v1/ratings[?as_of=][&limit=][&cursor=]
//
// Returns null for any other path. One row per asset that a published risk
// snapshot holds, in identifier order: this is not a ranking. The rating is the
// one the asset's own evidence read gives (lib/ratings-in-force.js). An asset
// without a row was never rated; a held rating has a row with its reason and no
// figure. Separate from the ranking read, so that a failure here leaves ranks
// readable, and never the reverse. Any unreadable snapshot answers 503.
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, parseAsOf, encodeCursor, decodeCursor, ERROR_CODES } from '../../lib/read-envelope.js';
import { ratingsInForce, ratingOf } from '../../lib/ratings-in-force.js';
import { RISK_QUANTITY } from '../../lib/snapshot.js';

const PATH = '/api/v1/ratings';
const MAX_LIMIT = 500, DEFAULT_LIMIT = 100;

export async function handleV1Ratings(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== PATH) return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const q = url.searchParams;
  const asOf = parseAsOf(q.get('as_of'), now);
  if (!asOf.ok) return fail('invalid_as_of', 'as_of is an ISO-8601 time or unix milliseconds');
  const limit = q.get('limit') == null ? DEFAULT_LIMIT : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  let after = null;
  const at = asOf.explicit ? asOf.ms : null;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || typeof c.after !== 'string') return fail('invalid_cursor', 'cursor is not valid');
    after = c.after;
  }
  try {
    if (!env?.HEALTH_DB) throw new Error('no database binding');
    const items = await ratingsInForce(env.HEALTH_DB, at);
    const ids = [...items.keys()].sort();
    // What the pages were cut from: a reader that walks them checks it is the same set on each.
    const snapshots = [...new Set([...items.values()].map((i) => i.snapshot_id))].sort();
    const rest = after == null ? ids : ids.filter((id) => id > after), page = rest.slice(0, limit), more = rest.length > page.length;
    const nextQ = new URLSearchParams(q);
    if (more) nextQ.set('cursor', encodeCursor({ after: page[page.length - 1], as_of: asOf.ms, known_at: now }));
    const data = page.map((id) => {
      const i = items.get(id);
      return { subject: { subject_type: 'asset', subject_id: id }, quantity: RISK_QUANTITY, direction: 'higher_is_more_risk', ...ratingOf(i), published_at: i.published_at,
        critical_condition: i.critical_condition, ...(i.model_withdrawn ? { model_withdrawn: true } : {}) };
    });
    return respond(envelope({ data, status: ids.length ? 'populated' : 'none-yet', asOf: asOf.ms, knownAt: now, now, self, next: more ? `${PATH}?${nextQ}` : null,
      coverage: { scope: 'published-ratings', assets: ids.length, rated: ids.filter((id) => ratingOf(items.get(id)).value != null).length, snapshots } }),
    // No cache may keep or confirm a rating of a withdrawn model (#754). A time after the request clock is read as now.
    { explicitAsOf: asOf.explicit && !asOf.clamped, noStore: data.some((r) => r.model_withdrawn), request });
  } catch (e) {
    console.error('[v1 ratings] read failed:', e?.message || e);
    return fail('registry_unavailable', 'published ratings cannot be read');
  }
}
