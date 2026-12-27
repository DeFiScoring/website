/* Adjudicated, missing, closed and censored outcome cohort (#748).
 *
 * Offline validation tooling: never imported by the Worker, no network.
 * Builds on the #249 definitions (./outcomes.mjs) and gives their warning
 * metrics a defined population. Contract: docs/validation/outcome-cohort.md.
 *
 *   preregister(plan)              seal the study before predictions are seen
 *   buildLedger(plan, episodes)    eligible / excluded / outcome, balancing exactly
 *   freezeSample(ledger, plan)     deterministic sample for blind review
 *   blindPacket(sample, reviewer)  what one reviewer may see (no predictions, no peers)
 *   adjudicate(plan, a, b, res)    initial labels, disagreements, resolutions kept
 *   reviseLabel / predictorManifest / adjudicationVintage
 *   cohortReport(plan, ledger, adj) dictionary, attrition, digest, counts, support rule
 *
 * Evidence classes stay separate: `synthetic`, `observed`, `unresolved`. A
 * synthetic-only run validates mechanics; it never completes the empirical
 * benchmark. Times are ISO strings.
 */

import { contentHash, seededRandom } from '../../validation/lib/canonical.js';
import { OUTCOMES_VERSION, labellerAgreement, calibrationCell } from './outcomes.mjs';

export const COHORT_CONTRACT_VERSION = 'outcome-cohort/0.2.0';

/** Lending outcomes this cohort may register. Redemption studies use a separate contract. */
export const LENDING_OUTCOMES = Object.freeze(['bad_debt', 'liquidation_shortfall']);
export const EVIDENCE_CLASSES = Object.freeze(['synthetic', 'observed', 'unresolved']);
export const EVIDENCE_KINDS = Object.freeze(['block', 'receipt', 'state']);

/** Ledger statuses as recorded at ingestion. None is dropped. */
export const STATUSES = Object.freeze(['event', 'repaid', 'closed', 'unscored', 'unresolved', 'censored', 'delisted']);

/** Outcome classes after adjudication; only `event` and `non_event` are confirmed. */
export const OUTCOME_CLASSES = Object.freeze(['event', 'non_event', 'unknown']);

export const LABEL_DICTIONARY = Object.freeze({
  event: 'An adjudicated lending outcome (the registered outcome) with block, receipt or state evidence inside the horizon.',
  non_event: 'Repaid or closed with evidence, horizon ended inside the data range, no outcome adjudicated. The only source of confirmed non-events.',
  unknown: 'Missing status, unresolved, censored (horizon past the data range), delisted without adjudication, or adjudication pending. Never counted as a non-event.',
  unscored: 'Eligible but the model produced no prediction. Kept in the population; a missing score is not an exclusion.',
  excluded: 'Outside the registered eligibility (including an episode with no readable opening date), or a duplicate id or receipt of an episode already in the ledger. Reason recorded.',
});

const PLAN_FIELDS = Object.freeze([
  'study_id', 'deployment', 'model_version', 'outcome', 'eligibility', 'cutoff', 'horizon_days',
  'stress_period', 'quiet_controls', 'event_unit', 'sampling_plan', 'min_precision', 'data_end', 'registered_at',
]);

const ms = (t) => Date.parse(t);
const DAY = 86400000;

/**
 * Seal a pre-registration. `predictions_first_seen_at` (if known) must be
 * after `registered_at`. Returns { ok, problems, plan_hash, plan }.
 */
