/**
 * Tokenized real-world-asset class model, first slice (#190).
 *
 * A pure dossier validator: no I/O, no network, no stored state. It turns a
 * reviewed dossier of dated evidence items into #178 decide() dimensions over
 * six factor groups, and says why it abstains when it does.
 *
 * Rules this module holds (fixture-proven in test/class-rwa.mjs):
 *  - Every factor group needs at least one dated evidence item about this
 *    subject; without one the factor is `undocumented` and the rating is withheld.
 *  - The issuer is an entity id (#110) or nothing. Names confer nothing: an
 *    unidentified issuer leaves the subject unassigned and withheld.
 *  - NAV past the issuer's disclosed valuation frequency is stale and its
 *    NAV-derived size is withheld; an unstated frequency lowers confidence.
 *  - NAV age and attestation age each lower confidence past one limit and
 *    withhold past a second. Limits are parameters; unset limits abstain.
 *  - A review past its next-review date reads as `review_expired`: confidence
 *    drops within the grace period, then the rating is withheld.
 *  - Contradicting evidence makes a factor `evidenced_with_counterevidence`;
 *    unresolved, it withholds as a source conflict.
 *  - Material findings need two distinct reviewers.
 *  - Size measures (#111) are carried for display and never read for severity.
 *
 * Reviewer findings record what documents say. They are not legal advice and
 * not a determination of anyone's legal or regulatory standing.
 */

import { incompleteRecords, listOf, hasDate } from './class-records.js';

export const FACTOR_GROUPS = Object.freeze(['legal_claim', 'issuer_custodian', 'nav_valuation', 'reserve_attestation', 'settlement', 'gates_recourse']);
export const FACTOR_STATES = Object.freeze(['evidenced', 'evidenced_with_counterevidence', 'undocumented', 'stale']);
export const SUBJECT_STATES = Object.freeze(['assessable', 'withheld', 'excluded', 'review_pending', 'review_expired', 'unassigned']);
export const STRUCTURES = Object.freeze({
  covered: ['fund_share', 'note', 'direct_claim', 'beneficial_interest'],
  not_researched: ['tokenized_equity', 'real_estate'],
});
export const EVIDENCE_SOURCES = Object.freeze(['issuer_filing', 'attestation', 'node_rpc', 'indexer', 'curated_research']);
export const SIZE_FIELDS = Object.freeze(['distributed', 'represented', 'nav_total']);

const DAY = 86400000;
const ms = (t) => Date.parse(t);
const days = (a, b) => (ms(b) - ms(a)) / DAY;
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));

/** Paths of thresholds the parameters leave unset. A draft version abstains on any. */
export function unsetThresholds(P) {
  const need = [
    ['nav', 'confidence_age_days'], ['nav', 'abstain_age_days'],
    ['attestation', 'confidence_age_days'], ['attestation', 'lapse_days'],
    ['review', 'expiry_grace_days'], ['window', 'days'],
    ['settlement', 'severity_per_day'], ['settlement', 'restricted_severity'],
    ['gates', 'right_severity'], ['gates', 'used_severity'], ['gates', 'no_recourse_severity'],
    ['issuer_custodian', 'independent_severity'], ['issuer_custodian', 'same_entity_severity'],
    ['nav_valuation', 'published_report_severity'], ['nav_valuation', 'onchain_feed_severity'],
  ];
  const out = need.filter(([a, b]) => !Number.isFinite(P?.[a]?.[b])).map((x) => x.join('.'));
  for (const [a, b] of [['legal_claim', 'position_severity'], ['attestation', 'type_severity']]) {
    if (!P?.[a]?.[b] || typeof P[a][b] !== 'object' || Object.values(P[a][b]).some((v) => !Number.isFinite(v))) out.push(`${a}.${b}`);
  }
  return out;
}

/**
 * Pick subjects from an upstream feed. Only rows with a reviewed dossier are
 * selected; there is no default subject, so an empty feed with no holdings
 * selects nothing.
 */
export function selectSubjects(feedRows = [], holdings = [], dossiersById = {}) {
  const ids = [...holdings.map((h) => h.subject_id), ...feedRows.map((r) => r.subject_id)].filter(Boolean);
  return [...new Set(ids)].filter((id) => dossiersById[id]);
}

