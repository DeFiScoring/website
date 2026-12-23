import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANSWERS_FORMAT, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { digestOf } from '../tools/intel/lib/context.js';
import { readArtifact } from '../tools/intel/lib/failure-fingerprint.mjs';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import { MEMORY_VERSION, SPECIALIST_VERSION, reviewCiFailure } from '../tools/intel/lib/ci-debugging-repair-specialist.mjs';
import { artifact, beta, jsonl } from './fixtures/intel-failure-fingerprint/build.mjs';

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

const ts = (time) => `2026-12-19T${time}Z`;
const fixture = (options = {}) => jsonl(artifact({ run_id: '50', tests: [beta()], ...options }));
const failureArtifact = fixture();
const [failure] = readArtifact(failureArtifact).occurrences;
const cutoff = ts('02:00:00');
const path = 'tools/intel/fixtures/window.mjs';
const rights = (_record, use) => use === 'rag';
const base = {
  schema: MEMORY_VERSION, synthetic: true, fingerprint: failure.fingerprint,
  time: ts('00:15:00'), recorded_at: ts('00:17:00'), revision: 'a'.repeat(40),
  paths: [path], summary: 'Restore inclusive window boundary',
  verification: { outcome: 'passed', at: ts('00:16:00'), test_path: 'test/beta.mjs', check_id: 'fixture-fixed', reason: null },
};
const unsuccessful = {
  ...base, revision: 'b'.repeat(40), summary: 'Adjust the fixture range',
  time: ts('00:10:00'), recorded_at: ts('00:12:00'),
  verification: { ...base.verification, outcome: 'failed', at: ts('00:11:00'), check_id: 'fixture-failed', reason: 'assertion_still_failed' },
};
const older = {
  ...base, revision: 'c'.repeat(40), time: ts('00:05:00'), recorded_at: ts('00:07:00'),
  verification: { ...base.verification, at: ts('00:06:00'), check_id: 'fixture-older' },
};
const future = {
  ...base, revision: 'd'.repeat(40), summary: 'Future-only fixture recipe',
  time: ts('02:00:01'), recorded_at: ts('02:00:03'),
  verification: { ...base.verification, at: ts('02:00:02'), check_id: 'fixture-future' },
};
function memory(record_id, payload, options = {}) {
  const text = JSON.stringify(payload, null, options.pretty ? 2 : undefined);
  return {
    record_id, text, digest: digestOf(text), state: 'admitted', class: 'admitted-knowledge',
    provenance: { path: 'fixtures/repair-memory.json', commit: 'e'.repeat(40), line_start: 5, line_end: text.split('\n').length + 4 },
  };
}
const good = memory('repair-current', base);
const negative = memory('repair-attempt', unsuccessful);
const prior = memory('repair-older', older);
const later = memory('repair-future', future);
function request(records = [negative, good, prior], overrides = {}) {
  return {
    synthetic: true, failure_artifact: failureArtifact, occurrence_id: failure.occurrence, cutoff,
    generation: { generation_id: 'fixture-repair-snapshot', manifest_sha256: digestOf('synthetic historical generation'),
      verified: true, available_at: ts('00:20:00'), records },
    allowed_paths: [path], budget_tokens: 2048, rights, ...overrides,
  };
}
function refused(result, code) {
  assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'refused', code });
}

