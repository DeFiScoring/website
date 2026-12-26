// worker/lib/loss-events.js
// ----------------------------------------------------------------------------
// External loss events and the versioned exploit taxonomy (#507).
// Contract: docs/data-contracts/loss-events.md (LOSS_EVENTS_VERSION,
// TAXONOMY_VERSION).
//
// Pure functions only: no I/O, no storage, no network.
//
// Naming: an "external loss event" is a past exploit or failure of a subject
// we cover, recorded from primary evidence. It is NOT an incident: in this
// codebase "incident" is a reviewer's grouping of our own alert events (#232)
// and the internal review queue belongs to S14 (#235). No name, prefix, table
// or route here uses it. Record ids use the `ele_` prefix.
//
// Rules held here:
//  - The ledger is append-only and bitemporal: an as-of query sees only
//    revisions recorded at or before that date, never by event date alone.
//  - Every entry has a reviewer, a review date, a review-by date and at least
//    one admitted source reference; others are rejected.
//  - A loss figure is never stored without method and source confidence.
//    Two sources with different figures are both kept and both cited.
//  - "None recorded as of <review date>" is a first-class answer. It never
//    says or implies a subject is safe, and nothing here derives a rate or a
//    probability from event counts (#249).
//  - Coverage is reported as reviewed / cohort; the target is unset until
//    baseline measurement.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS, mintId } from './ids.js';
import { sourceAdmission } from './deployment-evidence.js';

export const LOSS_EVENTS_VERSION = '1.1.0';
export const TAXONOMY_VERSION = '1';
export const EVENT_ID_PREFIX = 'ele';
export const UNKNOWN = 'unknown';

/**
 * Versioned taxonomy. Changes are additive only: a later version may add
 * kinds or causes, never remove or rename one. TAXONOMY_CHANGELOG lists what
 * each version added (test/loss-events.mjs enforces both).
 */
export const EVENT_KINDS = Object.freeze({
  contract_exploit: 'A defect in contract code was used to take or lock funds.',
  oracle_manipulation: 'A price or data feed the subject relied on was moved or corrupted to extract value.',
  bridge_failure: 'A bridge or its validators released, minted or locked assets incorrectly.',
  governance_or_admin_compromise: 'Governance or an admin key was captured or misused to change the subject.',
  malicious_upgrade: 'An upgrade introduced code that took or locked funds.',
  insolvency: 'Liabilities exceeded assets (for example bad debt or a reserve shortfall) without an exploit.',
  chain_halt: 'The chain or a sequencer the subject runs on stopped producing or finalizing blocks.',
  exit_fraud: 'The operators took the funds they controlled.',
});
export const ROOT_CAUSES = Object.freeze({
  code_logic_error: 'Incorrect logic, arithmetic or state handling in code.',
  access_control: 'Missing or wrong permission checks.',
  key_compromise: 'Private keys or signer sets were obtained by an attacker.',
  oracle_design: 'The feed design allowed manipulation or stale data.',
  economic_design: 'Parameters or mechanism design allowed a loss without a code defect.',
  dependency_failure: 'A dependency (bridge, oracle, custodian, upstream protocol) failed.',
  governance_process: 'The governance process allowed a harmful proposal.',
  operational_error: 'A configuration or deployment mistake by the operators.',
  insider_action: 'People with privileged access acted against users.',
  consensus_failure: 'Consensus or block production failed.',
  unknown: 'Not yet determined from primary evidence.',
});
export const TAXONOMY_CHANGELOG = Object.freeze([
  { version: '1', date: '2026-12-14', added_kinds: Object.keys(EVENT_KINDS), added_causes: Object.keys(ROOT_CAUSES),
    changed_by: 'contract author (#507, commit fc09b625)', reason: 'initial taxonomy for the external loss-event contract', review_ref: '#507' },
]);
/** Every taxonomy change names who made it, why, and where it was reviewed. */
export const TAXONOMY_CHANGE_FIELDS = Object.freeze(['version', 'date', 'changed_by', 'reason', 'review_ref']);
/** Public classification schemes may be cited as vocabulary only, never as data. */
export const EXTERNAL_VOCABULARY_USE = 'vocabulary-only';