/** Usable evidence: about this subject, for a known factor, dated, not future-dated, with a document reference. */
function usable(e, subject_id, as_of) {
  return e && e.subject_id === subject_id && FACTOR_GROUPS.includes(e.factor) && e.document_ref
    && e.document_date && !Number.isNaN(ms(e.document_date)) && ms(e.document_date) <= ms(as_of)
    && EVIDENCE_SOURCES.includes(e.source_class);
}
const reviewers = (e) => new Set(listOf(e.reviewers).filter(Boolean));

/**
 * Source classes each factor may be read from: the class's source hierarchy
 * (docs/models/classes/rwa/artifacts.json, checked equal in test/class-rwa.mjs).
 * Settlement terms and gate rights/recourse are documentary (S05-036): a chain
 * read is never a settlement term. Gates *used* come from dated `gate_events`.
 */
export const SOURCES_BY_FACTOR = Object.freeze({
  legal_claim: ['issuer_filing', 'curated_research'],
  issuer_custodian: ['issuer_filing', 'curated_research'],
  nav_valuation: ['issuer_filing', 'node_rpc', 'indexer'],
  reserve_attestation: ['attestation', 'issuer_filing', 'curated_research'],
  settlement: ['issuer_filing', 'curated_research'],
  gates_recourse: ['issuer_filing', 'node_rpc', 'curated_research'],
});
/** Factors whose findings are contractual terms with an effective period. */
export const TERM_FACTORS = Object.freeze(['settlement', 'gates_recourse']);
/** Holder-recourse kinds a reviewer may record from the offering documents. */
export const RECOURSE_KINDS = Object.freeze(['claim_on_fund_assets', 'claim_on_issuer', 'claim_on_collateral', 'none']);
export const DOCUMENTARY_SOURCES = Object.freeze(['issuer_filing', 'attestation', 'curated_research']);

/** Why a usable-looking item is not read for its factor, or null. */
function notReadable(e, as_of) {
  if (!SOURCES_BY_FACTOR[e.factor].includes(e.source_class)) return 'source_not_in_hierarchy';
  // A finding is a reviewer's reading of a document: with no reviewer recorded it is not read.
  // Counterevidence is exempt: dropping it would make the subject look better than its record.
  if (!e.contradicts && reviewers(e).size < 1) return 'no_reviewer';
  if (TERM_FACTORS.includes(e.factor) && !e.contradicts) {
    if (!DOCUMENTARY_SOURCES.includes(e.source_class)) return 'terms_need_documentary_source';
    const f = e.finding || {};
    for (const k of ['effective_from', 'effective_until']) if (f[k] != null && Number.isNaN(ms(f[k]))) return 'terms_effective_date_invalid';
    if (f.effective_from != null && ms(f.effective_from) > ms(as_of)) return 'terms_not_yet_effective';
    if (f.effective_until != null && ms(f.effective_until) <= ms(as_of)) return 'terms_expired';
  }
  return null;
}

/**
 * Classify one factor's evidence. Returns { state, items, latest, counter, unresolved_counter, second_review_missing }.
 * Counterevidence is an item with `contradicts: <evidence id>`; it is resolved only when
 * two distinct reviewers recorded a resolution.
 */
