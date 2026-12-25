import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build, chunks, update } from '../tools/intel/code/index.mjs';
import { createRetriever } from '../tools/intel/code/retrieve.mjs';
import { makeScope, memorySnapshot } from '../tools/intel/code/snapshot.mjs';
import { canonical, HELDOUT_FLAGS, sha256, runBenchmark } from '../tools/intel/lib/bench.js';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { createStore, ingest } from '../tools/intel/lib/crosswalk.js';
import { HELDOUT_MANIFEST, HELDOUT_TASK, heldoutReferences, openHeldoutDataset, pinHeldoutDataset } from '../tools/intel/lib/heldout-datasets.js';
import { gateHeldoutUse, isHeldoutPath, isHeldoutRecord } from '../tools/intel/lib/heldout-policy.js';
import { createLedger, recordRight, evaluate } from '../tools/intel/lib/rights.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import { defaultPolicy, planLaunch } from '../tools/intel/sandbox/sandbox.mjs';

const read = (file) => readFileSync(new URL(`../tools/intel/${file}`, import.meta.url), 'utf8');
const taskText = read('bench/tasks.synthetic.v1.json');
const answerText = read('bench/answers.synthetic.v1.json');
const tasks = JSON.parse(taskText);
const answers = JSON.parse(answerText);
const firstTask = tasks.tasks[0];
const firstAnswer = answers.answers[firstTask.task_id];
const { manifest, manifest_sha256 } = pinHeldoutDataset(taskText, answerText);
const restricted = heldoutReferences(manifest, manifest_sha256);

const evaluator = { name: 'evaluator', grant: 'read_task' };
const scorer = { name: 'scorer', grant: 'score_dataset' };
const authorize = (principal, scope) => principal.grant === scope.action && scope.manifest_sha256 === manifest_sha256;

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
function open(changes = {}) {
  return openHeldoutDataset({
    manifest, approved_manifest_sha256: manifest_sha256, authorize, readTasks: () => taskText, readAnswers: () => answerText,
    ...changes,
  });
}
const refused = (fn, code) => assert.throws(fn, { code });

