/* Bounded Pro pilot (Validation S6, #830) and renewal economics (S7, #831).
 * Pure gate calculations over synthetic records. Onboarding, offers,
 * procurement and pricing are owner-only; nothing here contacts anyone or
 * changes the asset cohort or pricing.
 */
import { lintReportText } from './walk-forward.mjs';

export const PILOT_VERSION = '0.2.0';
const present = (v) => typeof v === 'string' && v.trim().length > 0;
const date = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const priced = (v) => typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v) && /[1-9]/.test(v);
const unique = (rows, key) => rows.every((r) => present(r[key])) && new Set(rows.map((r) => r[key])).size === rows.length;
const finiteNonnegative = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/* ---------------------------- #830 pilot ---------------------------- */

/** Every promised input/output must be in the rights matrix and the reviewed service boundary. */
export function preOnboarding({ promises, rights, boundary, reporting_gate, privacy_gate, live_authorization }) {
  const unverified = promises.filter((p) => rights[p] !== 'permitted' || !boundary.reviewed_by || !boundary.items.includes(p));
  const independent = boundary.reviewed_by && boundary.reviewed_by !== boundary.author;
  let mode = 'live';
  const reasons = [];
  if (!promises.length || !unique(promises.map((promise) => ({ promise })), 'promise')) { mode = 'synthetic_only'; reasons.push('scope_not_defined'); }
  if (unverified.length) { mode = 'synthetic_only'; reasons.push('unverified_promises'); }
  if (!independent) { mode = 'synthetic_only'; reasons.push('boundary_not_independently_reviewed'); }
  if (reporting_gate !== 'passed' || privacy_gate !== 'passed') { mode = 'synthetic_only'; reasons.push('reporting_or_privacy_gate_failed'); }
  if (live_authorization !== true) { mode = mode === 'live' ? 'deferred' : mode; reasons.push('no_live_study_authorization'); }
  return { mode, reasons, unverified };
}

const OFFER_FIELDS = ['unit', 'currency', 'duration', 'permitted_use', 'support', 'price', 'dated'];
/** Start gate: >= 2 independent buyers accepting dated, priced scopes. */
export function startGate(offers) {
  const malformed = offers.filter((o) => OFFER_FIELDS.some((f) => !present(o[f])) || !present(o.org) || !present(o.id) || !date(o.dated) || !priced(o.price) || !/^[A-Z]{3}$/.test(o.currency) ||
    (o.response === 'accepted' && (!date(o.accepted_at) || o.accepted_at < o.dated || !present(o.acceptance_ref))));
  const qualified = new Set(offers.filter((o) => o.qualified === true && present(o.org)).map((o) => o.org));
  const accepted = offers.filter((o) => o.response === 'accepted' && !malformed.includes(o) && o.qualified === true);
  // At most one acceptance per organization; inconsistent group attribution is inconclusive.
  const groups = new Map();
  for (const o of accepted) {
    const group = o.independence_group ?? o.org;
    if (!groups.has(o.org)) groups.set(o.org, new Set());
    groups.get(o.org).add(group);
  }
  const invalid = !unique(offers, 'id') || [...groups.values()].some((g) => g.size !== 1 || [...g].some((id) => !present(id)));
  const buyers = new Set([...groups.values()].flatMap((g) => [...g]));
  return {
    offers: offers.length, malformed: malformed.map((o) => o.id),
    acceptance_rate: qualified.size ? new Set(accepted.map((o) => o.org)).size / qualified.size : null,
    not_counted: offers.filter((o) => ['trial', 'positive_reaction'].includes(o.response)).length,
    independent_buyers: invalid ? null : buyers.size, result: invalid ? 'incomplete' : buyers.size >= 2 ? 'pass' : 'not_met',
  };
}

