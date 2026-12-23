import fs from 'node:fs';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { ANSWERS_FORMAT, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import { INPUT_VERSION, OPERATIONS, SPECIALIST_VERSION, runFinancialRisk } from '../tools/intel/lib/financial-risk-specialist.js';

let passed = 0;
let failed = 0;
function check(name, ok) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
}

const commit = '7'.repeat(40);
const ecl = { pd12: '0.02', lgd: '0.45', ead: '100000', currency: 'USD', rounding: 'half_even' };
const tail = { pnl: [-90, -30, 10, 20], alpha: 0.625, currency: 'USD', horizon_days: 10 };
const pins = { report_hash: digestOf('validation fixture'), policy_hash: digestOf('policy fixture') };
const rights = (_record, use) => use === 'rag';
function record(operation, inputs) {
  const text = JSON.stringify({ schema: INPUT_VERSION, operation, inputs });
  return {
    record_id: 'fixture-risk', digest: digestOf(text), text, state: 'admitted', class: 'admitted-knowledge',
    provenance: { commit, path: 'fixtures/risk.jsonl', line_start: 12, line_end: 12 },
  };
}
function run(operation, inputs, options = {}) {
  const evidence = record(operation, inputs);
  return runFinancialRisk({
    operation, evidence_id: evidence.record_id, budget_tokens: 1024, rights,
    generation: { generation_id: 'synthetic-risk', manifest_sha256: digestOf('fixture release'), verified: true, records: [evidence] },
    ...options,
  });
}
const refused = (result, code) => result.status === 'refused' && result.code === code && !Object.hasOwn(result, 'value');

const contract = JSON.parse(fs.readFileSync(new URL('../tools/intel/contracts/financial-risk-specialist.v1.json', import.meta.url), 'utf8'));
check('contract agrees on operation and input versions', contract.version === SPECIALIST_VERSION
  && contract.input_version === INPUT_VERSION && JSON.stringify(contract.operations) === JSON.stringify(OPERATIONS));

const expectedLoss = run('ecl_12m_receipt', ecl);
check('mandatory ECL fixture: exact 900.00 USD with round-once receipt', expectedLoss.status === 'calculated'
  && expectedLoss.value === '900.00' && expectedLoss.currency === 'USD' && expectedLoss.receipt.rounding.mode === 'half_even');
check('mandatory ECL fixture: effective interest rate discounts end-of-year loss', run('ecl_12m_receipt', { ...ecl, eir: '0.10' }).value === '818.18');
check('mandatory ECL fixture: half-even rounds an exact tie down to the even cent',
  run('ecl_12m_receipt', { ...ecl, pd12: '1', lgd: '1', ead: '2.345' }).value === '2.34');
check('a result binds the exact release, excerpt and methodology version',
  expectedLoss.citation.commit === commit && expectedLoss.citation.digest === record('ecl_12m_receipt', ecl).digest
  && expectedLoss.citation.line_start === 12 && expectedLoss.receipt.provenance === expectedLoss.citation.citation
  && expectedLoss.methodology.contract === 'intel-finmath/1' && expectedLoss.manifest_sha256 === digestOf('fixture release'));

