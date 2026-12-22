// Validation S1 (#801): willingness-to-pay protocol and gate, synthetic interviews only.
import * as W from '../scripts/validation/wtp-study.mjs';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)));
}
const protocol = W.freezeProtocol({ questions: ['Q1 recent decision artifact', 'Q2 frequency', 'Q3 approver', 'Q4 budget line'], exclusions: ['existing customers'], frozen_at: '2026-12-01' });
check('protocol is frozen and hashed', Object.isFrozen(protocol) && protocol.hash.startsWith('sha256:'));
let threw = false; try { W.freezeProtocol({ questions: [], exclusions: [], frozen_at: 'x' }); } catch { threw = true; }
check('a protocol without questions cannot be frozen', threw);

const none = W.studyStatus(protocol, []);
check('no owner authorization → deferred, evidence uncollected', none.status === 'deferred' && W.recordInterview(protocol, none, { protocol_hash: protocol.hash, outcome: 'completed' }).reason === 'study_not_authorized');
const contactOnly = W.studyStatus(protocol, [{ kind: 'contact', by: 'owner', date: '2026-12-02', protocol_hash: protocol.hash }]);
check('contact and spending are separate authorizations', contactOnly.status === 'authorized' && !contactOnly.incentives_allowed);
check('an incentive without spending authorization is rejected', W.recordInterview(protocol, contactOnly, { protocol_hash: protocol.hash, outcome: 'completed', incentive: 50 }).reason === 'spending_not_authorized');
check('an interview under a changed protocol is rejected', W.recordInterview(protocol, contactOnly, { protocol_hash: 'sha256:other', outcome: 'completed' }).reason === 'protocol_changed_after_freeze');
check('identifying notes are rejected', W.recordInterview(protocol, contactOnly, { protocol_hash: protocol.hash, outcome: 'completed', notes: 'mail a@b.c' }).reason === 'identifying_text');
const staffAuth = W.studyStatus(protocol, [{ kind: 'contact', by: 'staff', date: '2026-12-02', protocol_hash: protocol.hash }]);
check('only the owner can authorize contact', staffAuth.status === 'deferred');

const roles = ['advisor', 'risk_decision_maker', 'analyst'];
const interviews = [];
for (let i = 0; i < 12; i++) interviews.push({ participant: 'p' + i, org: 'org' + (i % 6), role: roles[i % 3], outcome: 'completed' });
interviews.push({ participant: 'p12', org: 'org6', role: 'advisor', outcome: 'declined' }, { participant: 'p13', org: 'org7', role: 'analyst', outcome: 'negative' }, { participant: 'p14', org: 'org7', role: 'analyst', outcome: 'incomplete' });
const t = W.tally(interviews);
check('individuals and organizations are counted separately', t.individuals === 15 && t.organizations === 8);
check('declined, incomplete and negative interviews are kept', t.by_outcome.declined === 1 && t.by_outcome.negative === 1 && t.by_outcome.incomplete === 1);
check('target: 12 participants across 6 orgs incl. advisors and risk decision makers', t.target_met === true);
check('two people at one org do not make two orgs', W.tally([{ participant: 'a', org: 'x', role: 'advisor', outcome: 'completed' }, { participant: 'b', org: 'x', role: 'risk_decision_maker', outcome: 'completed' }]).organizations === 1);

const yes = Object.fromEntries(W.CRITERIA.map((c) => [c, 'yes']));
const mk = (n, ev, eligible = true) => ({ org: 'org' + n, recruited_seq: n, eligible, evidence: ev });
const four = [mk(1, yes), mk(2, yes), mk(3, yes), mk(4, yes), mk(5, { ...yes, budget_route: 'no' }), mk(6, { ...yes, recurring_pain: 'unknown' })];
const g = W.gate(four);
check('4 of the first 6 eligible meeting all criteria → pass', g.result === 'pass' && g.passing === 4);
check('unknown is recorded per criterion and never meets it', g.rows[5].unknowns[0] === 'recurring_pain' && !g.rows[5].meets_all);
const three = [mk(1, yes), mk(2, yes), mk(3, yes), mk(4, { ...yes, budget_route: 'unknown' }), mk(5, {}), mk(6, {}), mk(7, yes), mk(8, yes)];
const g3 = W.gate(three);
check('only the first six eligible count; later passes cannot rescue a failure', g3.result === 'fail' && g3.passing === 3 && g3.later_orgs_ignored === 2);
check('ineligible orgs are skipped, not counted', W.gate([mk(0, yes, false), ...four]).rows[0].org === 'org1');
check('an incomplete sample is inconclusive', W.gate(four.slice(0, 5)).result === 'inconclusive');

