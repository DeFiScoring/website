/* Buyer willingness-to-pay discovery protocol and gate (Validation S1, #801).
 * Pure functions over synthetic interview records. Nothing here contacts
 * anyone, spends money or changes live pricing.
 *
 * - The protocol (target, questions, exclusions) is frozen and hashed before
 *   recruitment. Contact and spending each need a separate, dated owner
 *   authorization. Without one the study is `deferred` and evidence stays
 *   uncollected.
 * - Individuals and independent organizations are tracked separately.
 *   Declined, incomplete and negative interviews are kept.
 * - The gate counts the first six eligible organizations in recruitment
 *   order. At least four must meet all four criteria. `unknown` never meets a
 *   criterion. Fewer than six eligible organizations is `inconclusive`.
 * - Stated willingness, accepted scope, payment and renewal are four
 *   separate stages and are never merged.
 */
import { sha256, lintReportText } from './walk-forward.mjs';

export const WTP_VERSION = '0.2.0';
export const CRITERIA = Object.freeze(['recent_artifact', 'recurring_pain', 'accountable_decision_maker', 'budget_route']);
export const CAPABILITIES = Object.freeze(['pro_report', 'team_workflow', 'machine_feed']);
export const STAGES = Object.freeze(['stated_willingness', 'accepted_scope', 'payment', 'renewal']);
/** Stages that are completed behaviour, not intent: each needs a dated record (#801 residual). */
export const BEHAVIOUR_STAGES = Object.freeze(['payment', 'renewal']);

/** The highest stage a response supports: a behaviour stage counts only with its dated evidence. */
export function evidencedStage(x) {
  if (!x.stage_reached || !STAGES.includes(x.stage_reached)) return null;
  let i = STAGES.indexOf(x.stage_reached);
  while (i >= 0 && BEHAVIOUR_STAGES.includes(STAGES[i]) && !(x.behaviour_evidence?.[STAGES[i]]?.ref && x.behaviour_evidence[STAGES[i]].at)) i--;
  return i >= 0 ? STAGES[i] : null;
}
export const OUTCOMES = Object.freeze(['completed', 'declined', 'incomplete', 'negative']);
export const TARGET = Object.freeze({ participants: 12, organizations: 6, gate_sample: 6, gate_pass: 4 });

export function freezeProtocol({ target = TARGET, questions, exclusions, frozen_at }) {
  if (!questions?.length) throw new Error('questions are required before recruitment');
  if (!Array.isArray(exclusions)) throw new Error('exclusions must be declared (may be empty)');
  if (!frozen_at) throw new Error('frozen_at is required');
  const body = { target: Object.freeze({ ...target }), questions: Object.freeze([...questions]), exclusions: Object.freeze([...exclusions]), frozen_at };
  return Object.freeze({ ...body, hash: sha256(body) });
}

/** Contact and spending are separate owner authorizations. */
export function studyStatus(protocol, authorizations = []) {
  const valid = (kind) => authorizations.find((a) => a.kind === kind && a.by === 'owner' && a.date && a.protocol_hash === protocol.hash);
  const contact = valid('contact'), spending = valid('spending');
  if (!contact) return { status: 'deferred', contact: false, spending: !!spending, reason: 'no owner authorization for contact; evidence left uncollected' };
  return { status: 'authorized', contact: true, spending: !!spending, incentives_allowed: !!spending };
}

/** Interviews are rejected if the protocol changed after freezing or if the study is not authorized. */
export function recordInterview(protocol, status, iv) {
  if (status.status !== 'authorized') return { accepted: false, reason: 'study_not_authorized' };
  if (iv.protocol_hash !== protocol.hash) return { accepted: false, reason: 'protocol_changed_after_freeze' };
  if (!OUTCOMES.includes(iv.outcome)) return { accepted: false, reason: 'unknown_outcome' };
  if (iv.incentive && !status.incentives_allowed) return { accepted: false, reason: 'spending_not_authorized' };
  if (/@|\bname\b/i.test(JSON.stringify(iv.notes ?? ''))) return { accepted: false, reason: 'identifying_text' };
  return { accepted: true };
}

export function tally(interviews) {
  const people = new Set(interviews.map((i) => i.participant));
  const orgs = new Set(interviews.map((i) => i.org));
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, interviews.filter((i) => i.outcome === o).length]));
  const roles = new Set(interviews.filter((i) => i.outcome === 'completed').map((i) => i.role));
  return {
    individuals: people.size,
    organizations: orgs.size,
    by_outcome: byOutcome,
    target_met: people.size >= TARGET.participants && orgs.size >= TARGET.organizations && roles.has('advisor') && roles.has('risk_decision_maker'),
    roles: [...roles].sort(),
  };
}

