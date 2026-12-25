/* Rare-event and wallet-challenger validation (Risk R13, #772). Offline only.
 * Extends the walk-forward harness (#248) with event-grouped splits,
 * competing exits, censoring, label maturity and versioned eligibility.
 *
 * Every number here is historical evaluation on a frozen cohort, not a
 * forecast. Zero observed events never becomes a zero-risk claim. Results
 * are withheld when there are too few independent episodes or the labels
 * have not matured.
 */
import { sha256, lintReportText } from './walk-forward.mjs';
import { Q } from '../../worker/lib/risk/liquidation-journal.js';

export const RARE_EVENT_VERSION = '0.2.0';
const q = Q.of;
const ms = (t) => Date.parse(t);
/** True only when both times are readable and a is at or before b. An unreadable time is never in order. */
const atOrBefore = (a, b) => ms(a) <= ms(b);

/* ---------- competing risks ---------- */

/**
 * hazards: [{ loss, exit }] per period (decimal strings). Each must be in
 * [0, 1] with loss + exit ≤ 1. Returns exact cumulative incidence of loss and
 * exit and the survival probability.
 */
export function cumulativeIncidence(hazards) {
  let S = q(1), L = q(0), X = q(0);
  for (const [i, h] of hazards.entries()) {
    const l = q(h.loss), x = q(h.exit);
    if (l.cmp(0) < 0 || x.cmp(0) < 0 || l.add(x).cmp(1) > 0) throw new RangeError(`invalid hazard at period ${i + 1}`);
    L = L.add(S.mul(l)); X = X.add(S.mul(x));
    S = S.mul(q(1).sub(l).sub(x));
  }
  return { loss: L.toString(), exit: X.toString(), survival: S.toString(), sums_to_one: L.add(X).add(S).cmp(1) === 0 };
}

/**
 * Outcome labelling with censoring and maturity.
 * obs: { id, group, predicted_at, horizon_days, outcome: 'loss'|'exit'|'none'|'censored', observed_until, label_revised_at? }
 * A censored or immature observation is never a clean non-event. Neither is one
 * whose dates cannot be read (`undated`) or whose outcome is not in the list
 * (`unknown_outcome`): maturity cannot be shown, so it is not assumed.
 */
export const OUTCOMES = Object.freeze(['loss', 'exit', 'none', 'censored']);
export function labelObservation(o, { cutoff }) {
  const no = (label) => ({ id: o.id, label, counts_as_non_event: false });
  if (!OUTCOMES.includes(o.outcome)) return no('unknown_outcome');
  if (o.outcome === 'censored') return no('censored');
  if (o.label_revised_at && !atOrBefore(o.label_revised_at, cutoff)) return no('post_cutoff_revision');
  const matureAt = ms(o.predicted_at) + o.horizon_days * 864e5;
  if (!Number.isFinite(matureAt) || !(o.horizon_days > 0) || !Number.isFinite(ms(cutoff))) return no('undated');
  if (o.outcome === 'none') {
    if (!Number.isFinite(ms(o.observed_until))) return no('undated');
    if (ms(o.observed_until) < matureAt || matureAt > ms(cutoff)) return no('immature');
  }
  return { id: o.id, label: o.outcome, counts_as_non_event: o.outcome === 'none' };
}

/* ---------- leakage checks ---------- */

/**
 * folds: [{ id, train: [obs], test: [obs], cutoff }]; tuning_log: [{ fold, used: [fold ids] }]
 * label_cutoff: when the labels used for scoring were frozen. A test label is
 * naturally later than its fold's cutoff, so test rows are checked against this.
 * universe: { [decision_time]: [subject ids] }; evaluated: Set of subject ids per fold.
 */
