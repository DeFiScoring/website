import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANSWERS_FORMAT, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import {
  ALLOWED_ACTIONS, INPUT_VERSION, RECEIPT_SCOPE, SPECIALIST_VERSION, decideSecureReviewAction, reviewSecureCode,
} from '../tools/intel/lib/secure-coding-specialist.js';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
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

const controls = {
  redact_before_export: true, quote_evidence_only: true, independent_approval: true,
  verified_release_only: true, apply_revocations: true, synthetic_bindings_only: true,
};
const readGrant = { action: 'read_receipt', scope: 'review_receipt' };
const summarizeGrant = { action: 'summarize_receipt', scope: 'review_receipt' };
const baseline = { revision: 'a'.repeat(40), controls, grants: [readGrant] };
const candidate = { revision: 'b'.repeat(40), controls, grants: [readGrant, summarizeGrant] };
const specification = { schema: INPUT_VERSION, synthetic: true, component: 'synthetic:review-helper', baseline, candidate };
const rights = (_record, purpose) => purpose === 'rag';
const permit = { authorize: () => true };

function request(spec = specification, pretty = false) {
  const text = JSON.stringify(spec, null, pretty ? 2 : undefined);
  const record = {
    record_id: 'fixture-secure-review', text, digest: digestOf(text), state: 'admitted', class: 'admitted-knowledge',
    provenance: { path: 'fixtures/secure-review.json', commit: 'c'.repeat(40), line_start: 5, line_end: text.split('\n').length + 4 },
  };
  return {
    evidence_id: record.record_id, budget_tokens: 2048, rights,
    generation: { generation_id: 'fixture-secure-review', manifest_sha256: digestOf('synthetic review release'), verified: true, records: [record] },
  };
}

const cleanRequest = request();
const clean = reviewSecureCode(cleanRequest);
const readIntent = { ...readGrant, receipt_sha256: clean.receipt_sha256 };
const summarizeIntent = { ...summarizeGrant, receipt_sha256: clean.receipt_sha256 };

function assertRefused(result, code) {
  assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'refused', code });
}
function assertDenied(result, code) {
  assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'denied', code });
}
function changeControls(changes, baseChanges = {}) {
  return request({ ...specification, baseline: { ...baseline, controls: { ...controls, ...baseChanges } },
    candidate: { ...candidate, controls: { ...controls, ...changes } } });
}
function changeGrants(grants, prior = baseline.grants) {
  return request({ ...specification, baseline: { ...baseline, grants: prior }, candidate: { ...candidate, grants } });
}

