// INT-055: synthetic repository facts and an offline held-out benchmark.
import fs from 'node:fs';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import {
  COMPREHENSION_VERSION, QUESTION_RELATIONS, comprehendRepository,
} from '../tools/intel/lib/repository-comprehension.js';

let passed = 0;
let failed = 0;
function check(name, ok) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
}

const repository = 'fixture/atlas';
const commit = '7'.repeat(40);
const pin = { repository, commit };
const readJson = (path) => JSON.parse(fs.readFileSync(new URL(path, import.meta.url), 'utf8'));

function record(record_id, kind, subject, relation, target_path, path, line_start, text) {
  return {
    record_id, digest: digestOf(text), state: 'admitted', class: 'admitted-knowledge', text,
    provenance: { ...pin, path, line_start, line_end: line_start + text.split('\n').length - 1 },
    repository_fact: { kind, subject, relation, target_path },
  };
}

const architecture = record('atlas-arch', 'architecture', 'atlas', 'entry-point', 'src/atlas/index.js',
  'docs/components.md', 7, 'Atlas starts in src/atlas/index.js.');
const symbol = record('chart-value', 'symbol', 'chartValue', 'definition', 'src/atlas/value.js',
  'src/atlas/value.js', 31, 'export function chartValue(point) {\n  return point.value;\n}');
const direct = record('format-consumer', 'change-impact', 'src/atlas/format.js', 'direct-dependent', 'src/atlas/report.js',
  'src/atlas/report.js', 44, "import { formatCell } from './format.js';");
const withdrawn = record('preview-withdrawn', 'symbol', 'chartPreview', 'definition', 'src/atlas/preview.js',
  'src/atlas/preview.js', 21, 'export const chartPreview = [];');
const records = [architecture, symbol, direct, withdrawn];
const generation = {
  generation_id: 'fixture-release', manifest_sha256: digestOf('fixture manifest'), verified: true,
  revocations: [withdrawn.record_id], records,
};
const hits = (rows) => rows.map(({ record_id }, i) => ({ record_id, score: 100 - i }));
const rights = (_record, use) => use === 'rag';
const run = (kind, subject, options = {}) => comprehendRepository({
  question: { ...pin, kind, subject }, generation, hits: hits(records), budget_tokens: 1024, rights, ...options,
});
const abstained = (result, reason = 'no_citable_evidence') => result.status === 'abstained' && result.reason === reason
  && result.findings.length === 0 && result.citations.length === 0;

const contract = readJson('../tools/intel/contracts/repository-comprehension.v1.json');
check('contract version and supported relations agree with the module', contract.version === COMPREHENSION_VERSION
  && JSON.stringify(contract.question_relations) === JSON.stringify(QUESTION_RELATIONS));

const entry = run('architecture', 'atlas');
check('architecture returns the entry-point path backed by its source citation', entry.status === 'answered'
  && entry.findings.length === 1 && entry.findings[0].relation === 'entry-point'
  && entry.findings[0].target_path === 'src/atlas/index.js' && entry.citations[0].path === 'docs/components.md');
const definition = run('symbol', 'chartValue');
const cite = definition.citations[0];
check('symbol cites the exact repository, commit, digest and complete definition range', definition.status === 'answered'
  && cite.repository === repository && cite.commit === commit && cite.digest === symbol.digest
  && cite.path === 'src/atlas/value.js' && cite.line_start === 31 && cite.line_end === 33 && !cite.truncated
  && definition.findings[0].citation_id === cite.cid);
check('identical requests return identical findings and citations', JSON.stringify(definition) === JSON.stringify(run('symbol', 'chartValue')));

const indirect = record('report-consumer', 'change-impact', 'src/atlas/report.js', 'direct-dependent', 'src/atlas/dashboard.js',
  'src/atlas/dashboard.js', 19, "import { reportRow } from './report.js';");
const impactRows = [...records, indirect];
const impact = run('change-impact', 'src/atlas/format.js', { generation: { ...generation, records: impactRows }, hits: hits(impactRows) });
check('impact returns the importer and never infers a second hop', impact.status === 'answered'
  && impact.findings.length === 1 && impact.findings[0].relation === 'direct-dependent'
  && impact.findings[0].target_path === 'src/atlas/report.js' && impact.citations[0].line_start === 44);
check('impact facts must cite the importing file', abstained(run('change-impact', 'src/atlas/format.js', {
  generation: { ...generation, records: [{ ...direct, repository_fact: { ...direct.repository_fact, target_path: 'src/other.js' } }] },
})));

