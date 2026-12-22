// Validation S6/S7 (#830, #831): pilot gates and renewal economics over synthetic records.
import * as P from '../scripts/validation/pilot-economics.mjs';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
// --- #830 pre-onboarding
const promises = ['exposure_report', 'alert_feed'];
const okBoundary = { author: 'A', reviewed_by: 'B', items: promises };
const ready = { promises, rights: { exposure_report: 'permitted', alert_feed: 'permitted' }, boundary: okBoundary, reporting_gate: 'passed', privacy_gate: 'passed' };
check('without live authorization the decision is documented as deferred', P.preOnboarding({ ...ready, live_authorization: false }).mode === 'deferred');
check('all gates and authorization → live', P.preOnboarding({ ...ready, live_authorization: true }).mode === 'live');
check('a promise outside the rights matrix limits the study to synthetic data', P.preOnboarding({ ...ready, rights: { exposure_report: 'permitted' }, live_authorization: true }).mode === 'synthetic_only');
check('a self-reviewed service boundary is not independent', P.preOnboarding({ ...ready, boundary: { ...okBoundary, reviewed_by: 'A' }, live_authorization: true }).reasons.includes('boundary_not_independently_reviewed'));
check('a failed privacy gate limits to synthetic data', P.preOnboarding({ ...ready, privacy_gate: 'failed', live_authorization: true }).mode === 'synthetic_only');
// --- start gate
const offer = (id, org, response, extra = {}) => ({ id, org, response, qualified: true, unit: 'workspace', currency: 'USD', duration: 'P3M', permitted_use: 'internal review', support: 'email', price: '1500', dated: '2026-12-10', accepted_at: '2026-12-11', acceptance_ref: 'test-acceptance-' + id, ...extra });
check('two independent buyers accepting dated priced scopes pass', P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'accepted'), offer('o3', 'Z', 'declined')]).result === 'pass');
const sg = P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'trial'), offer('o3', 'Z', 'positive_reaction')]);
check('a trial or positive reaction cannot pass', sg.result === 'not_met' && sg.not_counted === 2);
check('acceptance is counted per qualified organization receiving an offer', sg.acceptance_rate === 1 / 3);
check('an undated or unpriced offer is not counted', P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'accepted', { price: null })]).result === 'not_met');
check('two orgs in one group are one buyer', P.startGate([offer('o1', 'X', 'accepted', { independence_group: 'G' }), offer('o2', 'Y', 'accepted', { independence_group: 'G' })]).independent_buyers === 1);
// --- repeat use
let iWeek = 0, iReview = 0;
const wk = (review, extra = {}) => ({ week: '2026-W' + String(++iWeek).padStart(2, '0'), eligible: true, eligibility_defined_before: true, eligibility_basis: 'scheduled_review', review, reminders: 1, retrievals: 2, ...extra });
const rv = (self = false) => ({ decision: 'test-decision-' + (++iReview), disposition: 'no_change', evidence: 'manifest:m1', manifest_permitted: true, retrieval_verified: true, reason: 'within mandate', self_initiated: self });
const teams = [
  { team: 'T1', weeks: [wk(rv(true)), wk(rv()), wk(rv()), wk(null, { unsuccessful: 1 })] },
  { team: 'T2', weeks: [wk(rv()), wk(rv(true)), wk(null), wk(rv())] },
  { team: 'T3', weeks: [wk(rv()), wk(null), wk(null), wk(null)] },
];
const rg = P.repeatUseGate(teams);
check('two teams in 3 of 4 eligible weeks with a self-initiated review pass', rg.result === 'pass' && rg.passing === 2);
check('totals, eligible weeks, reminders, retrievals and unsuccessful attempts are preserved', rg.rows[0].total_weeks === 4 && rg.rows[0].reminders === 4 && rg.rows[0].retrievals === 8 && rg.rows[0].unsuccessful === 1);
check('no self-initiated review fails the team', P.repeatUseGate([{ team: 'T', weeks: [wk(rv()), wk(rv()), wk(rv()), wk(rv())] }]).rows[0].status === 'fail');
check('a no-change review without evidence does not qualify', P.repeatUseGate([{ team: 'T', weeks: [wk({ ...rv(true), evidence: null }), wk(rv()), wk(rv()), wk(null)] }]).rows[0].qualified_weeks === 2);
check('fewer than four eligible weeks stays incomplete', P.repeatUseGate([{ team: 'T1', weeks: teams[0].weeks.slice(0, 3) }, { team: 'T2', weeks: teams[1].weeks.slice(0, 3) }]).result === 'incomplete');
check('eligibility defined after observation does not count', P.repeatUseGate([{ team: 'T', weeks: teams[0].weeks.map((w) => ({ ...w, eligibility_defined_before: false })) }]).rows[0].eligible_weeks === 0);
const start = P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'accepted')]);
check('quality issues must be reconciled before adoption is interpreted', P.pilotOutcome({ start, repeat: rg, issues: [{ id: 'misleading_recovery_alert', reconciled: false }] }).outcome === 'pending_reconciliation');
const out = P.pilotOutcome({ start, repeat: rg, issues: [{ id: 'missed_event', reconciled: true }] });
check('continue outcome excludes avoided-loss and leadership claims', out.outcome === 'continue' && out.claims_excluded.includes('avoided_losses') && out.lint.length === 0);
check('a failed repeat gate narrows', P.pilotOutcome({ start, repeat: { result: 'fail' }, issues: [] }).outcome === 'narrow');
// --- #831 economics
const ws = [{ id: 'W1', completed_reviews: 30 }, { id: 'W2', completed_reviews: 10 }];
const rules = { source: 'usage', compute: 'usage', storage: 'equal', delivery: 'usage', render: 'usage', support: 'equal', analyst: 'usage' };
const central = { setup: 5000, r_and_d: 20000, source: 400, compute: 100, storage: 20, delivery: 30, render: 50, support: 200, analyst: 1200 };
const e = P.economics({ scenarios: { low: { ...central, analyst: 800 }, central, high: { ...central, analyst: 2000, support: 400 } }, workspaces: ws, rules, revenue: { W1: 2400, W2: 1200 } });
check('setup and R&D are separated from recurring cost', e.central.one_off === 25000 && e.central.recurring === 2000);
check('low, central and high servicing scenarios are reported', e.low.recurring === 1600 && e.high.recurring === 3000);
check('cost per completed review (2000/40 = 50)', e.central.cost_per_completed_review === 50);
check('workspace contribution follows the allocation rules', e.central.contribution.W1 === 2400 - (1780 * 0.75 + 110) && Math.abs(e.central.contribution.W2 - (1200 - (1780 * 0.25 + 110))) < 1e-9);
const miss = P.economics({ scenarios: { central: { ...central, analyst: null } }, workspaces: ws, rules, revenue: {} });
check('a missing material cost blocks margin claims', miss.central.margin_claim_allowed === false && miss.central.contribution === null && miss.central.missing_costs[0] === 'analyst');
check('zero completions give an undefined unit cost', P.economics({ scenarios: { c: central }, workspaces: [{ id: 'W', completed_reviews: 0 }], rules, revenue: {} }).c.cost_per_completed_review === null);
let thr = false; try { P.allocate(central, ws, { ...rules, render: undefined }); } catch { thr = true; }
check('every recurring cost needs an allocation rule', thr);
let iPilot = 0;
const pil = (s, scope = { defined: true, sustainable: true }) => ({ org: 'test-org-' + (++iPilot), eligible: true, completed: true, status: s, scope, paid_at: '2026-12-20', payment_ref: 'test-payment-' + iPilot });
check('two paid continuations with a sustainable scope pass', P.continuationGate([pil('paid_continuation'), pil('paid_continuation'), pil('refusal')]).result === 'pass');
const cg = P.continuationGate([pil('paid_continuation'), pil('pending_procurement'), pil('unknown'), pil('refusal')]);
check('paid, pending, refusal and unknown are distinguished; failure records a narrower offer', cg.counts.pending_procurement === 1 && cg.counts.unknown === 1 && cg.next === 'narrower_offer');
check('all refusals → stop', P.continuationGate([pil('refusal'), pil('refusal')]).next === 'stop');
const iv = (team, job, extra = {}) => ({ interview: 'test-interview-' + team, team, qualified: true, recurring_job: job, agrees_to_test: true, required_fields: ['health'], cadence: 'daily', permitted_distribution: 'internal', support_burden: 'low', ...extra });
check('API gate: four qualified interviews, two independent teams on the same job', P.apiGate([iv('A', 'collateral_check'), iv('B', 'collateral_check'), iv('C', 'reporting'), iv('D', 'other')]).result === 'pass');
check('API gate fails with three interviews', P.apiGate([iv('A', 'j'), iv('B', 'j'), iv('C', 'j')]).result === 'not_met');
const rd = Object.fromEntries(P.EXPANSION_READINESS.map((r) => [r, 'passed']));
check('expansion needs two teams and every readiness gate, and never changes cohort or pricing', P.expansionGate({ teams_with_repeated_need: 2, readiness: rd, chain_supported: true }).result === 'eligible_for_owner_decision' && P.expansionGate({ teams_with_repeated_need: 2, readiness: { ...rd, rights: 'pending' }, chain_supported: true }).result === 'not_met');
check('unsupported chains remain excluded', P.expansionGate({ teams_with_repeated_need: 3, readiness: rd, chain_supported: false }).result === 'excluded');
const qs = [1, 2, 3, 4].map((i) => ({ id: 'Q' + i, frozen: true }));
const cmp = P.comparisonGate({ questions: qs, products: [{ id: 'self', permitted: true, answers: { Q1: 'yes' } }, { id: 'alt1', permitted: true }, { id: 'alt2', permitted: true }] });
check('comparison marks inaccessible evidence unknown and publishes no claim', cmp.grid[1].answers.every((a) => a === 'unknown') && cmp.publishable_claims.length === 0);

