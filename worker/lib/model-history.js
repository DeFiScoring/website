// #252 history records from the model registry (#176/#185) and risk
// snapshots (#179). Read-only: it selects from model_versions,
// model_transitions, model_promotions, risk_snapshots and risk_snapshot_items
// and writes nothing.
//
// The record shapes and their rules belong to session 10:
// validation/lib/history.js and docs/validation/history-records.md. This
// module only produces records in those shapes from stored rows. It never
// invents a value the store does not hold. The validators there decide whether
// the records pass.
//
// Three gaps are left visible on purpose:
//   - Two registry transitions on one calendar day give an empty period. The
//     record keeps it, and checkTiling reports it.
//   - Time with no active version gives a gap. checkTiling reports it.
//   - A snapshot revision with no recorded kind has `reason` null with
//     reason_status "not_recorded", and checkRevisions reports bad_reason.
//     The code is never guessed from the prose (S05-098, #252). A kind is
//     recorded with recordRevisionKind() in risk_snapshot_revision_kinds
//     (migration 0050); risk_snapshots stays immutable and its
//     hashes do not change.
//
// historyPayload() is the canonical payload for the S11 page and the planned
// routes /api/v1/models/history, /coverage/history and /revisions
// (docs/data-contracts/model-history-api.md).

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { canonicalJson, LEGACY_MODELS } from './model-registry.js';
import { publishedReportFor } from './validation-reports.js';
import { WALLET_FAMILY, walletDocumentedHistory } from './wallet-model-history.js';
import { governanceFor } from './model-monitoring.js';

export const HISTORY_PAYLOAD_VERSION = '1';
// The same three codes as S10's REVISION_REASONS (validation/lib/history.js);
// test/model-history.mjs keeps the lists equal.
export const REVISION_KINDS = Object.freeze(['data_correction', 'source_restatement', 'model_rollback']);

export class HistoryError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail; }
}
const noTable = (e) => /no such table/i.test(String(e?.message));

const day = (iso) => (iso == null ? null : String(iso).slice(0, 10));

// ── model history ─────────────────────────────────────────────────────────────

/**
 * Public periods of one family and class: one period each time a version
 * became active. A period runs from that transition to the version's next
 * transition out of active.
 *   - A closed period's status is the state it left to (retired or rolled_back).
 *   - The open period is active.
 *   - A version restored by rollback opens a new period.
 * Shadow and canary are not periods: a canary serves a subset next to the
 * active version, so it does not take its place.
 * The summary is recorded text only: the promotion changelog's `what`, or
 * else the transition reason.
 */
export async function modelPeriods(db, { family_id, class_label, reportFor = null, governanceAt = null }) {
  const { results } = await db.prepare(
    `SELECT t.transition_id, t.version_id, t.from_state, t.to_state, t.reason, t.at, v.version, v.subject_types, v.card_ref, v.state AS version_state
       FROM model_transitions t JOIN model_versions v ON v.version_id = t.version_id
      WHERE v.family_id = ? AND v.class_label = ?
      ORDER BY t.at, t.transition_id`,
  ).bind(family_id, class_label).all();
  const promos = new Map();
  const { results: pr } = await db.prepare(
    `SELECT p.version_id, p.changelog_json, p.at FROM model_promotions p JOIN model_versions v ON v.version_id = p.version_id
      WHERE v.family_id = ? AND v.class_label = ?`,
  ).bind(family_id, class_label).all();
  for (const p of pr) promos.set(`${p.version_id}|${p.at}`, JSON.parse(p.changelog_json));

  const periods = [];
  const open = new Map(); // version_id → period
  for (const t of results) {
    if (t.to_state === 'active') {
      const cl = promos.get(`${t.version_id}|${t.at}`);
      const p = {
        version_id: t.version_id, version: t.version, subject_types: JSON.parse(t.subject_types),
        status: 'active', effective_from: day(t.at), effective_to: null, effective_date_status: 'recorded',
        from_at: t.at, to_at: null, summary: cl?.what || t.reason, validation_report: null,
        card_ref: t.card_ref ?? null, version_state: t.version_state,
        expected_effect: cl?.expected_effect ?? null, expected_effect_status: cl?.expected_effect ? 'recorded' : 'not_recorded',
      };
      open.set(t.version_id, p);
      periods.push(p);
    } else if (t.from_state === 'active' && open.has(t.version_id)) {
      const p = open.get(t.version_id);
      p.status = t.to_state;
      p.effective_to = day(t.at);
      p.to_at = t.at;
      open.delete(t.version_id);
    }
  }
  // Report links: only what the injected lookup returns (S09's report
  // records); without one, validation_report stays null ("No validation
  // report yet"). An insufficient report is passed through as it is.
  if (reportFor) for (const p of periods) p.validation_report = (await reportFor(p.version_id)) ?? null;
  // #526 governance fields, when the review table exists; never invented.
  if (governanceAt) for (const p of periods) p.governance = await governanceFor(db, p.version_id, p.version_state, governanceAt);
  // One record per subject type the version declares, in S10's shape.
  return periods.flatMap((p) => p.subject_types.map((subject_type) => ({
    subject_type, class: class_label, version: p.version, status: p.status,
    effective_from: p.effective_from, effective_to: p.effective_to, effective_date_status: p.effective_date_status,
    summary: p.summary, validation_report: p.validation_report,
    version_id: p.version_id, from_at: p.from_at, to_at: p.to_at,
    card_ref: p.card_ref, expected_effect: p.expected_effect, expected_effect_status: p.expected_effect_status,
    ...(p.governance ? { governance: p.governance } : {}),
  })));
}

