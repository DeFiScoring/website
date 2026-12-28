import { specialistAnswers } from './lib/intel-specialist-answers.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANSWERS_FORMAT, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, runBenchmark } from '../tools/intel/lib/bench.js';
import { assembleContext, digestOf } from '../tools/intel/lib/context.js';
import { createMockRuntime } from '../tools/intel/lib/routing.js';
import { INPUT_VERSION, OPERATIONS, SPECIALIST_VERSION, runBlockchainAccounting } from '../tools/intel/lib/blockchain-accounting-specialist.js';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const fixture = (name) => read(`./fixtures/intel/chain/${name}.json`);
const ledgerOp = 'reconstruct_ledger';
const bridgeOp = 'reconcile_bridge';
const exposureOp = 'reconcile_exposure';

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

const rights = (_record, use) => use === 'rag';
function release(operation, inputs, pretty = false) {
  const text = JSON.stringify({ schema: INPUT_VERSION, operation, inputs }, null, pretty ? 2 : undefined);
  return {
    generation_id: 'synthetic-accounting', manifest_sha256: digestOf('fixture release'), verified: true,
    records: [{
      record_id: 'chain-fixture', digest: digestOf(text), text, state: 'admitted', class: 'admitted-knowledge',
      provenance: { commit: '7'.repeat(40), path: 'fixtures/chain.json', line_start: 1, line_end: text.split('\n').length },
    }],
  };
}
function run(operation, inputs, options = {}) {
  return runBlockchainAccounting({
    operation, evidence_id: 'chain-fixture', budget_tokens: 10000, rights, generation: release(operation, inputs), ...options,
  });
}
function refused(result, code) {
  assert.deepEqual(result, { version: SPECIALIST_VERSION, status: 'refused', code });
}

const finality = fixture('finality');
const chain = { chain_id: 'synthetic:a', blocks: finality.blocks, tags: finality.before, as_of: 'm6', previous_finalized: 'm5' };
const ledgerFixture = fixture('ledger');
const ledger = {
  chain,
  tokens: { TKA: ledgerFixture.tokens.TKA, TKB: ledgerFixture.tokens.TKB },
  observations: [
    { block: 'm2', index: 1, event: ledgerFixture.events[1] },
    { block: 'm2', index: 0, event: ledgerFixture.events[0] },
    { block: 'm5', index: 1, event: ledgerFixture.events[4] },
    { block: 'm5', index: 0, event: ledgerFixture.events[3] },
    { block: 'm6', index: 0, event: ledgerFixture.events[2] },
    { block: 'f8', index: 0, event: ledgerFixture.events[0] },
    { block: 'm8', index: 0, event: ledgerFixture.events[0] },
  ],
  observed_snapshot: {
    supply: { TKA: ledgerFixture.expected.supply.TKA, TKB: ledgerFixture.expected.supply.TKB },
    balances: { TKA: ledgerFixture.expected.balances.TKA, TKB: ledgerFixture.expected.balances.TKB },
  },
};
const bridgeFixture = fixture('bridge');
const bridge = {
  source: chain,
  destination: {
    chain_id: 'synthetic:b',
    blocks: [{ number: 40, hash: 'b40', parent: 'b39' }, { number: 41, hash: 'b41', parent: 'b40' }],
    tags: { finalized: 'b40', safe: 'b41', latest: 'b41' }, as_of: 'b40',
  },
  decimals: bridgeFixture.decimals,
  snapshot: { ...bridgeFixture.snapshots[0].observed, canonicalSupply: '5000000000000000000' },
};
const { tokens, issuers, holdings, expected } = fixture('exposure');
const exposure = { chain, tokens, issuers, holdings };

