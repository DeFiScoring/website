/* D1 store for external loss events (#507, docs/data-contracts/loss-events.md
 * section 12). Tables: migrations/0052_loss_events.sql.
 *
 *   - recordEvent writes one revision in one transaction: subjects and
 *     sources first, the event row last. The event row seals the revision.
 *   - every write is validated by validateEvent, revisionProblems or
 *     validateSubjectReview first, and a field the tables cannot hold is
 *     refused ('not_storable'), never dropped.
 *   - reads return records in the contract's shape; the as-of rules stay in
 *     loss-events.js. An event is never counted into a rate or probability.
 *
 * Nothing calls this store yet: entries come from reviewed primary evidence
 * only, and no source is wired.
 */
import { validateEvent, validateSubjectReview, revisionProblems, subjectStatus, coverage } from './loss-events.js';
import { canonical, lostFields, toMs, toIso, insertRow, refusedByGuard } from './evidence-rows.js';

export const LOSS_EVENT_TABLES = Object.freeze(['external_loss_event_taxonomy', 'external_loss_events', 'external_loss_event_subjects', 'external_loss_event_sources', 'external_loss_event_reviews']);

const SCALARS = ['event_id', 'revision', 'taxonomy_version', 'event_kind', 'root_cause', 'state', 'first_seen_at', 'confirmed_at', 'resolved_at',
  'loss_channel', 'remediation_status', 'change_reason', 'reviewer', 'reviewed_at', 'review_by'];
const str = (v) => (v == null ? null : String(v));

/** Figures as decimal strings and recorded_at as ISO with milliseconds: the form a read returns. */
function normalEvent(r) {
  const fig = (o, ks) => { const c = { ...o }; for (const k of ks) if (c[k] != null) c[k] = String(c[k]); return c; };
  return { ...r, recorded_at: toIso(toMs(r.recorded_at)), loss_estimates: r.loss_estimates.map((e) => fig(e, ['low', 'high'])), recovery: fig(r.recovery, ['amount']) };
}

function eventRows(r, recorded_by) {
  const key = { event_id: r.event_id, revision: r.revision };
  let seq = 0;
  const src = (o) => ({ ...key, seq: ++seq, ...o });
  return {
    event: { ...Object.fromEntries(SCALARS.map((k) => [k, r[k] ?? null])),
      recovery_state: r.recovery.state, recovery_amount: str(r.recovery.amount), recovery_currency: r.recovery.currency ?? null, recovery_source_ref: r.recovery.source_ref ?? null,
      recorded_at: toMs(r.recorded_at), recorded_by },
    subjects: r.subjects.map((s) => ({ ...key, subject_id: s.subject_id, role: s.role })),
    sources: [
      ...r.sources.map((s) => src({ kind: 'source', role: s.role, source_ref: s.source_ref })),
      ...r.loss_estimates.map((e) => src({ kind: 'loss_estimate', source_ref: e.source_ref ?? null, loss_state: e.state, loss_low: str(e.low), loss_high: str(e.high),
        loss_currency: e.currency ?? null, loss_method: e.method ?? null, source_confidence: e.source_confidence ?? null })),
      ...r.timeline.map((t) => src({ kind: 'timeline', source_ref: t.source_ref, at: t.at, description: t.description })),
    ],
  };
}

const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

function eventRecord(e, subjects, sources) {
  const of = (kind) => sources.filter((s) => s.kind === kind).sort((a, b) => a.seq - b.seq);
  return compact({
    ...Object.fromEntries(SCALARS.map((k) => [k, e[k]])),
    revision: Number(e.revision),
    // Order carries no meaning for subjects: one order on every read.
    subjects: subjects.map((s) => ({ subject_id: s.subject_id, role: s.role })).sort((a, b) => (a.subject_id + a.role < b.subject_id + b.role ? -1 : 1)),
    sources: of('source').map((s) => ({ source_ref: s.source_ref, role: s.role })),
    loss_estimates: of('loss_estimate').map((s) => compact({ state: s.loss_state, low: s.loss_low, high: s.loss_high, currency: s.loss_currency, method: s.loss_method, source_confidence: s.source_confidence, source_ref: s.source_ref })),
    timeline: of('timeline').map((s) => ({ at: s.at, description: s.description, source_ref: s.source_ref })),
    recovery: compact({ state: e.recovery_state, amount: e.recovery_amount, currency: e.recovery_currency, source_ref: e.recovery_source_ref }),
    recorded_at: toIso(e.recorded_at),
  });
}

const reviewRow = (v, recorded_by) => ({ subject_id: v.subject_id, taxonomy_version: v.taxonomy_version, reviewer: v.reviewer, reviewed_at: v.reviewed_at,
  review_by: v.review_by, sources_searched: JSON.stringify(v.sources_searched), recorded_at: toMs(v.recorded_at), recorded_by });
const reviewRecord = (r) => ({ subject_id: r.subject_id, taxonomy_version: r.taxonomy_version, reviewer: r.reviewer, reviewed_at: r.reviewed_at,
  review_by: r.review_by, sources_searched: JSON.parse(r.sources_searched), recorded_at: toIso(r.recorded_at) });