/** Repeat-use gate: >= 2 teams with qualified reviews in >= 3 of 4 eligible weeks, incl. one self-initiated review. */
export function repeatUseGate(teams, { required_weeks = 4, pass_weeks = 3, pass_teams = 2 } = {}) {
  const rows = teams.map((t) => {
    const wellFormedWeeks = unique(t.weeks, 'week') && t.weeks.every((w) => /^\d{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])$/.test(w.week));
    const eligible = t.weeks.filter((w) => w.eligible === true && w.eligibility_defined_before === true && ['material_event', 'scheduled_review'].includes(w.eligibility_basis))
      .sort((a, b) => a.week.localeCompare(b.week));
    // Freeze the first four eligible weeks. Later opportunities cannot rescue a failure.
    const window = eligible.slice(0, required_weeks);
    const decisions = new Set();
    const qualified = window.filter((w) => {
      const r = w.review;
      if (!r || !present(r.decision) || !present(r.evidence) || r.manifest_permitted !== true || r.retrieval_verified !== true ||
          !['no_change', 'action_taken', 'escalated', 'deferred'].includes(r.disposition) || (r.disposition === 'no_change' ? !present(r.reason) : !r.change && !present(r.reason)) ||
          decisions.has(r.decision)) return false;
      decisions.add(r.decision);
      return true;
    });
    const self = qualified.some((w) => w.review.self_initiated === true);
    const status = !wellFormedWeeks || window.length < required_weeks ? 'incomplete' : qualified.length >= pass_weeks && self ? 'pass' : 'fail';
    return {
      team: t.team, total_weeks: t.weeks.length, eligible_weeks: eligible.length, window_weeks: window.map((w) => w.week), qualified_weeks: qualified.length, self_initiated: self,
      reminders: t.weeks.reduce((s, w) => s + (w.reminders ?? 0), 0), retrievals: t.weeks.reduce((s, w) => s + (w.retrievals ?? 0), 0),
      unsuccessful: t.weeks.reduce((s, w) => s + (w.unsuccessful ?? 0), 0), status,
    };
  });
  const passing = rows.filter((r) => r.status === 'pass').length;
  const groups = teams.map((t) => ({ group: t.independence_group ?? t.team }));
  const completeCohort = teams.length === 3 && unique(teams, 'team') && unique(groups, 'group') && rows.every((r) => r.status !== 'incomplete');
  const result = !completeCohort ? 'incomplete' : passing >= pass_teams ? 'pass' : 'fail';
  return { rows, passing, result };
}

/** Reconcile quality issues before adoption is interpreted. */
export function pilotOutcome({ start, repeat, issues }) {
  const open = issues.filter((i) => !i.reconciled);
  if (open.length) return { outcome: 'pending_reconciliation', open: open.map((i) => i.id) };
  const text = ['Pilot outcome based on observed reviews only.'];
  if (start.result === 'incomplete') return { outcome: 'incomplete', reason: 'offer_records_incomplete' };
  if (start.result !== 'pass') return { outcome: 'stop', reason: 'start_gate_not_met', lint: lintReportText(text) };
  if (repeat.result === 'pass') return { outcome: 'continue', lint: lintReportText(text), claims_excluded: ['avoided_losses', 'market_leadership'] };
  if (repeat.result === 'incomplete') return { outcome: 'incomplete', reason: 'fewer_than_four_eligible_weeks' };
  return { outcome: 'narrow', reason: 'repeat_use_gate_failed' };
}

/* ------------------------- #831 renewal economics ------------------------- */

export const RECURRING = Object.freeze(['source', 'compute', 'storage', 'delivery', 'render', 'support', 'analyst']);
export const ONE_OFF = Object.freeze(['setup', 'r_and_d']);

/**
 * Allocate recurring costs to workspaces. Rules: 'usage' (by completed
 * reviews), 'equal' (per workspace) or 'direct' (already tagged).
 */
export function allocate(costs, workspaces, rules) {
  const totalReviews = workspaces.reduce((s, w) => s + w.completed_reviews, 0);
  const out = Object.fromEntries(workspaces.map((w) => [w.id, 0]));
  for (const c of RECURRING) {
    const amt = costs[c];
    if (amt === null || amt === undefined) continue;
    const rule = rules[c];
    if (rule === 'equal') for (const w of workspaces) out[w.id] += amt / workspaces.length;
    else if (rule === 'usage') for (const w of workspaces) out[w.id] += totalReviews ? amt * w.completed_reviews / totalReviews : amt / workspaces.length;
    else if (rule === 'direct') for (const w of workspaces) out[w.id] += costs.direct?.[c]?.[w.id] ?? 0;
    else throw new Error(`no allocation rule for ${c}`);
  }
  return out;
}