export const EVENT_STATES = Object.freeze(['reported', 'corroborated', 'disputed', 'retracted']);
export const SUBJECT_ROLES = Object.freeze(['origin', 'affected', 'dependency']);
export const SUBJECT_ID_KINDS = Object.freeze(['asset', 'deployment', 'protocol', 'entity', 'collection']);
export const LOSS_CHANNELS = Object.freeze(['funds_taken', 'funds_locked', 'bad_debt', 'value_impairment', 'unknown']);
export const LOSS_FIGURE_STATES = Object.freeze(['estimated', 'single_source', 'unknown']);
export const LOSS_METHODS = Object.freeze(['onchain_trace', 'issuer_postmortem', 'third_party_estimate']);
export const SOURCE_CONFIDENCE = Object.freeze({
  onchain_reconciled: 'The figure was reconciled against cited transactions.',
  issuer_statement: 'The affected team stated the figure; not reconciled on chain.',
  third_party_report: 'An admitted third party reported the figure; not reconciled.',
});
export const RECOVERY_STATES = Object.freeze(['value', 'none', 'unknown']);
export const REMEDIATION_STATES = Object.freeze(['not_started', 'in_progress', 'completed', 'unknown']);
export const SOURCE_ROLES = Object.freeze(['evidence', 'pointer']);
export const SUBJECT_QUERY_STATES = Object.freeze(['events_found', 'none_recorded_as_of', 'review_stale', 'not_reviewed']);

/** Field specification (type, unit, explicit unknown). The doc lists exactly these. */
export const FIELD_SPECS = Object.freeze({
  event_id:           { type: "'ele_' + 26 Crockford base32", unit: 'none', unknown: 'required; record rejected' },
  revision:           { type: 'integer >= 1', unit: 'revision number', unknown: 'required; record rejected' },
  taxonomy_version:   { type: 'string', unit: 'none', unknown: 'required; record rejected' },
  event_kind:         { type: 'enum EVENT_KINDS', unit: 'none', unknown: 'required; record rejected (a candidate without a kind is not an entry)' },
  root_cause:         { type: 'enum ROOT_CAUSES', unit: 'none', unknown: "'unknown'" },
  state:              { type: 'enum EVENT_STATES', unit: 'none', unknown: "'reported'" },
  first_seen_at:      { type: 'ISO-8601 date-time', unit: 'UTC', unknown: 'required; record rejected' },
  confirmed_at:       { type: 'ISO-8601 date-time or unknown', unit: 'UTC', unknown: "'unknown'" },
  resolved_at:        { type: "ISO-8601 date-time, 'not_resolved' or unknown", unit: 'UTC', unknown: "'unknown'" },
  subjects:           { type: 'list of { subject_id (ast_/dep_/prt_/ent_/col_), role }', unit: 'none', unknown: 'at least one required' },
  loss_channel:       { type: 'enum LOSS_CHANNELS', unit: 'none', unknown: "'unknown'" },
  loss_estimates:     { type: 'list of { state, low, high, currency, method, source_confidence, source_ref }', unit: 'decimal string in the stated currency', unknown: "[{ state: 'unknown' }]" },
  recovery:           { type: '{ state: value | none | unknown, amount?, currency?, source_ref? }', unit: 'decimal string in the stated currency', unknown: "state 'unknown'" },
  remediation_status: { type: 'enum REMEDIATION_STATES', unit: 'none', unknown: "'unknown'" },
  timeline:           { type: 'list of { at, description, source_ref }', unit: 'UTC', unknown: 'empty list allowed; each entry needs a source' },
  sources:            { type: 'list of { source_ref, role: evidence | pointer }', unit: 'none', unknown: 'at least one admitted evidence source required' },
  change_reason:      { type: 'string or null', unit: 'none', unknown: 'null; required when a revision changes event_kind, root_cause or taxonomy_version' },
  reviewer:           { type: 'string', unit: 'none', unknown: 'required; record rejected' },
  reviewed_at:        { type: 'ISO-8601 date-time', unit: 'UTC', unknown: 'required; record rejected' },
  review_by:          { type: 'ISO-8601 date', unit: 'UTC date', unknown: 'required; record rejected' },
  recorded_at:        { type: 'ISO-8601 date-time', unit: 'UTC (ledger time)', unknown: 'required; record rejected' },
});