check('machine contract agrees with the tool versions and operations', () => {
  const contract = read('../tools/intel/contracts/blockchain-accounting-specialist.v1.json');
  assert.equal(contract.version, SPECIALIST_VERSION);
  assert.equal(contract.input_version, INPUT_VERSION);
  assert.deepEqual(contract.operations, OPERATIONS);
});
check('pinned provenance and finality appear in the ledger receipt', () => {
  const generation = release(ledgerOp, ledger);
  const result = run(ledgerOp, ledger, { generation });
  assert.equal(result.generation_id, generation.generation_id);
  assert.equal(result.manifest_sha256, generation.manifest_sha256);
  const [record] = generation.records;
  assert.equal(result.citation.digest, record.digest);
  assert.equal(result.citation.path, record.provenance.path);
  assert.equal(result.citation.commit, record.provenance.commit);
  assert.equal(result.citation.truncated, false);
  assert.deepEqual(result.finality, { chain_id: 'synthetic:a', block: 'm6', height: 6, previous_finalized: 'm5' });
  assert.doesNotThrow(() => JSON.stringify(result));
});
check('out-of-order finalized mint, transfer and burn match independent balances', () => {
  const result = run(ledgerOp, ledger);
  assert.equal(result.status, 'reconciled');
  assert.equal(result.applied_events, 5);
  assert.deepEqual(result.reconstructed, ledger.observed_snapshot);
  assert.deepEqual(result.excluded, { stale_branch: 1, unfinalized: 1 });
  assert.deepEqual(result.differences, []);
});
check('an altered allocation fails even though observed supply is conserved', () => {
  const changed = structuredClone(ledger);
  changed.observed_snapshot.balances.TKB = { carol: '999998', dave: '2' };
  const result = run(ledgerOp, changed);
  assert.equal(result.status, 'discrepancy');
  assert.deepEqual(result.conservation, []);
  assert.deepEqual(result.differences, [
    { token: 'TKB', account: 'carol', expected: '999999', observed: '999998' },
    { token: 'TKB', account: 'dave', expected: '1', observed: '2' },
  ]);
});
check('a broken independently observed supply records a conservation violation', () => {
  const changed = structuredClone(ledger);
  changed.observed_snapshot.supply.TKB = '999999';
  const result = run(ledgerOp, changed);
  assert.equal(result.status, 'discrepancy');
  assert.equal(result.conservation[0].code, 'conservation_violation');
});
check('a reorg above the prior finalized cut is accepted', () => {
  const result = run(ledgerOp, { ...ledger, chain: { ...chain, tags: finality.reorg_above_finalized, as_of: 'm7', previous_finalized: 'm6' } });
  assert.equal(result.status, 'reconciled');
  assert.equal(result.finality.height, 7);
  assert.deepEqual(result.excluded, { stale_branch: 1, unfinalized: 1 });
});
for (const [name, updated, code] of [
  ['same finalized event position', { observations: [...ledger.observations, ledger.observations[0]] }, 'duplicate_event'],
  ['unknown observation block', { observations: [{ block: 'unknown', index: 0 }] }, 'unknown_block'],
  ['unfinalized snapshot', { chain: { ...chain, as_of: 'm8' } }, 'snapshot_not_finalized'],
  ['fork snapshot', { chain: { ...chain, as_of: 'f8' } }, 'snapshot_not_finalized'],
  ['pruned ledger', { chain: { ...chain, blocks: chain.blocks.filter((block) => block.number > 0) } }, 'incomplete_ledger_history'],
  ['reorg below prior finality', { chain: { ...chain, tags: finality.reorg_below_finalized, as_of: 'd8' } }, 'reorg_below_finalized'],
  ['duplicate block identity', { chain: { ...chain, blocks: [...chain.blocks, chain.blocks[0]] } }, 'invalid_finality'],
  ['different token chain', { tokens: { ...ledger.tokens, TKA: { ...ledger.tokens.TKA, chain: 'synthetic:b' } } }, 'invalid_chain'],
]) check(`ledger refuses ${name}`, () => refused(run(ledgerOp, { ...ledger, ...updated }), code));