export function leakageChecks({ folds, tuning_log = [], holdout, label_cutoff = null, universe_by_fold = null, evaluated_by_fold = {} }) {
  const problems = [];
  // Survivorship (#772 residual): without the decision-time universe the
  // check cannot run, so its absence is a problem, not a silent pass.
  if (!universe_by_fold) problems.push({ kind: 'survivorship_unchecked' });
  // Prediction-time features (#772 residual): every feature must have been
  // known at or before the observation's prediction time.
  for (const f of folds) for (const o of [...f.train, ...f.test]) for (const ft of o.features ?? []) {
    if (!ft.known_at || !o.predicted_at) problems.push({ kind: 'feature_time_unknown', id: o.id, feature: ft.name });
    else if (!atOrBefore(ft.known_at, o.predicted_at)) problems.push({ kind: 'feature_after_prediction', id: o.id, feature: ft.name, fold: f.id });
  }
  // One incident on both sides of a split leaks its outcome, inside a fold as much as across folds.
  for (const f of folds) {
    const train = new Set(f.train.map((o) => o.group));
    for (const o of f.test) if (o.group && train.has(o.group)) problems.push({ kind: 'event_group_across_split', group: o.group, fold: f.id });
  }
  const groupFold = new Map();
  for (const f of folds) for (const o of [...f.train, ...f.test]) {
    if (!o.group) { problems.push({ kind: 'event_group_unknown', id: o.id, fold: f.id }); continue; }
    const prev = groupFold.get(o.group);
    if (prev && prev !== f.id) problems.push({ kind: 'event_group_across_folds', group: o.group, folds: [prev, f.id] });
    groupFold.set(o.group, f.id);
  }
  for (const f of folds) {
    for (const o of f.train) if (o.label_revised_at && !atOrBefore(o.label_revised_at, f.cutoff)) problems.push({ kind: 'post_cutoff_revision', id: o.id, fold: f.id });
    for (const o of f.test) if (o.label_revised_at) {
      if (!label_cutoff) problems.push({ kind: 'test_revision_unchecked', id: o.id, fold: f.id });
      else if (!atOrBefore(o.label_revised_at, label_cutoff)) problems.push({ kind: 'post_cutoff_revision', id: o.id, fold: f.id });
    }
  }
  for (const [fold, subs] of Object.entries(universe_by_fold ?? {})) {
    const ev = new Set(evaluated_by_fold[fold] ?? []);
    for (const s of subs) if (!ev.has(s)) problems.push({ kind: 'disappearing_asset', subject: s, fold });
  }
  for (const t of tuning_log) if (t.used.includes(holdout)) problems.push({ kind: 'tuning_on_holdout', fold: t.fold });
  return { ok: problems.length === 0, problems: dedupe(problems) };
}
const dedupe = (a) => [...new Map(a.map((p) => [JSON.stringify(p), p])).values()];

/* ---------- metrics ---------- */

const clamp = (p) => Math.min(1 - 1e-12, Math.max(1e-12, p));
export function brier(rows) { return rows.reduce((a, r) => a + (r.p - r.y) ** 2, 0) / rows.length; }
export function logScore(rows) { return -rows.reduce((a, r) => a + (r.y ? Math.log(clamp(r.p)) : Math.log(1 - clamp(r.p))), 0) / rows.length; }

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

/**
 * Paired comparison of challenger vs baseline on the same rows, with
 * uncertainty by independent event group (cluster bootstrap).
 * rows: [{ group, y (0/1), p_model, p_base }]
 */
export function pairedScores(rows, { resamples = 400, seed = 7, level = 0.9 } = {}) {
  const groups = [...new Set(rows.map((r) => r.group))];
  const byG = new Map(groups.map((g) => [g, rows.filter((r) => r.group === g)]));
  const diff = (rs) => brier(rs.map((r) => ({ p: r.p_model, y: r.y }))) - brier(rs.map((r) => ({ p: r.p_base, y: r.y })));
  const R = rng(seed), ds = [];
  for (let i = 0; i < resamples; i++) {
    const rs = []; for (let k = 0; k < groups.length; k++) rs.push(...byG.get(groups[Math.floor(R() * groups.length)]));
    ds.push(diff(rs));
  }
  ds.sort((a, b) => a - b);
  const lo = ds[Math.floor(((1 - level) / 2) * resamples)], hi = ds[Math.ceil((1 - (1 - level) / 2) * resamples) - 1];
  return {
    brier_model: brier(rows.map((r) => ({ p: r.p_model, y: r.y }))), brier_base: brier(rows.map((r) => ({ p: r.p_base, y: r.y }))),
    log_model: logScore(rows.map((r) => ({ p: r.p_model, y: r.y }))), log_base: logScore(rows.map((r) => ({ p: r.p_base, y: r.y }))),
    brier_diff: diff(rows), brier_diff_interval: [lo, hi], independent_groups: groups.length, interval_by: 'event_group',
  };
}