// ── helpers ─────────────────────────────────────────────────────────────────

const EVENT_ID_RE = /^ele_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z)?$/;
const DEC_RE = /^(0|[1-9]\d*)(\.\d+)?$/;
// A real calendar date: the day must exist in that month (leap years included). Date.parse
// would roll 2026-02-30 over to March, and normalizes a valid T24:00Z end of day to the next
// day, so the day is checked from the digits rather than by a round trip.
const daysIn = (y, m) => (m === 2 ? ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
const isDate = (s) => {
  if (typeof s !== 'string' || !DATE_RE.test(s) || !Number.isFinite(Date.parse(s))) return false;
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m);
};
const ms = (s) => Date.parse(s);
const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;

/** Compare two non-negative decimal strings exactly (no float rounding). */
export function compareDecimal(a, b) {
  const [ai, af = ''] = a.split('.'); const [bi, bf = ''] = b.split('.');
  if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const n = Math.max(af.length, bf.length);
  const x = af.padEnd(n, '0'), y = bf.padEnd(n, '0');
  return x === y ? 0 : x < y ? -1 : 1;
}

export function mintEventId(opts) {
  return `${EVENT_ID_PREFIX}_${mintId('entity', opts).slice(4)}`;
}
export const isEventId = (s) => typeof s === 'string' && EVENT_ID_RE.test(s);

function subjectKind(id) {
  const p = parseId(id);
  return p.status === PARSE_STATUS.valid ? p.kind : null;
}

// ── validation ──────────────────────────────────────────────────────────────

export function validateLossEstimate(e) {
  const p = [];
  if (!LOSS_FIGURE_STATES.includes(e?.state)) return ['loss_state_invalid'];
  if (e.state === 'unknown') {
    if (e.low != null || e.high != null) p.push('loss_figure_with_unknown_state');
    return p;
  }
  if (!DEC_RE.test(String(e.low ?? '')) || !DEC_RE.test(String(e.high ?? ''))) p.push('loss_figure_not_decimal');
  else if (compareDecimal(String(e.low), String(e.high)) > 0) p.push('loss_low_above_high');
  else if (e.state === 'single_source' && compareDecimal(String(e.low), String(e.high)) !== 0) p.push('single_source_is_one_figure');
  if (!/^[A-Z]{3}$|^ast_/.test(String(e.currency ?? ''))) p.push('loss_currency_missing');
  if (!LOSS_METHODS.includes(e.method)) p.push('loss_method_missing');
  if (!Object.hasOwn(SOURCE_CONFIDENCE, e.source_confidence ?? '')) p.push('loss_source_confidence_missing');
  if (!nonEmpty(e.source_ref)) p.push('loss_source_missing');
  else if (!sourceAdmission(e.source_ref).admitted) p.push('loss_source_not_admitted_195');
  if (e.method === 'onchain_trace' && e.source_confidence !== 'onchain_reconciled') p.push('method_confidence_mismatch');
  return p;
}

/**
 * Validate one ledger entry (one revision of one event). Returns
 * { ok, problems }. Rejects entries without reviewer, review date, review-by
 * date or an admitted evidence source, and any loss figure without method and
 * source confidence.
 */
