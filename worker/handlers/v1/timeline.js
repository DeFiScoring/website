// worker/handlers/v1/timeline.js — the dated history of one asset, /api/v1 (#218).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Asset timeline (#218)".
//
//   GET /api/v1/assets/{id}/timeline[?types=&from=&to=&limit=&cursor=]
//
// Returns null for any other path. Read only. Every event is read from an
// append-only record: published risk snapshots (#179) and their pointer, audited
// overrides (#184), registry events (#157) and accepted corrections (#158).
// Newest first.
//
// - The cause of a rating change is the one stored when it was published. If
//   none was stored, the event says so; it is never worked out afterwards.
// - A summary names the band and never the score. The page of an asset whose
//   rating is withheld must hold no overall figure, its history included.
// - Reviewers' free text, roles and approval references are not served.
// - If one record cannot be read, the answer is a 503, not a shorter history.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from '../../lib/ids.js';
import { envelope, respond, errorBody, parseAsOf, encodeCursor, decodeCursor, ERROR_CODES } from '../../lib/read-envelope.js';
import { rowItemHash, dataAttribution } from '../../lib/snapshot.js';
import { overrideHistory } from '../../lib/overrides.js';
import { publicLog } from '../../lib/corrections.js';
import { ABSENT_LABEL } from '../../lib/asset-bands.js';
import { handleV1Directory } from './assets.js';

const SUBJECT_TYPE = 'asset';
const DEFAULT_LIMIT = 100, MAX_LIMIT = 200;
export const EVENT_TYPES = Object.freeze(['rating_published', 'rating_withheld', 'band_changed', 'model_version_changed',
  'coverage_lost', 'coverage_restored', 'correction', 'identifier_event', 'override_applied', 'override_expired']);
/** Registry operations that belong in an asset's history, in words. */
const REGISTRY_TEXT = Object.freeze({
  'create-asset': 'Added to the registry.', rename: 'Name or ticker changed.', 'add-deployment': 'A contract was added.',
  'withdraw-deployment': 'A contract was withdrawn.', 'migrate-contract': 'Moved to a new contract.',
  redenominate: 'Redenominated. A new identifier replaces this one.', delist: 'Retired from the registry.',
  correct: 'A registry value was corrected.',
});

const ms = (s) => Date.parse(s);
const iso = (t) => new Date(t).toISOString();
const words = (s) => String(s).replace(/[-_]/g, ' ');
const event = (id, type, occurred_at, recorded_at, summary, more = {}) => ({
  id, type, occurred_at, recorded_at, snapshot_id: null, model_version: null, summary, attribution: null, evidence_ids: [], status: 'recorded', ...more,
});