export function calibration(rows, bins = 5) {
  const out = [];
  for (let b = 0; b < bins; b++) {
    const lo = b / bins, hi = (b + 1) / bins;
    const rs = rows.filter((r) => r.p >= lo && (b === bins - 1 ? r.p <= hi : r.p < hi));
    out.push({ bin: [lo, hi], n: rs.length, mean_p: rs.length ? rs.reduce((a, r) => a + r.p, 0) / rs.length : null, observed: rs.length ? rs.reduce((a, r) => a + r.y, 0) / rs.length : null });
  }
  return out;
}

/**
 * Alerting at a fixed review budget: the top `budget` scored rows are
 * reviewed. Denominators (#772 residual) are fixed: the miss rate is over
 * every event in the cohort (an abstained event is a miss, never dropped),
 * the false-alarm rate is over alerts. A score made at or after its event is
 * not a warning: it counts as a miss and never contributes a lead time.
 * rows: [{ id, p, y, abstain?, event_at?, scored_at }]
 */
export function budgetMetrics(rows, { budget }) {
  const scored = rows.filter((r) => !r.abstain);
  const alerted = new Set([...scored].sort((a, b) => b.p - a.p || (a.id < b.id ? -1 : 1)).slice(0, budget).map((r) => r.id));
  const inTime = (r) => r.scored_at && r.event_at && ms(r.scored_at) < ms(r.event_at);
  const events = rows.filter((r) => r.y);
  const caught = scored.filter((r) => r.y && alerted.has(r.id) && inTime(r));
  const false_alarms = scored.filter((r) => !r.y && alerted.has(r.id)).length;
  const misses = events.length - caught.length;
  return {
    budget, alerts: alerted.size, false_alarms,
    misses, abstentions: rows.length - scored.length,
    abstained_events: events.filter((r) => r.abstain).length,
    post_event_scores: events.filter((r) => !r.abstain && !inTime(r)).length,
    coverage: scored.length / rows.length,
    denominators: { events: events.length, non_events: rows.length - events.length, alerts: alerted.size },
    miss_rate: events.length ? misses / events.length : null,
    false_alarm_rate: alerted.size ? false_alarms / alerted.size : null,
    lead_time_days: caught.map((r) => (ms(r.event_at) - ms(r.scored_at)) / 864e5),
  };
}

/** Zero events never means zero risk: report the rule-of-three upper bound. */
export function zeroEventStatement(n) {
  return { events: 0, n, claim: 'no_events_observed', upper_bound_95: n > 0 ? 3 / n : null, zero_risk_claim: false };
}

/**
 * Withhold on too few independent episodes, or on any label that cannot be
 * used as it stands: immature, revised after the cutoff, undated or unknown.
 * An event with no group is not evidence of an independent episode.
 */
export function gate({ labelled, min_independent = 10 }) {
  const reasons = [];
  const events = labelled.filter((l) => l.label === 'loss' || l.label === 'exit');
  const groups = new Set(events.filter((l) => l.group).map((l) => l.group));
  if (!Number.isInteger(min_independent) || min_independent < 0) reasons.push('support_rule_invalid');
  else if (groups.size < min_independent) reasons.push('insufficient_independent_episodes');
  const has = (label) => labelled.some((l) => l.label === label);
  if (has('immature')) reasons.push('immature_labels');
  if (has('post_cutoff_revision')) reasons.push('post_cutoff_revisions');
  if (has('undated')) reasons.push('undated_labels');
  if (labelled.some((l) => ![...OUTCOMES, 'immature', 'post_cutoff_revision', 'undated'].includes(l.label))) reasons.push('unknown_outcomes');
  if (events.some((l) => !l.group)) reasons.push('event_group_missing');
  return reasons.length ? { state: 'withheld', reasons, independent_episodes: groups.size } : { state: 'reportable', independent_episodes: groups.size };
}

