// INT-055: synthetic repository facts and an offline held-out benchmark.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pinnedSnapshot } from '../tools/intel/code/repo-index.mjs';
import { memorySnapshot } from '../tools/intel/code/snapshot.mjs';
import { FACTS_VERSION, repositoryFacts } from '../tools/intel/code/repository-facts.mjs';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import {
  COMPREHENSION_VERSION, QUESTION_RELATIONS, comprehendRepository, factRecordData, releasedFacts,
} from '../tools/intel/lib/repository-comprehension.js';
import { realRelease } from './lib/intel-real-release.mjs';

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

// ---------- malformed input abstains with its reason, one field at a time ----------
{
  const question = { ...pin, kind: 'symbol', subject: 'chartValue' };
  const cases = [
    ['invalid_question', { question: { ...question, repository: 7 } }], ['invalid_question', { question: { ...question, repository: 'atlas' } }],
    ['invalid_question', { question: { ...question, repository: `a/${'b'.repeat(199)}` } }], ['invalid_question', { question: { ...question, commit: [commit] } }],
    ['invalid_question', { question: { ...question, subject: 7 } }], ['invalid_question', { question: { ...question, subject: 'two words' } }],
    ['invalid_question', { question: { ...question, kind: 'change-impact', subject: 'src/../x.js' } }],
    ['invalid_input', { hits: 'all' }], ['invalid_input', { heldout: ['x'] }],
    ['invalid_budget', { budget_tokens: 0 }], ['invalid_budget', { budget_tokens: 1.5 }],
    ['invalid_generation', { generation: null }], ['invalid_generation', { generation: { ...generation, records: 'x' } }],
    ['invalid_generation', { generation: { ...generation, revoked: 'no' } }], ['invalid_generation', { generation: { ...generation, revocations: [''] } }],
    ['invalid_generation', { generation: { ...generation, revocations: [7] } }], ['invalid_generation', { generation: { ...generation, records: [symbol, { ...direct, record_id: '' }] } }],
    ['generation_unverified', { generation: { ...generation, verified: 1 } }],
    ['no_citable_evidence', { hits: [{ record_id: symbol.record_id, score: NaN }, { record_id: 7, score: 1 }] }],
    ...[{ provenance: null }, { provenance: { ...symbol.provenance, path: '../x.js' } }, { provenance: { ...symbol.provenance, line_start: '31' } }, { provenance: { ...symbol.provenance, line_end: null } },
      { text: null }, { text: 'export function chartValue(point) {\r  return point.value;\r}' }, { repository_fact: null }, { repository_fact: { ...symbol.repository_fact, kind: 'architecture' } },
      { repository_fact: { ...symbol.repository_fact, relation: 'dependency' } }, { repository_fact: { ...symbol.repository_fact, target_path: '/x.js' } }]
      .map((over) => ['no_citable_evidence', { generation: { ...generation, records: [{ ...symbol, ...over }] } }]),
  ];
  const got = cases.map(([reason, over]) => {
    try { return abstained(run('symbol', 'chartValue', over), reason) ? null : JSON.stringify([reason, over]).slice(0, 200); } catch (e) { return `${reason}: ${e.message}`; }
  }).filter(Boolean);
  if (got.length) console.log(got.join('\n'));
  check(`${cases.length} malformed inputs each abstain with their reason and never throw`, got.length === 0);
  const self = record('self', 'change-impact', 'src/atlas/format.js', 'direct-dependent', 'src/atlas/format.js', 'src/atlas/format.js', 1, "import { x } from './format.js';");
  check('a file is not its own dependent', abstained(run('change-impact', 'src/atlas/format.js', { generation: { ...generation, records: [self] }, hits: hits([self]) })));
}

// ---------- a fact must be shown by its own excerpt, and nothing is dropped silently ----------
const importLine = "import { formatCell } from './format.js';";
const twin = record('table-consumer', 'change-impact', 'src/atlas/format.js', 'direct-dependent', 'src/atlas/table.js',
  'src/atlas/table.js', 3, importLine);