export async function handleV1Timeline(request, env, opts = {}) {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/api\/v1\/assets\/([^/]+)\/timeline$/);
  if (!m) return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  let id;
  try { id = decodeURIComponent(m[1]); } catch { return fail('invalid_id', 'the asset identifier is not valid'); }
  const parsed = parseId(id);
  if (parsed.status !== PARSE_STATUS.valid || !['asset', 'collection'].includes(parsed.kind)) return fail('invalid_id', `'${id.slice(0, 64)}' is not an asset identifier`);

  const q = url.searchParams;
  const types = q.get('types') ? [...new Set(q.get('types').split(',').map((t) => t.trim()).filter(Boolean))] : null;
  if (types && (!types.length || types.some((t) => !EVENT_TYPES.includes(t)))) return fail('invalid_parameter', `types is a comma-separated list of: ${EVENT_TYPES.join(', ')}`);
  const limit = q.get('limit') === null ? DEFAULT_LIMIT : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  const from = q.get('from') ? parseAsOf(q.get('from'), now) : null, to = q.get('to') ? parseAsOf(q.get('to'), now) : null;
  if ((from && !from.ok) || (to && !to.ok)) return fail('invalid_parameter', 'from and to are ISO-8601 times or unix milliseconds');
  if (from && to && from.ms > to.ms) return fail('invalid_parameter', 'from is later than to');
  let after = null, knownAt = now;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || !/^\d+\|/.test(c.after)) return fail('invalid_cursor', 'cursor is not valid');
    after = [Number(c.after.split('|')[0]), c.after.slice(c.after.indexOf('|') + 1)];
    knownAt = Math.min(c.known_at, now);
  }

  const db = env?.HEALTH_DB;
  try {
    if (!db) throw new Error('no database binding');
    const dir = await handleV1Directory(new Request(new URL(`/api/v1/assets/${encodeURIComponent(id)}`, request.url)), env, { ...opts, now: () => now });
    if (dir.status === 404) return fail('not_found', `no asset with identifier ${id} is recorded`);
    if (dir.status !== 200) throw new Error(`directory answered ${dir.status}`);
    const log = (await publicLog(db, { subjectId: id, limit: 1000 })).filter((e) => e.state === 'accepted');
    const corrections = log.map((e) => event(`correction:${e.request_id}`, 'correction', e.effective_at || e.recorded_at, e.recorded_at, `Registry field “${words(e.field)}” corrected from ${shown(e.old_value)} to ${shown(e.new_value)}.`));
    const [ratings, overrides, registry] = await Promise.all([
      ratingEvents(db, id, knownAt), overrideEvents(db, id, knownAt), registryEvents(db, id, new Set(log.map((e) => e.lifecycle_event_key))),
    ]);
    const known = [...ratings.events, ...overrides, ...registry, ...corrections].filter((e) => ms(e.occurred_at) <= knownAt && ms(e.recorded_at) <= knownAt);
    const wanted = known.filter((e) => (!types || types.includes(e.type)) && (!from || ms(e.occurred_at) >= from.ms) && (!to || ms(e.occurred_at) <= to.ms))
      .sort((a, b) => ms(b.occurred_at) - ms(a.occurred_at) || (a.id < b.id ? 1 : -1));
    const rest = after ? wanted.filter((e) => ms(e.occurred_at) < after[0] || (ms(e.occurred_at) === after[0] && e.id < after[1])) : wanted;
    const page = rest.slice(0, limit), more = rest.length > limit;
    const nextQ = new URLSearchParams(q);
    if (more) nextQ.set('cursor', encodeCursor({ after: `${ms(page.at(-1).occurred_at)}|${page.at(-1).id}`, as_of: now, known_at: knownAt }));
    const body = envelope({
      data: { subject: { subject_type: parsed.kind === 'collection' ? 'nft_collection' : SUBJECT_TYPE, subject_id: id }, events: page, coverage: ratings.coverage },
      status: page.length ? 'populated' : 'empty', asOf: now, knownAt, now, self, next: more ? `${url.pathname}?${nextQ}` : null,
    });
    return respond(body, { request });
  } catch (e) {
    console.error('[v1 timeline] read failed:', e?.message || e);
    return fail('registry_unavailable', 'the recorded history cannot be read');
  }
}

/** What changed the rating, from the attribution stored at publication. null: none was stored. */
export function attributionOf(prev, item, version_id) {
  let a = item.attribution;
  // After a promotion or rollback every later item keeps "the replaced version would differ". Between two items
  // of one version that is not the cause, so the publication's own data rule is applied to the two stored items.
  if (a?.kind === 'model_change' && prev && prev.version_id === version_id) a = dataAttribution(prev, version_id, item, null);
  if (!a) return null;
  const out = { model_change: false, input_change: false, coverage_change: false };
  if (a.kind === 'model_change') {
    out.model_change = true;
    // previous_label is what the old model gives on the new inputs. If that is not what was published before, the inputs moved the rating too.
    if (prev && prev.label !== a.previous_label) out[prev.label === ABSENT_LABEL || a.previous_label === ABSENT_LABEL ? 'coverage_change' : 'input_change'] = true;
  } else if (a.kind in out) out[a.kind] = true;
  return out;
}