/* ---------- ranking under matched scenarios ---------- */

/** a, b: values per matched scenario. Robust only if the order holds in every scenario. */
export function robustRanking(a, b) {
  if (a.length !== b.length) throw new RangeError('scenarios must be matched');
  // A missing or non-numeric scenario value is not 0 (DFS-20261218-S02).
  if (!a.length) return { robust: false, reason: 'no_scenarios' };
  if (![...a, ...b].every((x) => typeof x === 'number' && Number.isFinite(x))) return { robust: false, reason: 'scenario_value_missing' };
  if (a.every((x, i) => x === b[i])) return { robust: false, reason: 'tied_in_every_scenario' };
  const signs = a.map((x, i) => Math.sign(b[i] - x));
  const nz = signs.filter((s) => s !== 0);
  if (nz.length && nz.every((s) => s === nz[0])) return { robust: true, higher: nz[0] > 0 ? 'B' : 'A' };
  return { robust: false, reason: 'order_flips_across_scenarios' };
}

/* ---------- pre-registration and decision record ---------- */

/** Digest of the frozen validation cohort: the sorted observation ids. */
export function cohortDigest(ids) {
  return sha256([...new Set(ids)].sort());
}

/**
 * Calibration rules are part of the registration (#772, #248): the binning
 * is chosen before any challenger is compared, and a result computed under
 * another rule is refused by decisionRecord().
 */
export const CALIBRATION_METHODS = Object.freeze(['equal_width_bins']);
export function calibrationRuleProblems(rule) {
  if (!rule || typeof rule !== 'object') return ['calibration_rule_missing'];
  const p = [];
  if (!CALIBRATION_METHODS.includes(rule.method)) p.push('calibration_method_unknown');
  if (!Number.isInteger(rule.bins) || rule.bins < 2 || rule.bins > 100) p.push('calibration_bins_invalid');
  return p;
}
/** Calibration under the registered rule, carrying the rule's hash. */
export function registeredCalibration(registration, rows) {
  const rule = registration?.calibration_rule;
  if (calibrationRuleProblems(rule).length) throw new RangeError('the registration carries no valid calibration rule');
  return { rule, rule_hash: sha256(rule), bins: calibration(rows, rule.bins) };
}

export function preRegister({ endpoint, baseline, challengers, eligibility_version, horizon_days, decision_costs, registered_at, cohort_ids, calibration_rule }) {
  const calProblems = calibrationRuleProblems(calibration_rule);
  if (calProblems.length) throw new RangeError(`calibration_rule must be fixed before any comparison (${calProblems.join(', ')})`);
  // The cohort is frozen with the registration (#772 residual): challengers
  // are compared only on exactly this set of observations.
  if (!Array.isArray(cohort_ids) || !cohort_ids.length) throw new RangeError('cohort_ids must freeze the validation cohort before any comparison');
  const body = { endpoint, baseline, challengers, eligibility_version, horizon_days, decision_costs, registered_at, cohort_digest: cohortDigest(cohort_ids), cohort_size: new Set(cohort_ids).size, calibration_rule: { method: calibration_rule.method, bins: calibration_rule.bins }, version: RARE_EVENT_VERSION };
  return Object.freeze({ ...body, registration_hash: sha256(body) });
}

/**
 * Decision record: retain, reject or collect_more_evidence. The signature
 * is the owner's act and is left blank (blocked_for_owner) by this code.
 */
export function decisionRecord({ registration, results, replay_hash, decision, rationale, cohort_ids }) {
  if (!registration?.cohort_digest || cohortDigest(cohort_ids ?? []) !== registration.cohort_digest) throw new Error('results were computed on a cohort other than the frozen registration (cohort_changed_after_registration)');
  // A calibration computed under any other rule than the registered one is refused.
  if (results?.calibration && results.calibration.rule_hash !== sha256(registration.calibration_rule ?? null)) throw new Error('calibration was computed under a rule other than the registered one (calibration_rule_changed_after_registration)');
  if (!['retain', 'reject', 'collect_more_evidence'].includes(decision)) throw new RangeError('decision must be retain, reject or collect_more_evidence');
  const lint = lintReportText([rationale]);
  if (lint.length) throw new Error('rationale uses forward-looking or guarantee language');
  const body = { registration_hash: registration.registration_hash, cohort_digest: registration.cohort_digest, results_hash: sha256(results), replay_hash, decision, rationale };
  return { ...body, record_hash: sha256(body), signature: { state: 'blocked_for_owner', signer: null } };
}