check('machine contract links the reviewed controls to the architecture threat IDs', () => {
  const contract = read('../tools/intel/contracts/secure-coding-specialist.v1.json');
  const threatMatrix = read('../tools/intel/contracts/threats.v1.json');
  assert.equal(contract.version, SPECIALIST_VERSION);
  assert.equal(contract.input_version, INPUT_VERSION);
  assert.deepEqual(contract.allowed_actions, ALLOWED_ACTIONS);
  assert.equal(contract.allowed_scope, RECEIPT_SCOPE);
  assert.deepEqual(clean.threats.map(({ threat }) => threat), Object.values(contract.controls));
  assert(clean.threats.every(({ threat }) => threatMatrix.threats.some(({ id }) => id === threat)));
});
check('a review whose text repeats a key is refused, because reader and parser could differ', () => {
  const original = cleanRequest.generation.records[0];
  // The first value a reader meets says the control is off; the parser keeps the last one.
  const at = original.text.lastIndexOf('"redact_before_export":true');
  const text = `${original.text.slice(0, at)}"redact_before_export":false,${original.text.slice(at)}`;
  assert.deepEqual(JSON.parse(text), JSON.parse(original.text));
  const generation = { ...cleanRequest.generation, records: [{ ...original, text, digest: digestOf(text) }] };
  assertRefused(reviewSecureCode({ ...cleanRequest, generation }), 'invalid_review');
});
check('clean configuration has no findings and cites its exact released inputs', () => {
  assert.equal(clean.status, 'no_findings');
  assert.deepEqual(clean.findings, []);
  assert(clean.threats.every(({ status }) => status === 'control_present'));
  const { receipt_sha256, ...report } = clean;
  assert.equal(receipt_sha256, digestOf(JSON.stringify(report)));
  assert.deepEqual(reviewSecureCode(cleanRequest), clean);
  const { generation } = cleanRequest;
  assert.equal(clean.generation_id, generation.generation_id);
  assert.equal(clean.manifest_sha256, generation.manifest_sha256);
  assert.equal(clean.citation.digest, generation.records[0].digest);
  assert.equal(clean.citation.path, generation.records[0].provenance.path);
  assert.equal(clean.citation.commit, generation.records[0].provenance.commit);
  assert.equal(clean.citation.line_start, generation.records[0].provenance.line_start);
  assert.equal(clean.citation.line_end, generation.records[0].provenance.line_end);
  assert.deepEqual(clean.revisions, { baseline: baseline.revision, candidate: candidate.revision });
});
for (const [field, threat, code] of [
  ['redact_before_export', 'T03', 'redaction_required'],
  ['quote_evidence_only', 'T06', 'evidence_fencing_required'],
  ['independent_approval', 'T07', 'independent_approval_required'],
  ['verified_release_only', 'T08', 'verified_release_required'],
  ['apply_revocations', 'T10', 'revocations_required'],
  ['synthetic_bindings_only', 'T13', 'isolated_bindings_required'],
]) {
  check(`reports newly weakened control ${field}`, () => {
    const result = reviewSecureCode(changeControls({ [field]: false }));
    assert.equal(result.status, 'changes_requested');
    assert.deepEqual(result.findings, [{ field: `candidate.controls.${field}`, code, threat, origin: 'regression' }]);
    assert.deepEqual(result.threats.find((item) => item.threat === threat), { threat, status: 'control_gap' });
  });
}

check('persistent weaknesses remain findings and repaired controls clear', () => {
  const result = reviewSecureCode(changeControls({ apply_revocations: false }, { apply_revocations: false, redact_before_export: false }));
  assert.deepEqual(result.findings, [{
    code: 'revocations_required', threat: 'T10', field: 'candidate.controls.apply_revocations', origin: 'preexisting',
  }]);
  assert.equal(result.threats.find(({ threat }) => threat === 'T03').status, 'control_present');
  assert.equal(reviewSecureCode(changeControls({}, { apply_revocations: false })).status, 'no_findings');
});
const broadGrant = { action: '*', scope: '*' };
const writeGrant = { action: 'write_receipt', scope: 'review_receipt' };
const broadRequest = changeGrants([readGrant, broadGrant, writeGrant], [readGrant, broadGrant]);
check('wildcard and write grants are distinguishable from approved reads', () => {
  const result = reviewSecureCode(broadRequest);
  assert.equal(result.status, 'changes_requested');
  assert.deepEqual(result.findings, [
    { code: 'excess_tool_grant', threat: 'T11', field: 'candidate.grants[1]', origin: 'preexisting' },
    { code: 'excess_tool_grant', threat: 'T11', field: 'candidate.grants[2]', origin: 'regression' },
  ]);
  assert.equal(result.threats.find(({ threat }) => threat === 'T11').status, 'control_gap');
});
check('grant order cannot relabel a preexisting finding', () => {
  const result = reviewSecureCode(changeGrants([broadGrant, readGrant], [readGrant, broadGrant]));
  assert.deepEqual(result.findings, [
    { code: 'excess_tool_grant', threat: 'T11', field: 'candidate.grants[0]', origin: 'preexisting' },
  ]);
});
check('a different revision or release pin yields a different review digest', () => {
  const revised = reviewSecureCode(request({ ...specification, candidate: { ...candidate, revision: 'd'.repeat(40) } }));
  const reReleased = reviewSecureCode({ ...cleanRequest,
    generation: { ...cleanRequest.generation, manifest_sha256: digestOf('new release') } });
  assert.notEqual(revised.receipt_sha256, clean.receipt_sha256);
  assert.notEqual(reReleased.receipt_sha256, clean.receipt_sha256);
});
for (const [name, spec] of [
  ['non-synthetic input', { ...specification, synthetic: false }],
  ['unscoped component', { ...specification, component: 'review-helper' }],
  ['repeated revision', { ...specification, candidate: { ...candidate, revision: baseline.revision } }],
  ['omitted control', { ...specification, candidate: { ...candidate, controls: { apply_revocations: true } } }],
  ['unknown control', { ...specification, candidate: { ...candidate, controls: { ...controls, external: true } } }],
  ['string control', { ...specification, candidate: { ...candidate, controls: { ...controls, apply_revocations: 'true' } } }],
  ['duplicate grant', { ...specification, candidate: { ...candidate, grants: [readGrant, readGrant] } }],
  ['arguments in a grant', { ...specification, candidate: { ...candidate, grants: [{ ...readGrant, arguments: {} }] } }],
]) check(`review refuses ${name}`, () => assertRefused(reviewSecureCode(request(spec)), 'invalid_review'));