check('versioned manifest is reproducible and binds both raw artifact bytes and every canonical task', () => {
  const contract = JSON.parse(read('contracts/heldout-datasets.v1.json'));
  assert.equal(manifest.schema, HELDOUT_MANIFEST);
  assert.equal(manifest.schema, contract.schema);
  assert.equal(contract.runner_task_schema, HELDOUT_TASK);
  assert.deepEqual(JSON.parse(read('bench/manifest.synthetic.v1.json')), { manifest, manifest_sha256 });
  assert.equal(manifest.files.tasks.raw_sha256, sha256(taskText));
  assert.equal(manifest.files.answers.raw_sha256, sha256(answerText));
  assert.equal(manifest.files.tasks.canonical_sha256, sha256(canonical(tasks)));
  assert.equal(manifest.tasks.length, tasks.tasks.length);
  assert.equal(manifest.tasks[0].task_sha256, sha256(canonical(firstTask)));
  assert.equal(manifest_sha256, sha256(canonical(manifest)));
});
check('unauthorized or wrong-purpose calls read neither artifact', () => {
  let taskReads = 0;
  let answerReads = 0;
  const store = open({ readTasks: () => { taskReads++; return taskText; }, readAnswers: () => { answerReads++; return answerText; } });
  refused(() => store.taskForRunner(null, firstTask.task_id), 'access_denied');
  refused(() => store.taskForRunner(scorer, firstTask.task_id), 'access_denied');
  refused(() => store.datasetForScorer(evaluator), 'access_denied');
  refused(() => open({ authorize: undefined }).datasetForScorer(scorer), 'access_denied');
  refused(() => open({ authorize: () => { throw new Error('unavailable'); } }).datasetForScorer(scorer), 'access_denied');
  assert.equal(taskReads, 0);
  assert.equal(answerReads, 0);
});
check('runner task view is bound to the approved version without reading the answer store', () => {
  const store = open({ readAnswers: () => { throw new Error('answer store accessed'); } });
  const packet = store.taskForRunner(evaluator, firstTask.task_id);
  assert.equal(packet.schema, HELDOUT_TASK);
  assert.equal(packet.split, 'heldout');
  assert.equal(packet.task_sha256, manifest.tasks[0].task_sha256);
  assert.equal(packet.dataset_id, manifest.dataset_id);
  assert.equal(packet.version, manifest.version);
  assert.match(packet.prompt, new RegExp(firstTask.input.prompt.slice(0, 10), 'i'));
  assert.deepEqual(Object.keys(packet).sort(), JSON.parse(read('contracts/heldout-datasets.v1.json')).runner_task.sort());
  assert(!JSON.stringify(packet).includes(firstAnswer.canary));
  assert(!JSON.stringify(packet).includes(manifest.files.answers.raw_sha256));
});
check('host authorization is reevaluated on each read and scoped to the precise action', () => {
  const seen = [];
  const store = open({ authorize: (principal, scope) => {
    seen.push(scope);
    return seen.length === 1 && authorize(principal, scope);
  } });
  store.taskForRunner(evaluator, firstTask.task_id);
  refused(() => store.taskForRunner(evaluator, firstTask.task_id), 'access_denied');
  assert.deepEqual(seen[0], { action: 'read_task', dataset_id: manifest.dataset_id, version: manifest.version,
    task_id: firstTask.task_id, manifest_sha256 });
  assert.deepEqual(seen[0], seen[1]);
});
check('scorer access returns the existing INT-054 task and answer interface', () => {
  const dataset = open().datasetForScorer(scorer);
  assert.equal(dataset.dataset_sha256, manifest.files.tasks.canonical_sha256);
  assert.equal(dataset.answers_sha256, manifest.files.answers.canonical_sha256);
  assert.deepEqual(dataset.answerKey.get(firstTask.task_id), firstAnswer);
});
check('unapproved, wrong-version and altered manifests are denied before either reader runs', () => {
  for (const changes of [
    { approved_manifest_sha256: undefined },
    { approved_manifest_sha256: sha256('different approval') },
    { manifest: { ...manifest, version: '2' } },
  ]) refused(() => open(changes), 'manifest_mismatch');
});
check('task and answer files are checked against their own exact byte digests', () => {
  refused(() => open({ readTasks: () => taskText + ' ' }).taskForRunner(evaluator, firstTask.task_id), 'artifact_mismatch');
  refused(() => open({ readAnswers: () => answerText + ' ' }).datasetForScorer(scorer), 'artifact_mismatch');
  refused(() => open({ readTasks: () => answerText }).taskForRunner(evaluator, firstTask.task_id), 'artifact_mismatch');
  refused(() => open({ readAnswers: () => { throw new Error('missing'); } }).datasetForScorer(scorer), 'artifact_unavailable');
});
check('task digest is checked independently from the containing file', () => {
  const modified = structuredClone(manifest);
  modified.tasks[0].task_sha256 = sha256('other task');
  const store = open({ manifest: modified, approved_manifest_sha256: sha256(canonical(modified)), authorize: () => true });
  refused(() => store.taskForRunner(evaluator, firstTask.task_id), 'task_mismatch');
});
check('mutating the original manifest cannot change pins after validation', () => {
  const copy = structuredClone(manifest);
  const store = open({ manifest: copy });
  copy.files.tasks.raw_sha256 = sha256('different artifact');
  copy.tasks[0].task_sha256 = sha256('different task');
  assert.equal(store.taskForRunner(evaluator, firstTask.task_id).task_sha256, manifest.tasks[0].task_sha256);
});
check('republishing edited task bytes changes the file and manifest pins', () => {
  const changed = structuredClone(tasks);
  changed.tasks[0].input.prompt += ' State the file path.';
  const newPin = pinHeldoutDataset(JSON.stringify(changed), answerText);
  assert.notEqual(newPin.manifest_sha256, manifest_sha256);
  assert.notEqual(newPin.manifest.tasks[0].task_sha256, manifest.tasks[0].task_sha256);
  assert.equal(newPin.manifest.tasks[1].task_sha256, manifest.tasks[1].task_sha256);
});
check('packaging rejects both nested answers and cross-task scorer canaries', () => {
  const embedded = structuredClone(tasks);
  embedded.tasks[0].input.expected = 'synthetic fixture';
  refused(() => pinHeldoutDataset(JSON.stringify(embedded), answerText), 'answers_in_task_file');
  const contaminated = structuredClone(tasks);
  contaminated.tasks[1].input.prompt += ' ' + firstAnswer.canary;
  refused(() => pinHeldoutDataset(JSON.stringify(contaminated), answerText), 'heldout_leak');
});
check('packaging rejects mismatched versions and absent holdout flags', () => {
  const wrongVersion = { ...answers, metadata: { ...answers.metadata, version: '2' } };
  refused(() => pinHeldoutDataset(taskText, JSON.stringify(wrongVersion)), 'dataset_mismatch');
  const indexable = { ...tasks, metadata: { ...tasks.metadata, may_index: true } };
  refused(() => pinHeldoutDataset(JSON.stringify(indexable), answerText), 'heldout_flags_missing');
});