/** Organization-level evidence per criterion: 'yes' | 'no' | 'unknown'. */
export function gate(orgs) {
  const candidates = orgs.filter((o) => o.eligible === true);
  // One row per organization, with a unique preregistered recruitment order.
  // Do not select a favorable duplicate or silently substitute a later buyer.
  const ids = new Set(candidates.map((o) => o.org));
  const order = new Set(candidates.map((o) => o.recruited_seq));
  if (ids.size !== candidates.length || order.size !== candidates.length ||
      candidates.some((o) => typeof o.org !== 'string' || !o.org.trim() || !Number.isSafeInteger(o.recruited_seq) || o.recruited_seq < 0)) {
    return { counted: 0, passing: 0, required: TARGET.gate_pass, result: 'inconclusive', rows: [], reason: 'invalid_organization_or_recruitment_order', later_orgs_ignored: 0 };
  }
  const eligible = candidates.sort((a, b) => a.recruited_seq - b.recruited_seq).slice(0, TARGET.gate_sample);
  const rows = eligible.map((o) => {
    const per = Object.fromEntries(CRITERIA.map((c) => [c, o.evidence?.[c] ?? 'unknown']));
    return { org: o.org, per_criterion: per, meets_all: CRITERIA.every((c) => per[c] === 'yes'), unknowns: CRITERIA.filter((c) => per[c] === 'unknown') };
  });
  const passing = rows.filter((r) => r.meets_all).length;
  let result;
  if (rows.length < TARGET.gate_sample) result = 'inconclusive';
  else result = passing >= TARGET.gate_pass ? 'pass' : 'fail';
  return { counted: rows.length, passing, required: TARGET.gate_pass, result, rows, later_orgs_ignored: orgs.filter((o) => o.eligible).length - rows.length };
}

/** Same decision, three capabilities; stages stay distinct. */
export function capabilityComparison(responses) {
  return CAPABILITIES.map((cap) => {
    const r = responses.filter((x) => x.capability === cap);
    const reached = r.map(evidencedStage);
    const stage = Object.fromEntries(STAGES.map((s) => [s, reached.filter((x) => x && STAGES.indexOf(x) >= STAGES.indexOf(s)).length]));
    return {
      capability: cap,
      needed_by: r.filter((x) => x.needed).length,
      share_with: [...new Set(r.flatMap((x) => x.share_with ?? []))].sort(),
      blockers: [...new Set(r.flatMap((x) => x.blockers ?? []))].sort(),
      stages: stage,
      intent: { stated_willingness: stage.stated_willingness, accepted_scope: stage.accepted_scope },
      completed_behaviour: { payment: stage.payment, renewal: stage.renewal },
      unevidenced_claims: r.filter((x, i) => x.stage_reached && x.stage_reached !== reached[i]).length,
    };
  });
}

export function decide({ status, gateResult, comparison }) {
  if (status.status !== 'authorized') return { decision: 'deferred', note: 'owner decision recorded; no evidence collected' };
  if (gateResult.result === 'inconclusive') return { decision: 'narrow', note: 'incomplete sample remains inconclusive; no proceed claim' };
  if (gateResult.result === 'fail') return { decision: 'stop', note: 'gate failed' };
  const strongest = [...comparison].sort((a, b) => b.stages.accepted_scope - a.stages.accepted_scope || b.needed_by - a.needed_by)[0];
  const paid = comparison.reduce((a, c) => a + (c.completed_behaviour?.payment ?? 0), 0);
  return {
    decision: 'proceed', capability: strongest.capability,
    basis: paid ? 'completed_payment' : 'stated_intent_only',
    completed_behaviour: { payment: paid, renewal: comparison.reduce((a, c) => a + (c.completed_behaviour?.renewal ?? 0), 0) },
    note: (paid ? '' : 'stated intent only; no completed payment observed. ') + 'live pricing and the approved product ladder are unchanged',
  };
}

/** Anonymized research summary: organizations become O1…, participants are counted, never named. */
export function researchSummary({ protocol, status, interviews, gateResult, comparison, decision }) {
  const alias = new Map();
  for (const r of gateResult.rows) alias.set(r.org, 'O' + (alias.size + 1));
  const s = {
    version: WTP_VERSION,
    protocol_hash: protocol.hash,
    status: status.status,
    tally: tally(interviews),
    gate: { ...gateResult, rows: gateResult.rows.map((r) => ({ ...r, org: alias.get(r.org) })) },
    comparison,
    decision,
    pricing_changed: false,
  };
  const lint = lintReportText([decision.note]);
  return { summary: s, lint };
}