/** Uncalibrated wallet probabilities are never promoted. */
export function promotionAllowed({ calibrated, gate_state }) {
  return calibrated === true && gate_state === 'reportable';
}

/* ---------- the assembled report ---------- */

/**
 * One validation report on a frozen cohort: gate and leakage first, and the
 * comparison only when both pass. Below support or with leakage `scores` is
 * null with the reasons, so no score can be read without its precondition.
 *
 * observations: [{ id, group, predicted_at, horizon_days, outcome, observed_until, event_at?,
 *                  label_revised_at?, p_model (null = abstained), p_base }]
 * Loss is the endpoint. A competing exit is a period without the loss (y = 0)
 * and is counted separately. Censored rows are counted and never scored.
 */
export function validationReport({ registration, observations, folds, tuning_log, holdout, universe_by_fold, evaluated_by_fold, label_cutoff, budget, min_independent }) {
  if (cohortDigest(observations.map((o) => o.id)) !== registration.cohort_digest) throw new Error('observations are not the frozen cohort (cohort_changed_after_registration)');
  if (new Set(observations.map((o) => o.id)).size !== observations.length) throw new Error('an observation id appears twice');
  const labelled = observations.map((o) => ({ ...labelObservation(o, { cutoff: label_cutoff }), group: o.group }));
  const label = new Map(labelled.map((l) => [l.id, l.label]));
  const g = gate({ labelled, min_independent });
  const leakage = leakageChecks({ folds, tuning_log, holdout, label_cutoff, universe_by_fold, evaluated_by_fold });
  const reasons = [...(g.reasons ?? []), ...(leakage.ok ? [] : ['leakage_detected'])];
  const usable = observations.filter((o) => ['loss', 'exit', 'none'].includes(label.get(o.id)));
  const y = (o) => (label.get(o.id) === 'loss' ? 1 : 0);
  const paired = usable.filter((o) => o.p_model != null && o.p_base != null);
  const counts = Object.fromEntries([...new Set(labelled.map((l) => l.label))].sort().map((k) => [k, labelled.filter((l) => l.label === k).length]));
  const losses = usable.filter(y).length;
  if (!reasons.length && !paired.length) reasons.push('no_paired_rows');
  const body = {
    version: RARE_EVENT_VERSION, endpoint: registration.endpoint, baseline: registration.baseline, horizon_days: registration.horizon_days,
    registration_hash: registration.registration_hash, cohort_digest: registration.cohort_digest, label_cutoff, min_independent,
    state: reasons.length ? 'withheld' : 'reportable', reasons,
    counts: { observations: observations.length, by_label: counts, losses, independent_episodes: g.independent_episodes,
      abstained: usable.filter((o) => o.p_model == null).length, model_coverage: usable.length ? usable.filter((o) => o.p_model != null).length / usable.length : null },
    leakage: leakage.problems,
    zero_events: losses === 0 ? zeroEventStatement(usable.length) : null,
    scores: reasons.length ? null : pairedScores(paired.map((o) => ({ group: o.group, y: y(o), p_model: o.p_model, p_base: o.p_base }))),
    calibration: reasons.length ? null : registeredCalibration(registration, paired.map((o) => ({ p: o.p_model, y: y(o) }))),
    at_budget: reasons.length ? null : budgetMetrics(usable.map((o) => ({ id: o.id, p: o.p_model, y: y(o), abstain: o.p_model == null, event_at: o.event_at, scored_at: o.predicted_at })), { budget }),
    competing_exits: 'an exit before the horizon is a row without the loss (y = 0) and is counted under by_label.exit',
  };
  return { ...body, report_hash: sha256(body) };
}