const time = '2026-12-19T00:00:00Z';
const xw = createStore();
const ledger = createLedger();
const ordinary = ingest(xw, {
  kind: 'resource', agent_id: 'test', agent_ref: 'ordinary', source: { system: 'synthetic', uri: 'doc://synthetic/ordinary' },
  source_revision: 'r1', content_digest: digestOf('ordinary synthetic training text'), observed_at: time,
}).canonical_id;
for (const use of ['storage', 'indexing', 'rag', 'training']) {
  assert(recordRight(ledger, xw, {
    subject: ordinary, use, state: 'granted', source: 'internal_authored', licence_ref: 'synthetic-license',
    grantor: 'synthetic-owner', valid_from: time, recorded_by: 'synthetic-steward', recorded_at: time,
  }, { authorize: () => true }).ok);
}
const rights = (record, use) => evaluate(ledger, xw, record.ref, use, time);
check('held-out exclusion takes precedence over a real INT-023 grant for training, indexing and retrieval', () => {
  const protectedCopy = { ref: ordinary, digest: digestOf(answerText) };
  assert(restricted.has(protectedCopy.digest));
  for (const use of ['training', 'indexing', 'rag']) {
    assert.equal(evaluate(ledger, xw, ordinary, use, time).permitted, true);
    assert.deepEqual(gateHeldoutUse(protectedCopy, use, { restricted, rights }), { permitted: false, reason: 'heldout_evaluation' });
    assert.equal(gateHeldoutUse({ ref: ordinary }, use, { restricted, rights }).permitted, true);
  }
});
check('eligible material still requires an explicit usage decision', () => {
  assert.deepEqual(gateHeldoutUse({ ref: ordinary }, 'training', { restricted }), { permitted: false, reason: 'rights_unavailable' });
});
check('context excludes held-out metadata, protected paths and digest-matched copies before rights checks', () => {
  const makeRecord = (record_id, text, path) => ({
    record_id, text, digest: digestOf(text), state: 'admitted', class: 'admitted-knowledge',
    provenance: { path, commit: 'a'.repeat(40), line_start: 1, line_end: text.split('\n').length },
  });
  const records = [
    makeRecord('renamed-copy', answerText, 'docs/copied.json'),
    makeRecord('benchmark-path', 'synthetic note', './tools/intel/bench/candidate.json'),
    { ...makeRecord('metadata-flag', 'synthetic example', 'docs/synthetic.txt'), metadata: { ...HELDOUT_FLAGS } },
    makeRecord('ordinary', 'ordinary permitted documentation', 'docs/ordinary.md'),
  ];
  const checked = [];
  const result = assembleContext({
    query: 'documentation', hits: records.map(({ record_id }) => ({ record_id, score: 1 })),
    generation: { generation_id: 'fixture', manifest_sha256: digestOf('release'), verified: true, records },
    heldout: restricted, budget_tokens: 2048,
    rights: (record) => { checked.push(record.record_id); return true; },
  });
  assert.deepEqual(checked, ['ordinary']);
  assert.deepEqual(result.citations.map(({ record_id }) => record_id), ['ordinary']);
  assert.equal(result.excluded.length, 3);
  assert(result.excluded.every(({ reason }) => reason === 'heldout_evaluation'));
  assert(!result.text.includes(firstAnswer.canary));
});
check('known fixture paths are excluded from snapshots and rebuilt indexes, even with a broad include', () => {
  const filename = 'tools/intel/bench/answers.synthetic.v1.json';
  const scope = makeScope({ include: ['', filename] });
  const normal = memorySnapshot('rev-new', { [filename]: answerText, 'docs/handbook.md': 'synthetic handbook' }, scope);
  assert.deepEqual(normal.paths(), ['docs/handbook.md']);
  const legacy = memorySnapshot('rev-new', { [filename]: answerText, 'docs/handbook.md': 'synthetic handbook' },
    { accepts: () => true, maxBytes: 1024 * 1024 });
  const built = build(legacy);
  assert.deepEqual(Object.keys(built.files), ['docs/handbook.md']);
  const renamed = build(memorySnapshot('rev-old', { 'docs/old.json': answerText }));
  renamed.files[filename] = renamed.files['docs/old.json'];
  delete renamed.files['docs/old.json'];
  const rebuilt = update(renamed, legacy);
  assert.deepEqual(rebuilt.delta.deleted, [filename]);
  assert.deepEqual(Object.keys(rebuilt.files), ['docs/handbook.md']);
});
check('retrieval drops legacy held-out files before embedding and filters registered chunks', () => {
  const legacy = build(memorySnapshot('rev', { 'docs/legacy.md': 'retained score reference', 'docs/alias.md': 'synthetic restricted copy',
    'docs/public.md': 'public handbook reference' }));
  const reserved = 'tools/intel/bench/answers.synthetic.v1.json';
  legacy.files[reserved] = legacy.files['docs/legacy.md'];
  delete legacy.files['docs/legacy.md'];
  const restrictedAlias = chunks(legacy).find(({ path }) => path === 'docs/alias.md').digest;
  const embedded = [];
  const retriever = createRetriever({ index: legacy, rights: () => ({ permitted: true }), heldout: new Set([restrictedAlias]),
    embedder: { name: 'fixture', version: '1', embed: (text) => { embedded.push(text); return [1]; } } });
  assert.equal(retriever.excluded.heldout, 2);
  assert.deepEqual(embedded.map((text) => text.trim()), ['public handbook reference']);
  assert.deepEqual(retriever.search('reference', { commit: 'rev', modes: ['lexical'] }).hits.map(({ path }) => path), ['docs/public.md']);
});
check('a prepared INT-061 workspace exposes only the projected task, with answers outside its mount', () => {
  const dir = mkdtempSync('/tmp/intel-heldout-fixture-');
  try {
    const evaluatorDir = join(dir, 'evaluator');
    const runnerDir = join(dir, 'runner');
    mkdirSync(evaluatorDir);
    mkdirSync(runnerDir);
    const answerPath = join(evaluatorDir, 'answers.json');
    writeFileSync(answerPath, answerText);
    const store = open({ readAnswers: () => readFileSync(answerPath, 'utf8') });
    const packet = store.taskForRunner(evaluator, firstTask.task_id);
    writeFileSync(join(runnerDir, 'task.json'), JSON.stringify(packet));
    const policy = defaultPolicy();
    policy.filesystem.workspace = runnerDir;
    const plan = planLaunch(policy, ['/bin/sh', '-c', 'exit 0'], { backend: 'linux-namespaces', mount_root: join(dir, 'root') });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert(plan.argv.includes(runnerDir));
    assert(!plan.argv.includes(evaluatorDir));
    assert.deepEqual(readdirSync(runnerDir), ['task.json']);
    assert(!readFileSync(join(runnerDir, 'task.json'), 'utf8').includes(firstAnswer.canary));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const scorerDataset = open().datasetForScorer(scorer);
let runtimeCalls = 0;
let leakedAtRuntime = false;
const runtime = createMockRuntime({ respond: (input) => {
  runtimeCalls++;
  const received = JSON.stringify(input);
  leakedAtRuntime ||= Object.values(answers.answers).some(({ canary }) => received.includes(canary));
  return 'generic synthetic answer';
} });
const bench = await runBenchmark({
  dataset: scorerDataset, runtime, model: { model_id: 'mock/heldout-restrictions', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054 integration keeps scorer canaries out of runtime requests', () => {
  assert.equal(bench.ok, true);
  assert.equal(runtimeCalls, tasks.tasks.length);
  assert.equal(leakedAtRuntime, false);
  assert.equal(bench.record.provenance.evidence_status, 'not_capability_evidence');
});

check('a repeated key in a task document is refused', () => {
  const text = readFileSync(new URL('../tools/intel/bench/tasks.synthetic.v1.json', import.meta.url), 'utf8');
  assert.throws(() => pinHeldoutDataset(text.replace('"may_index": false', '"may_index": true, "may_index": false'), answerText));
  assert(pinHeldoutDataset(text, answerText));
});
check('every way of marking a record held out is honoured', () => {
  for (const record of [{ may_retrieve: false }, { metadata: { may_retrieve: false } }, { metadata: { eval_holdout: true } }, { metadata: { eval_holdout: 'yes' } }, { split: 'Heldout' }, { metadata: { split: ' HELDOUT ' } }, { path: 'test/fixtures/heldout-eval/x.mjs' }]) assert.equal(isHeldoutRecord(record), true, JSON.stringify(record));
  for (const record of [{}, { may_retrieve: true }, { metadata: { eval_holdout: false, split: 'train' } }, { path: 'worker/lib/heldout-eval.js' }]) assert.equal(isHeldoutRecord(record), false, JSON.stringify(record));
});
check('no checked-in code outside a heldout folder holds scorer answers', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '*.mjs', '*.js'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const inline = /\bvalue:[^\n]{1,80}\bcanary:|\bcanary:[^\n]{1,80}\bvalue:/;
  assert(inline.test("x: { value: '1', canary: 'c' }"));
  // This suite and the loader's own suite make throwaway answers to test refusals.
  const allowed = ['test/intel-heldout-datasets.mjs', 'test/intel-bench.mjs'];
  assert.deepEqual(files.filter((file) => !isHeldoutPath(file) && !allowed.includes(file) && inline.test(readFileSync(join(root, file), 'utf8'))), []);
});
check('no indexed file states a numeric answer of the scored specialist cases', () => {
  const root = new URL('..', import.meta.url).pathname;
  const { answers } = JSON.parse(readFileSync(join(root, 'test/fixtures/intel-specialists/heldout/answers.json'), 'utf8'));
  // Shorter numbers say nothing by themselves.
  const numbers = Object.values(answers).flatMap((cases) => Object.values(cases).map(({ value }) => value)).filter((value) => /^[\d.]{5,}$/.test(value));
  assert(numbers.length >= 4, numbers.join());
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '*.mjs', '*.js', '*.json', '*.md'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const found = [];
  for (const file of files) {
    if (isHeldoutPath(file)) continue;
    let text; try { text = readFileSync(join(root, file), 'utf8'); } catch { continue; } // deleted but not staged
    for (const n of numbers) if (text.includes(n) && new RegExp(`(?<![\\d.])${n.replace('.', '\\.')}(?![\\d.])`).test(text)) found.push(`${file}:${n}`);
  }
  assert.deepEqual(found, []);
});
check('no checked-in document marked may_index:false sits where the index would take it', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '*.json'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const marked = files.filter((file) => {
    try { return JSON.parse(readFileSync(join(root, file), 'utf8'))?.metadata?.may_index === false; } catch { return false; }
  });
  assert(marked.length >= 4, marked.join());
  assert.deepEqual(marked.filter((file) => !isHeldoutPath(file)), []);
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