export function validateEvent(r) {
  const p = [];
  if (!isEventId(r?.event_id)) p.push('event_id_invalid');
  if (!(Number.isInteger(r?.revision) && r.revision >= 1)) p.push('revision_invalid');
  if (r?.taxonomy_version !== TAXONOMY_VERSION) p.push('taxonomy_version_unknown');
  if (!Object.hasOwn(EVENT_KINDS, r?.event_kind ?? '')) p.push('event_kind_invalid');
  if (!Object.hasOwn(ROOT_CAUSES, r?.root_cause ?? '')) p.push('root_cause_invalid');
  if (!EVENT_STATES.includes(r?.state)) p.push('state_invalid');
  if (!isDate(r?.first_seen_at)) p.push('first_seen_at_missing');
  if (!(r?.confirmed_at === UNKNOWN || isDate(r?.confirmed_at))) p.push('confirmed_at_invalid');
  if (!(r?.resolved_at === UNKNOWN || r?.resolved_at === 'not_resolved' || isDate(r?.resolved_at))) p.push('resolved_at_invalid');
  if (isDate(r?.confirmed_at) && isDate(r?.first_seen_at) && ms(r.confirmed_at) < ms(r.first_seen_at)) p.push('confirmed_before_first_seen');
  if (!Array.isArray(r?.subjects) || !r.subjects.length) p.push('subjects_missing');
  else for (const s of r.subjects) {
    const k = subjectKind(s?.subject_id);
    if (!k || !SUBJECT_ID_KINDS.includes(k)) p.push(`subject_id_invalid:${s?.subject_id}`);
    if (!SUBJECT_ROLES.includes(s?.role)) p.push(`subject_role_invalid:${s?.subject_id}`);
  }
  if (Array.isArray(r?.subjects) && !r.subjects.some((s) => s.role === 'origin' || s.role === 'affected')) p.push('no_origin_or_affected_subject');
  if (!LOSS_CHANNELS.includes(r?.loss_channel)) p.push('loss_channel_invalid');
  if (!Array.isArray(r?.loss_estimates) || !r.loss_estimates.length) p.push('loss_estimates_missing');
  else for (const e of r.loss_estimates) p.push(...validateLossEstimate(e));
  const rec = r?.recovery;
  if (!rec || !RECOVERY_STATES.includes(rec.state)) p.push('recovery_invalid');
  else if (rec.state === 'value' && (!DEC_RE.test(String(rec.amount ?? '')) || !nonEmpty(rec.currency) || !nonEmpty(rec.source_ref))) p.push('recovery_value_incomplete');
  if (!REMEDIATION_STATES.includes(r?.remediation_status)) p.push('remediation_status_invalid');
  if (!Array.isArray(r?.timeline)) p.push('timeline_missing');
  else for (const t of r.timeline) if (!isDate(t?.at) || !nonEmpty(t?.description) || !nonEmpty(t?.source_ref)) p.push('timeline_entry_unsourced');
  const sources = Array.isArray(r?.sources) ? r.sources : [];
  const evidence = sources.filter((s) => s?.role === 'evidence');
  if (!evidence.length) p.push('evidence_source_missing');
  for (const s of sources) {
    if (!SOURCE_ROLES.includes(s?.role) || !nonEmpty(s?.source_ref)) p.push('source_invalid');
    else if (!sourceAdmission(s.source_ref, { role: s.role }).admitted) p.push(`source_not_admitted_195:${s.source_ref}`);
  }
  if (!nonEmpty(r?.reviewer)) p.push('reviewer_missing');
  if (!isDate(r?.reviewed_at)) p.push('reviewed_at_missing');
  if (!isDate(r?.review_by)) p.push('review_by_missing');
  if (!isDate(r?.recorded_at)) p.push('recorded_at_missing');
  if (r?.state === 'corroborated' && new Set(evidence.map((s) => s.source_ref)).size < 2) p.push('corroborated_needs_two_evidence_sources');
  p.push(...datedAfterRecorded(r));
  for (const k of Object.keys(r || {})) if (/incident|probability|likelihood|rate$|score|safe/i.test(k)) p.push(`field_name_not_allowed:${k}`);
  return { ok: p.length === 0, problems: p };
}