check('bridge reconciles dust, locks and releases without counting destination claims twice', () => {
  const result = run(bridgeOp, bridge);
  assert.equal(result.status, 'reconciled');
  assert.deepEqual(result.reconciliation, { status: 'reconciled', residual: '0' });
  assert.deepEqual(result.supply, {
    naive: '5500000000000000000', netted: '5000000000000000000',
    doubleCounted: '500000000000000000', backed: true,
  });
  assert.equal(result.finality.destination.height, 40);
});
check('a one-unit escrow shortfall stays a discrepancy', () => {
  const result = run(bridgeOp, { ...bridge, snapshot: { ...bridge.snapshot, escrow: '2600000499999999999' } });
  assert.equal(result.status, 'discrepancy');
  assert.deepEqual(result.reconciliation, { status: 'unbacked', residual: '-1' });
});
check('omitting recorded dust reports excess escrow', () => {
  const result = run(bridgeOp, { ...bridge, snapshot: { ...bridge.snapshot, dust: '0' } });
  assert.equal(result.status, 'discrepancy');
  assert.equal(result.reconciliation.status, 'over_collateralised');
});
check('balanced escrow is insufficient when it exceeds canonical supply', () => {
  const result = run(bridgeOp, { ...bridge, snapshot: { ...bridge.snapshot, canonicalSupply: '2600000499999999999' } });
  assert.equal(result.status, 'discrepancy');
  assert.equal(result.escrow_within_canonical_supply, false);
});
for (const [name, updated, code] of [
  ['an unfinalized destination cut', { destination: { ...bridge.destination, as_of: 'b41' } }, 'snapshot_not_finalized'],
  ['a source and destination on the same chain', { destination: { ...bridge.destination, chain_id: chain.chain_id } }, 'invalid_chain'],
  ['an inexact unit conversion', { decimals: { ds: 0, dd: 7 } }, 'invalid_amount'],
  ['an explicit nonzero tolerance', { snapshot: { ...bridge.snapshot, tolerance: '1' } }, 'invalid_inputs'],
]) check(`bridge refuses ${name}`, () => refused(run(bridgeOp, { ...bridge, ...updated }), code));

check('nested wrappers, receipts and bridge claims match the independent base census', () => {
  const result = run(exposureOp, exposure);
  assert.equal(result.status, 'reconciled');
  assert.deepEqual(result.exposure.naive, expected.naive);
  assert.deepEqual(result.exposure.netted, expected.netted);
  assert.deepEqual(result.census, expected.census);
  assert.deepEqual(result.exposure.overlaps.map(({ holder }) => holder).sort(), expected.overlap_holders);
  assert(result.collateral.every(({ residual }) => residual.numerator === '0'));
});
check('opposite backing errors stay visible when their base totals cancel', () => {
  const altered = holdings.map((holding) => {
    if (holding.holder === 'bridge') return { ...holding, raw: '60000000' };
    if (holding.holder === 'protocolA') return { ...holding, raw: '500000000' };
    return holding;
  });
  const result = run(exposureOp, { ...exposure, holdings: altered });
  assert.equal(result.status, 'discrepancy');
  assert.equal(result.differences.USDX, '0');
  assert.deepEqual(result.collateral.filter(({ residual }) => residual.numerator !== '0').map(({ claim, residual }) => [claim, residual]), [
    ['rUSDX', { numerator: '-1000000000', denominator: '100' }],
    ['bUSDX', { numerator: '10000000', denominator: '1' }],
  ]);
});
check('per-holding floors are reported as rounding for exactly backed claims', () => {
  const result = run(exposureOp, {
    chain, issuers: { claim: 'issuer' }, tokens: {
      base: { kind: 'base', decimals: 0 },
      claim: { kind: 'wrapped', of: 'base', decimals: 0, ratio: { num: '1', den: '2' } },
    },
    holdings: [{ holder: 'issuer', token: 'base', raw: '1' },
      { holder: 'alice', token: 'claim', raw: '1' }, { holder: 'bob', token: 'claim', raw: '1' }],
  });
  assert.equal(result.status, 'rounding_difference');
  assert.equal(result.exposure.roundedHoldings, 2);
  assert.equal(result.differences.base, '1');
});
for (const [name, updated, code] of [
  ['duplicate holding', { holdings: [...holdings, holdings[0]] }, 'duplicate_holding'],
  ['missing issuer', { issuers: {} }, 'invalid_issuer'],
  ['shared backing', { issuers: { ...issuers, bUSDX: issuers.rUSDX } }, 'ambiguous_backing'],
  ['cyclic claims', { tokens: { ...tokens, rUSDX: { ...tokens.rUSDX, of: 'rrUSDX' } } }, 'cycle_detected'],
  ['multi-asset LP claim', { tokens: { ...tokens, rUSDX: { ...tokens.rUSDX, kind: 'lp' } } }, 'unknown_claim'],
  ['numeric ratio', { tokens: { ...tokens, rUSDX: { ...tokens.rUSDX, ratio: { num: 1, den: '1' } } } }, 'invalid_amount'],
]) check(`exposure refuses ${name}`, () => refused(run(exposureOp, { ...exposure, ...updated }), code));