const twinRows = [direct, twin];
const askImpact = (rows, options = {}) => run('change-impact', 'src/atlas/format.js', { generation: { ...generation, records: rows }, hits: hits(rows), ...options });
const both = askImpact(twinRows);
check('two files with the same import line are both reported, each with its own citation', both.status === 'answered'
  && both.findings.map((f) => f.target_path).sort().join() === 'src/atlas/report.js,src/atlas/table.js'
  && new Set(both.findings.map((f) => f.citation_id)).size === 2
  && both.findings.every((f) => both.citations.find((c) => c.cid === f.citation_id).path === f.target_path)
  && both.omitted.over_budget === 0 && both.omitted.withheld === 0);
check('a revoked twin does not return through its duplicate', askImpact(twinRows, {
  generation: { ...generation, records: twinRows, revocations: [twin.record_id] },
}).findings?.map((f) => f.target_path).join() === 'src/atlas/report.js');
const wide = record('wide-consumer', 'change-impact', 'src/atlas/format.js', 'direct-dependent', 'src/atlas/wide.js',
  'src/atlas/wide.js', 1, `${importLine} // ${'x'.repeat(900)}`);
const partial = askImpact([direct, wide], { budget_tokens: 300 });
check('evidence left out for the budget is counted in the answer', partial.status === 'answered'
  && partial.findings.length === 1 && partial.omitted.over_budget === 1 && partial.omitted.withheld === 0);
const barred = askImpact(twinRows, { rights: (r, use) => use === 'rag' && r.record_id !== twin.record_id });
check('evidence withheld by rights is counted without naming it', barred.findings.length === 1 && barred.omitted.withheld === 1
  && !JSON.stringify(barred).includes('table'));
const mislabel = (base, fact) => ({ generation: { ...generation, records: [{ ...base, repository_fact: { ...base.repository_fact, ...fact } }] } });
check('a symbol fact whose excerpt never names the symbol abstains', abstained(run('symbol', 'otherValue', mislabel(symbol, { subject: 'otherValue' }))));
check('a prefix of a name in the excerpt is not that symbol', abstained(run('symbol', 'chart', mislabel(symbol, { subject: 'chart' }))));
check('an impact fact whose excerpt imports another file abstains', abstained(run('change-impact', 'src/atlas/other.js', mislabel(direct, { subject: 'src/atlas/other.js' }))));
check('an architecture fact whose excerpt never names the target abstains', abstained(run('architecture', 'atlas', mislabel(architecture, { target_path: 'src/atlas/admin.js' }))));

// ---------- facts from a pinned snapshot ----------
// The release step below stands in for INT-025 and INT-027: test only.
const admitForTest = (facts) => facts.map((f) => ({ ...f, state: 'admitted' }));
const releaseOf = (facts) => ({ ...generation, revocations: [], records: admitForTest(facts) });
const ask = (facts, kind, subject, options = {}) => {
  const rows = facts.records.filter((f) => f.repository_fact.kind === kind && f.repository_fact.subject === subject);
  return comprehendRepository({ question: { repository: facts.repository, commit: facts.commit, kind, subject },
    generation: releaseOf(rows), hits: hits(rows), budget_tokens: 200_000, rights, ...options });
};
const files = {
  'src/a/index.js': "import { fee } from '../lib/fee.js';\nimport { x } from './x.js';\nexport const total = (n) => n + fee(n) + x;\n",
  'src/a/x.js': 'export const x = 1;\n',
  'src/lib/fee.js': 'export function fee(n) {\n  return Math.floor(n);\n}\n',
  'eval/heldout/answers.js': "import { fee } from '../../src/lib/fee.js';\nexport const secretAnswer = fee(1);\n",
};
const mini = repositoryFacts(memorySnapshot(commit, files), { repository, components: { a: 'src/a/' } });
check('produced facts are candidates and are refused until something admits them', mini.version === FACTS_VERSION && mini.records.length > 0
  && mini.records.every((r) => r.state === 'candidate')
  && abstained(comprehendRepository({ question: { ...pin, kind: 'symbol', subject: 'fee' }, generation: { ...generation, revocations: [], records: mini.records }, hits: hits(mini.records), budget_tokens: 4096, rights })));