export function d1LossEventStore(db) {
  const all = async (sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results;

  /** Records of every event chosen by `pick` (SQL giving event ids), as known at `as_of`. */
  async function read(pick, binds, as_of) {
    const t = toMs(as_of);
    if (!Number.isFinite(t)) throw new TypeError('loss-event reads need an as_of date');
    const scope = `event_id IN (${pick})`;
    const seen = `EXISTS (SELECT 1 FROM external_loss_events e WHERE e.event_id = x.event_id AND e.revision = x.revision AND e.recorded_at <= ?)`;
    const [events, subjects, sources] = await Promise.all([
      all(`SELECT * FROM external_loss_events WHERE ${scope} AND recorded_at <= ? ORDER BY event_id, revision`, ...binds, t),
      all(`SELECT * FROM external_loss_event_subjects x WHERE ${scope} AND ${seen}`, ...binds, t),
      all(`SELECT * FROM external_loss_event_sources x WHERE ${scope} AND ${seen}`, ...binds, t),
    ]);
    const by = (rows) => { const m = new Map(); for (const r of rows) { const k = `${r.event_id}:${r.revision}`; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
    const sub = by(subjects), src = by(sources);
    return events.map((e) => { const k = `${e.event_id}:${e.revision}`; return eventRecord(e, sub.get(k) || [], src.get(k) || []); });
  }

  const END = '9999-12-31T00:00:00.000Z';
  /** Every revision recorded by as_of, of every event. */
  const records = ({ as_of }) => read('SELECT event_id FROM external_loss_events', [], as_of);
  /** Every revision recorded by as_of, of each event that ever named the subject. A later revision may drop it. */
  const recordsForSubject = (subject_id, { as_of }) => read('SELECT event_id FROM external_loss_event_subjects WHERE subject_id = ?', [subject_id], as_of);

  /**
   * Store one revision. Returns { ok:true, action:'recorded'|'unchanged' } or
   * { ok:false, reason, problems }. The same revision sent twice is unchanged;
   * different content under a recorded revision is refused.
   */
  async function recordEvent(record, { recorded_by } = {}) {
    if (!recorded_by) return { ok: false, reason: 'recorded_by_missing', problems: ['recorded_by_missing'] };
    const v = validateEvent(record);
    if (!v.ok) return { ok: false, reason: 'invalid', problems: v.problems };
    const pairs = record.subjects.map((s) => `${s.subject_id}:${s.role}`);
    if (new Set(pairs).size !== pairs.length) return { ok: false, reason: 'invalid', problems: ['subject_listed_twice'] };
    const r = normalEvent(record);
    r.subjects = [...r.subjects].sort((a, b) => (a.subject_id + a.role < b.subject_id + b.role ? -1 : 1));
    const rows = eventRows(r, recorded_by);
    const lost = lostFields(r, eventRecord(rows.event, rows.subjects, rows.sources));
    if (lost.length) return { ok: false, reason: 'not_storable', problems: lost.map((f) => `not_storable:${f}`) };

    const prior = await read('SELECT ?', [r.event_id], END);
    const same = prior.find((x) => x.revision === r.revision);
    if (same) return canonical(same) === canonical(r) ? { ok: true, action: 'unchanged' } : { ok: false, reason: 'revision_exists', problems: [`revision_exists:${r.revision}`] };
    const chain = revisionProblems([...prior, r]);
    if (chain.length) return { ok: false, reason: 'revision_problem', problems: chain };
    try {
      await db.batch([
        ...rows.subjects.map((s) => insertRow(db, 'external_loss_event_subjects', s)),
        ...rows.sources.map((s) => insertRow(db, 'external_loss_event_sources', s)),
        insertRow(db, 'external_loss_events', rows.event),
      ]);
    } catch (e) {
      if (refusedByGuard(e)) return { ok: false, reason: 'revision_exists', problems: ['another writer recorded this revision first'] };
      throw e;
    }
    return { ok: true, action: 'recorded' };
  }

  async function reviewsFor(subject_id, { as_of }) {
    return (await all('SELECT * FROM external_loss_event_reviews WHERE subject_id = ? AND recorded_at <= ? ORDER BY recorded_at, id', subject_id, toMs(as_of))).map(reviewRecord);
  }

  async function recordReview(review, { recorded_by } = {}) {
    if (!recorded_by) return { ok: false, reason: 'recorded_by_missing', problems: ['recorded_by_missing'] };
    const v = validateSubjectReview(review);
    if (!v.ok) return { ok: false, reason: 'invalid', problems: v.problems };
    const r = { ...review, recorded_at: toIso(toMs(review.recorded_at)) };
    const row = reviewRow(r, recorded_by);
    const lost = lostFields(r, reviewRecord(row));
    if (lost.length) return { ok: false, reason: 'not_storable', problems: lost.map((f) => `not_storable:${f}`) };
    // One statement, so the same review sent twice at once is still stored once.
    const k = Object.keys(row);
    const out = await db.prepare(`INSERT INTO external_loss_event_reviews (${k.join(', ')}) SELECT ${k.map(() => '?').join(', ')}
      WHERE NOT EXISTS (SELECT 1 FROM external_loss_event_reviews WHERE ${k.map((c) => `${c} = ?`).join(' AND ')})`)
      .bind(...k.map((c) => row[c]), ...k.map((c) => row[c])).run();
    return { ok: true, action: out.meta.changes ? 'recorded' : 'unchanged' };
  }

  /** subjectStatus (loss-events.js) from stored rows. No event and no review is 'not_reviewed', never clean. */
  async function statusOf(subject_id, { as_of, roles } = {}) {
    const [recs, reviews] = await Promise.all([recordsForSubject(subject_id, { as_of }), reviewsFor(subject_id, { as_of })]);
    return subjectStatus(recs, reviews, subject_id, roles ? { as_of, roles } : { as_of });
  }

  async function cohortCoverage(subjects, { as_of }) {
    const reviews = (await all('SELECT * FROM external_loss_event_reviews WHERE recorded_at <= ? ORDER BY recorded_at, id', toMs(as_of))).map(reviewRecord);
    return coverage(reviews, subjects, { as_of });
  }

  return { recordEvent, recordReview, records, recordsForSubject, reviewsFor, statusOf, cohortCoverage };
}