async function ratingEvents(db, id, knownAt) {
  const { results: rows } = await db.prepare(
    `SELECT s.cohort_id, s.as_of AS snapshot_as_of, s.published_at, s.revision_of, s.revision_reason, i.* FROM risk_snapshot_items i JOIN risk_snapshots s ON s.snapshot_id = i.snapshot_id
      WHERE s.state = 'published' AND i.subject_type = ? AND i.subject_id = ? ORDER BY s.published_at, s.rowid`).bind(SUBJECT_TYPE, id).all();
  const known = rows.filter((r) => ms(r.published_at) <= knownAt);
  if (!known.length) return { events: [], coverage: { from: null, to: null, gaps: [] } };
  const events = [], byId = new Map(), gaps = [];
  let last = null;
  for (const cohort of [...new Set(known.map((r) => r.cohort_id))]) {
    let prev = null;
    for (const r of known.filter((x) => x.cohort_id === cohort)) {
      if (rowItemHash(r) !== r.item_hash) throw new Error(`integrity: ${r.snapshot_id}`);
      const item = JSON.parse(r.item_json), rated = r.state === 'rated';
      byId.set(r.snapshot_id, r);
      const common = { snapshot_id: r.snapshot_id, model_version: r.version_id, evidence_ids: JSON.parse(r.evidence_json).map((e) => e.id).filter(Boolean) };
      const outcome = rated ? `${item.label} under ${r.version_id}.` : `No overall rating under ${r.version_id}: ${item.reasons?.[0] ? words(item.reasons[0]) : words(r.state)}.`;
      if (r.revision_of) {
        events.push(event(`rating:${r.snapshot_id}`, 'correction', r.snapshot_as_of, r.published_at, `Rating reissued. ${outcome} Reason: ${String(r.revision_reason).replace(/\.$/, '')}.`, { ...common, amends: `rating:${r.revision_of}` }));
      } else {
        const changed = !!prev && prev.label !== item.label, model = !!prev && prev.version_id !== r.version_id;
        if (model) events.push(event(`model:${r.snapshot_id}`, 'model_version_changed', r.snapshot_as_of, r.published_at, `${r.version_id} replaced ${prev.version_id}.`, { snapshot_id: r.snapshot_id, model_version: r.version_id }));
        const attribution = changed ? attributionOf(prev, item, r.version_id) : null;
        events.push(event(`rating:${r.snapshot_id}`, !rated ? 'rating_withheld' : changed && prev.rated ? 'band_changed' : 'rating_published', r.snapshot_as_of, r.published_at,
          outcome + (changed ? ` Before: ${prev.rated ? prev.label : 'no overall rating'}.${attribution ? '' : ' The cause was not recorded.'}` : ''), { ...common, attribution }));
      }
      prev = { label: item.label, version_id: r.version_id, rated, item };
    }
  }
  for (const cohort of [...new Set(known.map((r) => r.cohort_id))]) {
    const { results } = await db.prepare("SELECT snapshot_id, as_of, published_at FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND revision_of IS NULL ORDER BY as_of, published_at").bind(cohort).all();
    let gap = null, seen = false;
    for (const s of results.filter((x) => ms(x.published_at) <= knownAt)) {
      if (!last || ms(s.as_of) > ms(last)) last = s.as_of;
      if (byId.has(s.snapshot_id)) { if (gap) { gaps.push({ ...gap, to: s.as_of, until: s }); gap = null; } seen = true; }
      else if (seen && !gap) gap = { from: s.as_of, since: s };
    }
    if (gap) gaps.push({ ...gap, to: null, until: null });
    // The current rating was set back to an earlier snapshot (#179 repoint).
    const { results: points } = await db.prepare('SELECT event_id, snapshot_id, at FROM risk_snapshot_pointer_events WHERE cohort_id = ? ORDER BY event_id').bind(cohort).all();
    const order = new Map(results.map((s, i) => [s.snapshot_id, i]));
    let top = -1;
    for (const p of points) {
      const n = order.get(p.snapshot_id);
      if (n === undefined) continue;
      if (n < top && byId.has(p.snapshot_id)) events.push(event(`pointer:${p.event_id}`, 'correction', p.at, p.at, `The current rating was set back to the snapshot of ${byId.get(p.snapshot_id).snapshot_as_of.slice(0, 10)}.`, { snapshot_id: p.snapshot_id, amends: `rating:${results[top].snapshot_id}` }));
      top = n;
    }
  }
  // Rated in another cohort meanwhile: not a gap.
  const open = gaps.filter((g) => !known.some((r) => ms(r.snapshot_as_of) >= ms(g.from) && (g.to === null || ms(r.snapshot_as_of) < ms(g.to))));
  for (const g of open) {
    events.push(event(`gap:${g.since.snapshot_id}`, 'coverage_lost', g.from, g.since.published_at, 'Left out of the published rating snapshots.', { snapshot_id: null }));
    if (g.to) events.push(event(`restored:${g.until.snapshot_id}`, 'coverage_restored', g.to, g.until.published_at, 'Back in the published rating snapshots.', { snapshot_id: g.until.snapshot_id }));
  }
  const first = known.map((r) => r.snapshot_as_of).sort((a, b) => ms(a) - ms(b))[0];
  return { events, coverage: { from: first, to: last, gaps: open.map((g) => ({ from: g.from, to: g.to, reason: 'Not in the published rating snapshots' })).sort((a, b) => ms(a.from) - ms(b.from)) } };
}