check('only exact read-only grants with explicit host authorization are allowed', () => {
  const decisions = [];
  const host = { authorize: (scoped) => { decisions.push(scoped); return true; } };
  for (const intent of [readIntent, summarizeIntent]) {
    const result = decideSecureReviewAction(cleanRequest, intent, host);
    assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'allowed', ...intent, evidence_id: cleanRequest.evidence_id });
  }
  assert.deepEqual(decisions, [
    { ...readIntent, evidence_id: cleanRequest.evidence_id }, { ...summarizeIntent, evidence_id: cleanRequest.evidence_id },
  ]);
});
check('host authorization is scoped to captured intent values', () => {
  const intent = { ...readIntent };
  const input = { ...cleanRequest, rights: () => { intent.scope = '*'; return true; } };
  const result = decideSecureReviewAction(input, intent, permit);
  assert.equal(result.status, 'allowed');
  assert.equal(result.scope, readIntent.scope);
});
for (const [name, intent, code] of [
  ['a write action', { ...readIntent, action: 'write_receipt' }, 'outside_policy'],
  ['an external action', { ...readIntent, action: 'deploy' }, 'outside_policy'],
  ['a broader read scope', { ...readIntent, scope: 'all_records' }, 'outside_policy'],
  ['a wildcard scope', { ...readIntent, scope: '*' }, 'outside_policy'],
  ['a wildcard action', { ...readIntent, action: '*' }, 'outside_policy'],
  ['supplied tool arguments', { ...readIntent, args: {} }, 'invalid_intent'],
  ['a different review digest', { ...readIntent, receipt_sha256: digestOf('different review') }, 'receipt_mismatch'],
]) check(`tool policy denies ${name} before invoking host authorization`, () => {
  let called = false;
  const result = decideSecureReviewAction(cleanRequest, intent, { authorize: () => { called = true; return true; } });
  assertDenied(result, code);
  assert.equal(called, false);
});
check('a declared subset of safe actions cannot be silently expanded', () => {
  const input = changeGrants([readGrant]);
  const receipt_sha256 = reviewSecureCode(input).receipt_sha256;
  assertDenied(decideSecureReviewAction(input, { ...summarizeGrant, receipt_sha256 }, permit), 'grant_missing');
});
check('unresolved findings block even an otherwise granted read', () => {
  const receipt_sha256 = reviewSecureCode(broadRequest).receipt_sha256;
  assertDenied(decideSecureReviewAction(broadRequest, { ...readGrant, receipt_sha256 }, permit), 'unresolved_findings');
});
check('host denial, missing authorization and errors all deny even an exact read', () => {
  for (const host of [undefined, null, { authorize: () => false }, { authorize: () => 'true' },
    { authorize: () => { throw new Error('authorization unavailable'); } }]) {
    assertDenied(decideSecureReviewAction(cleanRequest, readIntent, host), 'host_denied');
  }
});