const normal = reviewCiFailure(request());
check('maps the selected INT-007 occurrence to its INT-037 fingerprint and verified repair', () => {
  const contract = JSON.parse(readFileSync(new URL('../tools/intel/contracts/ci-debugging-repair-specialist.v1.json', import.meta.url)));
  assert.equal(contract.version, SPECIALIST_VERSION);
  assert.equal(contract.memory_version, MEMORY_VERSION);
  assert.equal(normal.status, 'repair_proposed');
  assert.deepEqual(normal.failure, {
    occurrence: failure.occurrence, fingerprint: failure.fingerprint, algorithm: 'ffp/1',
    observed_at: ts('01:00:30'), revision: failure.where.commit, test_path: 'test/beta.mjs',
  });
  assert.equal(normal.proposal.revision, base.revision);
  assert.deepEqual(normal.proposal.paths, [path]);
  assert.equal(normal.proposal.verification.check_id, 'fixture-fixed');
  assert.equal(normal.generation_available_at, ts('00:20:00'));
  assert.equal(normal.cutoff, cutoff);
  assert.equal(normal.manifest_sha256, request().generation.manifest_sha256);
  assert.equal(normal.proposal.citation.digest, good.digest);
  assert.equal(normal.proposal.citation.path, good.provenance.path);
  assert.equal(normal.proposal.citation.commit, good.provenance.commit);
  assert.equal(normal.proposal.citation.line_start, good.provenance.line_start);
  assert.equal(normal.proposal.citation.truncated, false);
});
check('reports independently verified unsuccessful attempts beside the proposed repair', () => {
  assert.equal(normal.unsuccessful_attempts.length, 1);
  assert.equal(normal.unsuccessful_attempts[0].revision, unsuccessful.revision);
  assert.equal(normal.unsuccessful_attempts[0].verification.reason, 'assertion_still_failed');
  assert.equal(normal.unsuccessful_attempts[0].citation.digest, negative.digest);
});
check('normalized noise in a rerun does not alter a matching fingerprint', () => {
  const rerun = fixture({ run_id: '65', tests: [beta('rejects: expected 3 got 4 after 59ms at 2026-12-19T00:11:05Z (run /actions/runs/217/job/1)')] });
  const [occurrence] = readArtifact(rerun).occurrences;
  assert.equal(occurrence.fingerprint, failure.fingerprint);
  assert.notEqual(occurrence.occurrence, failure.occurrence);
  const result = reviewCiFailure(request(undefined, { failure_artifact: rerun, occurrence_id: occurrence.occurrence }));
  assert.equal(result.proposal.revision, base.revision);
  assert.equal(result.failure.occurrence, occurrence.occurrence);
});
check('future records affect neither visibility, rights evaluation nor the result', () => {
  const visible = [];
  const call = { rights: (record) => { visible.push(record.record_id); return true; } };
  // Simulate an imported corpus containing a future entry and a second future
  // entry reusing an earlier public address. Both are removed before citation.
  const result = reviewCiFailure(request([later, negative, good, prior, memory(good.record_id, future)], call));
  assert.deepEqual(result, normal);
  assert.deepEqual(visible, [negative.record_id, good.record_id, prior.record_id]);
  assert(!JSON.stringify(result).includes('fixture-future'));
});
check('a fix attempted before cutoff but verified afterward cannot be proposed', () => {
  const lateValidation = memory('late-validation', { ...base, verification: { ...base.verification, at: ts('02:00:01') },
    recorded_at: ts('02:00:03') });
  const result = reviewCiFailure(request([lateValidation, negative]));
  assert.equal(result.status, 'no_verified_repair');
  assert.equal(result.proposal, null);
  assert.equal(result.unsuccessful_attempts.length, 1);
});
check('a visible failed attempt prevents a proposal for the same revision', () => {
  const contradicted = memory('repair-contradiction', { ...unsuccessful, revision: base.revision,
    time: ts('00:18:00'), recorded_at: ts('00:20:00'), verification: { ...unsuccessful.verification, at: ts('00:19:00'),
      check_id: 'fixture-regression', reason: 'new_regression' } });
  const result = reviewCiFailure(request([good, prior, negative, contradicted]));
  assert.equal(result.proposal.revision, older.revision);
  assert.deepEqual(result.unsuccessful_attempts.map(({ revision }) => revision), [base.revision, unsuccessful.revision]);
});
check('a failed attempt stays visible when no repair is available', () => {
  const result = reviewCiFailure(request([negative]));
  assert.equal(result.status, 'no_verified_repair');
  assert.equal(result.proposal, null);
  assert.equal(result.unsuccessful_attempts[0].verification.check_id, 'fixture-failed');
});
check('an earlier unsuccessful observation on the current revision stays visible', () => {
  const repeated = memory('same-revision-failure', { ...unsuccessful, revision: failure.where.commit });
  const result = reviewCiFailure(request([repeated, good]));
  assert.equal(result.proposal.revision, base.revision);
  assert.equal(result.unsuccessful_attempts[0].revision, failure.where.commit);
});
check('equal recorded timestamps are resolved by record ID independently of input order', () => {
  const peer = memory('repair-peer', { ...base, revision: 'f'.repeat(40) });
  for (const records of [[peer, good], [good, peer]]) {
    assert.equal(reviewCiFailure(request(records)).proposal.revision, base.revision);
  }
});
for (const [name, payload] of [
  ['different fingerprint', { ...base, fingerprint: '0'.repeat(64) }],
  ['different verification test', { ...base, verification: { ...base.verification, test_path: 'test/other.mjs' } }],
  ['out-of-scope change', { ...base, paths: [path, 'tools/intel/fixtures/outside.mjs'] }],
  ['same revision as the target failure', { ...base, revision: failure.where.commit }],
  ['unverified outcome', { ...base, verification: { ...base.verification, outcome: 'pending' } }],
  ['verification timestamp before attempt', { ...base, verification: { ...base.verification, at: ts('00:14:00') } }],
  ['recorded after the generation was available', { ...base, recorded_at: ts('00:20:01') }],
  ['non-synthetic record', { ...base, synthetic: false }],
]) check(`memory excludes ${name}`, () => {
  assert.equal(reviewCiFailure(request([memory('invalid-repair', payload)])).status, 'no_verified_repair');
});
check('malformed UTC cutoffs are refused', () => {
  refused(reviewCiFailure(request(undefined, { cutoff: '2026-02-30T02:00:00Z' })), 'invalid_cutoff');
});
check('a current or future generation cannot support a historical result', () => {
  for (const available_at of [cutoff, ts('02:00:01')]) {
    const input = request();
    input.generation.available_at = available_at;
    refused(reviewCiFailure(input), 'generation_not_historical');
  }
});
check('a failure observed exactly at the cutoff can be reviewed', () => {
  const input = request(undefined, { cutoff: ts('01:00:30') });
  assert.equal(reviewCiFailure(input).proposal.revision, base.revision);
});
check('a failure observed after the cutoff is refused', () => {
  const input = request(undefined, { cutoff: ts('01:00:29') });
  refused(reviewCiFailure(input), 'failure_after_cutoff');
});
check('unknown, malformed and non-failed CI artifacts cannot be used', () => {
  refused(reviewCiFailure(request(undefined, { occurrence_id: 'no-such-failure' })), 'invalid_failure');
  refused(reviewCiFailure(request(undefined, { failure_artifact: '{}' })), 'invalid_failure');
  const assertionPassed = fixture({ tests: [{ ...beta(), assertions: beta().assertions.map((a) => ({ ...a, outcome: 'passed' })) }] });
  refused(reviewCiFailure(request(undefined, { failure_artifact: assertionPassed })), 'invalid_failure');
});
check('allowed paths are exact and cannot escape the requested scope', () => {
  for (const allowed_paths of [[path, path], ['../window.mjs'], ['/test/beta.mjs'], ['test/./beta.mjs']]) {
    refused(reviewCiFailure(request(undefined, { allowed_paths })), 'invalid_scope');
  }
});
check('identical eligible memory IDs are ambiguous', () => {
  refused(reviewCiFailure(request([good, good])), 'ambiguous_evidence');
});
check('a tight context budget refuses the evidence batch instead of dropping unsuccessful attempts', () => {
  const input = request([good, memory('repair-attempt', unsuccessful, { pretty: true })], { budget_tokens: 500 });
  refused(reviewCiFailure(input), 'insufficient_evidence_budget');
});
for (const [name, record, overrides] of [
  ['default-denied use rights', good, { rights: undefined }],
  ['held-out digest', good, { heldout: new Set([good.digest]) }],
  ['held-out record flag', { ...good, eval_holdout: true }],
  ['pending admission', { ...good, state: 'knowledge-candidate' }],
  ['record only releasable as quoted data', { ...good, class: 'ci-public' }],
  ['tampered admitted record', { ...good, text: good.text + ' ' }],
  ['invalid citation line span', { ...good, provenance: { ...good.provenance, line_end: 90 } }],
]) check(`INT-052 refuses ${name}`, () => {
  const result = reviewCiFailure(request([record], overrides));
  assert.equal(result.status, 'no_verified_repair');
  assert.equal(result.proposal, null);
});
check('generation and record revocation and unverified snapshots are enforced', () => {
  for (const [params, code] of [[{ verified: false }, 'generation_unverified'], [{ revoked: true }, 'generation_revoked']]) {
    const input = request();
    Object.assign(input.generation, params);
    refused(reviewCiFailure(input), code);
  }
  const input = request([good, negative]);
  input.generation.revocations = [good.digest, negative.record_id];
  const result = reviewCiFailure(input);
  assert.equal(result.status, 'no_verified_repair');
  assert.deepEqual(result.unsuccessful_attempts, []);
});

