/* Alert follow-up bias and the decision value of more evidence (Risk R14, #773).
 * Offline research harness using synthetic cases only. A real study needs
 * separate approval.
 *
 * Research records are privacy-minimised. Every field, nested evidence included,
 * is on an allow-list with a closed value format, so an address, a name, an
 * email or raw text has nowhere to go. A missing, unobserved or
 * prevented outcome is never a true negative.
 */
import { sha256 } from './walk-forward.mjs';
import { seededRandom } from '../../validation/lib/canonical.js';

export const ALERT_BIAS_VERSION = '0.2.0';
export const RECORD_FIELDS = Object.freeze(['case_id', 'arm', 'frozen_at', 'decision', 'acted_at', 'action', 'evidence', 'reviewer_minutes',
  'horizon_days', 'outcome', 'outcome_at_cutoff', 'outcome_observed_at', 'label_revised_at', 'difficulty']);
const ADDRESS = /0x[0-9a-fA-F]{40}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[0-9a-z]{20,}/;


/** What was done after the alert. Anything but `none` may have changed the outcome. */
export const ACTIONS = Object.freeze(['none', 'intervened', 'reduced_position', 'added_collateral', 'repaid_debt', 'closed_position', 'hedged']);
/** A short label made for the study. Too short, and too plain, to hold an address, a name service entry or an email. */
const LABEL = /^[A-Za-z0-9_-]{1,24}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isTime = (v) => typeof v === 'string' && TIME.test(v) && Number.isFinite(Date.parse(v));
const oneOf = (...xs) => (v) => xs.includes(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isUnit = (v) => isNum(v) && v <= 1;
const EVIDENCE_FORMAT = Object.freeze({
  upstream: (v) => Array.isArray(v) && v.length <= 20 && v.every((s) => typeof s === 'string' && LABEL.test(s)),
  at: isTime, value: (v) => v === null || (typeof v === 'number' && Number.isFinite(v)), masked: oneOf('isolated', 'correlated'),
});
/** Paths of evidence values that are not on the nested allow-list. Never the values themselves. */
function evidenceProblems(list) {
  if (!Array.isArray(list)) return ['evidence'];
  return list.flatMap((e, i) => (!e || typeof e !== 'object' || Array.isArray(e) ? [`evidence[${i}]`]
    : Object.keys(e).filter((k) => !Object.hasOwn(EVIDENCE_FORMAT, k) || !EVIDENCE_FORMAT[k](e[k])).map((k) => `evidence[${i}].${Object.hasOwn(EVIDENCE_FORMAT, k) ? k : 'field_not_allowed'}`)));
}
const OUTCOME = oneOf('event', 'none', null);
const FORMAT = Object.freeze({
  case_id: (v) => typeof v === 'string' && LABEL.test(v), arm: oneOf('shadow', 'acted'), decision: oneOf('warn', 'clear', 'abstain'), action: oneOf(...ACTIONS),
  frozen_at: isTime, acted_at: isTime, outcome_observed_at: isTime, label_revised_at: isTime,
  reviewer_minutes: isNum, horizon_days: (v) => Number.isInteger(v) && v > 0, difficulty: isUnit, outcome: OUTCOME, outcome_at_cutoff: OUTCOME,
});

/** Validate a privacy-minimised research record. A refusal names the field, never its value. */
export function researchRecord(r) {
  const extra = Object.keys(r).filter((k) => !RECORD_FIELDS.includes(k));
  if (extra.length) return { ok: false, error: 'field_not_allowed', fields: extra };
  const text = JSON.stringify(r);
  if (ADDRESS.test(text)) return { ok: false, error: 'address_like_value' };
  if (/"(note|message|content|report_body)"/.test(text)) return { ok: false, error: 'raw_content' };
  const bad = Object.keys(r).flatMap((k) => (k === 'evidence' ? evidenceProblems(r.evidence) : FORMAT[k](r[k]) ? [] : [k]));
  if (bad.length) return { ok: false, error: 'value_not_allowed', fields: bad };
  return { ok: true, record: Object.freeze({ ...r }) };
}

/**
 * Outcome class at the horizon. When anything was done after the alert and no
 * event followed, the event may have been prevented: `prevented_unobservable`.
 * When it is not recorded whether anything was done, `action_unknown`. An
 * outcome that was never observed, or only after the cutoff, is `unobserved`.
 * No event seen before the horizon ended is `immature`. A true negative needs
 * all of it: no action, a clear decision, and the whole horizon observed. A revision after the cutoff uses the label as it stood at
 * the cutoff and is flagged.
 */
export function outcomeClass(r, { cutoff }) {
  if (r.label_revised_at && !(Date.parse(r.label_revised_at) <= Date.parse(cutoff))) return { label: r.outcome_at_cutoff ?? 'unobserved', late_revision: true, true_negative: false };
  if (r.outcome == null || !(Date.parse(r.outcome_observed_at) <= Date.parse(cutoff))) return { label: 'unobserved', true_negative: false };
  if (r.outcome !== 'none') return { label: r.outcome, true_negative: false };
  if (r.action == null) return { label: 'action_unknown', true_negative: false };
  if (r.action !== 'none') return { label: 'prevented_unobservable', true_negative: false };
  const horizon_end = Date.parse(r.frozen_at) + r.horizon_days * 864e5;
  if (!(Date.parse(r.outcome_observed_at) >= horizon_end)) return { label: 'immature', true_negative: false };
  return { label: 'none', true_negative: r.decision === 'clear' };
}

/**
 * Independence of corroborating observations: a second observation is
 * independent only if no upstream source is shared.
 */
export function independentCorroboration(first, second) {
  // Unknown provenance cannot be shown independent, and source names are
  // compared case- and whitespace-insensitively (DFS-20261218-S02).
  const norm = (u) => (Array.isArray(u) ? u : []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().toLowerCase());
  const ua = norm(first?.upstream), ub = norm(second?.upstream);
  if (!ua.length || !ub.length) return { independent: false, shared: [], reason: 'upstream_unknown' };
  const a = new Set(ua), shared = [...new Set(ub.filter((s) => a.has(s)))];
  return { independent: shared.length === 0, shared };
}

/**
 * Masking for robustness: isolated (random per observation) and correlated
 * (one upstream source fails for a time window).
 */
export function maskEvidence(cases, { mode, rate = 0.2, source, from, to, seed = 3 }) {
  let s = seed;
  const R = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
  return cases.map((c) => ({ ...c, evidence: c.evidence.map((e) => {
    const masked = mode === 'isolated' ? R() < rate
      : e.upstream.includes(source) && Date.parse(e.at) >= Date.parse(from) && Date.parse(e.at) < Date.parse(to);
    return masked ? { ...e, value: null, masked: mode } : e;
  }) }));
}

/**
 * Policies over frozen cases:
 *   withhold     – abstain when evidence is incomplete;
 *   conservative – decide using the worst case of the available bounds;
 *   second_obs   – acquire one more independent observation (cost), then decide.
 * case: { case_id, risk_low, risk_high, truth: 'event'|'none'|unknown, difficulty, evidence:[...], second:{upstream, risk} }
 */
const TRUTH = Object.freeze(['event', 'none', 'unknown']);
export function runPolicy(cases, policy, opts) {
  return summarise(decide(cases, policy, opts));
}

/** The same privacy rules as a research record, applied before any case is used. */
function checkCase(c) {
  const bad = [];
  if (!FORMAT.case_id(c.case_id)) bad.push('case_id');
  if (!isUnit(c.difficulty)) bad.push('difficulty');
  if (!TRUTH.includes(c.truth)) bad.push('truth');
  if (!isUnit(c.risk_low) || !isUnit(c.risk_high) || c.risk_low > c.risk_high) bad.push('risk');
  bad.push(...evidenceProblems(c.evidence));
  if (c.second != null && !(isUnit(c.second.risk) && EVIDENCE_FORMAT.upstream(c.second.upstream))) bad.push('second');
  const extra = Object.keys(c).filter((k) => !['case_id', 'difficulty', 'truth', 'risk_low', 'risk_high', 'evidence', 'second'].includes(k));
  if (extra.length) bad.push('field_not_allowed');
  if (bad.length) throw new RangeError(`case refused: ${bad.join(', ')}`);
}

export const POLICIES = Object.freeze(['withhold', 'conservative', 'second_obs']);
function decide(cases, policy, { threshold, budget, cost_per_observation }) {
  if (!POLICIES.includes(policy)) throw new RangeError('unknown policy');
  if (new Set(cases.map((c) => c.case_id)).size !== cases.length) throw new RangeError('a case id appears twice');
  const decisions = [];
  for (const c of cases) {
    checkCase(c);
    const incomplete = c.evidence.some((e) => e.value == null);
    let decision, cost = 0, reversed = false;
    const initial = c.risk_high >= threshold ? 'warn' : 'clear';
    if (policy === 'withhold') decision = incomplete ? 'abstain' : (c.risk_low >= threshold ? 'warn' : c.risk_high < threshold ? 'clear' : 'abstain');
    else if (policy === 'conservative') decision = c.risk_high >= threshold ? 'warn' : 'clear';
    else if (policy === 'second_obs') {
      const ind = c.second && independentCorroboration({ upstream: c.evidence.flatMap((e) => e.upstream) }, c.second).independent;
      if (c.second && ind) { cost = cost_per_observation; decision = c.second.risk >= threshold ? 'warn' : 'clear'; }
      else decision = initial; // non-independent extra evidence does not count
      reversed = decision !== initial;
    }
    decisions.push({ case_id: c.case_id, decision, cost, reversed, difficulty: c.difficulty, truth: c.truth });
  }
  return review(decisions, budget);
}

/** Fixed review budget: at most `budget` warnings are reviewed; the rest are not followed up. */
function review(decisions, budget) {
  let reviewed = 0;
  return decisions.map((d) => { const followed_up = d.decision === 'warn' && reviewed < budget; if (followed_up) reviewed++; return { ...d, followed_up }; });
}

function summarise(ds) {
  const decided = ds.filter((d) => d.decision !== 'abstain');
  const known = decided.filter((d) => d.truth === 'event' || d.truth === 'none');
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const dCovered = mean(decided.map((d) => d.difficulty)), dAbst = mean(ds.filter((d) => d.decision === 'abstain').map((d) => d.difficulty));
  return {
    coverage: decided.length / ds.length,
    false_reassurance: known.filter((d) => d.decision === 'clear' && d.truth === 'event').length,
    unnecessary_warnings: known.filter((d) => d.decision === 'warn' && d.truth === 'none').length,
    decision_reversals: ds.filter((d) => d.reversed).length,
    follow_up_loss: ds.filter((d) => d.decision === 'warn' && !d.followed_up).length,
    unresolved_outcomes: decided.length - known.length,
    evidence_cost: ds.reduce((a, d) => a + d.cost, 0),
    selection_into_easier_cases: dCovered != null && dAbst != null && dCovered < dAbst,
    difficulty: { covered: dCovered, abstained: dAbst },
  };
}

/**
 * Policies compared at matched coverage and one fixed review budget. Coverage
 * is matched by keeping only the cases that every policy decided, so each is
 * scored on the same cases, and the budget is applied again to those. Rates
 * have a case-resampled interval. The cases that were dropped are reported:
 * when the kept ones are easier, the comparison says so. Nothing decided by
 * every policy means no comparison.
 */
export function compareAtMatchedCoverage(cases, { policies = POLICIES, resamples = 400, seed = 11, level = 0.9, ...opts }) {
  const all = Object.fromEntries(policies.map((p) => [p, decide(cases, p, opts)]));
  const kept = cases.map((c) => c.case_id).filter((id, i) => policies.every((p) => all[p][i].decision !== 'abstain'));
  const keep = new Set(kept), dropped = cases.filter((c) => !keep.has(c.case_id));
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const dKept = mean(cases.filter((c) => keep.has(c.case_id)).map((c) => c.difficulty)), dDropped = mean(dropped.map((c) => c.difficulty));
  const base = {
    version: ALERT_BIAS_VERSION, threshold: opts.threshold, budget: opts.budget, cost_per_observation: opts.cost_per_observation,
    cases: cases.length, matched_cases: kept.length, matched_coverage: cases.length ? kept.length / cases.length : null,
    coverage_before_matching: Object.fromEntries(policies.map((p) => [p, summarise(all[p]).coverage])),
    selection_into_easier_cases: dKept != null && dDropped != null && dKept < dDropped, difficulty: { kept: dKept, dropped: dDropped },
    uncertainty: { method: 'percentile interval, cases resampled with replacement', resamples, seed, level },
  };
  if (!kept.length) return { ...base, comparable: false, reason: 'no_case_decided_by_every_policy', policies: null };
  const out = {};
  for (const p of policies) {
    const ds = review(all[p].filter((d) => keep.has(d.case_id)), opts.budget);
    const known = ds.filter((d) => d.truth !== 'unknown');
    const rates = (xs) => {
      const ev = xs.filter((d) => d.truth === 'event'), no = xs.filter((d) => d.truth === 'none');
      return { false_reassurance_rate: ev.length ? ev.filter((d) => d.decision === 'clear').length / ev.length : null,
        unnecessary_warning_rate: no.length ? no.filter((d) => d.decision === 'warn').length / no.length : null };
    };
    const R = seededRandom(seed), draws = [];
    for (let i = 0; i < resamples; i++) draws.push(rates(known.map(() => known[Math.floor(R() * known.length)])));
    const interval = (k) => {
      const v = draws.map((d) => d[k]).filter((x) => x != null).sort((a, b) => a - b);
      return v.length ? [v[Math.floor(((1 - level) / 2) * v.length)], v[Math.ceil((1 - (1 - level) / 2) * v.length) - 1]] : null;
    };
    const point = rates(known);
    out[p] = { ...summarise(ds), rates: Object.fromEntries(Object.entries(point).map(([k, v]) => [k, { value: v, interval: v == null ? null : interval(k) }])),
      denominators: { events: known.filter((d) => d.truth === 'event').length, non_events: known.filter((d) => d.truth === 'none').length } };
  }
  return { ...base, comparable: true, policies: out };
}

/** Whether whole-cohort summaries already have equal coverage. It trims nothing: see compareAtMatchedCoverage. */
export function matchedCoverage(summaries) {
  const c = Math.min(...Object.values(summaries).map((s) => s.coverage));
  return { matched_coverage: c, comparable: Object.values(summaries).every((s) => Math.abs(s.coverage - c) < 1e-9) };
}

/**
 * Net-value conclusion: benefit − cost at a reproducible threshold. It always
 * lists the unresolved counterfactuals (prevented or unobserved outcomes).
 */
export function netValue({ summary_a, summary_b, cost_miss, cost_false_alarm, unresolved_counterfactuals, threshold }) {
  const loss = (s) => s.false_reassurance * cost_miss + s.unnecessary_warnings * cost_false_alarm + s.evidence_cost;
  const body = { threshold, cost_miss, cost_false_alarm, loss_a: loss(summary_a), loss_b: loss(summary_b), unresolved_counterfactuals };
  return { ...body, preferred: body.loss_b < body.loss_a ? 'b' : body.loss_b > body.loss_a ? 'a' : 'tie', conclusion_hash: sha256(body),
    caveat: unresolved_counterfactuals.length ? 'Conclusion depends on unresolved counterfactuals listed.' : null };
}