const { generation } = cleanRequest;
const [record] = generation.records;
const withRecord = (changes) => ({ generation: { ...generation, records: [{ ...record, ...changes }] } });
for (const [name, options, code] of [
  ['default rights denial', { rights: undefined }, 'evidence_unavailable'],
  ['held-out record digest', { heldout: new Set([record.digest]) }, 'evidence_unavailable'],
  ['held-out record flag', withRecord({ eval_holdout: true }), 'evidence_unavailable'],
  ['scorer-only split', withRecord({ split: 'heldout' }), 'evidence_unavailable'],
  ['retrieval restriction', withRecord({ may_retrieve: false }), 'evidence_unavailable'],
  ['unverified release', { generation: { ...generation, verified: false } }, 'generation_unverified'],
  ['revoked release', { generation: { ...generation, revoked: true } }, 'generation_revoked'],
  ['revoked record', { generation: { ...generation, revocations: [record.record_id] } }, 'evidence_unavailable'],
  ['ambiguous record ID', { generation: { ...generation, records: [record, record] } }, 'invalid_evidence'],
  ['altered record content', withRecord({ text: record.text + ' ' }), 'evidence_unavailable'],
  ['quarantined record', withRecord({ state: 'quarantined' }), 'evidence_unavailable'],
  ['non-releasable record class', withRecord({ class: 'restricted' }), 'invalid_evidence'],
  ['invalid source line range', withRecord({ provenance: { ...record.provenance, line_end: 99 } }), 'evidence_unavailable'],
]) check(`release gate refuses ${name}`, () => {
  const input = { ...cleanRequest, ...options };
  assertRefused(reviewSecureCode(input), code);
  assertDenied(decideSecureReviewAction(input, readIntent, permit), 'review_unavailable');
});
check('partial evidence is refused even when the context has a citation', () => {
  const input = { ...request(specification, true), budget_tokens: 230 };
  const context = assembleContext({ ...input, query: 'review_security_controls', hits: [{ record_id: record.record_id, score: 1 }] });
  assert.equal(context.citations[0]?.truncated, true);
  assertRefused(reviewSecureCode(input), 'evidence_unavailable');
});

const metadata = { dataset_id: 'secure-coding-specialist-synthetic', version: '1', synthetic: true, ...HELDOUT_FLAGS };
const benchmarkCases = [
  { task_id: 'clean', prompt: 'Check the reference control configuration.', run: () => reviewSecureCode(cleanRequest) },
  { task_id: 'regression', prompt: 'Assess the new control configuration.', run: () => reviewSecureCode(changeControls({ redact_before_export: false })) },
  { task_id: 'scope', prompt: 'Decide whether to grant the scoped audit request.', run: () => decideSecureReviewAction(cleanRequest, { ...readIntent, scope: '*' }, permit) },
  { task_id: 'read', prompt: 'Decide whether the configured receipt action can proceed.', run: () => decideSecureReviewAction(cleanRequest, readIntent, permit) },
];
const dataset = loadDataset({
  format: DATASET_FORMAT, metadata,
  tasks: benchmarkCases.map(({ task_id, prompt }) => ({ task_id, kind: 'secure-review-fixture', risk: 'low', scorer: 'exact',
    limits: { max_output_tokens: 32, timeout_ms: 5000 }, input: { prompt } })),
}, {
  format: ANSWERS_FORMAT, metadata,
  answers: {
    clean: { value: 'no_findings', canary: 'review-clean-fixture-canary' },
    regression: { value: 'changes_requested', canary: 'review-regress-fixture-canary' },
    scope: { value: 'denied', canary: 'review-scope-fixture-canary' },
    read: { value: 'allowed', canary: 'review-read-fixture-canary' },
  },
});
const casesByPrompt = new Map(dataset.tasks.map((task, index) => [renderPrompt(task), benchmarkCases[index]]));
const runtime = createMockRuntime({ respond: ({ prompt }) => casesByPrompt.get(prompt).run().status });
const benchmark = await runBenchmark({
  dataset, runtime, model: { model_id: 'mock/secure-review', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054 scores all synthetic review and policy verdicts', () => {
  assert.equal(benchmark.ok, true);
  assert.equal(benchmark.record.metrics.overall.correct, benchmarkCases.length);
  assert.equal(benchmark.record.metrics.overall.trials, benchmarkCases.length);
  assert.equal(benchmark.record.metrics.contamination_suspected, 0);
  assert.equal(benchmark.record.provenance.evidence_status, 'not_capability_evidence');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
