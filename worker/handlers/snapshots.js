/* /api/v1 snapshot read handlers (#179). Routed through the /api/v1
 * dispatcher (worker/handlers/v1/index.js, V1_ROUTES) and, like the other
 * /api/v1 reads, they read the HEALTH_DB binding (owner decision 2026-12-16
 * on #179; earlier drafts read `env.DB`). Like the other /api/v1 handlers it
 * answers null for a path it does not own. The body keeps this handler's own
 * shape, not the read envelope: the envelope ruling stays with session 03.
 *
 *   GET /api/v1/snapshots/latest?cohort=<id>
 *   GET /api/v1/snapshots/<snapshot_id>
 *   GET /api/v1/snapshots/<snapshot_id>/items/<subject_type>/<subject_id>
 *   GET /api/v1/snapshots/<snapshot_id>/items/<subject_type>/<subject_id>/reconstruct
 *
 * Every body that carries a rating carries snapshot_id and as_of. Reads by
 * snapshot id are keyed by the id (items by item hash) and cached for five
 * minutes, because superseded and model-withdrawn markers can appear later
 * (a reconstruction repeats the published item, so it is cached the same way);
 * "latest" is short-lived because the pointer moves. A body that holds a
 * rating of a withdrawn model is no-store and has no ETag (#754): nothing may
 * confirm it as unchanged. A snapshot whose stored rows fail the integrity check
 * (item hashes, content hash, item count) is answered 500 `integrity_error`,
 * no-store, and none of its items is served.
 *
 * Reconstruction echoes the published `item_hash` and `content_hash`, the
 * hash of the item rebuilt from the recomputed values and `hash_equal`. The
 * evaluator registry defaults to SNAPSHOT_EVALUATORS (risk-cohort.js); an item
 * whose model family has no evaluator answers 503 `evaluator_unavailable`,
 * no-store.
 *
 * The chain follows the source licences as they are now (#195), by the rule of
 * the evidence read: a value from a source that is not cleared is null, with
 * `withheld_under_licence` and the licence, and `values_withheld` is true. Such
 * a body is no-store with no ETag, so an answer cached while the licence held
 * is never confirmed after it ended. The recomputation itself, `equal` and the
 * hashes use the stored values and are unchanged.
 *
 * Payload tags (read time, outside the hashed item): every subject carries
 * `subject_type` and `subject_id` beside `type` and `id`, and `overall` and
 * each dimension carry `quantity: 'risk_severity'`.
 */

import { currentSnapshot, getSnapshot, getItem, reconstruct, publicSubject, tagValues } from '../lib/snapshot.js';
import { SNAPSHOT_EVALUATORS } from '../lib/risk-cohort.js';
import { licensedChain } from '../lib/evidence.js';
import { resolveRegister } from './v1/evidence.js';

const ID = /^[0-9a-f]{64}$/;

function json(body, status, cache, etag) {
  const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache };
  if (etag) h.etag = `"${etag}"`;
  return new Response(JSON.stringify(body), { status, headers: h });
}
const NO_STORE = 'no-store';
const LATEST = 'public, max-age=60';
// Values never change, but markers do (superseded by a revision #179, model withdrawn by rollback #185), so reads by id stay short.
const MARKED = 'public, max-age=300';
/** Cache-Control and ETag of a read by id. The ETag changes when the superseded marker appears. */
const cached = (withdrawn, superseded, tag) => (withdrawn ? [NO_STORE] : [MARKED, superseded ? `${tag}.superseded` : tag]);

/**
 * A failed read is 503, never a rating: when the database, or the record of
 * which model versions are withdrawn, cannot be read, nobody knows whether a
 * stored rating still stands (#754).
 */
export async function handleSnapshots(request, env, opts = {}) {
  try {
    return await readSnapshots(request, env, opts);
  } catch (e) {
    console.error('[snapshots] read failed:', e?.message || e);
    return json({ error: 'snapshots_unavailable' }, 503, NO_STORE);
  }
}

async function readSnapshots(request, env, { evaluators = SNAPSHOT_EVALUATORS, now = () => new Date().toISOString(), maxAgeSeconds = Infinity, ...opts } = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/v1/snapshots' && !url.pathname.startsWith('/api/v1/snapshots/')) return null;
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, NO_STORE);
  let parts;
  try { parts = url.pathname.replace(/^\/api\/v1\/snapshots\/?/, '').split('/').filter(Boolean).map(decodeURIComponent); }
  catch { return json({ error: 'invalid_snapshot_id' }, 400, NO_STORE); }
  const db = env.HEALTH_DB;

  if (parts[0] === 'latest' && parts.length === 1) {
    const cohort = url.searchParams.get('cohort');
    if (!cohort) return json({ error: 'cohort_required' }, 400, NO_STORE);
    const r = await currentSnapshot(db, cohort, now(), maxAgeSeconds);
    if (r.status === 'no_snapshot_yet') return json({ status: r.status, cohort_id: cohort }, 404, LATEST);
    if (r.status === 'integrity_error') return json(r, 500, NO_STORE);
    return r.withdrawn_versions ? json(r, 200, NO_STORE) : json(r, 200, LATEST, r.snapshot.snapshot_id);
  }
  const id = parts[0];
  if (!ID.test(id || '')) return json({ error: 'invalid_snapshot_id' }, 400, NO_STORE);
  if (parts.length === 1) {
    const r = await getSnapshot(db, id);
    if (r.status === 'unknown_id') return json({ status: 'unknown_id' }, 404, NO_STORE);
    if (r.status === 'integrity_error') return json(r, 500, NO_STORE);
    return json({ ...r, items: r.items.map(tagValues) }, 200, ...cached(r.items.some((i) => i.model_withdrawn), r.snapshot.superseded, id));
  }
  if (parts[1] === 'items' && (parts.length === 4 || (parts.length === 5 && parts[4] === 'reconstruct'))) {
    const [, , type, sid] = parts;
    if (parts.length === 5) {
      const r = await reconstruct(db, id, type, sid, evaluators);
      if (r.status === 'integrity_error') return json(r, 500, NO_STORE);
      if (r.status === 'evaluator_unavailable') return json({ status: r.status, snapshot_id: id, subject: publicSubject(type, sid), family_id: r.family_id }, 503, NO_STORE);
      if (r.status !== 'ok') return json({ status: r.status }, 404, NO_STORE);
      const { chain, withheld } = licensedChain(r.chain, resolveRegister(opts, new Date(now()).getTime()));
      return json({ snapshot_id: id, subject: publicSubject(type, sid), ...r, chain, ...(withheld ? { values_withheld: true } : {}), published: tagValues(r.published), recomputed: tagValues(r.recomputed) }, 200, ...cached(r.model_withdrawn || withheld, r.superseded, id));
    }
    const r = await getItem(db, id, type, sid);
    if (r.status === 'integrity_error') return json(r, 500, NO_STORE);
    if (r.status === 'unknown_id' || r.status === 'subject_not_in_cohort') return json({ status: r.status }, 404, NO_STORE);
    return json({ ...r, item: tagValues(r.item) }, 200, ...cached(r.item.model_withdrawn, r.superseded, r.item.item_hash));
  }
  return json({ error: 'not_found' }, 404, NO_STORE);
}