// ── coverage history ──────────────────────────────────────────────────────────

const WITHHELD_STATES = new Set(['partially_assessed', 'withheld', 'pending_review']);

/** Counts for one published snapshot, from its items. */
function countItems(items) {
  const c = { eligible: items.length, rated: 0, withheld: {}, excluded: 0, unranked: 0 };
  for (const r of items) {
    const reason = JSON.parse(r.item_json).reasons?.[0] || null;
    if (r.state === 'rated') c.rated++;
    // Excluded by the class card, or outside the model's subject scope.
    else if (r.state === 'not_applicable' || reason === 'subject_excluded') c.excluded++;
    else if (WITHHELD_STATES.has(r.state)) {
      const k = reason || r.state;
      c.withheld[k] = (c.withheld[k] || 0) + 1;
    } else throw new Error(`model-history: unknown item state ${r.state}`);
  }
  return c;
}

/**
 * One coverage row per as-of date of a cohort. Every snapshot item is a cohort
 * member, so `unranked` is 0.
 *   - Revised date: the row is the newest published snapshot for that date,
 *     so a revision replaces the snapshot it corrects.
 *   - Only failed runs on a date: the row is "unknown", with null counts, and
 *     names the last complete date still published before it.
 * `cap_weighted_coverage` is null: snapshots hold no capitalisation, and that
 * measure belongs to #111.
 * `limit` and `before` (a date, exclusive) read the newest dates of a long
 * history; items are read only for the dates returned.
 */
