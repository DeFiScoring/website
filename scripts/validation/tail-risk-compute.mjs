// #511 compute record: fit time and memory per asset and per tail-risk method,
// measured on synthetic assets of the reference length (1000 returns). It
// replaces the hand-copied figures in docs/models/market-tail-risk.md with a
// reproducible record that names where it ran.
//
//   node --expose-gc scripts/validation/tail-risk-compute.mjs [--runs N] [--write]
//
// --write stores the record at docs/models/tail-risk-compute.json. Timings
// vary by machine; the record states its runtime and venue and is evidence of
// scale, not a service objective. No network, no live data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tailRiskAt, simulate, toEntries, METHODS, REFERENCE_PARAMS, TAIL_RISK_VERSION } from './tail-risk.mjs';

export const COMPUTE_RECORD_VERSION = 'tail-risk-compute/1';
export const RECORD_PATH = 'docs/models/tail-risk-compute.json';
export const VENUE = 'offline tooling (contributor machine or CI container); not measured on Workers; no #202 row needed';

// Synthetic assets: one per fixture family used by test/validation-tail-risk.mjs.
export const ASSETS = Object.freeze([
  { id: 'syn_constant', spec: { kind: 'constant', sigma: 0.02 }, seed: 5 },
  { id: 'syn_garch', spec: { kind: 'garch', omega: 2e-6, alpha: 0.08, beta: 0.9 }, seed: 7 },
  { id: 'syn_gjr_t', spec: { kind: 'gjr_t', omega: 2e-6, alpha: 0.03, gamma: 0.1, beta: 0.9, nu: 6 }, seed: 11 },
  { id: 'syn_heavy', spec: { kind: 'student', scale: 0.02, nu: 4 }, seed: 3 },
]);

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const gc = () => { if (typeof globalThis.gc === 'function') globalThis.gc(); };

function asOf(entries) { return new Date(Date.parse(entries.at(-1).observed_at) + 12 * 3600000).toISOString(); }

/** Measure one call: median wall time over runs, and the heap retained by its result after GC. */
function measure(fn, runs) {
  fn(); // warm-up, not counted
  const times = [];
  for (let i = 0; i < runs; i++) { const t0 = process.hrtime.bigint(); fn(); times.push(Number(process.hrtime.bigint() - t0) / 1e6); }
  gc(); const before = process.memoryUsage().heapUsed;
  let keep = fn();
  const allocated = process.memoryUsage().heapUsed - before;
  gc(); const after = process.memoryUsage().heapUsed;
  keep = keep && null;
  return { fit_ms_median: round(median(times)), fit_ms_max: round(Math.max(...times)), runs, allocated_heap_kb: round(Math.max(0, allocated) / 1024, 1), retained_heap_kb: round(Math.max(0, after - before) / 1024, 1), result: keep };
}

export function computeRecord({ runs = 5, n = REFERENCE_PARAMS.window_days } = {}) {
  const rows = [];
  for (const a of ASSETS) {
    const entries = toEntries(a.id, simulate(a.spec, n, a.seed));
    const as_of = asOf(entries);
    for (const m of METHODS) {
      let state = null;
      const r = measure(() => { const o = tailRiskAt(entries, { subject_id: a.id, as_of, methods: [m] }); state = o.methods[m].state; return o; }, runs);
      rows.push({ asset: a.id, method: m, n_returns: n, state, fit_ms_median: r.fit_ms_median, fit_ms_max: r.fit_ms_max, runs: r.runs, allocated_heap_kb: r.allocated_heap_kb, retained_heap_kb: r.retained_heap_kb });
    }
    const all = measure(() => tailRiskAt(entries, { subject_id: a.id, as_of }), runs);
    rows.push({ asset: a.id, method: 'all', n_returns: n, state: null, fit_ms_median: all.fit_ms_median, fit_ms_max: all.fit_ms_max, runs: all.runs, allocated_heap_kb: all.allocated_heap_kb, retained_heap_kb: all.retained_heap_kb });
  }
  const ru = process.resourceUsage();
  return {
    version: COMPUTE_RECORD_VERSION,
    tail_risk_version: TAIL_RISK_VERSION,
    measured_at: new Date().toISOString().slice(0, 10),
    venue: VENUE,
    runtime: { node: process.version, platform: `${process.platform}-${process.arch}`, cpu: os.cpus()[0]?.model ?? 'unknown', cpus: os.cpus().length, gc_exposed: typeof globalThis.gc === 'function' },
    method_note: 'Each row times tailRiskAt for one asset with only that method requested (series build included), median of `runs` after one warm-up. allocated_heap_kb is the heap grown by one call before GC (a lower bound on its working set if a collection ran mid-call); retained_heap_kb is what the result still holds after GC. Without --expose-gc both are unreliable and gc_exposed is false. peak_rss_mb covers the whole process.',
    peak_rss_mb: round(ru.maxRSS / 1024, 1),
    rows,
  };
}

/** Problems with a record; [] when it is complete. Used by test/validation-tail-risk.mjs. */
export function recordProblems(rec) {
  const p = [];
  if (!rec || rec.version !== COMPUTE_RECORD_VERSION) return ['version'];
  if (!rec.venue || !/#202|Workers/.test(rec.venue)) p.push('venue_unnamed');
  if (!rec.runtime?.node || !rec.runtime?.platform) p.push('runtime_missing');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rec.measured_at || '')) p.push('measured_at');
  if (!(rec.peak_rss_mb > 0)) p.push('peak_rss_missing');
  if (rec.runtime && rec.runtime.gc_exposed !== true) p.push('gc_not_exposed');
  for (const a of ASSETS) for (const m of [...METHODS, 'all']) {
    const r = rec.rows?.find((x) => x.asset === a.id && x.method === m);
    if (!r) { p.push(`row_missing:${a.id}/${m}`); continue; }
    if (!(r.fit_ms_median > 0) || !(r.fit_ms_max >= r.fit_ms_median)) p.push(`time:${a.id}/${m}`);
    if (!(r.retained_heap_kb >= 0) || !(r.allocated_heap_kb >= 0)) p.push(`heap:${a.id}/${m}`);
    if (!(r.n_returns > 0)) p.push(`n:${a.id}/${m}`);
  }
  return p;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const runs = Number(args[args.indexOf('--runs') + 1]) || 5;
  const rec = computeRecord({ runs });
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  if (args.includes('--write')) fs.writeFileSync(path.join(root, RECORD_PATH), JSON.stringify(rec, null, 2) + '\n');
  for (const r of rec.rows) console.log(`${r.asset.padEnd(14)} ${r.method.padEnd(12)} ${String(r.state ?? '').padEnd(10)} ${String(r.fit_ms_median).padStart(8)} ms  alloc ${String(r.allocated_heap_kb).padStart(8)} KB  retained ${String(r.retained_heap_kb).padStart(6)} KB`);
  console.log(`peak RSS ${rec.peak_rss_mb} MB · ${rec.runtime.node} ${rec.runtime.platform} · ${rec.venue}`);
  const probs = recordProblems(rec);
  if (probs.length) { console.error('record problems:', probs.join(', ')); process.exit(1); }
}
