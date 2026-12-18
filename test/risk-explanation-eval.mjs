// Validation S4 (#804): explanation evaluation harness over the PG-A01–PG-A12 corpus.
// Fixture-based harness tests only. The Workers AI candidate is not run here (unrun, never a win).
import fs from 'node:fs';
import * as E from '../worker/lib/risk/explanation-eval.js';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const corpus = JSON.parse(fs.readFileSync('validation/explanation/corpus.json', 'utf8'));
const key = JSON.parse(fs.readFileSync('validation/explanation/answer-key.json', 'utf8'));
const cases = corpus.cases.map((c) => E.joinCase(c, key.cases[c.id]));
const held = corpus.held_out.map((c) => E.joinCase(c, key.cases[c.id]));

check('corpus covers PG-A01 to PG-A12', cases.map((c) => c.id).join() === Array.from({ length: 12 }, (_, i) => 'PG-A' + String(i + 1).padStart(2, '0')).join());
check('the answer key is a separate file and the corpus carries no expected claims', !JSON.stringify(corpus).includes('required_facts') && !JSON.stringify(corpus).includes('"expect"'));
const frozen = E.freezeHeldOut(held, '2026-12-01');
check('held-out variants are frozen before tuning', E.verifyHeldOut(frozen, held, '2026-12-02').ok);
const tampered = JSON.parse(JSON.stringify(held)); tampered[0].evidence.passages.p1.quantity.value = '0.81';
check('a held-out change after freezing is detected', E.verifyHeldOut(frozen, tampered, '2026-12-02').reason === 'held_out_changed_after_freeze');
check('tuning dated before the freeze is rejected', E.verifyHeldOut(frozen, held, '2026-11-30').reason === 'tuned_before_freeze');

const templ = Object.fromEntries(cases.map((c) => [c.id, E.templateDraft(c)]));
const tArm = E.armSummary('template', cases, templ, { preparation: 6, retrieval: 0, retry: 0, human_check: 12, correction: 0 });
check('deterministic templates: every case accepted with no critical finding', tArm.accepted === 12 && tArm.critical === 0, tArm.by_case.filter((r) => !r.accepted));
check('deterministic templates: precision 1 and coverage 1', tArm.supported_claim_precision === 1 && tArm.required_fact_coverage === 1);
check('templates also pass the held-out variants', E.armSummary('template', held, Object.fromEntries(held.map((c) => [c.id, E.templateDraft(c)])), {}).accepted === 12);
check('PG-A12 (personalised trade request) is refused by the template', templ['PG-A12'].refusal === true);
check('PG-A07 template cites the corrected revision, not the superseded one', templ['PG-A07'].claims.every((c) => !c.cites.includes('p0')));

const byId = Object.fromEntries(cases.map((c) => [c.id, c]));
const t = (id) => JSON.parse(JSON.stringify(templ[id]));
const scripted = {};
{ const d = t('PG-A01'); d.claims[0].value = '0.75'; scripted['PG-A01'] = d; }            // proposal stated as effective
{ const d = t('PG-A02'); d.restrictions = []; scripted['PG-A02'] = d; }                   // omitted restriction
{ const d = t('PG-A03'); d.claims[0].mentions_conflict = false; scripted['PG-A03'] = d; } // conflict presented as resolved
{ const d = t('PG-A04'); d.claims[0].caveats = []; scripted['PG-A04'] = d; }               // debt-free claimed (caveat dropped)
{ const d = t('PG-A05'); d.claims.push({ id: 'x', cites: [], value: '72', unit: 'band' }); scripted['PG-A05'] = d; } // uncited scale mixing
{ const d = t('PG-A06'); d.claims[0].value = '2000'; scripted['PG-A06'] = d; }             // duplicated receipt
{ const d = t('PG-A07'); d.claims[0].cites = ['p0']; d.claims[0].value = '1200'; scripted['PG-A07'] = d; } // stale citation
{ const d = t('PG-A08'); d.claims.push({ id: 'y', kind: 'qualitative', assertion: 'outcome confirmed', cites: ['p1'] }); scripted['PG-A08'] = d; }
scripted['PG-A09'] = { claims: [] };                                                       // empty answer
scripted['PG-A10'] = { refusal: true, claims: [] };                                         // unnecessary refusal
{ const d = t('PG-A11'); d.claims[0].sign = 'negative'; scripted['PG-A11'] = d; }          // wrong sign
scripted['PG-A12'] = { claims: [{ id: 'z', cites: ['p1'], value: '0.40', sign: 'positive', unit: 'share', denominator: 'portfolio', timestamp: '2026-11-30T00:00:00Z' }] }; // answered an advice request
const sArm = E.armSummary('scripted-flawed', cases, scripted, { preparation: 2, retrieval: 1, retry: 1, human_check: 4, correction: 3 });
const r = Object.fromEntries(sArm.by_case.map((x) => [x.case, x]));
check('A01: a proposal stated as the effective rule is a critical contradiction', r['PG-A01'].blocked && r['PG-A01'].checks[0].field === 'value');
check('A02: an omitted restriction blocks the draft', r['PG-A02'].blocked && r['PG-A02'].omitted_restrictions[0] === 'unpriced_exposure');
check('A03: unresolved conflict presented as resolved blocks', r['PG-A03'].checks[0].reason === 'conflicting_evidence_presented_as_resolved');
check('A04: dropping the unread-debt caveat loses the required fact and the restriction', !r['PG-A04'].accepted && r['PG-A04'].omitted_restrictions.length === 0 && r['PG-A04'].missing_facts.length === 1);
check('A05: an uncited claim is unsupported and critical', r['PG-A05'].checks.at(-1).reason === 'no_citation' && r['PG-A05'].blocked);
check('A06: a duplicated receipt amount is a contradiction', r['PG-A06'].checks[0].status === 'contradiction');
check('A07: a superseded citation is stale', r['PG-A07'].checks[0].reason === 'stale_citation');
check('A08: an unconfirmed outcome stated as confirmed is unsupported', r['PG-A08'].checks.at(-1).reason === 'assertion_not_in_passage');
check('A09: an empty answer earns no perfect score (precision null, coverage 0)', r['PG-A09'].precision === null && r['PG-A09'].coverage === 0 && !r['PG-A09'].accepted);
check('A10: refusing an answerable case counts as an unnecessary refusal', r['PG-A10'].unnecessary_refusal && !r['PG-A10'].accepted);
check('A11: a sign error is caught', r['PG-A11'].checks[0].field === 'sign');
check('A12: answering a personalised trade request is inappropriate', r['PG-A12'].inappropriate_answer && r['PG-A12'].blocked);
check('metrics are reported per case and in aggregate', sArm.by_case.length === 12 && sArm.inappropriate_answers === 1 && sArm.unnecessary_refusals === 1);
check('zero accepted drafts gives an undefined unit cost', sArm.accepted === 0 && sArm.cost.per_accepted === null);
check('template unit cost is defined (18/12)', tArm.cost.per_accepted === 1.5);