export async function coverageRows(db, { cohort_id, chain, limit = null, before = null }) {
  const { results: snaps } = await db.prepare(
    'SELECT snapshot_id, as_of, published_at, state, failure_json FROM risk_snapshots WHERE cohort_id = ? ORDER BY as_of, published_at, rowid',
  ).bind(cohort_id).all();
  const byDate = new Map();
  for (const s of snaps) {
    const d = day(s.as_of);
    if (!byDate.has(d)) byDate.set(d, { published: null, failed: [] });
    const e = byDate.get(d);
    if (s.state === 'published') e.published = s; else e.failed.push(s);
  }
  const rows = [];
  let lastComplete = null;
  const dates = [...byDate.keys()].sort();
  const inRange = dates.filter((d) => before == null || d < before);
  const wanted = new Set(limit == null ? inRange : inRange.slice(-limit));
  for (const d of dates) {
    const e = byDate.get(d);
    if (!wanted.has(d)) { if (e.published) lastComplete = d; continue; }
    if (e.published) {
      const { results: items } = await db.prepare('SELECT state, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(e.published.snapshot_id).all();
      const c = countItems(items);
      rows.push({
        snapshot_date: d, cohort: cohort_id, chain, status: 'complete', ...c,
        entity_coverage: c.eligible ? (c.rated / c.eligible).toFixed(6) : null, cap_weighted_coverage: null,
        snapshot_id: e.published.snapshot_id,
      });
      lastComplete = d;
    } else {
      rows.push({
        snapshot_date: d, cohort: cohort_id, chain, status: 'unknown', reason: 'publication_failed', served_cohort_date: lastComplete,
        eligible: null, rated: null, withheld: null, excluded: null, unranked: null, entity_coverage: null, cap_weighted_coverage: null,
      });
    }
  }
  return rows;
}

// ── revision log ──────────────────────────────────────────────────────────────

const shown = (v) => (v == null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** The public fields of one item that a revision can change. */
function fieldsOf(r) {
  const it = JSON.parse(r.item_json);
  const f = { state: r.state, overall: shown(it.overall), label: shown(it.label), model_version: r.version_id };
  for (const d of it.dimensions || []) f[`dimension.${d.key}`] = shown(d.state === 'assessed' ? d.severity : d.state);
  return f;
}

/**
 * One record per changed field per subject between a revision and the snapshot
 * it corrects.
 *   - A field absent on either side is skipped. `state` carries that change,
 *     and S10's record requires the superseded value.
 *   - explanation is the stored revision_reason.
 *   - reason is the recorded revision kind, or null ("not_recorded") when
 *     none was recorded. A model_rollback names the withdrawn version.
 * `snapshot_ids` limits the records to those revisions.
 */
export async function revisionRecords(db, { cohort_id, snapshot_ids = null }) {
  const base = `FROM risk_snapshots r JOIN risk_snapshots o ON o.snapshot_id = r.revision_of`;
  const where = `WHERE r.cohort_id = ? AND r.state = 'published' AND r.revision_of IS NOT NULL ORDER BY r.published_at, r.rowid`;
  let revs;
  try {
    ({ results: revs } = await db.prepare(
      `SELECT r.snapshot_id, r.revision_of, r.revision_reason, r.published_at, o.as_of AS original_as_of,
              k.revision_kind, rv.version AS rolled_back_version
         ${base} LEFT JOIN risk_snapshot_revision_kinds k ON k.snapshot_id = r.snapshot_id
         LEFT JOIN model_versions rv ON rv.version_id = k.rolled_back_version_id ${where}`,
    ).bind(cohort_id).all());
  } catch (e) {
    if (!noTable(e)) throw e;
    ({ results: revs } = await db.prepare(
      `SELECT r.snapshot_id, r.revision_of, r.revision_reason, r.published_at, o.as_of AS original_as_of ${base} ${where}`,
    ).bind(cohort_id).all());
  }
  if (snapshot_ids) revs = revs.filter((r) => snapshot_ids.includes(r.snapshot_id));
  const itemsOf = async (id) => {
    const { results } = await db.prepare('SELECT subject_type, subject_id, state, version_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(id).all();
    return new Map(results.map((r) => [`${r.subject_type}:${r.subject_id}`, fieldsOf(r)]));
  };
  const out = [];
  for (const rv of revs) {
    const before = await itemsOf(rv.revision_of), after = await itemsOf(rv.snapshot_id);
    for (const subject of [...after.keys()].sort()) {
      const a = after.get(subject), b = before.get(subject);
      if (!b) continue;
      for (const field of Object.keys({ ...b, ...a }).sort()) {
        if (b[field] == null || a[field] == null || b[field] === a[field]) continue;
        out.push({
          revision_id: `${rv.snapshot_id.slice(0, 12)}:${subject}:${field}`, revised_at: day(rv.published_at), snapshot_date: day(rv.original_as_of),
          subject, field, superseded_value: b[field], new_value: a[field],
          reason: rv.revision_kind ?? null, reason_status: rv.revision_kind ? 'recorded' : 'not_recorded', explanation: rv.revision_reason,
          ...(rv.revision_kind === 'model_rollback' ? { rolled_back_version: rv.rolled_back_version } : {}),
          snapshot_id: rv.snapshot_id, revision_of: rv.revision_of,
        });
      }
    }
  }
  return out;
}

// ── revision kinds (migration 0050) ───────────────────────────────────────────

/**
 * Record why a published revision was made: one row per revision snapshot,
 * append-only. A model_rollback names the withdrawn version, which must be in
 * the rolled_back state; the other kinds name none.
 */
export async function recordRevisionKind(db, { snapshot_id, at, ...kind }) {
  await assertRevisionKind(db, kind);
  const s = await db.prepare('SELECT state, revision_of FROM risk_snapshots WHERE snapshot_id = ?').bind(snapshot_id).first();
  if (!s || s.state !== 'published' || !s.revision_of) throw new HistoryError('not_a_published_revision', snapshot_id);
  await revisionKindStatement(db, { snapshot_id, at, ...kind }).run();
}

/** Refuses an unknown kind, a missing role, or a version named wrongly. */
export async function assertRevisionKind(db, { revision_kind, rolled_back_version_id = null, actor_role }) {
  if (!REVISION_KINDS.includes(revision_kind)) throw new HistoryError('unknown_revision_kind', revision_kind);
  if (!/^[a-z][a-z0-9_]*$/.test(String(actor_role || ''))) throw new HistoryError('actor_role_required');
  if (revision_kind === 'model_rollback') {
    const v = rolled_back_version_id && await db.prepare('SELECT state FROM model_versions WHERE version_id = ?').bind(rolled_back_version_id).first();
    if (!v || v.state !== 'rolled_back') throw new HistoryError('rollback_needs_a_rolled_back_version', rolled_back_version_id);
  } else if (rolled_back_version_id) throw new HistoryError('only_a_rollback_names_a_version');
}

/** The insert alone, so publishRevision commits it in the revision's own batch. */
export function revisionKindStatement(db, { snapshot_id, revision_kind, rolled_back_version_id = null, actor_role, at }) {
  return db.prepare('INSERT INTO risk_snapshot_revision_kinds (snapshot_id, revision_kind, rolled_back_version_id, actor_role, recorded_at) VALUES (?,?,?,?,?)')
    .bind(snapshot_id, revision_kind, rolled_back_version_id, actor_role, at);
}

// ── coverage of the model history ─────────────────────────────────────────────

/**
 * Versions of this family and class that served items in a published snapshot
 * of the cohort but have no period (for example a canary halted before
 * promotion). Reported, never filled.
 */
export async function versionsWithoutPeriod(db, { family_id, class_label, cohort_id, periods }) {
  const { results } = await db.prepare(
    `SELECT i.version_id, v.state, COUNT(DISTINCT i.snapshot_id) AS snapshots
       FROM risk_snapshot_items i JOIN risk_snapshots s ON s.snapshot_id = i.snapshot_id JOIN model_versions v ON v.version_id = i.version_id
      WHERE s.cohort_id = ? AND s.state = 'published' AND v.family_id = ? AND v.class_label = ?
      GROUP BY i.version_id, v.state ORDER BY i.version_id`,
  ).bind(cohort_id, family_id, class_label).all();
  const withPeriod = new Set(periods.map((p) => p.version_id));
  return results.filter((r) => !withPeriod.has(r.version_id)).map((r) => ({ version_id: r.version_id, state: r.state, snapshots: r.snapshots }));
}

/**
 * The same, for a whole family over every cohort, with the first and last
 * published dates each version served. This is how a version that only ever ran
 * as a canary is shown: it has no period, because it never replaced the active one.
 */
export async function familyVersionsWithoutPeriod(db, { family_id, periods }) {
  const { results } = await db.prepare(
    `SELECT i.version_id, v.version, v.class_label, v.state, COUNT(DISTINCT i.snapshot_id) AS snapshots, MIN(s.as_of) AS first_at, MAX(s.as_of) AS last_at
       FROM model_versions v JOIN risk_snapshot_items i ON i.version_id = v.version_id JOIN risk_snapshots s ON s.snapshot_id = i.snapshot_id
      WHERE v.family_id = ? AND s.state = 'published'
      GROUP BY i.version_id, v.version, v.class_label, v.state ORDER BY i.version_id`,
  ).bind(family_id).all();
  const withPeriod = new Set(periods.map((p) => p.version_id));
  return results.filter((r) => !withPeriod.has(r.version_id)).map((r) => ({
    version_id: r.version_id, version: r.version, class: r.class_label, state: r.state, snapshots: r.snapshots,
    first_snapshot_date: day(r.first_at), last_snapshot_date: day(r.last_at),
  }));
}

// ── canonical payload (S11 page, planned /api/v1 routes) ──────────────────────

const hashOf = (v) => bytesToHex(sha256(new TextEncoder().encode(canonicalJson(v))));

/**
 * The one payload the page and the routes render from.
 *   families:      [{ family_id, class_label, cohort_id? }]
 *   cohorts:       [{ cohort_id, chain }]
 *   static_periods: periods that are not in the registry, in S10's shape —
 *                  the wallet history from methodology.md, produced at build
 *                  time by S10's walletHistoryFromMethodology (the worker
 *                  cannot read methodology.md).
 *   reportFor:     optional async (version_id) → S09 validation report record
 *   as_of:         the time the payload describes (review states use it)
 */
export async function historyPayload(db, { families = [], cohorts = [], static_periods = [], reportFor = null, as_of }) {
  if (!as_of) throw new HistoryError('as_of_required');
  const model_history = [];
  const versions_without_period = [];
  for (const f of families) {
    const ps = await modelPeriods(db, { family_id: f.family_id, class_label: f.class_label, reportFor, governanceAt: as_of });
    model_history.push(...ps);
    for (const c of f.cohort_id ? [f.cohort_id] : cohorts.map((x) => x.cohort_id)) {
      for (const m of await versionsWithoutPeriod(db, { ...f, cohort_id: c, periods: ps })) versions_without_period.push({ ...m, cohort_id: c });
    }
  }
  model_history.push(...static_periods.map((p) => ({ validation_report: null, ...p })));
  const coverage_history = [];
  const revisions = [];
  for (const c of cohorts) {
    coverage_history.push(...await coverageRows(db, c));
    revisions.push(...await revisionRecords(db, { cohort_id: c.cohort_id }));
  }
  // Recording began at the first stored transition or snapshot in scope.
  const dates = [...model_history.map((p) => p.effective_from), ...coverage_history.map((r) => r.snapshot_date)].filter(Boolean).sort();
  const recording_started = dates[0] ?? null;
  const records = { recording_started, model_history, coverage_history, revisions };
  return {
    history_payload_version: HISTORY_PAYLOAD_VERSION, as_of,
    scope: { families: families.map((f) => ({ family_id: f.family_id, class_label: f.class_label })), cohorts: cohorts.map((c) => ({ cohort_id: c.cohort_id, chain: c.chain })) },
    ...records,
    checks: {
      versions_without_period,
      revisions_without_kind: revisions.filter((r) => r.reason_status === 'not_recorded').length,
      undated_periods: model_history.filter((p) => p.effective_from === null).length,
    },
    records_hash: hashOf(records),
  };
}

export const HISTORY_ROUTES = Object.freeze({
  '/api/v1/models/history': 'model_history',
  '/api/v1/coverage/history': 'coverage_history',
  '/api/v1/revisions': 'revisions',
});

/** The body one planned route serves: its section plus the payload's identity. */
export function historyRouteBody(payload, path) {
  const section = HISTORY_ROUTES[path];
  if (!section) throw new HistoryError('unknown_history_route', path);
  return { history_payload_version: payload.history_payload_version, as_of: payload.as_of, recording_started: payload.recording_started,
    records_hash: payload.records_hash, [section]: payload[section] };
}

/** Most dates, and most revisions, one page of a cohort route reads. A revision
 * reads two whole snapshots, so its page is small. */
export const HISTORY_PAGE = Object.freeze({ '/api/v1/coverage/history': 31, '/api/v1/revisions': 5 });

/**
 * One route's body from stored records, with the cursor of the next (older)
 * page. The records equal the same section of historyPayload; records_hash
 * covers recording_started and the records on this page.
 *   family: every class of the family; cohort: that cohort, on all chains ("*").
 * A family's body also names what its periods cannot show: versions that served
 * without a period, and the versions documented before the registry existed.
 */
export async function historyPage(db, { path, family = null, cohort = null, limit = HISTORY_PAGE[path], before = null, as_of, reportFor = publishedReportFor }) {
  const section = HISTORY_ROUTES[path];
  if (!section) throw new HistoryError('unknown_history_route', path);
  let records, recording_started, next = null, extra = {};
  if (section === 'model_history') {
    const { results } = await db.prepare('SELECT DISTINCT class_label FROM model_versions WHERE family_id = ? ORDER BY class_label').bind(family).all();
    records = [];
    for (const { class_label } of results) records.push(...await modelPeriods(db, { family_id: family, class_label, reportFor, governanceAt: as_of }));
    recording_started = records.map((p) => p.effective_from).filter(Boolean).sort()[0] ?? null;
    extra = { versions_without_period: await familyVersionsWithoutPeriod(db, { family_id: family, periods: records }),
      documented_history: family === WALLET_FAMILY ? walletDocumentedHistory(LEGACY_MODELS.find((m) => m.family.family_id === family).version) : [] };
  } else {
    const first = await db.prepare('SELECT MIN(as_of) AS at FROM risk_snapshots WHERE cohort_id = ?').bind(cohort).first();
    recording_started = day(first?.at);
    if (section === 'coverage_history') {
      records = await coverageRows(db, { cohort_id: cohort, chain: '*', limit, before });
      const oldest = records[0]?.snapshot_date;
      if (oldest && oldest > recording_started) next = oldest;
    } else {
      const { results } = await db.prepare(
        "SELECT snapshot_id FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND revision_of IS NOT NULL ORDER BY published_at DESC, rowid DESC",
      ).bind(cohort).all();
      const ids = results.map((r) => r.snapshot_id), from = before == null ? 0 : ids.indexOf(before) + 1;
      if (before != null && from === 0) throw new HistoryError('unknown_before', before);
      const page = ids.slice(from, from + limit);
      if (from + page.length < ids.length) next = page.at(-1);
      records = await revisionRecords(db, { cohort_id: cohort, snapshot_ids: page });
    }
  }
  return { next, body: { history_payload_version: HISTORY_PAYLOAD_VERSION, as_of, recording_started,
    records_hash: hashOf({ recording_started, [section]: records, ...extra }), [section]: records, ...extra } };
}

// Field → allowed types ('null' allowed where listed). Used by the shape test
// and by consumers that want to check a payload before rendering it.
const T_ = (...t) => t;
export const HISTORY_PAYLOAD_SHAPE = Object.freeze({
  top: { history_payload_version: T_('string'), as_of: T_('string'), scope: T_('object'), recording_started: T_('string', 'null'),
    model_history: T_('array'), coverage_history: T_('array'), revisions: T_('array'), checks: T_('object'), records_hash: T_('string') },
  period: { subject_type: T_('string'), class: T_('string'), version: T_('string'), status: T_('string'), effective_from: T_('string', 'null'),
    effective_to: T_('string', 'null'), effective_date_status: T_('string'), summary: T_('string'), validation_report: T_('object', 'null') },
  coverage: { snapshot_date: T_('string'), cohort: T_('string'), chain: T_('string'), status: T_('string'), eligible: T_('number', 'null'),
    rated: T_('number', 'null'), withheld: T_('object', 'null'), excluded: T_('number', 'null'), unranked: T_('number', 'null'),
    entity_coverage: T_('string', 'null'), cap_weighted_coverage: T_('null') },
  revision: { revision_id: T_('string'), revised_at: T_('string'), snapshot_date: T_('string'), subject: T_('string'), field: T_('string'),
    superseded_value: T_('string'), new_value: T_('string'), reason: T_('string', 'null'), reason_status: T_('string'), explanation: T_('string') },
});
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Shape problems of a payload; empty means every record has every field with an allowed type. */
export function payloadShapeProblems(p) {
  const out = [];
  const each = (obj, shape, where) => {
    for (const [k, types] of Object.entries(shape)) {
      if (!(k in obj)) out.push(`${where}.${k}:missing`);
      else if (!types.includes(typeOf(obj[k]))) out.push(`${where}.${k}:${typeOf(obj[k])}`);
    }
  };
  if (!p || typeof p !== 'object') return ['payload:not_an_object'];
  each(p, HISTORY_PAYLOAD_SHAPE.top, 'payload');
  (p.model_history || []).forEach((r, i) => each(r, HISTORY_PAYLOAD_SHAPE.period, `model_history[${i}]`));
  (p.coverage_history || []).forEach((r, i) => each(r, HISTORY_PAYLOAD_SHAPE.coverage, `coverage_history[${i}]`));
  (p.revisions || []).forEach((r, i) => each(r, HISTORY_PAYLOAD_SHAPE.revision, `revisions[${i}]`));
  (p.revisions || []).forEach((r, i) => { if (r.reason === 'model_rollback' && typeof r.rolled_back_version !== 'string') out.push(`revisions[${i}].rolled_back_version:missing`); });
  return out;
}