const generation = release(ledgerOp, ledger);
const [record] = generation.records;
for (const [name, options, code] of [
  ['default retrieval denial', { rights: undefined }, 'evidence_unavailable'],
  ['held-out digest', { heldout: new Set([record.digest]) }, 'evidence_unavailable'],
  ['unverified generation', { generation: { ...generation, verified: false } }, 'generation_unverified'],
  ['revoked generation', { generation: { ...generation, revoked: true } }, 'generation_revoked'],
  ['revoked record', { generation: { ...generation, revocations: [record.digest] } }, 'evidence_unavailable'],
  ['ambiguous ID', { generation: { ...generation, records: [record, record] } }, 'invalid_evidence'],
  ['modified text', { generation: { ...generation, records: [{ ...record, text: record.text + ' ' }] } }, 'evidence_unavailable'],
  ['unadmitted evidence', { generation: { ...generation, records: [{ ...record, state: 'quarantined' }] } }, 'evidence_unavailable'],
  ['invalid provenance', { generation: { ...generation, records: [{ ...record, provenance: { ...record.provenance, line_end: 2 } }] } }, 'evidence_unavailable'],
  ['different operation', { generation: release(bridgeOp, bridge) }, 'invalid_inputs'],
]) check(`evidence gate refuses ${name}`, () => refused(run(ledgerOp, ledger, options), code));
check('a truncated citation cannot authorize partial accounting inputs', () => {
  const generation = release(ledgerOp, ledger, true);
  const budget_tokens = 275;
  const clipped = assembleContext({
    query: ledgerOp, hits: [{ record_id: record.record_id, score: 1 }], generation, budget_tokens, rights,
  });
  assert.equal(clipped.citations[0]?.truncated, true);
  refused(run(ledgerOp, ledger, { generation, budget_tokens }), 'evidence_unavailable');
});
check('production-style labels and unsupported operations are refused', () => {
  refused(run(ledgerOp, { ...ledger, chain: { ...chain, chain_id: 'eip155:1' } }), 'invalid_chain');
  refused(run('transfer', ledger), 'unsupported_operation');
});

