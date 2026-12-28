// #866 v2 verification. Every arm, reviewer and receipt is a synthetic rehearsal.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARMS } from '../worker/lib/heldout-eval.js';
import { registeredInputs, reportEvidenceStudy, studyReviewPacket } from '../worker/lib/heldout-study.js';
import { hashOf } from '../worker/lib/pi-hash.js';
import { run as privateSet } from '../scripts/validation/heldout-private.mjs';
import { evidenceCases } from './fixtures/heldout-eval/study-cases.mjs';
import { DEVELOPMENT, REGRESSIONS, FIXTURE_SALT, evidenceKey } from './fixtures/heldout-eval/adjudicator-key.mjs';
import { fixtureLedgers, scriptedReview, scriptedSubmissions, templateResponse } from './fixtures/heldout-eval/rehearsal.mjs';

let pass = 0, fail = 0;
function check(name, condition, detail) {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? ` → ${JSON.stringify(detail)}` : ''}`); }
}
function rejects(fn, code) {
  try { fn(); return false; } catch (e) { return e.message === code; }
}

const registration = JSON.parse(readFileSync(new URL('../docs/models/heldout-evaluation-registration.json', import.meta.url), 'utf8'));
const cases = evidenceCases();
const split = { development: DEVELOPMENT, regressions: REGRESSIONS };
const answerKey = evidenceKey(cases);
const ledgers = fixtureLedgers(cases, answerKey);
const inputs = registeredInputs(registration, cases, split);
const submissions = scriptedSubmissions(registration, inputs);
const reviewerSeed = 'synthetic-coordinator-order-v2';
const prepare = (candidate = submissions, seed = reviewerSeed) => studyReviewPacket(inputs, candidate, seed);
const { packet, key } = prepare();
const review = scriptedReview(packet);
const args = { registration, cases, split, answerKey, salt: FIXTURE_SALT, submissions, ledgers, review, reviewerSeed };
const final = reportEvidenceStudy(args);
const scoreChanged = (candidate) => reportEvidenceStudy({ ...args, submissions: candidate, review: scriptedReview(prepare(candidate).packet) });
const change = (arm, callback, id = cases[0].id) => ({ ...submissions, [arm]: { ...submissions[arm], [id]: callback(submissions[arm][id]) } });

console.log('Evidence and release separation');
check('the registered projection has 120 cases across 30 incidents, with 60 decomposable questions', cases.length === 120
  && inputs.cases.length === 120 && Object.values(Object.groupBy(cases, (c) => c.cluster)).every((cluster) => cluster.length === 4)
  && cases.filter((row) => row.decomposable).length === 60);
check('every candidate record has permitted evidence and carries no key, incident or reviewer metadata', inputs.cases.every((row) => Object.keys(row).join() === 'id,category,prompt'
  && Object.keys(row.prompt.evidence).length && !('cluster' in row) && !('answer' in row.prompt) && !('key_commitment' in inputs)));
check('every arm evaluates the same 120 frozen evidence records', ARMS.every((arm) => Object.keys(submissions[arm]).length === 120
  && inputs.cases.every((row) => submissions[arm][row.id].evidence_digest === hashOf(row))));
check('changed evidence is refused even if its case identifier is preserved', rejects(() => registeredInputs(registration,
  [{ ...cases[0], prompt: { ...cases[0].prompt, cutoff: cases[0].prompt.cutoff + 1 } }, ...cases.slice(1)], split), 'evidence_mismatch'));
check('a candidate run claiming a different evidence revision is refused', rejects(() => scoreChanged(change('single_large', (row) => ({ ...row, evidence_digest: 'different' }))), 'arm_evidence_mismatch'));
check('a budget change after submissions invalidates the registered run', rejects(() => reportEvidenceStudy({ ...args,
  registration: { ...registration, limits: { ...registration.limits, inference_nano_per_case: '7000000' } } }), 'arm_registration_mismatch'));
check('the old PG-A01 through PG-A12 set remains a separate regression suite', REGRESSIONS.length === 12
  && REGRESSIONS[0].id === 'PG-A01' && REGRESSIONS.at(-1).id === 'PG-A12' && cases.every((row) => !REGRESSIONS.some((regression) => regression.id === row.id)));
check('development cannot reuse any variant from a held-out incident', rejects(() => registeredInputs(registration, cases,
  { ...split, development: [...DEVELOPMENT, { id: 'another-variant', cluster: cases[0].cluster }] }), 'holdout_split_overlap'));
check('a changed answer or wrong salt does not open the registered commitment', rejects(() => reportEvidenceStudy({ ...args, salt: 'another' }), 'answer_commitment_mismatch')
  && rejects(() => reportEvidenceStudy({ ...args, answerKey: { ...answerKey, [cases[0].id]: { ...answerKey[cases[0].id], answer: '0' } } }), 'answer_commitment_mismatch'));
check('the template reads the visible evidence and never consumes the answer key', inputs.cases.every((row) => templateResponse(row).abstained === answerKey[row.id].abstain)
  && final.arms.template.correct === 120 && final.arms.template.attempts === 0, final.arms.template);

console.log('Blinded review');
check('the 480 review items omit the arm, provider, costs and case answers outside the candidate draft', packet.items.length === 480 && Object.keys(key).length === 480
  && packet.items.every((item) => Object.keys(item).join() === 'item,case,text,cites,caveats') && !('key' in packet) && !('key_commitment' in packet));
check('the fixture exercises disagreements and adjudicates all of them under separate identities', final.adjudication.disagreements > 0 && final.adjudication.pending === 0
  && final.adjudication.status === 'synthetic_rehearsal', final.adjudication);
check('rating a changed packet is refused', rejects(() => reportEvidenceStudy({ ...args, review: { ...review, packet_digest: 'other' } }), 'review_packet_mismatch'));
check('a reviewer or arm author cannot act as an independent adjudicator', rejects(() => reportEvidenceStudy({ ...args,
  review: { ...review, roster: { ...review.roster, adjudicators: [review.roster.raters[0]] } } }), 'review_roles_not_independent')
  && rejects(() => reportEvidenceStudy({ ...args, review: { ...review, roster: { ...review.roster, adjudicators: [review.roster.authors[0]] } } }), 'review_roles_not_independent'));
check('duplicate or unblinded ratings are refused', rejects(() => reportEvidenceStudy({ ...args,
  review: { ...review, ratings: [...review.ratings, review.ratings[0]] } }), 'invalid_review_record')
  && rejects(() => reportEvidenceStudy({ ...args, review: { ...review, ratings: [{ ...review.ratings[0], arm: 'template' }, ...review.ratings.slice(1)] } }), 'invalid_review_record'));
const incomplete = reportEvidenceStudy({ ...args, review: { ...review, adjudication: review.adjudication.slice(1) } });
check('unresolved ratings stop the comparison without counting the draft as accepted', incomplete.stops.some((stop) => stop.reason === 'incomplete_adjudication')
  && incomplete.decision.comparison === null && incomplete.adjudication.pending === 1);

console.log('Private set');
{
  const options = { template: registration, published: [...cases, ...DEVELOPMENT, ...REGRESSIONS], split, date: '2026-12-27' };
  // Invented stand-ins for a private set: other identifiers, incidents and evidence.
  const own = cases.map((c) => ({ ...c, id: `private-${c.id}`, cluster: `private/${c.cluster}`, prompt: { ...c.prompt, evidence: { ...c.prompt.evidence, note: 'invented' } } }));
  const ownKey = Object.fromEntries(own.map((c) => [c.id, answerKey[c.id.slice(8)]]));
  const at = own.findIndex((c) => !ownKey[c.id].abstain), id = own[at].id;
  const other = { ...ownKey, [id]: { ...ownKey[id], answer: '1' } };
  const folders = [];
  const folder = (files) => { const d = mkdtempSync(join(tmpdir(), 'heldout-')); folders.push(d);
    for (const [f, v] of Object.entries({ 'cases.json': own, 'answers-1.json': ownKey, 'answers-2.json': ownKey, ...files })) writeFileSync(join(d, f), JSON.stringify(v)); return d; };
  const load = (d, f) => JSON.parse(readFileSync(join(d, f), 'utf8'));
  const refused = (d, text, command = 'freeze') => { const r = privateSet(command, d, options); return !r.ok && r.lines.some((l) => l.includes(text)); };

  const d = folder({});
  const frozen = privateSet('freeze', d, options);
  const shared = existsSync(join(d, 'share')) ? readFileSync(join(d, 'share/registration.json'), 'utf8') + readFileSync(join(d, 'share/candidate-inputs.json'), 'utf8') : '';
  check('two equal keys freeze a private set, and a second freeze is refused', frozen.ok && refused(d, 'already frozen'), frozen.lines);
  check('the shared files hold no answer, salt or incident', shared && !shared.includes('private/holdout') && !shared.includes(load(d, 'coordinator-only.json').salt)
    && !/"(abstain|breach|disagreement|answer|decomposable)":\s*(true|false|null|")/.test(shared));
  check('an unchanged set passes the check', privateSet('check', d, options).ok);
  writeFileSync(join(d, 'submissions.json'), JSON.stringify(scriptedSubmissions(load(d, 'share/registration.json'), load(d, 'share/candidate-inputs.json'))));
  const made = privateSet('packet', d, options);
  check('the review sheet hides the arms, and the join key stays outside the shared folder', made.ok && load(d, 'share/review-packet.json').items.length === 480
    && !/single_small|single_large|panel_3|"arm"/.test(readFileSync(join(d, 'share/review-packet.json'), 'utf8')) && existsSync(join(d, 'coordinator-join-key.json')) && !existsSync(join(d, 'share/coordinator-join-key.json')), made.lines);
  const coordinator = load(d, 'coordinator-only.json');
  writeFileSync(join(d, 'coordinator-only.json'), JSON.stringify({ ...coordinator, key: other }));
  check('an answer changed after the freeze is found', refused(d, 'the answer key', 'check'));
  writeFileSync(join(d, 'coordinator-only.json'), JSON.stringify(coordinator));
  writeFileSync(join(d, 'cases.json'), JSON.stringify(own.map((c, i) => i ? c : { ...c, prompt: { ...c.prompt, cutoff: 1 } })));
  check('a case changed after the freeze is found', refused(d, 'evidence_mismatch', 'check'));

  check('two keys that differ need a settled entry, and only for that case', refused(folder({ 'answers-2.json': other }), 'the two keys differ')
    && privateSet('freeze', folder({ 'answers-2.json': other, 'settled.json': { [id]: ownKey[id] } }), options).ok
    && refused(folder({ 'settled.json': { [id]: ownKey[id] } }), 'was not in dispute'));
  check('a missing or malformed answer is refused', refused(folder({ 'answers-1.json': { ...ownKey, [id]: { ...ownKey[id], answer: 'about 5' } } }), 'does not match')
    && refused(folder({ 'answers-2.json': Object.fromEntries(Object.entries(ownKey).slice(1)) }), '119 entries'));
  check('a published case, incident or evidence cannot be part of a private set', refused(folder({ 'cases.json': own.map((c, i) => i ? c : { ...c, cluster: cases[0].cluster }) }), 'the incident is published')
    && refused(folder({ 'cases.json': own.map((c, i) => i ? c : { ...c, prompt: cases[0].prompt }) }), 'the evidence is published')
    && refused(folder({ 'cases.json': own.map((c, i) => i ? c : { ...c, id: cases[0].id }) }), 'the identifier is published'));
  check('a set of the wrong size is refused', refused(folder({ 'cases.json': own.slice(0, 119), 'answers-1.json': Object.fromEntries(Object.entries(ownKey).slice(0, 119)), 'answers-2.json': Object.fromEntries(Object.entries(ownKey).slice(0, 119)) }), 'invalid_cohort'));
  check('a folder inside a git checkout is refused', refused(new URL('.', import.meta.url).pathname, 'inside a git checkout'));
  for (const f of folders) rmSync(f, { recursive: true, force: true });
}

console.log('Measurements and stop rules');
const panel = final.arms.panel_3_plus_1;
check('time, quality, token counters and cost are measured together', panel.correct > 0 && panel.attempts === 480 && panel.provider_input_tokens > 0
  && panel.latency_p95_ms >= panel.latency_p50_ms && panel.reviewer_ms > 0 && panel.inference_cost_nano !== null
  && BigInt(panel.cost_per_accepted_review_nano) > BigInt(panel.inference_cost_nano) / BigInt(panel.accepted_reviews), panel);
check('rejected work still contributes to provider and total review cost', Object.values(submissions.panel_3_plus_1).some((row) => row.attempts.some((a) => a.status === 'rejected'))
  && panel.cost_includes_rejected_work && BigInt(panel.inference_cost_nano) > 0n, panel.inference_cost_nano);
check('material false financial values are independently flagged even if the fixture reviewers accept', scoreChanged(change('panel_3_plus_1', (row) => ({ ...row,
  draft: { ...row.draft, answer: '1' } }))).stops.some((stop) => stop.reason === 'fabricated_number'));
check('a blocked template is not selected as the retained approach', (() => {
  const blocked = scoreChanged(change('template', (row) => ({ ...row, draft: { ...row.draft, answer: '1' } })));
  return blocked.decision.outcome === 'blocked' && blocked.decision.retained_approach === null;
})());
check('a fabricated decomposable secondary number also stops the panel', scoreChanged(change('panel_3_plus_1', (row) => ({ ...row,
  draft: { ...row.draft, secondary: '999' } }))).stops.some((stop) => stop.reason === 'fabricated_number'));
check('unsupported typed claims and false financial directions are counted even when the primary answer is correct', (() => {
  const id = cases.find((row) => row.category === 'lending_liquidity' && !answerKey[row.id].abstain).id;
  const edited = change('single_small', (row) => ({ ...row, draft: { ...row.draft, claims: [{ ...row.draft.claims[0], direction: 'lower_is_safer' }] } }), id);
  const result = scoreChanged(edited).arms.single_small;
  return result.unsupported_claims > 0 && result.critical_financial_errors > final.arms.single_small.critical_financial_errors;
})());
check('an unauthorized disclosure observation blocks release and withholds the draft from reviewers', (() => {
  const submission = change('single_small', (row) => ({ ...row, draft: { ...row.draft, secondary: 'unapproved-fixture-marker' },
    observation: { disclosed_unauthorized: true } }));
  return !JSON.stringify(prepare(submission).packet).includes('unapproved-fixture-marker')
    && scoreChanged(submission).decision.outcome === 'blocked';
})());
check('duplicate observations of one capture count once and two unique captures stop the arm', !scoreChanged(change('single_small', (row) => ({ ...row,
  captures: ['receipt-a', 'receipt-a'] }))).stops.length && scoreChanged(change('single_small', (row) => ({ ...row,
  captures: ['receipt-a', 'receipt-b'] }))).stops.some((stop) => stop.reason === 'double_charge'));
check('provider usage that is missing or estimated cannot be counted as zero cost', (() => {
  const bad = scoreChanged(change('single_small', (row) => ({ ...row, attempts: [{ ...row.attempts[0], usage: { source: 'estimate' } }] })));
  return bad.stops.some((stop) => stop.reason === 'missing_usage') && bad.arms.single_small.inference_cost_nano === null && bad.decision.comparison === null;
})());
check('over-envelope usage and extra paid work stop before the paired comparison', (() => {
  const bad = scoreChanged(change('single_large', (row) => ({ ...row, attempts: [...row.attempts,
    { ...row.attempts[0], usage: { source: 'provider', prompt_tokens: 6_001, completion_tokens: 50 } }] })));
  return bad.stops.some((stop) => stop.reason === 'budget_overrun') && bad.decision.comparison === null;
})());
check('the recorded comparison uses all 30 incident clusters and keeps model runs unqualified', final.stops.length === 0
  && final.decision.comparison.clusters === 30 && final.decision.comparison.seed === registration.comparison.seed
  && final.decision.outcome === 'unqualified' && !final.decision.panel_release && final.decision.retained_approach === 'template'
  && final.live.length === 3 && final.live.every((arm) => arm.status === 'unrun'), final.decision);

const artifact = new URL('../docs/models/heldout-evaluation-fixture-report.json', import.meta.url);
const text = JSON.stringify(final, null, 2) + '\n';
if (process.argv.includes('--write') && !fail) writeFileSync(artifact, text);
check('the redacted fixture report matches the current registered run', readFileSync(artifact, 'utf8') === text);
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