/**
 * Times on a record, kept apart:
 *   event_time    when the event happened: the earliest sourced timeline entry ('unknown' if none)
 *   first_seen_at when it was first publicly observed
 *   recorded_at   when this revision entered our ledger: the observation time every as-of read uses
 * A revision may only state what was known when it was recorded, so no other
 * time on it may be later than its recorded_at (problem `dated_after_recorded:<field>`).
 */
export const RECORD_TIME_FIELDS = Object.freeze(['first_seen_at', 'confirmed_at', 'resolved_at', 'reviewed_at']);
export function timesOf(r) {
  const tl = (r?.timeline || []).filter((t) => isDate(t?.at)).map((t) => t.at).sort((a, b) => ms(a) - ms(b));
  return { event_time: tl[0] ?? UNKNOWN, first_seen_at: r?.first_seen_at ?? UNKNOWN, recorded_at: r?.recorded_at ?? UNKNOWN };
}
function datedAfterRecorded(r) {
  if (!isDate(r?.recorded_at)) return [];
  const t = ms(r.recorded_at), p = [];
  for (const f of RECORD_TIME_FIELDS) if (isDate(r[f]) && ms(r[f]) > t) p.push(`dated_after_recorded:${f}`);
  if (Array.isArray(r.timeline) && r.timeline.some((e) => isDate(e?.at) && ms(e.at) > t)) p.push('dated_after_recorded:timeline');
  return p;
}

/**
 * Taxonomy changelog problems: each entry is attributed (TAXONOMY_CHANGE_FIELDS),
 * versions increase, changes are additive, and the entries add up to the
 * current EVENT_KINDS and ROOT_CAUSES exactly.
 */
export function taxonomyChangelogProblems(log = TAXONOMY_CHANGELOG, { kinds = EVENT_KINDS, causes = ROOT_CAUSES } = {}) {
  const p = [];
  let prev = 0;
  const seenK = new Set(), seenC = new Set();
  for (const e of log || []) {
    for (const f of TAXONOMY_CHANGE_FIELDS) if (!nonEmpty(e?.[f])) p.push(`unattributed:${e?.version ?? '?'}:${f}`);
    // A present date must be a real calendar date; an empty one is already reported as unattributed.
    if (nonEmpty(e?.date) && !isDate(e.date)) p.push(`invalid_date:${e?.version ?? '?'}`);
    const v = Number(e?.version);
    if (!(Number.isInteger(v) && v > prev)) p.push(`version_not_increasing:${e?.version}`);
    prev = Number.isInteger(v) ? v : prev;
    for (const k of e?.added_kinds || []) { if (seenK.has(k)) p.push(`kind_added_twice:${k}`); seenK.add(k); }
    for (const c of e?.added_causes || []) { if (seenC.has(c)) p.push(`cause_added_twice:${c}`); seenC.add(c); }
    for (const f of ['removed_kinds', 'removed_causes', 'renamed']) if (e?.[f]?.length) p.push(`not_additive:${e.version}:${f}`);
  }
  const want = (o, seen, tag) => { for (const k of Object.keys(o)) if (!seen.has(k)) p.push(`${tag}_not_in_changelog:${k}`); for (const k of seen) if (!Object.hasOwn(o, k)) p.push(`${tag}_removed:${k}`); };
  want(kinds, seenK, 'kind'); want(causes, seenC, 'cause');
  if (log?.length && String(log[log.length - 1].version) !== TAXONOMY_VERSION) p.push('latest_version_mismatch');
  return p;
}

/**
 * Ledger problems across revisions of one event: revisions are consecutive,
 * recorded in order, and a revision that reclassifies the event (event_kind or
 * root_cause) or moves to another taxonomy version names a change_reason.
 * The reviewer on that revision is who made the change.
 */