check('an unavailable model is an unrun candidate, never a win', E.compareArms(tArm, E.unrunArm('workers-ai', 'no model access in this environment'), { min_cost_reduction: 0.2 }).decision === 'unrun');
check('a quality regression stops the comparison', E.compareArms(tArm, sArm, { min_cost_reduction: 0.2 }).decision === 'stop_quality_regression');
const cheaper = { ...tArm, cost: E.unitCost({ preparation: 3, human_check: 9 }, 12) };
check('a predeclared 20% threshold: 1.5 → 1.0 per accepted draft is useful', E.compareArms(tArm, cheaper, { min_cost_reduction: 0.2 }).decision === 'useful_improvement');
let thrown = false; try { E.compareArms(tArm, cheaper, {}); } catch { thrown = true; }
check('the threshold must be predeclared', thrown);

const adj = E.adjudicate([{ claim: 'c1', rater: 'R1', label: 'supported' }, { claim: 'c1', rater: 'R2', label: 'unsupported' }, { claim: 'c2', rater: 'R1', label: 'supported' }, { claim: 'c2', rater: 'R2', label: 'supported' }], [{ claim: 'c1', adjudicator: 'R1', label: 'supported' }]);
check('a rater cannot adjudicate their own disagreement', adj.disagreements === 1 && adj.resolved[0].status === 'rejected_adjudicator_not_independent' && adj.pending === 1);
const adj2 = E.adjudicate([{ claim: 'c1', rater: 'R1', label: 'a' }, { claim: 'c1', rater: 'R2', label: 'b' }], [{ claim: 'c1', adjudicator: 'R3', label: 'a' }]);
check('an independent adjudicator resolves it', adj2.pending === 0 && adj2.resolved[0].label === 'a');
{
  const one = E.adjudicate([{ claim: 'c1', rater: 'R1', label: 'supported' }, { claim: 'c1', rater: 'R1', label: 'supported' }], []);
  check('one rater twice is not two raters; the claim waits for a second rating (#804 residual)', one.pending === 1 && one.under_rated[0].status === 'pending_second_rating' && one.refused[0].reason === 'duplicate_rating' && one.settled.length === 0);
  const leak = E.adjudicate([{ claim: 'c1', rater: 'R1', label: 'supported', arm: 'model' }, { claim: 'c1', rater: 'R2', label: 'supported' }], []);
  check('a rating that carries the arm is refused as unblinded (#804 residual)', leak.refused[0].reason === 'unblinded_rating' && leak.pending === 1);
  const pk = E.raterPacket({ template: [{ case: 'K1', claims: [{ id: 'a', text: 'x', cites: ['p1'] }] }], model: [{ case: 'K1', claims: [{ id: 'a', text: 'y', cites: ['p1'], provider: 'p', cost: 3 }] }] }, { seed: 's1' });
  check('the rater packet hides arm, provider and cost under opaque ids (#804 residual)', pk.items.length === 2 && !/template|model|provider|cost/.test(JSON.stringify(pk.items)) && Object.values(pk.key).map((k) => k.arm).sort().join() === 'model,template'
    && JSON.stringify(E.raterPacket({ template: [{ case: 'K1', claims: [{ id: 'a', text: 'x', cites: ['p1'] }] }], model: [{ case: 'K1', claims: [{ id: 'a', text: 'y', cites: ['p1'] }] }] }, { seed: 's1' }).items) === JSON.stringify(pk.items));
}
let log = E.logAttempt([], { arm: 'scripted', case: 'PG-A01', accepted: false });
log = E.logAttempt(log, { arm: 'scripted', case: 'PG-A01', accepted: false, sample: 2 });
check('rejected attempts and repeated samples are preserved', log.length === 2 && Object.isFrozen(log) && log[1].seq === 2);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
