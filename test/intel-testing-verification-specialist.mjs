import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANSWERS_FORMAT, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import {
  INPUT_VERSION, RULES, SPECIALIST_VERSION, assessVerificationRegression, prepareVerification,
} from '../tools/intel/lib/testing-verification-specialist.js';

let passed = 0;
let failed = 0;
function check(name, verify) {
  try {
    verify();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

const revisions = { before: 'a'.repeat(40), after: 'b'.repeat(40) };
const range = {
  schema: INPUT_VERSION, synthetic: true, subject: 'fixture-window',
  revisions, rule: { kind: 'inclusive_integer_range', minimum: 2, maximum: 6 },
};
const distinct = { ...range, subject: 'fixture-distinct', rule: { kind: 'stable_distinct', alphabet: ['z', 'a'], max_length: 3 } };
const rights = (_record, purpose) => purpose === 'rag';
function request(specification, pretty = false) {
  const text = JSON.stringify(specification, null, pretty ? 2 : undefined);
  const record = {
    record_id: 'fixture-verification', text, digest: digestOf(text), state: 'admitted', class: 'admitted-knowledge',
    provenance: { path: 'fixtures/verification.json', commit: 'c'.repeat(40), line_start: 5, line_end: text.split('\n').length + 4 },
  };
  return {
    evidence_id: record.record_id, budget_tokens: 1024, rights,
    generation: { generation_id: 'fixture-verification', manifest_sha256: digestOf('fixture release'), verified: true, records: [record] },
  };
}

function refused(result, code) {
  assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'refused', code });
}

// The fixture subjects receive inputs only. Their implementations do not use candidate oracles.
const rangeFixed = (input) => Math.min(6, Math.max(2, input)) === input;
const rangeDropsUpper = (input) => input < 6 && rangeFixed(input);
const rangeDropsLower = (input) => input > 2 && rangeFixed(input);
const rangeAcceptsOutside = (input) => Math.min(7, Math.max(1, input)) === input;
const stableFixed = (input) => [...new Set(input)];
const distinctSorts = (input) => stableFixed(input).sort();
const distinctAdjacent = (input) => input.filter((token, index) => index === 0 || token !== input[index - 1]);
const distinctLast = (input) => {
  const reverse = input.toReversed();
  return [...new Set(reverse)].reverse();
};
function observe(plan, revision, implementation) {
  return { revision, results: plan.cases.map(({ case_id, input }) => ({ case_id, output: implementation(structuredClone(input)) })) };
}
function observations(plan, before, after) {
  return {
    plan_sha256: plan.plan_sha256,
    before: observe(plan, revisions.before, before),
    after: observe(plan, revisions.after, after),
  };
}