export function revisionProblems(records) {
  const byId = new Map();
  for (const r of records || []) { if (!byId.has(r.event_id)) byId.set(r.event_id, []); byId.get(r.event_id).push(r); }
  const p = [];
  for (const [id, revs] of byId) {
    revs.sort((a, b) => a.revision - b.revision);
    revs.forEach((r, i) => {
      if (r.revision !== i + 1) p.push(`${id}:revision_gap:${r.revision}`);
      if (i === 0) return;
      const prev = revs[i - 1];
      if (isDate(prev.recorded_at) && isDate(r.recorded_at) && ms(r.recorded_at) < ms(prev.recorded_at)) p.push(`${id}:recorded_out_of_order:${r.revision}`);
      const changed = ['event_kind', 'root_cause', 'taxonomy_version'].filter((f) => r[f] !== prev[f]);
      if (changed.length && !nonEmpty(r.change_reason)) p.push(`${id}:reclassified_without_reason:${r.revision}:${changed.join(',')}`);
    });
  }
  return p;
}

/** A subject review: "we looked for events on this subject up to reviewed_at". */
export function validateSubjectReview(v) {
  const p = [];
  const k = subjectKind(v?.subject_id);
  if (!k || !SUBJECT_ID_KINDS.includes(k)) p.push('subject_id_invalid');
  if (!nonEmpty(v?.reviewer)) p.push('reviewer_missing');
  if (!isDate(v?.reviewed_at)) p.push('reviewed_at_missing');
  if (!isDate(v?.review_by)) p.push('review_by_missing');
  if (!isDate(v?.recorded_at)) p.push('recorded_at_missing');
  if (v?.taxonomy_version !== TAXONOMY_VERSION) p.push('taxonomy_version_unknown');
  if (!Array.isArray(v?.sources_searched) || !v.sources_searched.length) p.push('sources_searched_missing');
  if (isDate(v?.reviewed_at) && isDate(v?.recorded_at) && ms(v.reviewed_at) > ms(v.recorded_at)) p.push('dated_after_recorded:reviewed_at');
  return { ok: p.length === 0, problems: p };
}

// ── ledger queries (as of a date) ───────────────────────────────────────────

/**
 * The ledger as it stood at `as_of`: for each event id, the highest revision
 * recorded at or before as_of. Revisions recorded later are invisible, even
 * when they describe an earlier event date (look-ahead guard, #248).
 */
export function ledgerAsOf(records, as_of) {
  if (!isDate(as_of)) throw new TypeError('ledgerAsOf needs an as_of date');
  const t = ms(as_of);
  const best = new Map();
  for (const r of records || []) {
    if (!isDate(r.recorded_at) || ms(r.recorded_at) > t) continue;
    const cur = best.get(r.event_id);
    if (!cur || r.revision > cur.revision) best.set(r.event_id, r);
  }
  return [...best.values()].sort((a, b) => a.event_id.localeCompare(b.event_id));
}

/**
 * Events for one subject as of a date. `roles` filters by subject role.
 * Retracted events are returned separately and never count as found.
 */
export function eventsForSubject(records, subject_id, { as_of, roles = SUBJECT_ROLES } = {}) {
  const visible = ledgerAsOf(records, as_of).filter((r) => r.subjects.some((s) => s.subject_id === subject_id && roles.includes(s.role)));
  return {
    found: visible.filter((r) => r.state !== 'retracted'),
    retracted: visible.filter((r) => r.state === 'retracted'),
  };
}

export function eventsByKind(records, event_kind, { as_of } = {}) {
  return ledgerAsOf(records, as_of).filter((r) => r.event_kind === event_kind && r.state !== 'retracted');
}