const responses = [
  { capability: 'pro_report', needed: true, stage_reached: 'stated_willingness', share_with: ['client'], blockers: ['no budget line'] },
  { capability: 'team_workflow', needed: true, stage_reached: 'accepted_scope', share_with: ['committee'], blockers: [] },
  { capability: 'team_workflow', needed: true, stage_reached: 'payment', share_with: ['committee'], blockers: [], behaviour_evidence: { payment: { ref: 'inv-synthetic-1', at: '2026-11-20' } } },
  { capability: 'machine_feed', needed: false, blockers: ['source rights'] },
];
const cmp = W.capabilityComparison(responses);
check('the three capabilities are compared on the same decision', cmp.map((c) => c.capability).join() === W.CAPABILITIES.join());
const tw = cmp.find((c) => c.capability === 'team_workflow');
check('stated willingness, accepted scope, payment and renewal stay distinct', tw.stages.stated_willingness === 2 && tw.stages.accepted_scope === 2 && tw.stages.payment === 1 && tw.stages.renewal === 0);
{
  const claimed = W.capabilityComparison([{ capability: 'pro_report', needed: true, stage_reached: 'payment' }, { capability: 'pro_report', needed: true, stage_reached: 'stated_willingness' }])[0];
  check('a claimed payment without a dated record counts as intent, not behaviour (#801 residual)', claimed.completed_behaviour.payment === 0 && claimed.intent.accepted_scope === 1 && claimed.unevidenced_claims === 1, claimed);
  const intentOnly = W.decide({ status: { status: 'authorized' }, gateResult: { result: 'pass' }, comparison: W.capabilityComparison([{ capability: 'pro_report', needed: true, stage_reached: 'accepted_scope' }]) });
  check('a proceed decision on intent alone says so (#801 residual)', intentOnly.basis === 'stated_intent_only' && intentOnly.completed_behaviour.payment === 0 && /no completed payment/.test(intentOnly.note));
}
check('blockers and sharing are recorded', cmp[0].blockers[0] === 'no budget line' && cmp[2].blockers[0] === 'source rights');

check('deferred study → deferred decision', W.decide({ status: none, gateResult: g, comparison: cmp }).decision === 'deferred');
check('inconclusive → narrow, never proceed', W.decide({ status: contactOnly, gateResult: W.gate(four.slice(0, 5)), comparison: cmp }).decision === 'narrow');
check('failed gate → stop', W.decide({ status: contactOnly, gateResult: g3, comparison: cmp }).decision === 'stop');
const d = W.decide({ status: contactOnly, gateResult: g, comparison: cmp });
check('passing gate → proceed with the capability that reached accepted scope', d.decision === 'proceed' && d.capability === 'team_workflow' && d.basis === 'completed_payment');
const { summary, lint } = W.researchSummary({ protocol, status: contactOnly, interviews, gateResult: g, comparison: cmp, decision: d });
check('summary is anonymized and pricing is unchanged', !JSON.stringify(summary).includes('org1') && summary.gate.rows[0].org === 'O1' && summary.pricing_changed === false && lint.length === 0);

check('a duplicate organization cannot inflate the first-six gate', W.gate([four[0], ...four]).result === 'inconclusive');
check('a tied recruitment sequence cannot select the favorable organization', W.gate(four.map((r, i) => i === 5 ? { ...r, recruited_seq: 1 } : r)).result === 'inconclusive');
{
  const questions = ['Q1'], exclusions = ['excluded'];
  const frozen = W.freezeProtocol({ questions, exclusions, frozen_at: '2026-12-01' });
  questions.push('Q2'); exclusions.pop();
  check('frozen input arrays are detached from caller mutations', frozen.questions.length === 1 && frozen.exclusions.length === 1 && Object.isFrozen(frozen.questions));
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