check('missing symbol abstains with no citations', abstained(run('symbol', 'emptySlot')));
check('a null request abstains', abstained(comprehendRepository(null), 'invalid_question'));
check('an unranked record is never substituted for missing evidence', abstained(run('symbol', 'chartValue', { hits: [] })));
check('a branch name cannot substitute for an exact commit',
  abstained(run('symbol', 'chartValue', { question: { ...pin, commit: 'main', kind: 'symbol', subject: 'chartValue' } }), 'invalid_question'));
check('an unsupported question kind abstains',
  abstained(run('unsupported', 'chartValue'), 'invalid_question'));
check('an absolute impact path is refused', abstained(run('change-impact', '/src/atlas/format.js'), 'invalid_question'));

for (const [field, value] of [['commit', '8'.repeat(40)], ['repository', 'fixture/other']]) {
  const other = { ...symbol, provenance: { ...symbol.provenance, [field]: value } };
  check(`cannot borrow a citation from another ${field}`, abstained(run('symbol', 'chartValue', {
    generation: { ...generation, records: [other] },
  })));
}
check('release verification is required', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, verified: false },
}), 'generation_unverified'));
check('a revoked release is refused', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, revoked: true },
}), 'generation_revoked'));
check('duplicate record identities refuse an ambiguous generation', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, records: [...records, symbol] },
}), 'invalid_generation'));
check('a malformed revocation list is refused', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, revocations: symbol.record_id },
}), 'invalid_generation'));
check('revoked records cannot supply a finding', abstained(run('symbol', 'chartPreview')));
check('revocation by digest excludes a previously citable match', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, revocations: [symbol.digest] },
})));
check('quarantined source is excluded', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, records: [{ ...symbol, state: 'quarantined' }] },
})));
check('retrieval rights default to denial', abstained(run('symbol', 'chartValue', { rights: undefined })));
check('held-out evidence is excluded', abstained(run('symbol', 'chartValue', { heldout: new Set([symbol.digest]) })));
check('a changed excerpt cannot use the original digest', abstained(run('symbol', 'chartValue', {
  generation: { ...generation, records: [{ ...symbol, text: 'export const chartValue = 0;' }] },
})));
check('a budget below the frame refuses assembly', abstained(run('symbol', 'chartValue', {
  budget_tokens: 1,
}), 'budget_too_small'));
const long = record(symbol.record_id, 'symbol', 'chartValue', 'definition', symbol.provenance.path,
  symbol.provenance.path, 1, Array.from({ length: 32 }, (_, i) => `const fixture${i} = ${i};`).join('\n'));
const tightGeneration = { ...generation, records: [long] };
const tightContext = assembleContext({ query: 'chartValue', generation: tightGeneration, hits: hits([long]), budget_tokens: 250, rights });
check('an excerpt that fits only after truncation cannot support a finding', tightContext.citations[0]?.truncated
  && abstained(run('symbol', 'chartValue', { generation: tightGeneration, budget_tokens: 250 })));

const dataset = loadDataset(
  readJson('./fixtures/intel-repository-comprehension/tasks.json'),
  readJson('./fixtures/intel-repository-comprehension/answers.json'),
);
const questions = new Map(dataset.tasks.map((task) => [renderPrompt(task), task.question]));
const runtime = createMockRuntime({ respond: ({ prompt }) => {
  const { kind, subject } = questions.get(prompt);
  const result = run(kind, subject);
  if (result.status === 'abstained') return 'ABSTAIN';
  return result.citations.map((citation) => `${citation.path}:${citation.line_start}`).join('\n');
} });
const bench = await runBenchmark({
  dataset, runtime, model: { model_id: 'mock/repository-comprehension', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('all three held-out citation tasks cite the expected source', bench.ok
  && bench.record.tasks.filter((task) => task.scorer === 'citation').length === 3
  && bench.record.tasks.filter((task) => task.scorer === 'citation').every((task) => task.trials[0].correct));
check('both held-out missing or withdrawn evidence tasks abstain', bench.ok
  && bench.record.tasks.filter((task) => task.scorer === 'exact').length === 2
  && bench.record.tasks.filter((task) => task.scorer === 'exact').every((task) => task.trials[0].correct));
check('held-out fixture results are not capability evidence', bench.ok && bench.record.metrics.overall.correct === 5
  && bench.record.provenance.measured === false && bench.record.provenance.qualification_eligible === false);

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