export function preregister(plan, { predictions_first_seen_at = null } = {}) {
  const problems = [];
  for (const k of PLAN_FIELDS) if (plan?.[k] == null || plan[k] === '') problems.push(`missing:${k}`);
  if (plan && !LENDING_OUTCOMES.includes(plan.outcome)) problems.push('outcome_not_lending (redemption studies use a separate population and contract)');
  if (plan && !(Number.isInteger(plan.horizon_days) && plan.horizon_days > 0)) problems.push('bad:horizon_days');
  if (plan?.min_precision && !Number.isInteger(plan.min_precision.min_independent_events)) problems.push('bad:min_precision.min_independent_events');
  if (plan?.sampling_plan && !(Number.isInteger(plan.sampling_plan.size) && plan.sampling_plan.seed != null)) problems.push('bad:sampling_plan');
  if (predictions_first_seen_at && plan?.registered_at && ms(predictions_first_seen_at) <= ms(plan.registered_at)) problems.push('registered_after_inspecting_predictions');
  const frozen = plan ? Object.freeze(JSON.parse(JSON.stringify(plan))) : null;
  return { ok: problems.length === 0, problems, plan_hash: frozen ? contentHash(frozen) : null, plan: frozen };
}

function eligibilityReason(plan, e) {
  const el = plan.eligibility;
  if (e.study && e.study !== 'lending') return 'separate_study';
  if (e.deployment !== plan.deployment) return 'other_deployment';
  if (!Number.isFinite(ms(e.opened_at))) return 'opening_date_missing';
  if (ms(e.opened_at) > ms(plan.cutoff)) return 'opened_after_cutoff';
  // An unknown debt does not pass a minimum debt: it would count as a small loan with no event.
  if (el.min_debt_usd != null && (e.debt_usd == null || String(e.debt_usd).trim() === '' || !Number.isFinite(Number(e.debt_usd)))) return 'debt_missing';
  if (el.min_debt_usd != null && Number(e.debt_usd) < el.min_debt_usd) return 'below_min_debt';
  return null;
}

function evidenceOk(e) {
  return Array.isArray(e.evidence) && e.evidence.length > 0 && e.evidence.every((x) => EVIDENCE_KINDS.includes(x.kind) && typeof x.ref === 'string' && x.ref);
}

/**
 * Classify one eligible episode's outcome as of the adjudication on record.
 * Unknown outcomes never become non-events. An event dated before the position
 * opened, or after the data ends, is not confirmed: its date is wrong.
 */
export function outcomeOf(plan, e) {
  const horizonEnd = ms(e.opened_at) + plan.horizon_days * DAY;
  const dataEnd = ms(plan.data_end);
  if (e.status === 'event') {
    if (e.adjudication === 'confirmed' && evidenceOk(e) && ms(e.event_time) >= ms(e.opened_at) && ms(e.event_time) <= Math.min(horizonEnd, dataEnd)) return 'event';
    return 'unknown';
  }
  if (horizonEnd > dataEnd || e.status === 'censored') return 'unknown';
  if ((e.status === 'repaid' || e.status === 'closed') && evidenceOk(e)) return 'non_event';
  return 'unknown';
}

/**
 * The eligibility ledger. Every input episode appears exactly once: either
 * excluded (with reason) or eligible (with outcome class). Duplicate receipts
 * (any receipt ref already seen on an earlier episode, compared without case or
 * surrounding space) are excluded, never double counted. The same id twice with
 * the same content is a re-delivery and is excluded; with different content the
 * input contradicts itself and is refused.
 */
