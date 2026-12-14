/* Synthetic end-to-end rehearsal of an offline computation run (#529):
 * requested → dispatched → running → succeeded → imported, with the local
 * runner and the in-memory store, offline. SYNTHETIC DATA ONLY: the job is a
 * reference computation (sample volatility and historical 99% loss quantile)
 * over a seeded synthetic return series, so its outputs are deterministic.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestRun, transition, importResult, hashOf, hashBytes, RUN_MANIFEST_SCHEMA } from '../../worker/lib/compute-run.js';
import { memoryStore, localRunner, environmentDigest } from './local-runner.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Seeded synthetic returns (LCG + Box–Muller); deterministic for a seed. */
export function syntheticReturns(n, seed, sigma = 0.02) {
  let s = seed >>> 0;
  const u = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s + 1) / 4294967297; };
  const out = [];
  for (let i = 0; i < n; i++) out.push(sigma * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()));
  return out;
}

export const JOBS = {
  'reference-vol': (inputs, params, seed) => {
    const r = inputs.returns;
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
    const losses = r.map((x) => -x).sort((a, b) => a - b);
    const v = losses[Math.ceil(params.level * losses.length) - 1];
    const result = { method: 'historical', level: params.level, horizon_days: 1, window_days: r.length, sigma: +sd.toFixed(12), var: +v.toFixed(12), seed, synthetic: true };
    return { files: { 'result.json': JSON.stringify(result), 'summary.txt': `synthetic reference run: n=${r.length} level=${params.level}\n` }, checks: [{ name: 'n_returns', value: r.length, ok: r.length > 100 }] };
  },
  'always-fails': () => { throw new Error('synthetic failure'); },
};

export async function fixtureManifest(over = {}) {
  const returns = syntheticReturns(500, 7);
  const input = { ref: 'synthetic://returns/SYN-1?n=500&seed=7', sha256: hashBytes(JSON.stringify(returns)), as_of: '2026-12-01T00:00:00Z', visibility: 'synthetic' };
  const params = { level: 0.99 };
  const m = {
    schema: RUN_MANIFEST_SCHEMA, run_id: 'run-syn-0001', idempotency_key: 'idem-syn-0001', run_kind: 'reference', job: 'reference-vol',
    model: { family_id: 'tail-risk-research', version: '0.0.0-synthetic' }, code_revision: 'fixture', environment_digest: await environmentDigest(root),
    inputs: [input], params, params_hash: hashOf(params), seed: 7, resource_class: 'small', horizon: '1d', deterministic: true,
    deadline: '2026-12-02T00:00:00Z', requester_role: 'risk_research',
    ...over,
  };
  return { manifest: m, inputData: { returns } };
}

export async function rehearse({ store = memoryStore(), over = {}, at = '2026-12-01T01:00:00Z' } = {}) {
  const { manifest, inputData } = await fixtureManifest(over);
  const clock = (() => { let t = Date.parse(at); return () => new Date((t += 1000)).toISOString(); })();
  const runner = localRunner(JOBS, { clock });
  await requestRun(store, manifest, at);
  await transition(store, manifest.run_id, 'dispatched', clock());
  await runner.submit(manifest, inputData);
  await transition(store, manifest.run_id, 'running', clock());
  const state = await runner.status(manifest.run_id);
  const { envelope, content } = await runner.artifacts(manifest.run_id);
  const result = await importResult(store, envelope, { content, pull: true, now: clock() });
  return { runner_state: state, result, run: await store.getRun(manifest.run_id), transitions: await store.transitions(manifest.run_id), envelope, content, store, runner, manifest, inputData };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = await rehearse();
  console.log(JSON.stringify({ result: r.result, transitions: r.transitions.map((x) => `${x.seq}:${x.from || '-'}>${x.to}`), outputs: r.envelope.outputs.files, measured: r.envelope.measured }, null, 2));
}