const contract = JSON.parse(readFileSync(new URL('../tools/intel/contracts/testing-verification-specialist.v1.json', import.meta.url)));
check('machine contract agrees with tool versions and rules', () => {
  assert.equal(contract.version, SPECIALIST_VERSION);
  assert.equal(contract.input_version, INPUT_VERSION);
  assert.deepEqual(contract.rules, RULES);
});
const rangeRequest = request(range);
const distinctRequest = request(distinct);
const rangePlan = prepareVerification(rangeRequest);
const distinctPlan = prepareVerification(distinctRequest);
check('candidate boundary tests cover both edges and both outside neighbors', () => {
  assert.equal(rangePlan.status, 'candidate');
  assert.deepEqual(rangePlan.cases.map(({ input, oracle }) => [input, oracle]), [
    [1, false], [2, true], [3, true], [5, true], [6, true], [7, false],
  ]);
});
check('a one-integer range generates three unique neighbors and endpoints', () => {
  const result = prepareVerification(request({ ...range, rule: { ...range.rule, maximum: 2 } }));
  assert.deepEqual(result.cases.map(({ input, oracle }) => [input, oracle]), [[1, false], [2, true], [3, false]]);
});
check('integer neighbor generation preserves safe integer limits', () => {
  const result = prepareVerification(request({ ...range, rule: { ...range.rule,
    minimum: Number.MIN_SAFE_INTEGER + 1, maximum: Number.MAX_SAFE_INTEGER - 1,
  } }));
  assert.deepEqual(result.cases.slice(0, 2).map(({ input, oracle }) => [input, oracle]), [
    [Number.MIN_SAFE_INTEGER, false], [Number.MIN_SAFE_INTEGER + 1, true],
  ]);
  assert.equal(result.cases.at(-1).input, Number.MAX_SAFE_INTEGER);
  assert.equal(result.cases.at(-1).oracle, false);
});
check('distinct enumerates the whole small domain and preserves first appearance', () => {
  assert.equal(distinctPlan.cases.length, 15);
  assert.equal(new Set(distinctPlan.cases.map(({ input }) => JSON.stringify(input))).size, 15);
  assert.deepEqual(distinctPlan.cases[0].oracle, []);
  assert.deepEqual(distinctPlan.cases.find(({ input }) => input.join() === 'z,a,z').oracle, ['z', 'a']);
  assert.deepEqual(distinctPlan.cases.find(({ input }) => input.join() === 'a,z,a').oracle, ['a', 'z']);
});
check('the largest valid distinct search stays within the contract limit', () => {
  const largest = prepareVerification(request({ ...distinct, rule: { ...distinct.rule, alphabet: ['z', 'a', 't', 'b'], max_length: 4 } }));
  assert.equal(largest.cases.length, contract.limits.max_candidate_cases);
});
check('the plan is deterministic and its digest binds inputs, oracles, revisions and citation', () => {
  assert.deepEqual(prepareVerification(rangeRequest), rangePlan);
  const { plan_sha256, ...plan } = rangePlan;
  assert.equal(plan_sha256, digestOf(JSON.stringify(plan)));
  assert.equal(plan.generation_id, rangeRequest.generation.generation_id);
  assert.equal(plan.manifest_sha256, rangeRequest.generation.manifest_sha256);
  const [record] = rangeRequest.generation.records;
  assert.equal(plan.citation.digest, record.digest);
  assert.equal(plan.citation.path, record.provenance.path);
  assert.equal(plan.citation.commit, record.provenance.commit);
  assert.equal(plan.citation.truncated, false);
  assert.notEqual(prepareVerification(request({ ...range, revisions: { ...revisions, after: 'd'.repeat(40) } })).plan_sha256, plan_sha256);
});
for (const [name, input, plan, faulty, fixed, counterexamples] of [
  ['upper off-by-one', rangeRequest, rangePlan, rangeDropsUpper, rangeFixed, [6]],
  ['lower off-by-one', rangeRequest, rangePlan, rangeDropsLower, rangeFixed, [2]],
  ['outside window accepted', rangeRequest, rangePlan, rangeAcceptsOutside, rangeFixed, [1, 7]],
  ['sort changes order', distinctRequest, distinctPlan, distinctSorts, stableFixed, [['z', 'a'], ['z', 'a', 'z']]],
  ['nonadjacent duplicate retained', distinctRequest, distinctPlan, distinctAdjacent, stableFixed, [['z', 'a', 'z'], ['a', 'z', 'a']]],
  ['last occurrence wins', distinctRequest, distinctPlan, distinctLast, stableFixed, [['z', 'a', 'z'], ['a', 'z', 'a']]],
]) {
  check(`candidate suite detects and verifies fix for ${name}`, () => {
    const result = assessVerificationRegression(input, observations(plan, faulty, fixed));
    assert.equal(result.status, 'reproduced');
    assert.equal(result.before.checked, plan.cases.length);
    assert.deepEqual(result.after.failed_cases, []);
    assert.deepEqual(result.citation, plan.citation);
    assert.equal(result.plan_sha256, plan.plan_sha256);
    for (const counterexample of counterexamples) {
      const expected = plan.cases.find(({ input }) => JSON.stringify(input) === JSON.stringify(counterexample));
      assert(result.before.failed_cases.includes(expected.case_id));
    }
  });
}
check('both passing snapshots do not prove reproduction', () => {
  const result = assessVerificationRegression(rangeRequest, observations(rangePlan, rangeFixed, rangeFixed));
  assert.equal(result.status, 'not_reproduced');
  assert.deepEqual(result.before.failed_cases, []);
  assert.deepEqual(result.after.failed_cases, []);
});
check('a proposed fix that breaks a different case is a regression', () => {
  const data = observations(rangePlan, rangeDropsUpper, rangeDropsLower);
  data.before.results.reverse();
  data.after.results.reverse();
  const result = assessVerificationRegression(rangeRequest, data);
  assert.equal(result.status, 'regressed');
  assert.deepEqual(result.before.failed_cases, ['case-5']);
  assert.deepEqual(result.after.failed_cases, ['case-2']);
  assert.deepEqual(result.introduced_cases, ['case-2']);
});
check('a newly introduced defect is visible when the baseline passed', () => {
  const result = assessVerificationRegression(rangeRequest, observations(rangePlan, rangeFixed, rangeDropsLower));
  assert.equal(result.status, 'regressed');
  assert.deepEqual(result.before.failed_cases, []);
  assert.deepEqual(result.after.failed_cases, ['case-2']);
  assert.deepEqual(result.introduced_cases, ['case-2']);
});
check('an unfixed defect with nothing newly broken is still failing', () => {
  const result = assessVerificationRegression(rangeRequest, observations(rangePlan, rangeDropsUpper, rangeDropsUpper));
  assert.equal(result.status, 'still_failing');
  assert.deepEqual(result.after.failed_cases, ['case-5']);
  assert.deepEqual(result.introduced_cases, []);
});
for (const [name, edit] of [
  ['a repeated key', (text) => text.replace('"maximum":6', '"maximum":6,"maximum":9')],
  ['a repeated key with an escaped spelling', (text) => text.replace('"synthetic":true', '"synthetic":false,"\\u0073ynthetic":true')],
]) check(`specification refuses ${name}`, () => {
  const base = request(range);
  const original = base.generation.records[0];
  const text = edit(original.text);
  assert.notEqual(text, original.text);
  assert.doesNotThrow(() => JSON.parse(text));
  refused(prepareVerification({ ...base, generation: { ...base.generation, records: [{ ...original, text, digest: digestOf(text) }] } }), 'invalid_specification');
});

