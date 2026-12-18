/* Alert follow-up bias and the decision value of more evidence (Risk R14, #773).
 * Offline research harness using synthetic cases only. A real study needs
 * separate approval.
 *
 * Research records are privacy-minimised. A field outside the allow-list, an
 * address-shaped value or raw text is refused. A missing, unobserved or
 * prevented outcome is never a true negative.
 */
import { sha256 } from './walk-forward.mjs';

export const ALERT_BIAS_VERSION = '0.1.0';
export const RECORD_FIELDS = Object.freeze(['case_id', 'arm', 'frozen_at', 'decision', 'acted_at', 'action', 'evidence', 'reviewer_minutes',
  'horizon_days', 'outcome', 'outcome_observed_at', 'label_revised_at', 'difficulty']);
const ADDRESS = /0x[0-9a-fA-F]{40}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[0-9a-z]{20,}/;

/** Validate a privacy-minimised research record. */
export function researchRecord(r) {
  const extra = Object.keys(r).filter((k) => !RECORD_FIELDS.includes(k));
  if (extra.length) return { ok: false, error: 'field_not_allowed', fields: extra };
  const text = JSON.stringify(r);
  if (ADDRESS.test(text)) return { ok: false, error: 'address_like_value' };
  if (/"(note|message|content|report_body)"/.test(text)) return { ok: false, error: 'raw_content' };
  return { ok: true, record: Object.freeze({ ...r }) };
}

/**
 * Outcome class at the horizon. A reviewed intervention whose event was
 * prevented is `prevented_unobservable`. An outcome that was never observed
 * is `unobserved`. A revision after the cutoff uses the label as it stood at
 * the cutoff and is flagged.
 */
export function outcomeClass(r, { cutoff }) {
  if (r.label_revised_at && Date.parse(r.label_revised_at) > Date.parse(cutoff)) return { label: r.outcome_at_cutoff ?? 'unobserved', late_revision: true, true_negative: false };
  if (r.action === 'intervened' && r.outcome === 'none') return { label: 'prevented_unobservable', true_negative: false };
  if (r.outcome == null || !r.outcome_observed_at) return { label: 'unobserved', true_negative: false };
  return { label: r.outcome, true_negative: r.outcome === 'none' && r.decision === 'clear' };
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
export function runPolicy(cases, policy, { threshold, budget, cost_per_observation }) {
  const decisions = [];
  for (const c of cases) {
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
  // Fixed review budget: at most `budget` warnings are reviewed; the rest are not followed up.
  let reviewed = 0;
  for (const d of decisions) { d.followed_up = d.decision === 'warn' && reviewed < budget; if (d.followed_up) reviewed++; }
  return summarise(decisions);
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

/** Compare policies at matched coverage: trim to the lowest common coverage before comparing. */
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