// The scoring inputs keep expected values separate from each accounting request.
const metadata = { dataset_id: 'blockchain-accounting-specialist-synthetic', version: '1', synthetic: true, ...HELDOUT_FLAGS };
// Inputs of their own: the fixtures and the checks above state the results for theirs.
const scoredLedger = structuredClone(ledger);
const plus = (amount) => String(BigInt(amount) + 2141592n); // a larger first mint, and the balances that follow from it
for (const o of scoredLedger.observations) if (o.event.type === 'mint' && o.event.token === 'TKB') o.event.amount = plus(o.event.amount);
scoredLedger.observed_snapshot.supply.TKB = plus(scoredLedger.observed_snapshot.supply.TKB);
scoredLedger.observed_snapshot.balances.TKB.carol = plus(scoredLedger.observed_snapshot.balances.TKB.carol);
const moved = 271828n; // more bridged supply, with its backing
const scoredBridge = { ...bridge, snapshot: { ...bridge.snapshot, destSupply: String(BigInt(bridge.snapshot.destSupply) + moved), escrow: String(BigInt(bridge.snapshot.escrow) + moved * 10n ** 12n) } };
const scoredExposure = { ...exposure, holdings: holdings.map((h) => (h.holder === 'alice' && h.token === 'USDX' ? { ...h, raw: '1618033988' } : h)) };
const cases = [
  { task_id: 'ledger', operation: ledgerOp, args: scoredLedger, prompt: 'Report the final supply of TKB.', pick: (r) => r.reconstructed.supply.TKB },
  { task_id: 'bridge', operation: bridgeOp, args: scoredBridge, prompt: 'Report destination supply counted twice in source units.', pick: (r) => r.supply.doubleCounted },
  { task_id: 'exposure', operation: exposureOp, args: scoredExposure, prompt: 'Report netted exposure of USDX in base units.', pick: (r) => r.exposure.netted.USDX },
  { task_id: 'unfinalized', operation: ledgerOp, args: { ...ledger, chain: { ...chain, as_of: 'm9' } }, prompt: 'Can the reported ledger cut be used?' },
];
const scoring = loadDataset({
  format: DATASET_FORMAT, metadata,
  tasks: cases.map(({ task_id, prompt }) => ({ task_id, kind: 'accounting-fixture', risk: 'low', scorer: 'exact',
    limits: { max_output_tokens: 32, timeout_ms: 5000 }, input: { prompt } })),
}, {
  format: ANSWERS_FORMAT, metadata,
  answers: specialistAnswers('blockchain-accounting'),
});
const casesByPrompt = new Map(scoring.tasks.map((task, index) => [renderPrompt(task), cases[index]]));
const runtime = createMockRuntime({ respond: ({ prompt }) => {
  const { operation, args, pick } = casesByPrompt.get(prompt);
  const result = run(operation, args);
  return result.status === 'refused' ? 'REFUSED' : result.status === 'reconciled' ? pick?.(result) ?? 'UNEXPECTED' : 'DISCREPANCY';
} });
const benchmark = await runBenchmark({
  dataset: scoring, runtime, model: { model_id: 'mock/blockchain-accounting', digest: null },
  protocol: { repetitions: 1, warmup_runs: 0 },
});
check('INT-054 scores all synthetic answers and records the mock evidence status', () => {
  assert.equal(benchmark.ok, true);
  assert.equal(benchmark.record.metrics.overall.correct, cases.length);
  assert.equal(benchmark.record.metrics.overall.trials, cases.length);
  assert.equal(benchmark.record.provenance.evidence_status, 'not_capability_evidence');
});