async function overrideEvents(db, id, knownAt) {
  const { results } = await db.prepare('SELECT override_id, created_at FROM risk_overrides WHERE subject_type = ? AND subject_id = ?').bind(SUBJECT_TYPE, id).all();
  const recorded = new Map(results.map((r) => [r.override_id, r.created_at]));
  const kind = { withhold: 'The overall rating was withheld by review', cap_dimension: 'One risk dimension was held at a minimum severity by review' };
  return (await overrideHistory(db, { subject_type: SUBJECT_TYPE, subject_id: id }, iso(knownAt))).filter((h) => h.entry !== 'override_dates_invalid').map((h) => {
    if (h.entry === 'override_started') return event(`override:${h.override_id}:applied`, 'override_applied', iso(h.at), iso(recorded.get(h.override_id) ?? h.at), `${kind[h.kind]}. Reason: ${words(h.reason_code)}. Ends ${iso(h.expires_at).slice(0, 10)} at the latest.`);
    return event(`override:${h.override_id}:ended`, 'override_expired', iso(h.at), iso(h.at), h.entry === 'override_revoked' ? 'The review measure was lifted early.' : 'The review measure expired.', { amends: `override:${h.override_id}:applied` });
  });
}

/** `logged`: the event keys of corrections already listed from the corrections log. */
async function registryEvents(db, id, logged) {
  const { results } = await db.prepare('SELECT id, event_key, op, after_json, observed_at, recorded_at FROM registry_events WHERE subject_id = ? ORDER BY id').bind(id).all();
  const out = new Map();
  for (const r of results) {
    if (!REGISTRY_TEXT[r.op] || (r.op === 'correct' && [...logged].some((k) => k && (r.event_key === k || r.event_key.startsWith(k + '#'))))) continue;
    const a = r.after_json ? JSON.parse(r.after_json) : {}, at = iso(a.effective_at ?? a.valid_from ?? r.observed_at);
    const key = `${r.op}|${at}|${r.recorded_at}`; // one operation can write several rows
    if (!out.has(key)) out.set(key, event(`registry:${r.id}`, r.op === 'correct' ? 'correction' : 'identifier_event', at, iso(r.recorded_at), REGISTRY_TEXT[r.op]));
  }
  return [...out.values()];
}

const shown = (v) => { const x = v && typeof v === 'object' ? v.value : v; return x == null || x === '' ? 'no value' : `“${x}”`; };