check('produced facts answer all three question kinds', ask(mini, 'symbol', 'fee').findings[0]?.target_path === 'src/lib/fee.js'
  && ask(mini, 'change-impact', 'src/lib/fee.js').findings.map((f) => f.target_path).join() === 'src/a/index.js'
  && ask(mini, 'architecture', 'a').findings.map((f) => f.target_path).join() === 'src/lib/fee.js');
check('held-out files yield no fact', !JSON.stringify(mini).includes('heldout') && !JSON.stringify(mini).includes('secretAnswer'));
for (const [name, call] of [
  ['a branch name', () => repositoryFacts(memorySnapshot('main', files), { repository })],
  ['an edited graph', () => repositoryFacts(memorySnapshot(commit, files), { repository, graph: { ...{}, schema: 'intel.code-graph.v1' } })],
  ['an unscoped repository name', () => repositoryFacts(memorySnapshot(commit, files), { repository: 'atlas' })],
]) {
  let refused = false;
  try { call(); } catch { refused = true; }
  check(`the producer refuses ${name}`, refused);
}

// ---------- the same facts through a real, signed release (INT-025 to INT-029) ----------
{
  // No reviewer role covers a "repository-fact" kind yet (reviewer-authz.v1.json), so a kind that one covers stands in.
  const world = await realRelease(mini.records.map((f) => ({
    record_id: f.record_id, kind: "repair-pattern", title: `${f.repository_fact.kind} ${f.repository_fact.subject}`, data: factRecordData(f),
  })));
  try {
    const idOf = (kind) => mini.records.find((f) => f.repository_fact.kind === kind && ['fee', 'src/lib/fee.js', 'a'].includes(f.repository_fact.subject));
    const askReleased = async (kind, subject, change = (g) => g) => {
      const { ok, generation: g } = await releasedFacts(world.client, hits(mini.records));
      return ok && comprehendRepository({ question: { ...pin, kind, subject }, generation: change(g), hits: hits(mini.records), budget_tokens: 4096, rights });
    };
    const answers = [await askReleased('symbol', 'fee'), await askReleased('change-impact', 'src/lib/fee.js'), await askReleased('architecture', 'a')];
    check('facts from a real signed release answer all three question kinds, with their source', answers.map((a) => a.findings?.map((f) => f.target_path).join()).join('|') === 'src/lib/fee.js|src/a/index.js|src/lib/fee.js'
      && answers.every((a) => a.citations.every((c) => c.commit === commit && c.repository === repository)));
    check('the released record holds the fact its producer wrote', JSON.stringify((await releasedFacts(world.client, hits(mini.records))).generation.records.map((r) => [r.record_id, r.text, r.repository_fact]).sort())
      === JSON.stringify(mini.records.map((r) => [r.record_id, r.text, r.repository_fact]).sort()));
    check('a question about another commit abstains', abstained(await comprehendRepository({ question: { ...pin, commit: '8'.repeat(40), kind: 'symbol', subject: 'fee' },
      generation: (await releasedFacts(world.client, hits(mini.records))).generation, hits: hits(mini.records), budget_tokens: 4096, rights })));
    const some = (await releasedFacts(world.client, [...hits(mini.records.slice(0, 1)), { record_id: 'not_released', score: 1 }])).generation.records;
    check('only the records asked for get their facts', some.length === mini.records.length && some.filter((r) => r.repository_fact).map((r) => r.record_id).join() === mini.records[0].record_id);
    const swapped = { ...world.client, get: async (id) => { const r = await world.client.get(id); return { ...r, hit: { ...r.hit, provenance: { ...r.hit.provenance, object_digest: `sha256:${'0'.repeat(64)}` } } }; } };
    check('a fact read from another version of the record is not attached', (await releasedFacts(swapped, hits(mini.records))).generation.records.every((r) => r.repository_fact === undefined));
    await world.revoke(idOf('symbol').record_id);
    check('a revoked fact is gone at the next question; the others still answer', abstained(await askReleased('symbol', 'fee')) && (await askReleased('change-impact', 'src/lib/fee.js')).status === 'answered');
    const without = await releasedFacts({ contextGeneration: async () => ({ ok: false, reason: 'stale' }) }, []);
    check('no verified generation, no facts', without.ok === false && without.reason === 'stale');
  } finally { world.cleanup(); }
}