// Key-order-free JSON, so two findings are compared by content only.
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`) : JSON.stringify(v ?? null));

function factorEvidence(all, factor) {
  const items = all.filter((e) => e.factor === factor && !e.contradicts).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const counter = all.filter((e) => e.factor === factor && e.contradicts && items.some((i) => i.id === e.contradicts));
  if (!items.length) return { state: 'undocumented', items: [], counter };
  // Latest by document date; ties broken by id so input order never decides (#621).
  // Two items on the latest date with different findings are a conflict, not a pick.
  const top = Math.max(...items.map((e) => ms(e.document_date)));
  const sameDay = items.filter((e) => ms(e.document_date) === top);
  const latest = sameDay[0];
  const same_day_conflict = new Set(sameDay.map((e) => stable(e.finding))).size > 1 ? sameDay.map((e) => e.id) : null;
  const unresolved = counter.filter((c) => !(c.resolution && reviewers(c.resolution).size >= 2));
  const second_review_missing = items.some((e) => e.material && reviewers(e).size < 2);
  return { state: counter.length ? 'evidenced_with_counterevidence' : 'evidenced', items, latest, counter, unresolved_counter: unresolved.length, second_review_missing, same_day_conflict };
}

function exclusion(d) {
  if (d.labels?.class === 'stablecoin' || d.labels?.structure === 'stablecoin') return { subject_state: 'excluded', reason: 'routed_to_stablecoin_model', reason_code: 'subject_model_mismatch' };
  if (d.offering_documents_accessible !== true) return { subject_state: 'excluded', reason: 'no_offering_documents', reason_code: 'subject_excluded' };
  if (STRUCTURES.not_researched.includes(d.labels?.structure)) return { subject_state: 'excluded', reason: 'structure_not_researched', reason_code: 'subject_excluded' };
  if (!STRUCTURES.covered.includes(d.labels?.structure)) return { subject_state: 'excluded', reason: 'structure_unknown', reason_code: 'subject_excluded' };
  return null;
}

/**
 * Evaluate one RWA dossier.
 * Returns { subject_id, subject_state, reason?, dimensions, factors, confidence_level, display }.
 * `display` holds what every rated item must show: NAV age, review dates, evidence ids, size (unread).
 */
export function evaluateRwa(d, P, { as_of }) {
  const base = { subject_id: d.subject_id, dimensions: [], factors: {}, display: null };
  const ex = exclusion(d);
  if (ex) return { ...base, ...ex };
  // The issuer is an entity id or nothing. Any name field is ignored by construction.
  if (!d.entities?.issuer) return { ...base, subject_state: 'unassigned', reason: 'issuer_unidentified' };
  const unset = unsetThresholds(P);
  if (unset.length) return { ...base, subject_state: 'withheld', reason: 'class_model_not_ready', unset };

  const ignored_evidence = [];
  // Redelivery (#621): an identical item delivered twice collapses to one. Two
  // different items under one id cannot both be the record: all copies are ignored.
  const byId = new Map();
  for (const e of listOf(d.evidence)) {
    if (!e || e.id == null) continue;
    if (!byId.has(e.id)) byId.set(e.id, new Map());
    byId.get(e.id).set(stable(e), e);
  }
  const deduped = [];
  for (const [id, versions] of byId) {
    if (versions.size === 1) deduped.push([...versions.values()][0]);
    else { const e = [...versions.values()][0]; ignored_evidence.push({ id, factor: e.factor, source_class: e.source_class, reason: 'duplicate_id_conflicting_content' }); }
  }
  const ev = deduped.filter((e) => usable(e, d.subject_id, as_of)).filter((e) => {
    const why = notReadable(e, as_of);
    if (why) ignored_evidence.push({ id: e.id, factor: e.factor, source_class: e.source_class, reason: why });
    return !why;
  });
  const window_start = new Date(ms(as_of) - P.window.days * DAY).toISOString();
  const factors = Object.fromEntries(FACTOR_GROUPS.map((f) => [f, factorEvidence(ev, f)]));
  // Counterevidence that cannot be read (no id, date, reference or source, or two versions under
  // one id) still contradicts an item. It stays unresolved: dropping it would make the subject look
  // better than its record. An item dated after the evaluation time is not known yet.
  const readable = new Set(ev);
  const counterIds = new Set();
  for (const e of listOf(d.evidence)) {
    if (!e?.contradicts || readable.has(e) || (e.subject_id != null && e.subject_id !== d.subject_id)) continue;
    if (hasDate(e.document_date) && ms(e.document_date) > ms(as_of)) continue;
    if (usable(e, d.subject_id, as_of) && e.id != null && !ignored_evidence.some((i) => i.id === e.id && i.reason === 'duplicate_id_conflicting_content')) continue;
    const f = Object.values(factors).find((x) => x.items.some((i) => i.id === e.contradicts));
    const key = e.id ?? stable(e);
    if (!f || counterIds.has(key)) continue;
    counterIds.add(key);
    f.state = 'evidenced_with_counterevidence';
    f.unresolved_counter = (f.unresolved_counter || 0) + 1;
    if (!ignored_evidence.some((i) => i.id === e.id)) ignored_evidence.push({ id: e.id ?? null, factor: e.factor ?? null, source_class: e.source_class ?? null, reason: 'counterevidence_unreadable' });
  }
  let lower = 0;
  const notes = [];

  // Review status: expired past next_review_at; withheld past the grace period.
  // A review recorded after the evaluation time is not known yet (#621): the subject is
  // review_pending, and the display keeps showing no review rather than the later one.
  const rvRaw = d.review || {};
  const reviewFuture = !!(rvRaw.reviewed_at && !Number.isNaN(ms(rvRaw.reviewed_at)) && ms(rvRaw.reviewed_at) > ms(as_of));
  const rv = reviewFuture ? {} : rvRaw;
  let review_state = 'current';
  if (!rv.reviewed_at || !rv.next_review_at || reviewers(rv).size < 1) review_state = 'pending';
  else if (ms(as_of) > ms(rv.next_review_at)) review_state = days(rv.next_review_at, as_of) > P.review.expiry_grace_days ? 'expired_withhold' : 'expired_grace';
  if (review_state === 'expired_grace') { lower++; notes.push('review_expired_within_grace'); }
  if (reviewFuture) notes.push('review_recorded_after_evaluation_time');

  const dims = [];
  const dim = (key, f, severity, { missing_indicators = [], conflict_reason = null, insufficient_reason = null, ...extra } = {}) => {
    let state = { evidenced: 'assessed', evidenced_with_counterevidence: 'assessed', undocumented: 'insufficient', stale: 'stale' }[f.state];
    // An indicator the document does not state is never defaulted (S05-036).
    if (state === 'assessed' && missing_indicators.length) { state = 'insufficient'; notes.push(`${key}_indicator_unstated`); extra.missing_indicators = missing_indicators; }
    // The finding is on file but cannot be read as of the evaluation time.
    if (insufficient_reason) { state = 'insufficient'; extra.reason = insufficient_reason; }
    // A finding that contradicts the subject's own labels is a conflict, not a reading.
    if (state === 'assessed' && conflict_reason) { state = 'conflicting'; notes.push(`${key}_${conflict_reason}`); extra.conflict_reason = conflict_reason; }
    if (f.same_day_conflict) { state = 'conflicting'; notes.push(`${key}_same_day_conflicting_findings`); extra.same_day_conflict = f.same_day_conflict; }
    if (f.state === 'evidenced_with_counterevidence') {
      if (f.unresolved_counter) state = 'conflicting';
      else { lower++; notes.push(`${key}_counterevidence_resolved`); }
    }
    if (state === 'assessed' && f.second_review_missing) { state = 'insufficient'; notes.push(`${key}_second_review_missing`); }
    dims.push({ key, state, as_of, evidence_date: f.latest?.document_date || null, evidence_ids: (f.items || []).map((i) => i.id),
      severity: state === 'assessed' ? clamp(severity()) : undefined, ...extra });
  };

  // 1. Legal claim and priority. The dimension names the priority and instrument it read,
  // so two subjects of different priority never look alike, and a fund share is never
  // shown as direct ownership: an instrument differing from the structure label is a conflict.
  const lf = factors.legal_claim.latest?.finding || {};
  const structure = d.labels?.structure ?? null;
  dim('legal_claim', factors.legal_claim, () => P.legal_claim.position_severity[lf.position] ?? 100, {
    position: lf.position ?? null, instrument: lf.instrument ?? null, structure,
    missing_indicators: lf.instrument ? [] : ['instrument'],
    conflict_reason: lf.instrument && lf.instrument !== structure ? 'instrument_differs_from_structure' : null });

  // 2. Issuer and custodian: independence between roles.
  const custodians = listOf(d.entities.custodians).filter((c) => typeof c === 'string' && c);
  const custodiansUnreadable = d.entities.custodians != null && (!Array.isArray(d.entities.custodians) || custodians.length !== d.entities.custodians.length);
  const same = custodians.includes(d.entities.issuer);
  if (same) notes.push('independence_flag:issuer_is_custodian');
  // No custodian entity is not independence: the role is unstated, never defaulted.
  dim('issuer_custodian', factors.issuer_custodian, () => (same ? P.issuer_custodian.same_entity_severity : P.issuer_custodian.independent_severity),
    { independence_flag: same, issuer: d.entities.issuer, custodians: [...custodians], missing_indicators: custodians.length && !custodiansUnreadable ? [] : ['custodian'] });

  // 3. NAV valuation age: two limits, and the issuer's own disclosed valuation
  // frequency (plus any disclosed publication lag). A NAV older than the issuer
  // says it values is overdue: the factor is stale and NAV-derived figures are
  // withheld (S05-033). An unstated frequency lowers confidence.
  const nav = factors.nav_valuation;
  let nav_age_days = null, nav_stale_reason = null, nav_disclosure = null, nav_unreadable = null;
  if (nav.latest) {
    const f = nav.latest.finding || {};
    const at = f.valuation_at || nav.latest.document_date;
    // Limits compare the exact age; only the published figure is rounded (#621, #190), as for attestations.
    // Rounding first let a NAV up to about 7 minutes past a limit pass as within it (3 d 5 min = 3.0035 → 3.00).
    const age = days(at, as_of);
    // A valuation time after the evaluation time, or one that is not a date, gives no age.
    // It reads as insufficient, never as fresh (owner decision 2026-12-23, #190).
    if (Number.isNaN(age)) nav_unreadable = 'nav_valuation_time_invalid';
    else if (age < 0) nav_unreadable = 'nav_valued_after_evaluation_time';
    nav_age_days = nav_unreadable ? null : Math.round(age * 100) / 100;
    const freq = Number.isFinite(f.frequency_days) && f.frequency_days > 0 ? f.frequency_days : null;
    const lag = Number.isFinite(f.publication_lag_days) && f.publication_lag_days >= 0 ? f.publication_lag_days : 0;
    nav_disclosure = { frequency_days: freq, publication_lag_days: freq === null ? null : lag, bound_days: freq === null ? null : freq + lag };
    if (nav_unreadable) notes.push(nav_unreadable);
    else if (age > P.nav.abstain_age_days) { nav.state = 'stale'; nav_stale_reason = 'nav_age_past_abstention_limit'; }
    else if (freq !== null && age > freq + lag) { nav.state = 'stale'; nav_stale_reason = 'nav_overdue_vs_disclosed_frequency'; }
    else if (age > P.nav.confidence_age_days) { lower++; notes.push('nav_age_past_confidence_limit'); }
    if (freq === null) { lower++; notes.push('nav_disclosed_frequency_unstated'); }
    if (nav_stale_reason) notes.push(nav_stale_reason);
  }
  dim('nav_valuation', nav, () => (nav.latest.finding?.nav_source === 'onchain_feed' ? P.nav_valuation.onchain_feed_severity : P.nav_valuation.published_report_severity),
    { nav_age_days, nav_source: nav.latest?.finding?.nav_source || null, nav_disclosure, nav_stale_reason, insufficient_reason: nav_unreadable });
  // Documents that disagree support no single total, so it is withheld (owner decision 2026-12-23, #190).
  const nav_conflicting = dims.find((x) => x.key === 'nav_valuation').state === 'conflicting';
  const nav_total_withheld = nav_stale_reason || nav_unreadable || (nav.state === 'undocumented' ? 'nav_undocumented' : null) || (nav_conflicting ? 'nav_conflicting' : null);

  // 4. Reserve attestations: lapsed → stale.
  // Age runs from the end of the period the attestation covers, not from when it was published;
  // scope other than full holdings lowers confidence (S05-035).
  const att = factors.reserve_attestation;
  let attestation = null, att_unreadable = null;
  if (att.latest) {
    const f = att.latest.finding || {};
    const period_end = f.period_end && !Number.isNaN(ms(f.period_end)) ? f.period_end : null;
    const age = days(period_end || att.latest.document_date, as_of);
    // The type is shown as the document states it, so an attestation is never presented as an audit.
    attestation = { type: f.type ?? null, period_end, published: att.latest.document_date, scope: f.scope || null, age_days: Math.round(age * 100) / 100 };
    if (!period_end) notes.push('attestation_period_unstated');
    // As for NAV: a period that ends after the evaluation time gives no age, and never reads as fresh.
    if (age < 0) { att_unreadable = 'attestation_period_ends_after_evaluation_time'; attestation.age_days = null; notes.push(att_unreadable); }
    else if (age > P.attestation.lapse_days) att.state = 'stale';
    else if (age > P.attestation.confidence_age_days) { lower++; notes.push('attestation_past_confidence_limit'); }
    if (f.scope !== 'holdings') { lower++; notes.push(f.scope ? 'attestation_scope_partial' : 'attestation_scope_unstated'); }
  }
  dim('reserve_attestation', att, () => P.attestation.type_severity[att.latest.finding?.type] ?? 100, { attestation, insufficient_reason: att_unreadable });

  // 5. Settlement: cycle length and transfer restrictions.
  const terms = (f) => (f.latest ? { document_ref: f.latest.document_ref, document_date: f.latest.document_date, source_class: f.latest.source_class,
    effective_from: f.latest.finding?.effective_from ?? null, effective_until: f.latest.finding?.effective_until ?? null } : null);
  const sf = factors.settlement.latest?.finding || {};
  dim('settlement', factors.settlement, () => sf.settlement_days * P.settlement.severity_per_day + (sf.restricted ? P.settlement.restricted_severity : 0),
    { terms: terms(factors.settlement), missing_indicators: [
      ...(Number.isFinite(sf.settlement_days) && sf.settlement_days >= 0 ? [] : ['settlement_days']),
      ...(typeof sf.restricted === 'boolean' ? [] : ['restricted'])] });

  // 6. Gates and recourse: right to gate, gates used in window, holder recourse.
  // Gate use is part of the factor: no list, or an event with no time, is not "no gate used".
  const gatesUnrecorded = incompleteRecords(d.gate_events, (g) => hasDate(g.t)) !== 0;
  const gate_events = listOf(d.gate_events).filter((g) => g).filter((g) => ms(g.t) >= ms(window_start) && ms(g.t) <= ms(as_of));
  if (gate_events.length) notes.push('gate_used_in_window');
  const gf = factors.gates_recourse.latest?.finding || {};
  dim('gates_recourse', factors.gates_recourse, () =>
    Math.max(gf.gate_right ? P.gates.right_severity : 0, gate_events.length ? P.gates.used_severity : 0, gf.recourse === 'none' ? P.gates.no_recourse_severity : 0),
  { gate_events_in_window: gate_events.length, terms: terms(factors.gates_recourse), missing_indicators: [
    ...(typeof gf.gate_right === 'boolean' ? [] : ['gate_right']),
    ...(RECOURSE_KINDS.includes(gf.recourse) ? [] : ['recourse']),
    ...(gatesUnrecorded ? ['gate_events'] : [])] });

  const levels = ['Low confidence', 'Medium confidence', 'High confidence'];
  const confidence_level = levels[Math.max(0, 2 - lower)];
  const subject_state = review_state === 'pending' ? 'review_pending' : review_state === 'expired_withhold' ? 'review_expired'
    : dims.some((x) => x.key && notes.includes(`${x.key}_second_review_missing`)) ? 'review_pending' : 'assessable';
  return {
    subject_id: d.subject_id, subject_state, reason: subject_state === 'review_expired' ? 'review_expired' : subject_state === 'review_pending' ? 'review_pending' : undefined,
    dimensions: dims, factors: Object.fromEntries(Object.entries(factors).map(([k, f]) => [k, { state: f.state, evidence_ids: (f.items || []).map((i) => i.id), counter_ids: f.counter.map((c) => c.id) }])),
    confidence_level, notes, ignored_evidence,
    display: {
      nav_age_days, reviewed_at: rv.reviewed_at || null, next_review_at: rv.next_review_at || null,
      evidence_ids: ev.map((e) => e.id),
      // NAV-derived size is shown only while the NAV it comes from is current (S05-033) and undisputed (#190).
      size: Object.fromEntries(SIZE_FIELDS.map((k) => [k, (k === 'nav_total' && nav_total_withheld) || (typeof d.size?.[k] === 'number' && !Number.isFinite(d.size[k])) ? null : d.size?.[k] ?? null])),
      nav_total_withheld,
    },
  };
}

/**
 * decide() input (#178), only for an assessable subject. Any other subject
 * state is already a withheld outcome with its own reason, and returns null.
 */
export function toDecideInput(ev, { as_of, gate_passed, model_state, coverage, sources, history_days }) {
  if (ev.subject_state !== 'assessable') return null;
  return {
    now: as_of, subject: { type: 'asset', class: 'rwa', excluded_by: null },
    model: { subject_types: ['asset'], classes: ['rwa'], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}