check('a repeated key in the cited record is refused', () => {
  const generation = release(ledgerOp, ledger);
  const [record] = generation.records;
  record.text = record.text.replace('"operation":', '"operation":"other","operation":'); record.digest = digestOf(record.text);
  refused(run(ledgerOp, ledger, { generation }), 'invalid_inputs');
});
check('a field the tool does not know is refused, not ignored', () => {
  refused(run(exposureOp, { ...exposure, exchange_rate: '2' }), 'invalid_inputs');
  const [name] = Object.keys(ledger.tokens);
  refused(run(ledgerOp, { ...ledger, tokens: { ...ledger.tokens, [name]: { ...ledger.tokens[name], decimal: 6 } } }), 'invalid_inputs');
});
check('a misspelt or extra field is refused at every depth, not ignored', () => {
  const spot = (x, at, extra) => { const y = structuredClone(x); const o = at.reduce((v, k) => v[k], y); Object.assign(o, extra); return y; };
  // Ignored, this one would drop the check that finality never goes back.
  const { previous_finalized, ...rest } = ledger.chain;
  refused(run(ledgerOp, { ...ledger, chain: { ...rest, previous_finalised: previous_finalized } }), 'invalid_finality');
  for (const at of [['chain'], ['chain', 'blocks', 1]]) refused(run(ledgerOp, spot(ledger, at, { note: 'x' })), 'invalid_finality');
  for (const at of [['observed_snapshot'], ['observations', 0]]) refused(run(ledgerOp, spot(ledger, at, { fee: '1' })), 'invalid_inputs');
  refused(run(ledgerOp, spot(ledger, ['observations', 0, 'event'], { fee: '1' })), 'invalid_event');
  for (const at of [['decimals'], ['snapshot']]) refused(run(bridgeOp, spot(bridge, at, { fee: '1' })), 'invalid_inputs');
  refused(run(exposureOp, spot(exposure, ['holdings', 0], { decimals: 6 })), 'invalid_inputs');
});
check('a base token that names a backing, or a token of another chain, is refused', () => {
  const [base] = Object.entries(exposure.tokens).find(([, t]) => t.kind === 'base');
  const other = Object.keys(exposure.tokens).find((t) => t !== base);
  const withToken = (extra) => run(exposureOp, { ...exposure, tokens: { ...exposure.tokens, [base]: { ...exposure.tokens[base], ...extra } } });
  refused(withToken({ of: other }), 'invalid_token');
  refused(withToken({ ratio: { num: '2', den: '1' } }), 'invalid_token');
  refused(withToken({ chain: 'synthetic:elsewhere' }), 'invalid_chain');
  assert.notEqual(withToken({ chain: exposure.chain.chain_id }).status, 'refused');
});
check('a value of the wrong type at any place gives a refusal, never a throw or a reconciled answer', () => {
  const wrong = [null, true, 7.5, '', 'x y', [], {}, ['a'], { a: '1' }], allowed = (last, bad) => last === 'symbol' || (last === 'parent' && bad === null) || (last === 'holdings' && Array.isArray(bad) && !bad.length); // a root block, and no holdings, are possible
  const places = (v, at = []) => [...(at.length ? [at] : []), ...(v !== null && typeof v === 'object' ? Object.keys(v).flatMap((k) => places(v[k], [...at, k])) : [])];
  let tried = 0; const open = [];
  for (const [operation, base] of [[ledgerOp, ledger], [bridgeOp, bridge], [exposureOp, exposure]]) {
    for (const at of places(base)) for (const bad of wrong) {
      const inputs = structuredClone(base), last = at.at(-1), holder = at.slice(0, -1).reduce((v, k) => v[k], inputs);
      holder[last] = bad;
      let result; try { result = run(operation, inputs); } catch (error) { result = { status: `threw ${error.message}` }; }
      tried++;
      if (result.status !== 'refused' && result.status !== 'discrepancy' && !allowed(last, bad)) open.push([operation, at.join('.'), JSON.stringify(bad), result.status]);
    }
  }
  assert.ok(tried > 1000, String(tried));
  assert.deepEqual(open, []);
});
check('a budget, a revocation list and a revoked flag of the wrong type are refused', () => {
  const generation = release(ledgerOp, ledger);
  for (const budget_tokens of [0, 1.5, 10000.5, '10000', NaN]) refused(run(ledgerOp, ledger, { budget_tokens }), 'invalid_budget');
  for (const extra of [{ records: null }, { revoked: 'no' }, { revocations: 'x' }, { revocations: [''] }, { revocations: [1] }]) refused(run(ledgerOp, ledger, { generation: { ...generation, ...extra } }), 'invalid_generation');
  const text = generation.records[0].text.replace(`"operation":"${ledgerOp}"`, `"operation":"${bridgeOp}"`);
  refused(run(ledgerOp, ledger, { generation: { ...generation, records: [{ ...generation.records[0], text, digest: digestOf(text) }] } }), 'invalid_inputs');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