// ---------- this repository at HEAD, against an independent oracle ----------
// The oracle uses git and a regular expression, not the graph. Questions cover
// every module under tools/intel, so the counts below have a stated denominator.
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
  // The questions are asked about HEAD, but the code that answers runs from the
  // working tree. During a merge or before a commit the two can differ, and a
  // failure below may then come from that and not from the branch.
  const loose = git('status', '--porcelain', '--', 'tools/intel').trim();
  if (loose) console.log(`  NOTE: tools/intel differs from HEAD in ${loose.split('\n').length} file(s). Commit first, then run this again before reporting a failure.`);
  const snapshot = pinnedSnapshot(root, 'HEAD', { include: ['tools/intel/'] });
  const facts = repositoryFacts(snapshot, { repository: 'DeFiScoring/website' });
  const tracked = new Set(git('ls-tree', '-r', '--name-only', snapshot.commit).trim().split('\n'));
  const modules = snapshot.paths().filter((p) => /\.(mjs|js)$/.test(p));
  const source = new Map(modules.map((p) => [p, git('show', `${snapshot.commit}:${p}`)]));
  const expected = new Map(modules.map((p) => [p, new Set()]));
  for (const [from, text] of source) {
    const code = text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, target] of code.matchAll(/(?:^|[\s;}])(?:import|export)\b[^'"`;]*?['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]/gm)) {
      const to = target && path.posix.join(path.posix.dirname(from), target);
      if (tracked.has(to) && expected.has(to) && to !== from) expected.get(to).add(from);
    }
  }
  let right = 0, cited = 0, valid = 0, answered = 0;
  const wrong = [];
  for (const [target, dependents] of expected) {
    const result = ask(facts, 'change-impact', target);
    const got = (result.findings ?? []).map((f) => f.target_path).sort().join();
    const ok = got === [...dependents].sort().join() && (dependents.size ? result.status === 'answered' : abstained(result));
    if (ok) right++; else wrong.push({ target, got, want: [...dependents].sort().join() });
    if (dependents.size) answered++;
    for (const c of result.citations) {
      cited++;
      const text = source.get(c.path).split('\n').slice(c.line_start - 1, c.line_end).join('\n');
      if (digestOf(text) === c.digest && c.commit === snapshot.commit) valid++;
    }
  }
  if (wrong.length) console.log(JSON.stringify(wrong.slice(0, 5)));
  console.log(`  change impact at ${snapshot.commit.slice(0, 12)}: ${right}/${expected.size} modules match the oracle (${answered} with dependents, ${expected.size - answered} must abstain); ${valid}/${cited} citations verify against git`);
  check('direct dependents of every tools/intel module match an independent scan', modules.length > 100 && answered > 40 && right === expected.size);
  check('every citation reproduces from git at the pinned commit', cited > 100 && valid === cited);
  const names = ['comprehendRepository', 'assembleContext', 'createScheduler', 'reviewSecureCode'];
  check('known symbols resolve to their defining file', names.every((n) => ask(facts, 'symbol', n).findings.length === 1)
    && ask(facts, 'symbol', 'assembleContext').findings[0].target_path === 'tools/intel/lib/context.js');
  check('invented symbols abstain', ['assembleContexts', 'comprehendRepositoryV2', 'deployToProduction'].every((n) => abstained(ask(facts, 'symbol', n))));
}

const dataset = loadDataset(
  readJson('./fixtures/intel-repository-comprehension/heldout/tasks.json'),
  readJson('./fixtures/intel-repository-comprehension/heldout/answers.json'),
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