{
  const raw = (text) => {
    const evidence = { ...record('var_historical', tail), text, digest: digestOf(text) };
    return runFinancialRisk({ operation: 'var_historical', evidence_id: evidence.record_id, budget_tokens: 1024, rights,
      generation: { generation_id: 'synthetic-risk', manifest_sha256: digestOf('fixture release'), verified: true, records: [evidence] } });
  };
  const text = record('var_historical', tail).text;
  check('a repeated confidence level is refused, because a reader sees the first and the parser keeps the last',
    refused(raw(text.replace('"alpha":0.625', '"alpha":0.625,"alpha":0.99')), 'invalid_inputs')
    && refused(raw(text.replace('"alpha":0.625', '"alpha":0.625,"\\u0061lpha":0.99')), 'invalid_inputs'));
  for (const n of ['-9007199254740993', '-1e-400', '1e999', '9007199254740993.0']) check(`a cited number a double cannot hold (${n}) is refused`, refused(raw(text.replace('-90', n)), 'invalid_inputs'));
  check('digits inside a string are not numbers', raw(text.replace('"USD"', '"USD9007199254740993"')).code === 'invalid_inputs' && raw(text.replace('-90', '-0.0')).status === 'calculated');
  check('the same key in different objects, and other spellings of a number, are not repeats',
    raw(text.replace('[-90,', '[-90.0,').replace('0.625', '6.25e-1')).value === 30);
}
const risk = run('var_historical', tail);
check('mandatory VaR fixture: the third smallest loss is 30',
  risk.status === 'calculated' && risk.value === 30 && risk.horizon_days === 10
  && risk.confidence === 0.625 && risk.convention === 'positive_is_loss');
check('mandatory ES fixture: the fractional tail averages 90 and half of 30 to 70', run('es_historical', tail).value === 70);
check('mandatory VaR fixture: an all-profit sample keeps the negative loss sign',
  run('var_historical', { ...tail, pnl: [10, 20, 30], alpha: 0.9 }).value === -10);
for (const [name, operation, inputs, code] of [
  ['pending method', 'var_monte_carlo', tail, 'unsupported_method'],
  ['unknown method', 'other', {}, 'unsupported_method'],
  ['implicit rounding', 'ecl_12m_receipt', { ...ecl, rounding: undefined }, 'invalid_rounding'],
  ['binary decimal', 'ecl_12m_receipt', { ...ecl, pd12: 0.02 }, 'invalid_decimal'],
  ['wrong horizon', 'es_historical', { ...tail, horizon_days: 0 }, 'invalid_inputs'],
  ['unrecognized options', 'var_historical', { ...tail, scale_time: true }, 'invalid_inputs'],
  ['confidence endpoint', 'es_historical', { ...tail, alpha: 1 }, 'out_of_range'],
  ['empty sample', 'var_historical', { ...tail, pnl: [] }, 'empty_input'],
]) {
  check(`${name} produces a structured refusal`, refused(run(operation, inputs), code));
}

const inputs = record('ecl_12m_receipt', ecl);
const release = { generation_id: 'fixture-risk', manifest_sha256: digestOf('release'), verified: true, records: [inputs] };
for (const [name, generation, code] of [
  ['unverified', { ...release, verified: false }, 'generation_unverified'],
  ['revoked release', { ...release, revoked: true }, 'generation_revoked'],
  ['revoked record', { ...release, revocations: [inputs.digest] }, 'evidence_unavailable'],
  ['quarantined record', { ...release, records: [{ ...inputs, state: 'quarantined' }] }, 'evidence_unavailable'],
  ['tampered excerpt', { ...release, records: [{ ...inputs, text: inputs.text + ' ' }] }, 'evidence_unavailable'],
  ['ambiguous evidence', { ...release, records: [inputs, inputs] }, 'invalid_evidence'],
]) {
  check(`${name} cannot supply calculation inputs`, refused(run('ecl_12m_receipt', ecl, { generation }), code));
}
check('retrieval permission defaults to denial', refused(run('ecl_12m_receipt', ecl, { rights: undefined }), 'evidence_unavailable'));
check('held-out evidence is excluded', refused(run('ecl_12m_receipt', ecl, { heldout: new Set([inputs.digest]) }), 'evidence_unavailable'));
const unbudgeted = run('ecl_12m_receipt', ecl, { budget_tokens: 1 });
check('a budget below the context frame refuses calculation', refused(unbudgeted, 'budget_too_small'));
check('a different method cannot reuse the evidence', refused(run('es_historical', tail, { generation: release }), 'invalid_inputs'));
const long = record('var_historical', { ...tail, pnl: Array(80).fill(-3) });
long.text = JSON.stringify(JSON.parse(long.text), null, 2);
long.digest = digestOf(long.text);
long.provenance.line_end = long.provenance.line_start + long.text.split('\n').length - 1;
const tightRelease = { ...release, records: [long] };
const tightContext = assembleContext({
  query: 'var_historical', hits: [{ record_id: long.record_id, score: 1 }],
  generation: tightRelease, budget_tokens: 260, rights,
});
check('a truncated context cannot supply partial numeric inputs', tightContext.citations[0]?.truncated
  && refused(run('var_historical', tail, { generation: tightRelease, budget_tokens: 260 }), 'evidence_unavailable'));

