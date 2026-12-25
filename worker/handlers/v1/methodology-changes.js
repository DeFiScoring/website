// worker/handlers/v1/methodology-changes.js — public methodology change log, /api/v1 (#220).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Methodology changes (#220)".
//
//   GET /api/v1/methodology/changes[?since=&type=&model=&limit=&cursor=]
//
// Returns null for any other path. Read only. Newest first. An entry exists only
// where a record does: a model version put into use or withdrawn (#176, #185), or a
// reissued rating snapshot (#179). No register records data-source, coverage or
// policy changes yet, so those types answer an empty list; none is made up. A
// version put into use without a change note says that none was recorded.
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, parseAsOf, encodeCursor, decodeCursor, ERROR_CODES } from '../../lib/read-envelope.js';

const PATH = '/api/v1/methodology/changes';
export const CHANGE_TYPES = Object.freeze(['model', 'data-source', 'coverage', 'policy', 'correction']);
const DEFAULT_LIMIT = 100, MAX_LIMIT = 200, MAX_NAMED = 50;
const MODEL_ID = /^[a-z0-9][a-z0-9_.-]{0,80}(@[A-Za-z0-9][A-Za-z0-9_.-]{0,40})?$/;
const ms = (s) => Date.parse(s);
const sentence = (s) => String(s).trim().replace(/\.?$/, '.');

export async function handleV1MethodologyChanges(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== PATH) return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const q = url.searchParams, type = q.get('type') || null, model = q.get('model') || null;
  if (type && !CHANGE_TYPES.includes(type)) return fail('invalid_parameter', `type is one of: ${CHANGE_TYPES.join(', ')}`);
  if (model && !MODEL_ID.test(model)) return fail('invalid_parameter', 'model is <family_id> or <family_id>@<version>');
  const since = q.get('since') ? parseAsOf(q.get('since'), now) : null;
  if (since && !since.ok) return fail('invalid_parameter', 'since is an ISO-8601 time or unix milliseconds');
  const limit = q.get('limit') === null ? DEFAULT_LIMIT : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  let after = null, knownAt = now;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || !/^\d+\|/.test(c.after)) return fail('invalid_cursor', 'cursor is not valid');
    after = [Number(c.after.split('|')[0]), c.after.slice(c.after.indexOf('|') + 1)];
    knownAt = Math.min(c.known_at, now);
  }
  try {
    const db = env?.HEALTH_DB;
    if (!db) throw new Error('no database binding');
    const all = [...await modelEntries(db), ...await reissueEntries(db)].filter((e) => ms(e.at) <= knownAt);
    const wanted = all.filter((e) => (!type || e.type === type) && (!since || ms(e.at) >= since.ms) && (!model || e.model_versions.some((v) => v === model || v.split('@')[0] === model)))
      .sort((a, b) => ms(b.at) - ms(a.at) || (a.id < b.id ? 1 : -1));
    const rest = after ? wanted.filter((e) => ms(e.at) < after[0] || (ms(e.at) === after[0] && e.id < after[1])) : wanted;
    const page = rest.slice(0, limit), more = rest.length > limit, nextQ = new URLSearchParams(q);
    if (more) nextQ.set('cursor', encodeCursor({ after: `${ms(page.at(-1).at)}|${page.at(-1).id}`, as_of: now, known_at: knownAt }));
    return respond(envelope({
      data: { entries: page, types_recorded: ['model', 'correction'] },
      status: page.length ? 'populated' : 'empty', asOf: now, knownAt, now, self, next: more ? `${PATH}?${nextQ}` : null,
    }), { request });
  } catch (e) {
    console.error('[v1 methodology changes] read failed:', e?.message || e);
    return fail('registry_unavailable', 'the change records cannot be read');
  }
}

const entry = (id, at, type, title, summary, more = {}) => ({
  id, at, date: new Date(at).toISOString().slice(0, 10), type, title, summary, effect: null,
  model_versions: [], cohorts: [], transition_id: null, asset_ids: [], snapshot_id: null, url: `/research/changelog/#${id}`, ...more,
});

async function modelEntries(db) {
  const rows = async (sql) => (await db.prepare(sql).all()).results;
  const [active, promotions, rollbacks] = [
    await rows("SELECT transition_id, version_id, at FROM model_transitions WHERE to_state = 'active' ORDER BY transition_id"),
    await rows('SELECT version_id, previous_version_id, changelog_json, at FROM model_promotions'),
    await rows('SELECT rollback_id, withdrawn_version_id, restored_version_id, reason, at FROM model_rollbacks ORDER BY rollback_id'),
  ];
  const out = rollbacks.map((r) => entry(`cl-rollback-${r.rollback_id}`, r.at, 'model', `${r.withdrawn_version_id} withdrawn`,
    `${r.restored_version_id} is in use again. Reason: ${sentence(r.reason)}`, { effect: 'Ratings published under the withdrawn version stay readable and are marked.', model_versions: [r.withdrawn_version_id, r.restored_version_id] }));
  for (const t of active) {
    if (rollbacks.some((r) => r.restored_version_id === t.version_id && r.at === t.at)) continue;
    const p = promotions.find((x) => x.version_id === t.version_id && x.at === t.at), note = p ? JSON.parse(p.changelog_json) : null;
    out.push(entry(`cl-model-${t.transition_id}`, t.at, 'model', p?.previous_version_id ? `${t.version_id} replaced ${p.previous_version_id}` : `${t.version_id} put into use`,
      note ? `${sentence(note.what)} Why: ${sentence(note.why)}` : 'No change note was recorded for this version.',
      { effect: note ? sentence(note.expected_effect) : null, model_versions: [t.version_id], transition_id: String(t.transition_id) }));
  }
  return out;
}

async function reissueEntries(db) {
  const { results } = await db.prepare(`SELECT r.snapshot_id, r.revision_of, r.revision_reason, r.published_at, r.cohort_id, r.model_versions_json, o.as_of
    FROM risk_snapshots r JOIN risk_snapshots o ON o.snapshot_id = r.revision_of WHERE r.state = 'published'`).all();
  if (!results.length) return [];
  // Ratings whose published outcome differs between the original and its reissue.
  const { results: moved } = await db.prepare(`SELECT n.snapshot_id, n.subject_type, n.subject_id FROM risk_snapshots r
      JOIN risk_snapshot_items n ON n.snapshot_id = r.snapshot_id
      JOIN risk_snapshot_items b ON b.snapshot_id = r.revision_of AND b.subject_type = n.subject_type AND b.subject_id = n.subject_id
     WHERE r.state = 'published' AND r.revision_of IS NOT NULL
       AND (n.state <> b.state OR json_extract(n.item_json, '$.overall') IS NOT json_extract(b.item_json, '$.overall')) ORDER BY n.subject_id`).all();
  return results.map((r) => {
    const changed = moved.filter((m) => m.snapshot_id === r.snapshot_id), n = changed.length;
    return entry(`cl-reissue-${r.snapshot_id.slice(0, 16)}`, r.published_at, 'correction', `Ratings of ${r.as_of.slice(0, 10)} reissued`, `Reason: ${sentence(r.revision_reason)} The original stays readable.`, {
      effect: n ? `The overall rating changed for ${n} ${n === 1 ? 'asset' : 'assets'}.` : 'No overall rating changed.',
      model_versions: JSON.parse(r.model_versions_json), cohorts: [r.cohort_id], snapshot_id: r.snapshot_id,
      asset_ids: changed.filter((m) => m.subject_type === 'asset').slice(0, MAX_NAMED).map((m) => m.subject_id),
    });
  });
}