/** The reported loss range over an event's estimates, with every source cited. */
export function lossRange(record) {
  const known = (record?.loss_estimates || []).filter((e) => e.state !== 'unknown');
  if (!known.length) return { state: 'unknown', sources: [] };
  let low = known[0].low, high = known[0].high;
  for (const e of known) {
    if (compareDecimal(String(e.low), String(low)) < 0) low = e.low;
    if (compareDecimal(String(e.high), String(high)) > 0) high = e.high;
  }
  const currencies = [...new Set(known.map((e) => e.currency))];
  if (currencies.length > 1) return { state: 'mixed_currency', estimates: known, sources: known.map((e) => e.source_ref) };
  return {
    state: known.length === 1 ? known[0].state : 'estimated', low: String(low), high: String(high), currency: currencies[0],
    sources: known.map((e) => ({ source_ref: e.source_ref, low: String(e.low), high: String(e.high), method: e.method, source_confidence: e.source_confidence })),
  };
}

/**
 * The latest review of a subject known at `t`. A review without its dates, or dated after `t`,
 * is no review: it could never expire. Of two on the same date, the one that expires first counts.
 */
function latestReview(reviews, subject_id, t) {
  return (reviews || []).filter((v) => v?.subject_id === subject_id && isDate(v.recorded_at) && ms(v.recorded_at) <= t
    && isDate(v.reviewed_at) && ms(v.reviewed_at) <= t && isDate(v.review_by))
    .sort((a, b) => ms(b.reviewed_at) - ms(a.reviewed_at) || ms(a.review_by) - ms(b.review_by) || String(a.reviewer).localeCompare(String(b.reviewer)))[0] ?? null;
}

/**
 * Status of one subject as of a date:
 *   events_found         at least one non-retracted event names the subject
 *   none_recorded_as_of  no event, and a review covering as_of exists; the
 *                        answer carries the review date and nothing more
 *   review_stale         no event, and the latest review's review-by date
 *                        has passed
 *   not_reviewed         no event and no review recorded by as_of
 * The copy never states or implies that a subject is safe.
 */
export function subjectStatus(records, reviews, subject_id, { as_of, roles = SUBJECT_ROLES } = {}) {
  const t = ms(as_of);
  const { found, retracted } = eventsForSubject(records, subject_id, { as_of, roles });
  const latest = latestReview(reviews, subject_id, t);
  const review = latest ? { reviewed_at: latest.reviewed_at, review_by: latest.review_by, reviewer: latest.reviewer } : null;
  const event_ids = found.map((r) => r.event_id);
  const retracted_ids = retracted.map((r) => r.event_id);
  if (found.length) return { state: 'events_found', subject_id, as_of, event_ids, retracted_ids, review, copy: `${found.length === 1 ? 'An external loss event is' : 'External loss events are'} recorded for this subject as of ${as_of.slice(0, 10)}.` };
  if (!latest) return { state: 'not_reviewed', subject_id, as_of, event_ids, retracted_ids, review, copy: 'This subject has not been reviewed for external loss events.' };
  if (ms(latest.review_by) < t) return { state: 'review_stale', subject_id, as_of, event_ids, retracted_ids, review, copy: `No external loss event was recorded at the last review on ${latest.reviewed_at.slice(0, 10)}; that review is past its review-by date.` };
  return { state: 'none_recorded_as_of', subject_id, as_of, event_ids, retracted_ids, review, copy: `None recorded as of ${latest.reviewed_at.slice(0, 10)}. This records what was reviewed; it is not a statement about future risk.` };
}

/**
 * Dataset coverage: subjects with a current review over subjects in the
 * cohort. Target unset until baseline measurement (never defaulted).
 */
export function coverage(reviews, cohortSubjects, { as_of } = {}) {
  if (!isDate(as_of)) throw new TypeError('coverage needs an as_of date');
  const t = ms(as_of);
  const cohort = [...new Set(cohortSubjects || [])].sort();
  const current = new Set(), stale = new Set();
  for (const s of cohort) {
    const latest = latestReview(reviews, s, t);
    if (!latest) continue;
    (ms(latest.review_by) >= t ? current : stale).add(s);
  }
  return {
    as_of, cohort_size: cohort.length, reviewed_current: current.size, reviewed_stale: stale.size,
    not_reviewed: cohort.length - current.size - stale.size,
    coverage: cohort.length ? { numerator: current.size, denominator: cohort.length } : UNKNOWN,
    target: null, target_state: 'unset until baseline measurement',
  };
}