check('a blank or zero-priced acceptance cannot pass', P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'accepted', { price: '0.00' })]).result === 'not_met');
check('dated acceptance evidence is required', P.startGate([offer('o1', 'X', 'accepted'), offer('o2', 'Y', 'accepted', { acceptance_ref: null })]).result === 'not_met');
check('inconsistent group attribution is incomplete', P.startGate([offer('o1', 'X', 'accepted', { independence_group: 'G1' }), offer('o2', 'X', 'accepted', { independence_group: 'G2' })]).result === 'incomplete');
check('duplicate team cannot pass the cohort', P.repeatUseGate([teams[0], teams[0], teams[2]]).result === 'incomplete');
check('duplicate calendar week cannot pass', P.repeatUseGate([{ ...teams[0], weeks: [teams[0].weeks[0], ...teams[0].weeks.slice(0, 3)] }, teams[1], teams[2]]).result === 'incomplete');
check('missing fourth eligible week for any team leaves cohort incomplete', P.repeatUseGate([teams[0], teams[1], { ...teams[2], weeks: teams[2].weeks.slice(0, 3) }]).result === 'incomplete');
check('reusing one decision does not count across weeks', P.repeatUseGate([{ ...teams[0], weeks: teams[0].weeks.map((w) => ({ ...w, review: teams[0].weeks[0].review })) }, teams[1], teams[2]]).result === 'fail');
check('no verified retrieval means no qualified review', P.repeatUseGate([{ ...teams[0], weeks: teams[0].weeks.map((w) => ({ ...w, review: w.review && { ...w.review, retrieval_verified: false } })) }, teams[1], teams[2]]).rows[0].qualified_weeks === 0);
check('later eligible weeks cannot rescue a failed first-four window', P.repeatUseGate([teams[0], teams[1], { ...teams[2], weeks: [...teams[2].weeks, ...[1,2,3].map((n) => wk(rv(true)))] }]).rows[2].status === 'fail');
check('missing cost suppresses recurring total and unit cost', miss.central.recurring === null && miss.central.cost_per_completed_review === null);
const missingRev = P.economics({ scenarios: { central }, workspaces: ws, rules, revenue: { W1: 2400 } }).central;
check('missing revenue is not zero and blocks contribution', missingRev.contribution === null && missingRev.missing_revenue[0] === 'W2' && !missingRev.margin_claim_allowed);
const direct = P.economics({ scenarios: { central: { ...central, direct: { source: { W1: 1, W2: 1 } } } }, workspaces: ws, rules: { ...rules, source: 'direct' }, revenue: { W1: 2400, W2: 1200 } }).central;
check('unallocated costs block margin claims', !direct.allocation_reconciled && direct.contribution === null);
check('paid continuation requires dated evidence', P.continuationGate([pil('paid_continuation'), { ...pil('paid_continuation'), payment_ref: null }]).result === 'not_met');
const duplicatePilot = pil('paid_continuation');
check('duplicate organization cannot satisfy continuation', P.continuationGate([duplicatePilot, duplicatePilot]).result === 'not_met');
check('duplicate interview cannot inflate integration demand', P.apiGate([iv('A', 'j'), iv('A', 'j'), iv('B', 'j'), iv('C', 'other')]).result === 'not_met');
check('a duplicated comparator or question cannot qualify', P.comparisonGate({ questions: [qs[0],qs[0],qs[2],qs[3]], products: [{ id:'self', permitted:true },{ id:'alt1', permitted:true },{ id:'alt2', permitted:true }] }).result === 'invalid_protocol');
check('undefined or empty scope cannot authorize a pilot', P.preOnboarding({ ...ready, promises: [], live_authorization: true }).mode === 'synthetic_only');
check('the same payment receipt cannot satisfy two continuations', (() => { const a = pil('paid_continuation'), b = pil('paid_continuation'); return P.continuationGate([a, { ...b, payment_ref: a.payment_ref }]).result === 'not_met'; })());
check('incomplete offer records cannot be interpreted as failed demand', P.pilotOutcome({ start: { result: 'incomplete' }, repeat: rg, issues: [] }).outcome === 'incomplete');
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