export function buildLedger(plan, episodes) {
  const rows = [];
  const seenReceipts = new Map(), seenIds = new Map();
  for (const e of [...episodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const content = contentHash(e);
    if (seenIds.has(e.id) && seenIds.get(e.id) !== content) throw new RangeError(`episode ${e.id} appears twice with different content`);
    const receipts = (e.evidence || []).filter((x) => x.kind === 'receipt' && typeof x.ref === 'string').map((x) => x.ref.trim().toLowerCase());
    let reason = seenIds.has(e.id) ? 'duplicate_id' : eligibilityReason(plan, e);
    seenIds.set(e.id, content);
    if (!reason && receipts.some((r) => seenReceipts.has(r))) reason = 'duplicate_receipt';
    // A missing status is retained as eligible with an unknown outcome (#748):
    // only a status that is present but outside the dictionary is excluded.
    if (!reason && e.status != null && !STATUSES.includes(e.status)) reason = 'unknown_status';
    if (!reason && !EVIDENCE_CLASSES.includes(e.evidence_class)) reason = 'unknown_evidence_class';
    if (reason) { rows.push({ id: e.id, eligible: false, reason, evidence_class: e.evidence_class ?? null }); continue; }
    for (const r of receipts) seenReceipts.set(r, e.id);
    const horizon_end = new Date(ms(e.opened_at) + plan.horizon_days * DAY).toISOString();
    rows.push({
      id: e.id, eligible: true, status: e.status ?? 'missing', outcome: e.status == null ? 'unknown' : outcomeOf(plan, e),
      scored: e.prediction != null, evidence_class: e.evidence_class,
      shock_id: e.shock_id ?? null, event_time: e.event_time ?? null, first_known_at: e.first_known_at ?? null,
      horizon_end, adjudicated_at: e.adjudicated_at ?? null, evidence: e.evidence || [],
    });
  }
  const eligible = rows.filter((r) => r.eligible);
  const by = (k, xs) => Object.fromEntries([...new Set(xs.map((x) => x[k]))].sort().map((v) => [v, xs.filter((x) => x[k] === v).length]));
  const balance = {
    input: episodes.length,
    excluded: rows.length - eligible.length,
    eligible: eligible.length,
    event: eligible.filter((r) => r.outcome === 'event').length,
    non_event: eligible.filter((r) => r.outcome === 'non_event').length,
    unknown: eligible.filter((r) => r.outcome === 'unknown').length,
  };
  balance.balanced = balance.input === balance.excluded + balance.eligible
    && balance.eligible === balance.event + balance.non_event + balance.unknown;
  return { rows, balance, by_status: by('status', eligible), by_reason: by('reason', rows.filter((r) => !r.eligible)) };
}

/** Events collapse to independent units: one shock across many positions counts once. */
export function independentEvents(ledger) {
  const units = new Set();
  for (const r of ledger.rows) if (r.eligible && r.outcome === 'event') units.add(r.shock_id || `episode:${r.id}`);
  return units.size;
}

/** Deterministic frozen sample of eligible episodes for blind review. */
export function freezeSample(ledger, plan) {
  const ids = ledger.rows.filter((r) => r.eligible).map((r) => r.id).sort();
  const rnd = seededRandom(plan.sampling_plan.seed);
  const shuffled = ids.map((id) => ({ id, k: rnd() })).sort((a, b) => a.k - b.k || (a.id < b.id ? -1 : 1)).map((x) => x.id);
  const picked = shuffled.slice(0, plan.sampling_plan.size).sort();
  return Object.freeze({ ids: Object.freeze(picked), digest: contentHash({ plan: plan.study_id, ids: picked }) });
}

const BLIND_FIELDS = Object.freeze(['id', 'event_time', 'first_known_at', 'horizon_end', 'evidence']);

/** What one reviewer sees: evidence and times only. No prediction, score, outcome or other reviewer. */
export function blindPacket(ledger, sample, reviewer) {
  const byId = new Map(ledger.rows.filter((r) => r.eligible).map((r) => [r.id, r]));
  return {
    reviewer,
    sample_digest: sample.digest,
    items: sample.ids.map((id) => Object.fromEntries(BLIND_FIELDS.map((k) => [k, byId.get(id)[k]]))),
  };
}

/**
 * Two independent label sets → adjudication record. Each set:
 *   { reviewer, qualified, labels: { [id]: { label, refs: [..] } } }
 * `resolutions`: { [id]: { label, by, reason } } from an adjudicator.
 * Fewer than two qualified reviewers → status `pending`, labels preserved.
 */
export function adjudicate(sample, a, b, resolutions = {}) {
  const initial = { [a?.reviewer ?? 'a']: a?.labels ?? {}, [b?.reviewer ?? 'b']: b?.labels ?? {} };
  const qualified = [a, b].filter((x) => x && x.qualified === true && x.reviewer).length;
  if (qualified < 2 || a.reviewer === b.reviewer) {
    return { status: 'pending', reason: 'two_qualified_independent_reviewers_required', initial, disagreements: [], resolutions: {}, final: {} };
  }
  const flat = (s) => Object.fromEntries(sample.ids.map((id) => [id, s.labels[id]?.label ?? null]));
  const agree = labellerAgreement(flat(a), flat(b));
  const final = {};
  const open = [];
  for (const id of sample.ids) {
    const la = a.labels[id]?.label ?? null, lb = b.labels[id]?.label ?? null;
    if (la !== null && la === lb) final[id] = la;
    else if (resolutions[id]) final[id] = resolutions[id].label;
    else open.push(id);
  }
  return {
    status: open.length ? 'disagreements_open' : 'adjudicated',
    initial, agreement_rate: agree.agreement_rate, disagreements: agree.disagreements,
    resolutions: Object.fromEntries(Object.entries(resolutions).filter(([id]) => sample.ids.includes(id))),
    final, open,
  };
}

/**
 * Predictor manifest: the inputs a model may use, as known at the cutoff.
 * Labels, adjudication and anything first known after the cutoff are
 * excluded, so a later label revision cannot change it.
 */
export function predictorManifest(plan, episodes) {
  const cut = ms(plan.cutoff);
  const rows = episodes
    .filter((e) => !e.study || e.study === 'lending')
    .map((e) => ({ id: e.id, deployment: e.deployment, opened_at: e.opened_at, debt_usd: e.debt_usd ?? null,
      features: Object.fromEntries(Object.entries(e.features || {}).filter(([, f]) => ms(f.known_at) <= cut)) }))
    .sort((x, y) => (x.id < y.id ? -1 : 1));
  return { model_version: plan.model_version, cutoff: plan.cutoff, hash: contentHash(rows), rows: rows.length };
}

/** Apply a label revision: a new adjudication vintage; the episode's prior record is kept. */
export function reviseLabel(episodes, { id, status, adjudication, adjudicated_at, event_time = null, evidence = null, note }) {
  return episodes.map((e) => (e.id !== id ? e : {
    ...e, status, adjudication, adjudicated_at,
    event_time: event_time ?? e.event_time, evidence: evidence ?? e.evidence,
    revisions: [...(e.revisions || []), { from: { status: e.status, adjudication: e.adjudication ?? null, adjudicated_at: e.adjudicated_at ?? null }, at: adjudicated_at, note }],
  }));
}

/** Digest of the adjudication state (labels and their times). Changes on every revision. */
export function adjudicationVintage(ledger) {
  const rows = ledger.rows.filter((r) => r.eligible).map((r) => ({ id: r.id, outcome: r.outcome, status: r.status, adjudicated_at: r.adjudicated_at }));
  return contentHash(rows);
}

/** Descriptive bounds on the event share: unknowns all non-events (low) or all events (high). */
export function descriptiveBounds(balance) {
  const n = balance.eligible;
  if (!n) return { low: null, high: null, n: 0 };
  return { low: balance.event / n, high: (balance.event + balance.unknown) / n, n };
}

/** When the earliest eligible episode opened. Rows carry the horizon end, so the opening is that less the horizon. */
function firstOpening(plan, ledger) {
  const opened = ledger.rows.filter((r) => r.eligible).map((r) => ms(r.horizon_end) - plan.horizon_days * DAY);
  return opened.length ? new Date(Math.min(...opened)).toISOString() : plan.data_end;
}

/**
 * The published cohort report. Below the registered support rule it returns
 * descriptive bounds and a blocked calibration decision, never a rate.
 */
export function cohortReport(plan, ledger, adjudication, { sealed = null } = {}) {
  // Cohort rules are fixed before outcomes are measured: the plan must match
  // the sealed pre-registration, and no outcome may be adjudicated before it.
  const plan_changed = !!sealed && sealed.plan_hash !== contentHash(plan);
  const adjudicated_early = ledger.rows.filter((r) => r.eligible && r.adjudicated_at && plan.registered_at && ms(r.adjudicated_at) < ms(plan.registered_at)).map((r) => r.id);
  const indep = independentEvents(ledger);
  const minEv = plan.min_precision.min_independent_events;
  const eligible = ledger.rows.filter((r) => r.eligible);
  const byClass = Object.fromEntries(EVIDENCE_CLASSES.map((c) => [c, {
    eligible: eligible.filter((r) => r.evidence_class === c).length,
    event: eligible.filter((r) => r.evidence_class === c && r.outcome === 'event').length,
    non_event: eligible.filter((r) => r.evidence_class === c && r.outcome === 'non_event').length,
    unknown: eligible.filter((r) => r.evidence_class === c && r.outcome === 'unknown').length,
  }]));
  const observedOnly = byClass.observed;
  // Reviewer finals must agree with the ledger they adjudicate (#899 review):
  // a final label that differs from the row's outcome, or names a row that is
  // not eligible, means the counts below do not reflect the adjudication.
  const rowById = new Map(ledger.rows.filter((r) => r.eligible).map((r) => [r.id, r]));
  const unreconciled = Object.entries(adjudication?.final ?? {})
    .filter(([id, label]) => { const r = rowById.get(id); return !r || !r.eligible || r.outcome !== label; })
    .map(([id, label]) => ({ id, final: label, ledger: rowById.get(id)?.eligible ? rowById.get(id).outcome : 'not_eligible' }))
    .sort((x, y) => (x.id < y.id ? -1 : 1));
  const supported = indep >= minEv && adjudication?.status === 'adjudicated' && unreconciled.length === 0 && !plan_changed && adjudicated_early.length === 0 && !!sealed;
  const cell = calibrationCell({ events: indep, subjects_at_risk: ledger.balance.event + ledger.balance.non_event, horizon: `P${plan.horizon_days}D`, min_events: minEv,
    data_range: { start: firstOpening(plan, ledger), end: plan.data_end } });
  // `eligible_for_review` opens a review; it does not publish a rate. The
  // probability stays withheld until that review is approved (#899 review).
  const reviewCell = { status: cell.status, horizon: cell.horizon, data_range: cell.data_range, counts: cell.counts, probability: null, probability_withheld: 'pending_calibration_review' };
  // Observed-only means no synthetic and no unresolved rows (#899 review).
  const empirical = observedOnly.eligible > 0 && byClass.synthetic.eligible === 0 && byClass.unresolved.eligible === 0;
  return {
    contract: COHORT_CONTRACT_VERSION,
    outcomes_version: OUTCOMES_VERSION,
    study_id: plan.study_id,
    // Every figure below, the descriptive bounds included, covers this range and horizon.
    horizon: cell.horizon, data_range: cell.data_range,
    plan_hash: contentHash(plan),
    sealed_plan_hash: sealed?.plan_hash ?? null,
    registration: { sealed: !!sealed, plan_changed, adjudicated_before_registration: adjudicated_early },
    cohort_digest: contentHash(ledger.rows),
    label_dictionary: LABEL_DICTIONARY,
    attrition: { ...ledger.balance, by_reason: ledger.by_reason, by_status: ledger.by_status, unscored: eligible.filter((r) => !r.scored).length },
    outcome_counts: { event: ledger.balance.event, independent_events: indep, non_event: ledger.balance.non_event, unknown: ledger.balance.unknown },
    by_evidence_class: byClass,
    adjudication: { status: adjudication?.status ?? 'pending', agreement_rate: adjudication?.agreement_rate ?? null, open: adjudication?.open ?? [], unreconciled },
    support: { min_independent_events: minEv, independent_events: indep, met: supported },
    calibration: supported && cell.status === 'estimated'
      ? { decision: 'eligible_for_review', cell: reviewCell }
      : { decision: 'blocked', reason: plan_changed ? 'plan_changed_after_registration' : adjudicated_early.length ? 'adjudicated_before_registration' : !sealed ? 'not_preregistered' : indep < minEv ? 'below_support_rule' : adjudication?.status === 'adjudicated' && unreconciled.length ? 'adjudication_not_reconciled' : 'adjudication_incomplete', bounds: descriptiveBounds(ledger.balance) },
    empirical_benchmark: empirical ? 'observed_evidence_only' : 'not_complete (synthetic, unresolved or mixed evidence validates mechanics only)',
  };
}