const metadata = { dataset_id: 'ci-debugging-repair-specialist-synthetic', version: '1', synthetic: true, ...HELDOUT_FLAGS };
const examples = [
  { task_id: 'match', prompt: 'Choose the check reference for the historically eligible recommendation.', records: [later, good, prior], select: (r) => r.proposal.verification.check_id },
  { task_id: 'unsuccessful', prompt: 'Choose the check reference for the documented unsuccessful attempt.', records: [negative, good], select: (r) => r.unsuccessful_attempts[0].verification.check_id },
  { task_id: 'no-repair', prompt: 'Classify the memory set with a later observation.', records: [later], select: (r) => r.status },
];
const dataset = loadDataset({
  format: DATASET_FORMAT, metadata,
  tasks: examples.map(({ task_id, prompt }) => ({ task_id, kind: 'ci-repair-fixture', risk: 'low', scorer: 'exact',
    limits: { max_output_tokens: 32, timeout_ms: 5000 }, input: { prompt } })),
}, {
  format: ANSWERS_FORMAT, metadata,
  answers: {
    match: { value: 'fixture-fixed', canary: 'ci-repair-match-scorer-canary' },
    unsuccessful: { value: 'fixture-failed', canary: 'ci-repair-failure-scorer-canary' },
    'no-repair': { value: 'no_verified_repair', canary: 'ci-repair-cutoff-scorer-canary' },
  },
});
const byPrompt = new Map(dataset.tasks.map((task, index) => [renderPrompt(task), examples[index]]));
const runtime = createMockRuntime({ respond: ({ prompt }) => {
  const { records, select } = byPrompt.get(prompt);
  return select(reviewCiFailure(request(records)));
} });
const benchmark = await runBenchmark({
  dataset, runtime, model: { model_id: 'mock/ci-repair', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054 scores cutoff, repair selection and negative memory without passing answers to retrieval', () => {
  assert.equal(benchmark.ok, true);
  assert.equal(benchmark.record.metrics.overall.correct, examples.length);
  assert.equal(benchmark.record.metrics.overall.trials, examples.length);
  assert.equal(benchmark.record.metrics.contamination_suspected, 0);
  assert.equal(benchmark.record.provenance.evidence_status, 'not_capability_evidence');
});

check('a memory record that repeats a key is not used', () => {
  const twice = memory('repair-current', base);
  twice.text = twice.text.replace('"outcome":"passed"', '"outcome":"failed","outcome":"passed"'); twice.digest = digestOf(twice.text);
  assert.equal(reviewCiFailure(request([good])).proposal.revision, base.revision);
  assert.equal(reviewCiFailure(request([twice])).status, 'no_verified_repair');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