export function economics({ scenarios, workspaces, rules, revenue }) {
  const out = {};
  for (const [name, costs] of Object.entries(scenarios)) {
    const missing = RECURRING.filter((c) => !finiteNonnegative(costs[c]));
    const recurring = missing.length ? null : RECURRING.reduce((s, c) => s + costs[c], 0);
    const validWorkspaces = unique(workspaces, 'id') && workspaces.length > 0 && workspaces.every((w) => Number.isSafeInteger(w.completed_reviews) && w.completed_reviews >= 0);
    const missingRevenue = workspaces.filter((w) => !finiteNonnegative(revenue[w.id])).map((w) => w.id);
    const completed = workspaces.reduce((s, w) => s + w.completed_reviews, 0);
    const alloc = recurring !== null && validWorkspaces ? allocate(costs, workspaces, rules) : null;
    const allocationReconciled = alloc !== null && Object.values(alloc).every(finiteNonnegative) && Math.abs(Object.values(alloc).reduce((a, b) => a + b, 0) - recurring) <= Math.max(1e-9, recurring * 1e-12);
    const complete = allocationReconciled && missingRevenue.length === 0;
    out[name] = {
      one_off: ONE_OFF.reduce((s, c) => s + (costs[c] ?? 0), 0),
      recurring, missing_costs: missing, missing_revenue: missingRevenue, allocation_reconciled: allocationReconciled,
      cost_per_completed_review: recurring !== null && validWorkspaces && completed > 0 ? recurring / completed : null,
      contribution: complete ? Object.fromEntries(workspaces.map((w) => [w.id, revenue[w.id] - alloc[w.id]])) : null,
      margin_claim_allowed: complete && completed > 0,
    };
  }
  return out;
}

export const CONTINUATION = Object.freeze(['paid_continuation', 'pending_procurement', 'refusal', 'unknown']);
export function continuationGate(pilots) {
  const eligible = pilots.filter((p) => p.eligible && p.completed);
  const counts = Object.fromEntries(CONTINUATION.map((c) => [c, eligible.filter((p) => p.status === c).length]));
  const evidenced = eligible.filter((p) => p.status === 'paid_continuation' && date(p.paid_at) && present(p.payment_ref));
  counts.paid_continuation = evidenced.length;
  counts.unknown += eligible.filter((p) => p.status === 'paid_continuation').length - evidenced.length;
  const sustainable = evidenced.filter((p) => p.scope?.defined === true && p.scope?.sustainable === true);
  const groups = new Set(sustainable.map((p) => p.independence_group ?? p.org));
  const result = unique(eligible, 'org') && unique(evidenced, 'payment_ref') && [...groups].every(present) && groups.size >= 2 ? 'pass' : 'not_met';
  return { eligible: eligible.length, counts, result, next: result === 'pass' ? 'continue' : counts.paid_continuation + counts.pending_procurement > 0 ? 'narrower_offer' : 'stop' };
}

export function apiGate(interviews) {
  const qualified = interviews.filter((i) => i.qualified);
  const jobs = {};
  for (const i of qualified.filter((x) => x.agrees_to_test)) (jobs[i.recurring_job] ??= new Set()).add(i.independence_group ?? i.team);
  const shared = Object.entries(jobs).find(([, s]) => s.size >= 2);
  const captured = unique(qualified, 'interview') && qualified.every((i) => present(i.team) && present(i.recurring_job) && Array.isArray(i.required_fields) && i.required_fields.length > 0 && i.required_fields.every(present) && present(i.cadence) && present(i.permitted_distribution) && present(i.support_burden));
  return { qualified: qualified.length, job: shared?.[0] ?? null, result: qualified.length >= 4 && shared && captured ? 'pass' : 'not_met', captured };
}

export const EXPANSION_READINESS = Object.freeze(['bounded_supported_source', 'conformance', 'comprehension', 'rights', 'reliability', 'method']);
export function expansionGate({ teams_with_repeated_need, readiness, chain_supported }) {
  const missing = EXPANSION_READINESS.filter((r) => readiness[r] !== 'passed');
  if (!chain_supported) return { result: 'excluded', reason: 'unsupported_chain' };
  return { result: teams_with_repeated_need >= 2 && missing.length === 0 ? 'eligible_for_owner_decision' : 'not_met', missing, cohort_changed: false, pricing_changed: false };
}

/** Comparative claims: four frozen questions across this product and two permitted alternatives. */
export function comparisonGate({ questions, products }) {
  if (questions.length !== 4 || !unique(questions, 'id') || !questions.every((q) => q.frozen)) return { result: 'invalid_protocol' };
  if (products.length !== 3 || !unique(products, 'id') || products.some((p) => !p.permitted)) return { result: 'invalid_protocol' };
  const grid = products.map((p) => ({ product: p.id, answers: questions.map((q) => p.answers?.[q.id] ?? 'unknown') }));
  return { result: 'recorded', grid, publishable_claims: [], note: 'No superiority or market-share claim from pilot results alone.' };
}