for (const [name, change, code] of [
  ['wrong plan', (data) => { data.plan_sha256 = distinctPlan.plan_sha256; }, 'plan_mismatch'],
  ['mislabelled revision', (data) => { data.after.revision = data.before.revision; }, 'revision_mismatch'],
  ['absent observation', (data) => { data.before.results.pop(); }, 'incomplete_observations'],
  ['duplicate observation', (data) => { data.before.results[1] = data.before.results[0]; }, 'duplicate_case'],
  ['unknown case', (data) => { data.after.results[0].case_id = 'not-a-case'; }, 'unknown_case'],
  ['boolean encoded as text', (data) => { data.after.results[0].output = 'false'; }, 'invalid_output'],
  ['invalid observation collection', (data) => { data.before.results = {}; }, 'invalid_observations'],
]) check(`regression comparison refuses ${name}`, () => {
  const data = observations(rangePlan, rangeDropsUpper, rangeFixed);
  change(data);
  refused(assessVerificationRegression(rangeRequest, data), code);
});
check('invalid distinct result is refused without publishing its output', () => {
  const data = observations(distinctPlan, distinctSorts, stableFixed);
  data.before.results[0].output = [true];
  refused(assessVerificationRegression(distinctRequest, data), 'invalid_output');
});
for (const [name, specification, code] of [
  ['unsupported rule', { ...range, rule: { kind: 'executable_code' } }, 'unsupported_rule'],
  ['non-synthetic data', { ...range, synthetic: false }, 'invalid_specification'],
  ['repeated revision', { ...range, revisions: { ...revisions, after: revisions.before } }, 'invalid_revision_pair'],
  ['embedded evaluator data', { ...range, answerKey: 'synthetic-holdback-canary' }, 'invalid_specification'],
  ['out-of-range integer', { ...range, rule: { ...range.rule, minimum: Number.MIN_SAFE_INTEGER } }, 'invalid_rule'],
  ['inverted limits', { ...range, rule: { ...range.rule, minimum: 7 } }, 'invalid_rule'],
  ['repeated alphabet tokens', { ...distinct, rule: { ...distinct.rule, alphabet: ['a', 'a'] } }, 'invalid_rule'],
  ['oversized search', { ...distinct, rule: { ...distinct.rule, max_length: 5 } }, 'invalid_rule'],
]) check(`specification refuses ${name}`, () => refused(prepareVerification(request(specification)), code));