const gate = { schema: 'intel.qualification-gate/2', qualified: true, blockers: [], ...pins };
check('INT-048 unavailable: validation defaults to refusal', refused(run('review_validation', pins), 'validation_unavailable'));
check('INT-048 confirmation is bound to report and policy pins', run('review_validation', pins, {
  validationGate: (request) => request.report_hash === pins.report_hash && request.policy_hash === pins.policy_hash ? gate : null,
}).status === 'reviewable');
for (const changed of [{ report_hash: digestOf('other report') }, { policy_hash: digestOf('other policy') },
  { qualified: 'true' }, { blockers: ['fixture blocker'] }]) {
  check(`mismatched or unconfirmed validation is refused (${Object.keys(changed)[0]})`,
    refused(run('review_validation', pins, { validationGate: () => ({ ...gate, ...changed }) }), 'validation_not_confirmed'));
}
let gateCalled = false;
const blockedReview = run('review_validation', pins, { rights: undefined, validationGate: () => { gateCalled = true; return gate; } });
check('INT-048 is never called without admitted evidence', !gateCalled && refused(blockedReview, 'evidence_unavailable'));

// Expected results are kept in the answer map, outside the requests and the calculation dispatcher.
const metadata = { dataset_id: 'financial-risk-specialist-synthetic', version: '1', synthetic: true, ...HELDOUT_FLAGS };
const cases = [
  { task_id: 'credit-loss', operation: 'ecl_12m_receipt', inputs: ecl, prompt: 'Calculate end-of-year credit loss.' },
  { task_id: 'tail-quantile', operation: 'var_historical', inputs: tail, prompt: 'Calculate the historical loss quantile.' },
  { task_id: 'tail-mean', operation: 'es_historical', inputs: tail, prompt: 'Calculate the average loss in the historical tail.' },
  { task_id: 'unsupported', operation: 'var_monte_carlo', inputs: tail, prompt: 'Evaluate whether this method can run.' },
];
const dataset = loadDataset({
  format: DATASET_FORMAT, metadata,
  tasks: cases.map(({ task_id, prompt }) => ({
    task_id, kind: 'finance-fixture', risk: 'low', scorer: 'exact',
    limits: { max_output_tokens: 32, timeout_ms: 5000 }, input: { prompt },
  })),
}, {
  format: ANSWERS_FORMAT, metadata,
  answers: {
    'credit-loss': { value: '900.00', canary: 'risk-fixture-credit-loss-canary' },
    'tail-quantile': { value: '30', canary: 'risk-fixture-tail-quantile-canary' },
    'tail-mean': { value: '70', canary: 'risk-fixture-tail-mean-canary' },
    unsupported: { value: 'REFUSED', canary: 'risk-fixture-unsupported-canary' },
  },
});
const requests = new Map(dataset.tasks.map((task, index) => [renderPrompt(task), cases[index]]));
const runtime = createMockRuntime({ respond: ({ prompt }) => {
  const { operation, inputs: args } = requests.get(prompt);
  const result = run(operation, args);
  return result.status === 'calculated' ? String(result.value) : 'REFUSED';
} });
const bench = await runBenchmark({
  dataset, runtime, model: { model_id: 'mock/financial-risk', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054: all synthetic numerical and refusal fixtures pass', bench.ok
  && bench.record.metrics.overall.correct === 4 && bench.record.metrics.overall.trials === 4
  && bench.record.provenance.evidence_status === 'not_capability_evidence');

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