// ── reviewed dataset (docs/data-contracts/loss-events.dataset.json) ────────

export const COHORT_STATES = Object.freeze(['published', 'not_published']);

/**
 * Problems with the reviewed dataset file. The dataset is limited to subjects
 * in published cohorts: an entry or review naming any other subject is
 * rejected, as is any entry that fails validateEvent or validateSubjectReview.
 */
export function datasetProblems(ds) {
  const p = [];
  if (!ds || typeof ds !== 'object') return ['dataset_missing'];
  if (ds.contract_version !== LOSS_EVENTS_VERSION) p.push('contract_version_mismatch');
  if (ds.taxonomy_version !== TAXONOMY_VERSION) p.push('taxonomy_version_mismatch');
  if (!isDate(ds.as_of)) p.push('as_of_missing');
  if (!Array.isArray(ds.cohorts) || !Array.isArray(ds.records) || !Array.isArray(ds.reviews)) return [...p, 'dataset_lists_missing'];
  const published = new Set();
  for (const c of ds.cohorts) {
    if (!nonEmpty(c?.cohort_id) || !COHORT_STATES.includes(c?.state)) { p.push(`cohort_invalid:${c?.cohort_id}`); continue; }
    if (!Array.isArray(c.subjects)) p.push(`cohort_subjects_missing:${c.cohort_id}`);
    if (c.state === 'not_published' && !nonEmpty(c.reason)) p.push(`cohort_reason_missing:${c.cohort_id}`);
    if (c.state === 'not_published' && c.subjects?.length) p.push(`cohort_not_published_has_subjects:${c.cohort_id}`);
    if (c.state === 'published') for (const s of c.subjects || []) published.add(s);
  }
  ds.records.forEach((r, i) => {
    const v = validateEvent(r);
    if (!v.ok) p.push(`record_${i}:${v.problems.join('|')}`);
    for (const s of r?.subjects || []) if (!published.has(s.subject_id)) p.push(`record_${i}:subject_not_in_published_cohort`);
  });
  ds.reviews.forEach((r, i) => {
    const v = validateSubjectReview(r);
    if (!v.ok) p.push(`review_${i}:${v.problems.join('|')}`);
    if (!published.has(r?.subject_id)) p.push(`review_${i}:subject_not_in_published_cohort`);
  });
  return p;
}

/** Coverage per cohort in the dataset, as of the dataset date. Unpublished cohorts are listed and not measured. */
export function datasetCoverage(ds, { as_of = ds?.as_of } = {}) {
  return (ds?.cohorts || []).map((c) => (c.state === 'published'
    ? { cohort_id: c.cohort_id, state: c.state, ...coverage(ds.reviews, c.subjects, { as_of }) }
    : { cohort_id: c.cohort_id, state: c.state, reason: c.reason, as_of, cohort_size: UNKNOWN, coverage: UNKNOWN, target: null, target_state: 'unset until baseline measurement' }));
}

export function renderDatasetCoverage(rows) {
  const cov = (r) => (r.coverage && typeof r.coverage === 'object' ? `${r.coverage.numerator}/${r.coverage.denominator}` : UNKNOWN);
  const body = rows.map((r) => `| \`${r.cohort_id}\` | ${r.state} | ${r.cohort_size} | ${r.reviewed_current ?? 'n/a'} | ${r.reviewed_stale ?? 'n/a'} | ${r.not_reviewed ?? 'n/a'} | ${cov(r)} | ${r.target === null ? 'unset' : r.target} | ${r.reason ?? ''} |`);
  return ['| Cohort | State | Subjects | Reviewed (current) | Reviewed (stale) | Not reviewed | Coverage | Target | Note |', '|---|---|---|---|---|---|---|---|---|', ...(body.length ? body : ['| none | | | | | | | | no cohort listed |'])].join('\n');
}
