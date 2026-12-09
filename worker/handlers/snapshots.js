/* /api/v1 snapshot read handlers (#179). NOT ROUTED YET: wiring into
 * worker/index.js is coordinated on #200. test/snapshot.mjs calls the handler
 * directly.
 *
 *   GET /api/v1/snapshots/latest?cohort=<id>
 *   GET /api/v1/snapshots/<snapshot_id>
 *   GET /api/v1/snapshots/<snapshot_id>/items/<subject_type>/<subject_id>
 *   GET /api/v1/snapshots/<snapshot_id>/items/<subject_type>/<subject_id>/reconstruct
 *
 * Every body that carries a rating carries snapshot_id and as_of. Reads by
 * snapshot id are immutable and cached as such, keyed by the id; "latest" is
 * short-lived because the pointer moves.
 */

import { currentSnapshot, getSnapshot, getItem, reconstruct } from '../lib/snapshot.js';

const ID = /^[0-9a-f]{64}$/;

function json(body, status, cache, etag) {
  const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache };
  if (etag) h.etag = `"${etag}"`;
  return new Response(JSON.stringify(body), { status, headers: h });
}
const NO_STORE = 'no-store';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const LATEST = 'public, max-age=60';

export async function handleSnapshots(request, env, { evaluators = {}, now = () => new Date().toISOString(), maxAgeSeconds = Infinity } = {}) {
  const url = new URL(request.url);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, NO_STORE);
  const parts = url.pathname.replace(/^\/api\/v1\/snapshots\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const db = env.DB;

  if (parts[0] === 'latest' && parts.length === 1) {
    const cohort = url.searchParams.get('cohort');
    if (!cohort) return json({ error: 'cohort_required' }, 400, NO_STORE);
    const r = await currentSnapshot(db, cohort, now(), maxAgeSeconds);
    if (r.status === 'no_snapshot_yet') return json({ status: r.status, cohort_id: cohort }, 404, LATEST);
    return json(r, 200, LATEST, r.snapshot.snapshot_id);
  }
  const id = parts[0];
  if (!ID.test(id || '')) return json({ error: 'invalid_snapshot_id' }, 400, NO_STORE);
  if (parts.length === 1) {
    const r = await getSnapshot(db, id);
    if (r.status === 'unknown_id') return json({ status: 'unknown_id' }, 404, NO_STORE);
    // A superseded marker can appear later, so an older snapshot is not cached as immutable once revised.
    return json(r, 200, r.snapshot.superseded ? 'public, max-age=300' : IMMUTABLE, id);
  }
  if (parts[1] === 'items' && (parts.length === 4 || (parts.length === 5 && parts[4] === 'reconstruct'))) {
    const [, , type, sid] = parts;
    if (parts.length === 5) {
      const r = await reconstruct(db, id, type, sid, evaluators);
      if (r.status !== 'ok') return json({ status: r.status }, 404, NO_STORE);
      return json({ snapshot_id: id, subject: { type, id: sid }, ...r }, 200, IMMUTABLE, id);
    }
    const r = await getItem(db, id, type, sid);
    if (r.status === 'unknown_id' || r.status === 'subject_not_in_cohort') return json({ status: r.status }, 404, NO_STORE);
    return json(r, 200, r.superseded ? 'public, max-age=300' : IMMUTABLE, r.item.item_hash);
  }
  return json({ error: 'not_found' }, 404, NO_STORE);
}