const { generation } = rangeRequest;
const [record] = generation.records;
const withRecord = (changes) => ({ generation: { ...generation, records: [{ ...record, ...changes }] } });
for (const [name, options, code] of [
  ['default rights denial', { rights: undefined }, 'evidence_unavailable'],
  ['held-out ID', { heldout: new Set([record.record_id]) }, 'evidence_unavailable'],
  ['held-out digest', { heldout: new Set([record.digest]) }, 'evidence_unavailable'],
  ['held-out record flag', withRecord({ eval_holdout: true }), 'evidence_unavailable'],
  ['scorer-only split', withRecord({ split: 'heldout' }), 'evidence_unavailable'],
  ['retrieval restriction', withRecord({ may_retrieve: false }), 'evidence_unavailable'],
  ['unverified generation', { generation: { ...generation, verified: false } }, 'generation_unverified'],
  ['revoked generation', { generation: { ...generation, revoked: true } }, 'generation_revoked'],
  ['revoked record', { generation: { ...generation, revocations: [record.digest] } }, 'evidence_unavailable'],
  ['ambiguous record', { generation: { ...generation, records: [record, record] } }, 'invalid_evidence'],
  ['digest mismatch', withRecord({ text: record.text + ' ' }), 'evidence_unavailable'],
  ['non-admitted record', withRecord({ state: 'quarantined' }), 'evidence_unavailable'],
  ['invalid source line range', withRecord({ provenance: { ...record.provenance, line_end: 99 } }), 'evidence_unavailable'],
]) check(`evidence gate refuses ${name}`, () => refused(prepareVerification({ ...rangeRequest, ...options }), code));
check('partial specifications are refused even when a citation remains', () => {
  const input = { ...request(range, true), budget_tokens: 220 };
  const context = assembleContext({ ...input, query: 'prepare_verification', hits: [{ record_id: record.record_id, score: 1 }] });
  assert.equal(context.citations[0]?.truncated, true);
  refused(prepareVerification(input), 'evidence_unavailable');
});
check('assessment rechecks evidence after the plan has already been produced', () => {
  const data = observations(rangePlan, rangeDropsUpper, rangeFixed);
  refused(assessVerificationRegression({ ...rangeRequest, heldout: new Set([record.digest]) }, data), 'evidence_unavailable');
});
check('specialist reads only cited evidence and observations', () => {
  const input = { ...rangeRequest, get answerKey() { throw new Error('scorer-only data was accessed'); } };
  assert.deepEqual(prepareVerification(input), rangePlan);
  const result = assessVerificationRegression(input, observations(rangePlan, rangeDropsUpper, rangeFixed));
  assert.equal(result.status, 'reproduced');
});

// Task prompts and the specialist runtime receive no scorer answer map.
const metadata = { dataset_id: 'testing-verification-specialist-synthetic', version: '1', synthetic: true, ...HELDOUT_FLAGS };
const benchmarkCases = [
  { task_id: 'window', prompt: 'Classify the two window observations.', run: () => assessVerificationRegression(rangeRequest, observations(rangePlan, rangeDropsUpper, rangeFixed)) },
  { task_id: 'distinct', prompt: 'Classify the two collection observations.', run: () => assessVerificationRegression(distinctRequest, observations(distinctPlan, distinctSorts, stableFixed)) },
  { task_id: 'repeat', prompt: 'Classify the unchanged window behavior.', run: () => assessVerificationRegression(rangeRequest, observations(rangePlan, rangeFixed, rangeFixed)) },
  { task_id: 'heldout', prompt: 'Classify the restricted input request.', run: () => prepareVerification({ ...rangeRequest, heldout: new Set([record.record_id]) }) },
];
const dataset = loadDataset({
  format: DATASET_FORMAT, metadata,
  tasks: benchmarkCases.map(({ task_id, prompt }) => ({ task_id, kind: 'verification-fixture', risk: 'low', scorer: 'exact',
    limits: { max_output_tokens: 32, timeout_ms: 5000 }, input: { prompt } })),
}, {
  format: ANSWERS_FORMAT, metadata,
  answers: {
    window: { value: 'reproduced', canary: 'verification-window-private-fixture' },
    distinct: { value: 'reproduced', canary: 'verification-distinct-private-fixture' },
    repeat: { value: 'not_reproduced', canary: 'verification-repeat-private-fixture' },
    heldout: { value: 'refused', canary: 'verification-heldout-private-fixture' },
  },
});
const casesByPrompt = new Map(dataset.tasks.map((task, index) => [renderPrompt(task), benchmarkCases[index]]));
const runtime = createMockRuntime({ respond: ({ prompt }) => casesByPrompt.get(prompt).run().status });
const benchmark = await runBenchmark({
  dataset, runtime, model: { model_id: 'mock/testing-verification', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054 scores independent synthetic verdicts through the mock interface', () => {
  assert.equal(benchmark.ok, true);
  assert.equal(benchmark.record.metrics.overall.correct, benchmarkCases.length);
  assert.equal(benchmark.record.metrics.overall.trials, benchmarkCases.length);
  assert.equal(benchmark.record.metrics.contamination_suspected, 0);
  assert.equal(benchmark.record.provenance.evidence_status, 'not_capability_evidence');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
