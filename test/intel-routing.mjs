/* INT-053 (#1121): model routing and inference resource budgets.
 *
 * Unit, integration, regression and adversarial checks for
 * tools/intel/lib/routing.js and tools/intel/contracts/routing.v1.json.
 * Synthetic registry and hardware only; the runtime is a mock that loads nothing.
 *
 *   node test/intel-routing.mjs
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  ROUTING_VERSION, RISKS, ROUTE_REFUSALS, RUN_OUTCOMES, route, validateTask, capabilityFor, createScheduler, createMockRuntime,
} from '../tools/intel/lib/routing.js';
import { digestOf } from '../tools/intel/lib/context.js';
import { evaluationEvidence, loadDataset, runBenchmark } from '../tools/intel/lib/bench.js';
import { RUN_RECORD, RUN_REFUSALS, createLocalRunner, modelDigest, runtimeAdapter } from '../tools/intel/runtime/local-run.mjs';
import { MOCK_MODEL, createMockProvider } from '../tools/intel/runtime/mock-providers.mjs';
import { applyEvent, createRegistry, runtimeAuthorizer, selectModel, status } from '../tools/intel/runtime/registry.mjs';
import { buildProfile, computeBudget } from '../tools/intel/runtime/hardware.mjs';
import { createRuntime } from '../tools/intel/runtime/runtime.mjs';
import { realRelease } from './lib/intel-real-release.mjs';

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cap = (ref = 'bench:synthetic/0001') => ({ qualified: true, evidence_ref: ref });
const REGISTRY = [
  { model_id: 'syn-small', digest: 'sha256:' + '1'.repeat(64), licence_qualified: true, risk_ceiling: 'low', max_context_tokens: 4096, memory_mb: 2000, capabilities: { 'locate-test': cap(), 'cite-line': cap() } },
  { model_id: 'syn-medium', digest: 'sha256:' + '2'.repeat(64), licence_qualified: true, risk_ceiling: 'medium', max_context_tokens: 16384, memory_mb: 6000, capabilities: { 'locate-test': cap(), 'cite-line': cap(), 'classify-failure': cap() } },
  { model_id: 'syn-large', digest: 'sha256:' + '3'.repeat(64), licence_qualified: true, risk_ceiling: 'high', max_context_tokens: 32768, memory_mb: 14000, capabilities: { 'classify-failure': cap(), 'summarize-diff': cap() } },
  { model_id: 'syn-unlicensed', licence_qualified: false, risk_ceiling: 'high', max_context_tokens: 65536, memory_mb: 100, capabilities: { 'locate-test': cap(), 'summarize-diff': cap() } },
  { model_id: 'syn-claimed', licence_qualified: true, risk_ceiling: 'high', max_context_tokens: 65536, memory_mb: 100, capabilities: { 'summarize-diff': { qualified: true }, 'locate-test': { qualified: false, evidence_ref: 'bench:x' } } },
  { model_id: 'syn-revoked', licence_qualified: true, revoked: true, risk_ceiling: 'high', max_context_tokens: 65536, memory_mb: 50, capabilities: { 'locate-test': cap() } },
];
const HW = { memory_mb_available: 24000 };
const T = (over = {}) => ({ task_id: 't-1', kind: 'locate-test', risk: 'low', context_tokens: 1000, max_output_tokens: 200, ...over });

// ── Contract agrees with module ──────────────────────────────────────────────
const contract = JSON.parse(fs.readFileSync(new URL('../tools/intel/contracts/routing.v1.json', import.meta.url), 'utf8'));
check('contract version', contract.version === ROUTING_VERSION);
check('contract risks', JSON.stringify(contract.risks) === JSON.stringify(RISKS));
check('contract refusals', JSON.stringify(contract.route_refusals) === JSON.stringify(ROUTE_REFUSALS));
check('contract outcomes', JSON.stringify(contract.run_outcomes) === JSON.stringify(RUN_OUTCOMES));
check('contract names no real model', !/llama|mistral|qwen|gemma|phi-|gpt|claude/i.test(JSON.stringify(contract)));

// ── Exact limits ─────────────────────────────────────────────────────────────
{
  const m = [{ ...REGISTRY[0], max_context_tokens: 1200, memory_mb: 2000 }];
  const one = (task, mb) => route(T(task), { registry: m, hardware: { memory_mb_available: mb } });
  const usable = Array.from({ length: 6000 }, (_, i) => i).find((mb) => one({}, mb).ok);
  check('route: prompt plus answer may fill the window exactly, not one token more', one({}, 9000).ok && one({ context_tokens: 1001 }, 9000).code === 'context_too_large');
  check('route: a model that fits the memory exactly is routed, one MB less is refused', usable >= 2000 && one({}, usable - 1).code === 'insufficient_memory', String(usable));
}

// ── Task validation ──────────────────────────────────────────────────────────
for (const [name, t, field] of [
  ['missing task', null, 'task'], ['bad id', T({ task_id: 'Bad Id' }), 'task_id'], ['bad kind', T({ kind: '' }), 'kind'],
  ['unknown risk', T({ risk: 'critical' }), 'risk'], ['negative context', T({ context_tokens: -1 }), 'context_tokens'],
  ['zero output', T({ max_output_tokens: 0 }), 'max_output_tokens'], ['fractional timeout', T({ timeout_ms: 1.5 }), 'timeout_ms'],
]) check(`validateTask: ${name}`, validateTask(t) === field, String(validateTask(t)));
check('valid task passes', validateTask(T()) === null);

// ── Routing: qualified capability, licence, risk, context, memory ────────────
{
  const r = route(T(), { registry: REGISTRY, hardware: HW });
  check('routes to the smallest qualified model', r.ok && r.model_id === 'syn-small' && r.evidence_ref === 'bench:synthetic/0001', JSON.stringify(r));
  check('unlicensed model never chosen even when smallest', r.considered.find((c) => c.model_id === 'syn-unlicensed').reason === 'licence_not_qualified');
  check('revoked model never chosen', r.considered.find((c) => c.model_id === 'syn-revoked').reason === 'model_revoked');
  check('a claim without evidence is not a qualification', !capabilityFor(REGISTRY[4], 'summarize-diff') && !capabilityFor(REGISTRY[4], 'locate-test'));
  check('medium risk skips a low-ceiling model', route(T({ risk: 'medium' }), { registry: REGISTRY, hardware: HW }).model_id === 'syn-medium');
  const high = route(T({ kind: 'classify-failure', risk: 'high' }), { registry: REGISTRY, hardware: HW });
  check('high risk routes only to a high ceiling and flags human review', high.ok && high.model_id === 'syn-large' && high.human_review === true);
  check('low risk does not demand human review', r.human_review === false);
  check('large context moves to a bigger window', route(T({ context_tokens: 8000 }), { registry: REGISTRY, hardware: HW }).model_id === 'syn-medium');
  check('deterministic: same inputs, same route', JSON.stringify(route(T(), { registry: REGISTRY, hardware: HW })) === JSON.stringify(r));
  check('registry order does not change the route', route(T(), { registry: [...REGISTRY].reverse(), hardware: HW }).model_id === 'syn-small');
}

// ── Unsupported and impossible tasks fail safely ─────────────────────────────
{
  const cases = [
    ['unknown kind', T({ kind: 'write-exploit' }), 'unsupported_task'],
    ['claimed-only kind (no evidence, unlicensed elsewhere)', T({ kind: 'summarize-diff', risk: 'high', context_tokens: 100 }), null],
    ['risk above every ceiling for the kind', T({ kind: 'cite-line', risk: 'high' }), 'risk_exceeds_ceiling'],
    ['context larger than any window', T({ context_tokens: 40000 }), 'context_too_large'],
  ];
  for (const [name, t, code] of cases) {
    const r = route(t, { registry: REGISTRY, hardware: HW });
    if (code) check(`refused: ${name} → ${code}`, !r.ok && r.code === code, JSON.stringify({ code: r.code }));
  }
  check('summarize-diff goes only to the evidenced, licensed model', route(T({ kind: 'summarize-diff', risk: 'high', context_tokens: 100 }), { registry: REGISTRY, hardware: HW }).model_id === 'syn-large');
  check('insufficient memory refused', route(T({ kind: 'classify-failure', risk: 'high' }), { registry: REGISTRY, hardware: { memory_mb_available: 8000 } }).code === 'insufficient_memory');
  check('memory reserve is honoured', route(T(), { registry: REGISTRY, hardware: { memory_mb_available: 2500 }, policy: { memory_reserve_mb: 1024 } }).code === 'insufficient_memory');
  check('allow-list refuses kinds the system does not serve', route(T(), { registry: REGISTRY, hardware: HW, policy: { allowed_kinds: ['cite-line'] } }).code === 'unsupported_task');
  check('empty registry → no_qualified_model', route(T(), { registry: [], hardware: HW }).code === 'no_qualified_model');
  check('only unlicensed or revoked candidates → no_qualified_model', route(T(), { registry: [REGISTRY[3], REGISTRY[5]], hardware: HW }).code === 'no_qualified_model');
  check('missing registry → registry_unavailable', route(T(), { hardware: HW }).code === 'registry_unavailable');
  check('unknown hardware → hardware_unknown (no guessing)', route(T(), { registry: REGISTRY, hardware: {} }).code === 'hardware_unknown');
  check('malformed registry entries are skipped, not fatal', route(T(), { registry: [null, { foo: 1 }, ...REGISTRY], hardware: HW }).model_id === 'syn-small');
  check('every refusal code is declared', [route(T({ kind: 'x' }), { registry: REGISTRY, hardware: HW }), route(T(), { registry: [], hardware: HW })].every((r) => ROUTE_REFUSALS.includes(r.code)));
}

// ── Scheduler: concurrency, queue bound, overload ────────────────────────────
{
  const rt = createMockRuntime({ latency_ms: 20 });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 2, per_model_concurrency: 2, max_queue: 3 } });
  const jobs = Array.from({ length: 10 }, (_, i) => s.submit(T({ task_id: `ov-${i}` }), { prompt: 'synthetic' }));
  const results = await Promise.all(jobs);
  const by = (o) => results.filter((r) => r.outcome === o).length;
  check('overload: 2 running + 3 queued complete', by('completed') === 5, JSON.stringify(results.map((r) => r.outcome)));
  check('overload: the rest refused at once as overloaded', by('overloaded') === 5 && results.filter((r) => r.outcome === 'overloaded').every((r) => r.code === 'queue_full' && r.run_ms === 0));
  const snap = s.snapshot();
  check('peak concurrency never above the limit', snap.stats.peak_running <= 2 && snap.stats.peak_queue <= 3, JSON.stringify(snap.stats));
  check('scheduler returns to idle', snap.running === 0 && snap.queued === 0);
  check('runtime was called only for admitted work', rt.calls.length === 5);
}

// ── Per-model concurrency and memory budget ──────────────────────────────────
{
  const rt = createMockRuntime({ latency_ms: 15 });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 4, per_model_concurrency: 1, max_queue: 10, memory_budget_mb: 7000 } });
  let maxSmall = 0; let maxMem = 0;
  const probe = setInterval(() => { const sn = s.snapshot(); maxMem = Math.max(maxMem, sn.memory_in_use_mb); }, 2);
  const origGen = rt.generate.bind(rt); let activeSmall = 0;
  rt.generate = (req) => { if (req.model_id === 'syn-small') { activeSmall++; maxSmall = Math.max(maxSmall, activeSmall); } return origGen(req).finally(() => { if (req.model_id === 'syn-small') activeSmall--; }); };
  const rs = await Promise.all([
    s.submit(T({ task_id: 'pm-1' })), s.submit(T({ task_id: 'pm-2' })), s.submit(T({ task_id: 'pm-3' })),
    s.submit(T({ task_id: 'pm-4', kind: 'classify-failure', risk: 'medium' })), s.submit(T({ task_id: 'pm-5', kind: 'classify-failure', risk: 'medium' })),
  ]);
  clearInterval(probe);
  check('per-model concurrency 1 holds', maxSmall === 1, String(maxSmall));
  check('resident memory never above the budget', maxMem <= 7000 && s.snapshot().stats.peak_memory_mb <= 7000, `${maxMem}`);
  check('all tasks still complete under the budget', rs.every((r) => r.outcome === 'completed'), JSON.stringify(rs.map((r) => r.outcome)));
  const big = await s.submit(T({ task_id: 'pm-6', kind: 'classify-failure', risk: 'high' }));
  check('a model larger than the whole budget is refused, not queued forever', big.outcome === 'refused' && big.code === 'insufficient_memory');
}
for (const cap of ['configured ceiling', 'updated hardware headroom']) {
  const hardware = { memory_mb_available: cap === 'configured ceiling' ? 8500 : 24000 };
  const rt = createMockRuntime();
  const s = createScheduler({ registry: REGISTRY, hardware, runtime: rt, limits: { memory_budget_mb: 16000 } });
  const small = s.submit(T({ task_id: 'mem-small' }));
  hardware.memory_mb_available = 8500;
  const medium = s.submit(T({ task_id: 'mem-medium', kind: 'classify-failure', risk: 'medium' }));
  const snapshot = s.snapshot();
  const results = await Promise.all([small, medium]);
  check(`memory: ${cap} cannot take aggregate reservations above host headroom`,
    snapshot.running === 1 && snapshot.queued === 1 && snapshot.memory_budget_mb === 7476
    && s.snapshot().stats.peak_memory_mb <= 7476 && results.every((r) => r.outcome === 'completed'), snapshot);
}
{
  const registry = [{ ...REGISTRY[0] }];
  const s = createScheduler({ registry, hardware: HW, runtime: createMockRuntime(),
    limits: { per_model_concurrency: 2, memory_budget_mb: 7000 } });
  const first = s.submit(T({ task_id: 'before-model-update' }));
  registry[0] = { ...registry[0], memory_mb: 6000, digest: REGISTRY[1].digest };
  const second = s.submit(T({ task_id: 'after-model-update' }));
  const during = s.snapshot();
  const results = await Promise.all([first, second]);
  check('memory: a changed model waits for its old reservation and reserves its new footprint',
    during.running === 1 && during.queued === 1 && during.memory_in_use_mb === 2000
    && s.snapshot().memory_in_use_mb === 6000 && results.every((r) => r.outcome === 'completed'), during);
}

// ── What the adapter says about itself is not trusted ───────────────────────
{
  const calls = [];
  const say = (text, tokens_out) => createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate: async (a) => { calls.push(a); return { text, tokens_in: 1, tokens_out }; } } });
  const small = T({ max_output_tokens: 2 });
  check('output larger than any tokenizer allows is refused whatever count is reported', (await say('x'.repeat(33), 1).submit(small, { prompt: 'p' })).outcome === 'output_limit_exceeded');
  check('output at the byte bound completes', (await say('x'.repeat(32), 2).submit(small, { prompt: 'p' })).outcome === 'completed');
  check('the adapter receives the exact revision', calls.every((c) => c.model_digest === REGISTRY[0].digest));
  const before = calls.length;
  const long = await say('x', 1).submit(T({ context_tokens: 2 }), { prompt: 'é'.repeat(17) });
  check('a prompt that cannot fit its declared context tokens is refused before the runtime', long.outcome === 'refused' && long.code === 'prompt_exceeds_context_tokens' && calls.length === before, JSON.stringify(long));
  const unpinned = route(T(), { registry: [{ ...REGISTRY[0], digest: undefined }], hardware: HW });
  check('an entry without a digest is not routed', !unpinned.ok && unpinned.code === 'no_qualified_model' && unpinned.considered[0].reason === 'revision_not_pinned');
  check('a timeout the timer cannot hold is refused, not run at once', validateTask(T({ timeout_ms: 2 ** 31 })) === 'timeout_ms' && validateTask(T({ timeout_ms: 2 ** 31 - 1 })) === null
    && (() => { try { createScheduler({ registry: REGISTRY, hardware: HW, runtime: createMockRuntime(), limits: { default_timeout_ms: 2 ** 31 } }); return false; } catch { return true; } })());
}

// ── Cancellation, timeout, runtime failure, halt ─────────────────────────────
{
  const rt = createMockRuntime({ latency_ms: 40 });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 1, max_queue: 5 } });
  const c1 = new AbortController(); const c2 = new AbortController();
  const running = s.submit(T({ task_id: 'c-run' }), { signal: c1.signal });
  const queued = s.submit(T({ task_id: 'c-queued' }), { signal: c2.signal });
  await sleep(5);
  c2.abort(); c1.abort();
  const [a, b] = await Promise.all([running, queued]);
  check('cancel while running → cancelled', a.outcome === 'cancelled', JSON.stringify(a));
  check('cancel in queue → cancelled_in_queue, runtime never called', b.outcome === 'cancelled' && b.code === 'cancelled_in_queue' && rt.calls.length === 1);
  const pre = new AbortController(); pre.abort();
  check('already-aborted signal is refused before start', (await s.submit(T({ task_id: 'c-pre' }), { signal: pre.signal })).code === 'cancelled_before_start');
  await s.idle();
  check('slots released after cancellations', s.snapshot().running === 0);
}
for (const outcome of ['cancelled', 'halted']) {
  let settle, runtimeSignal;
  const runtime = { generate({ signal }) {
    runtimeSignal = signal;
    return new Promise((resolve) => { settle = resolve; });
  } };
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime, limits: { max_concurrent: 1, max_queue: 0 } });
  const controller = new AbortController();
  const pending = s.submit(T(), { signal: controller.signal });
  if (outcome === 'cancelled') controller.abort();
  else s.halt();
  const early = await Promise.race([pending, sleep(50).then(() => null)]);
  const during = s.snapshot();
  const next = await s.submit(T({ task_id: 'while-still-running' }));
  settle({ text: 'late result', tokens_in: 1, tokens_out: 1 });
  await pending;
  await s.idle();
  check(`${outcome}: result resolves promptly even if the runtime ignores its signal`,
    early?.outcome === outcome && early.code === outcome && runtimeSignal.aborted, early);
  check(`${outcome}: the slot and reservation are held until settlement and late text is discarded`,
    during.running === 1 && during.stuck === 1 && during.memory_in_use_mb === 2000
    && next.outcome === (outcome === 'cancelled' ? 'overloaded' : 'halted')
    && s.snapshot().running === 0 && s.snapshot().stats.completed === 0, during);
}
{
  // A runtime that blocks the thread answers before the timer can fire.
  const block = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
  for (const [name, generate] of [
    ['at once', async () => { block(60); return { text: 'LATE', tokens_in: 1, tokens_out: 1 }; }],
    ['after a wait', async () => { await new Promise((r) => setTimeout(r, 1)); block(60); return { text: 'LATE', tokens_in: 1, tokens_out: 1 }; }],
    ['with an error', async () => { block(60); throw new Error('late'); }],
  ]) {
    const b = createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate } });
    const r = await b.submit(T({ task_id: 'late-1', timeout_ms: 20 }));
    await b.idle();
    check(`a late answer that blocked the thread (${name}) is a timeout, not a result`, r.outcome === 'timeout' && r.text === undefined && b.snapshot().running === 0 && b.snapshot().stats.completed === 0, r);
  }
  const odd = createScheduler({ registry: REGISTRY, hardware: HW, runtime: createMockRuntime() });
  const said = await Promise.all([[T({ task_id: 'od-1' }), null], [T({ task_id: 'od-2' }), { signal: {} }], [T({ task_id: 'od-3' }), { signal: 'x' }]].map(([t, o]) => { try { return odd.submit(t, o).catch(() => 'rejected'); } catch { return 'threw'; } }));
  check('null options and an unusable signal resolve, never throw', said[0].outcome === 'completed' && said[1].code === 'invalid_signal' && said[2].code === 'invalid_signal', said);
}
{
  const rt = createMockRuntime({ latency_ms: 200 });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 1, max_queue: 2 } });
  const r = await s.submit(T({ task_id: 'to-1', timeout_ms: 20 }));
  check('timeout reported', r.outcome === 'timeout');
  await s.idle();
  check('slot released after a timeout when the runtime honours its signal', s.snapshot().running === 0);
}
{
  // Adversarial: a runtime that ignores its signal must not let the scheduler overcommit.
  let finishStuck;
  const stuckRt = { name: 'stuck', kind: 'mock', calls: [], generate() { return new Promise((res) => { finishStuck = () => res({ text: 'late', tokens_in: 1, tokens_out: 1 }); }); } };
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: stuckRt, limits: { max_concurrent: 1, max_queue: 0 } });
  const r = await s.submit(T({ task_id: 'st-1', timeout_ms: 10 }));
  check('stuck runtime: timeout reported', r.outcome === 'timeout');
  check('stuck runtime: slot stays held (reported as stuck)', s.snapshot().running === 1 && s.snapshot().stuck === 1);
  const r2 = await s.submit(T({ task_id: 'st-2' }));
  check('stuck runtime: new work refused as overloaded, not overcommitted', r2.outcome === 'overloaded');
  finishStuck(); await Promise.race([s.idle(), sleep(500)]);
  check('stuck runtime: slot freed once it finally settles; late output discarded', s.snapshot().running === 0 && s.snapshot().stats.completed === 0);
}
{
  // 2026-12-20 follow-up: a stuck runtime with max_queue > 0 must not strand queued work.
  let finishStuck;
  const stuckRt = { name: 'stuck', kind: 'mock', generate() { return new Promise((res) => { finishStuck = () => res({ text: 'late' }); }); } };
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: stuckRt, limits: { max_concurrent: 1, max_queue: 2, queue_timeout_ms: 40 } });
  const r1 = await s.submit(T({ task_id: 'qd-1', timeout_ms: 10 }));
  check('queue deadline: stuck runtime holds the only slot after its timeout', r1.outcome === 'timeout' && s.snapshot().stuck === 1);
  const t0 = Date.now();
  const [q2, q3] = await Promise.race([Promise.all([s.submit(T({ task_id: 'qd-2' })), s.submit(T({ task_id: 'qd-3' }))]), sleep(2000).then(() => [null, null])]);
  check('queue deadline: every queued job resolves as overloaded/queue_timeout instead of waiting forever', q2?.outcome === 'overloaded' && q2.code === 'queue_timeout' && q3?.code === 'queue_timeout', { q2, q3 });
  check('queue deadline: resolved near the deadline, not at the test guard', Date.now() - t0 < 1000 && s.snapshot().queued === 0 && s.snapshot().running === 1);
  finishStuck(); await Promise.race([s.idle(), sleep(500)]);
  {
    // A job that starts before its deadline keeps running past it.
    const rt = { name: 'timed', kind: 'mock', generate: ({ prompt, signal }) => new Promise((res, rej) => { const h = setTimeout(() => res({ text: 'ok', tokens_in: 1, tokens_out: 1 }), prompt === 'long' ? 200 : 30); signal.addEventListener('abort', () => { clearTimeout(h); rej(new Error('aborted')); }); }) };
    const s2 = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 1, max_queue: 1, queue_timeout_ms: 100 } });
    const [a1, a2] = await Promise.all([s2.submit(T({ task_id: 'qd-a', timeout_ms: 1000 }), { prompt: 'short' }), s2.submit(T({ task_id: 'qd-b', timeout_ms: 1000 }), { prompt: 'long' })]);
    check('queue deadline: a queued job that started in time completes although it ran past queue_timeout_ms', a1.outcome === 'completed' && a2.outcome === 'completed' && a2.queued_ms < 100 && a2.run_ms >= 150, { a1: a1.outcome, a2: a2.outcome, q: a2.queued_ms, r: a2.run_ms });
  }
  check('queue deadline: an invalid queue_timeout_ms is refused', (() => { try { createScheduler({ registry: REGISTRY, hardware: HW, runtime: stuckRt, limits: { queue_timeout_ms: 0 } }); return false; } catch { return true; } })());
}
{
  const moduleUrl = new URL('../tools/intel/lib/routing.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { createScheduler } from ${JSON.stringify(moduleUrl)};
    const s = createScheduler({
      registry: ${JSON.stringify(REGISTRY)}, hardware: ${JSON.stringify(HW)},
      runtime: { generate: () => new Promise(() => {}) },
      limits: { max_concurrent: 1, max_queue: 1, queue_timeout_ms: 30 },
    });
    await s.submit(${JSON.stringify(T({ timeout_ms: 10 }))});
    const queued = await s.submit(${JSON.stringify(T({ task_id: 'queue-only' }))});
    console.log(queued.code);
  `], { encoding: 'utf8', timeout: 5000 });
  check('queue deadline: resolves in a standalone process with no other event-loop handles',
    child.status === 0 && child.stdout.trim() === 'queue_timeout', child.stderr);
}
{
  const rt = createMockRuntime({ latency_ms: 5, fail: (req) => (req.model_id === 'syn-small' ? new Error('synthetic crash') : null) });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt });
  const r = await s.submit(T({ task_id: 'rf-1' }));
  check('runtime error becomes a result, not a throw', r.outcome === 'runtime_error' && r.detail === 'synthetic crash');
  const throwing = createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate() { throw new Error('sync boom'); } } });
  check('synchronous runtime throw is contained', (await throwing.submit(T({ task_id: 'rf-2' }))).outcome === 'runtime_error');
  const garbage = createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate: async () => ({ nope: 1 }) } });
  check('malformed runtime output rejected', (await garbage.submit(T({ task_id: 'rf-3' }))).code === 'malformed_runtime_output');
  const chatty = createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate: async () => ({ text: 'x', tokens_in: 1, tokens_out: 5000 }) } });
  check('output beyond max_output_tokens rejected', (await chatty.submit(T({ task_id: 'rf-4' }))).outcome === 'output_limit_exceeded');
  for (const counts of [{ tokens_in: 1 }, { tokens_in: 1, tokens_out: -1 }, { tokens_in: 1, tokens_out: 0.5 }]) {
    const missing = createScheduler({ registry: REGISTRY, hardware: HW, runtime: { generate: async () => ({ text: 'response', ...counts }) } });
    const result = await missing.submit(T());
    check(`runtime output with invalid token counts is refused (${JSON.stringify(counts)})`,
      result.outcome === 'runtime_error' && result.code === 'malformed_runtime_output' && result.text === undefined);
  }
  check('oversized prompt refused before routing', (await s.submit(T({ task_id: 'rf-5' }), { prompt: 'x'.repeat(300 * 1024) })).code === 'prompt_too_large');
  check('unsupported task refused by the scheduler, runtime not called', (await s.submit(T({ task_id: 'rf-6', kind: 'write-exploit' }))).code === 'unsupported_task');
  const dupS = createScheduler({ registry: REGISTRY, hardware: HW, runtime: createMockRuntime({ latency_ms: 20 }) });
  const d1 = dupS.submit(T({ task_id: 'dup' })); const d2 = await dupS.submit(T({ task_id: 'dup' }));
  check('duplicate in-flight task id refused', d2.code === 'duplicate_task_id'); await d1;
}
{
  const rt = createMockRuntime({ latency_ms: 50 });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 1, max_queue: 4 } });
  const ps = [0, 1, 2].map((i) => s.submit(T({ task_id: `h-${i}` })));
  await sleep(5); s.halt();
  const rs = await Promise.all(ps);
  check('halt stops running and queued work', rs.every((r) => r.outcome === 'halted'), JSON.stringify(rs.map((r) => r.outcome)));
  check('after halt new work is refused', (await s.submit(T({ task_id: 'h-9' }))).outcome === 'halted');
  check('every outcome is declared', rs.every((r) => RUN_OUTCOMES.includes(r.outcome)));
}
{
  let threw = 0;
  for (const bad of [{ registry: REGISTRY, hardware: HW }, { registry: REGISTRY, hardware: HW, runtime: createMockRuntime(), limits: { max_concurrent: 0 } }, { registry: REGISTRY, hardware: HW, runtime: createMockRuntime(), limits: { max_queue: -1 } }]) {
    try { createScheduler(bad); } catch { threw++; }
  }
  check('scheduler refuses missing runtime and invalid limits', threw === 3);
}

// ── Synthetic soak: many tasks, random latencies, cancellations ──────────────
{
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const rt = createMockRuntime({ latency: () => 1 + Math.floor(rnd() * 10), fail: () => (rnd() < 0.05 ? new Error('flaky') : null) });
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: rt, limits: { max_concurrent: 3, per_model_concurrency: 2, max_queue: 6, memory_budget_mb: 9000 } });
  const kinds = ['locate-test', 'cite-line', 'classify-failure', 'nope'];
  const ps = [];
  for (let i = 0; i < 200; i++) {
    const c = new AbortController();
    ps.push(s.submit(T({ task_id: `soak-${i}`, kind: kinds[i % 4], risk: i % 4 === 2 ? 'medium' : 'low' }), { signal: c.signal }));
    if (i % 17 === 0) setTimeout(() => c.abort(), 3);
    if (i % 25 === 0) await sleep(4);
  }
  const rs = await Promise.all(ps); await s.idle();
  const sn = s.snapshot();
  check('soak: every submission resolved exactly once', rs.length === 200 && rs.every((r) => RUN_OUTCOMES.includes(r.outcome)));
  check('soak: limits held throughout', sn.stats.peak_running <= 3 && sn.stats.peak_queue <= 6 && sn.stats.peak_memory_mb <= 9000, JSON.stringify(sn.stats));
  check('soak: unsupported kind always refused', rs.filter((_, i) => i % 4 === 3).every((r) => r.outcome === 'refused' && r.code === 'unsupported_task'));
  check('soak: idle afterwards', sn.running === 0 && sn.queued === 0);
}

// ── Review follow-ups (2026-12-20) ───────────────────────────────────────────
{
  // F4: a queued job is re-routed when it starts; a revocation while it waited is honoured.
  const reg = structuredClone(REGISTRY);
  const rt = createMockRuntime({ latency_ms: 30 });
  const s = createScheduler({ registry: reg, hardware: HW, runtime: rt, limits: { max_concurrent: 1, max_queue: 5 } });
  const a = s.submit(T({ task_id: 'rv-a', kind: 'classify-failure', risk: 'medium' }));
  const b = s.submit(T({ task_id: 'rv-b' }));
  const c = s.submit(T({ task_id: 'rv-c', kind: 'summarize-diff', risk: 'high' }));
  reg.find((m) => m.model_id === 'syn-small').revoked = true; // rv-b would have run here
  reg.find((m) => m.model_id === 'syn-large').licence_qualified = false; // rv-c's only eligible model
  const [ra, rb, rc] = await Promise.all([a, b, c]); await s.idle();
  check('revocation while queued: the job is re-routed to a still-eligible model', ra.outcome === 'completed' && rb.outcome === 'completed' && rb.model_id === 'syn-medium', JSON.stringify(rb));
  check('no eligible model left at start: refused with revalidated_at_start, runtime never called', rc.outcome === 'refused' && ROUTE_REFUSALS.includes(rc.code) && rc.detail === 'revalidated_at_start' && rc.model_id === null && rt.calls.length === 2, JSON.stringify(rc));
  check('the revoked model never ran after its revocation', !rt.calls.slice(1).some((x) => x.model_id === 'syn-small'));
}
{
  // A caller that edits its task after submitting must not move its limits or its slot.
  const task = { task_id: 'edited', kind: 'locate-test', risk: 'low', context_tokens: 100, max_output_tokens: 5 };
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: createMockRuntime({ latency_ms: 5, tokens: () => 50 }), limits: { max_concurrent: 1, queue_timeout_ms: 200 } });
  const pending = s.submit(task);
  Object.assign(task, { task_id: 'other', max_output_tokens: 1_000_000 });
  const first = await pending;
  check('editing a submitted task cannot raise its output limit or change its id', first.outcome === 'output_limit_exceeded' && first.task_id === 'edited', JSON.stringify(first));
  await s.idle();
  const second = await s.submit({ ...task, task_id: 'next', max_output_tokens: 60 });
  check('editing a submitted task cannot leak its slot', second.outcome === 'completed' && s.snapshot().stuck === 0, JSON.stringify([second, s.snapshot()]));
  const hostile = { ...task, get task_id() { throw new Error('no'); } };
  check('a task that throws when read is refused, never thrown', (await s.submit(hostile)).outcome === 'refused');
}
{
  // F5: a null or undefined task resolves to a structured refusal, never a rejection.
  const s = createScheduler({ registry: REGISTRY, hardware: HW, runtime: createMockRuntime() });
  let threw = false; let rs = [];
  try { rs = await Promise.all([s.submit(null), s.submit(undefined), s.submit(42)]); } catch { threw = true; }
  check('null/undefined/non-object task: resolves refused with task_id null, never rejects', !threw && rs.length === 3 && rs.every((r) => r.outcome === 'refused' && r.task_id === null), JSON.stringify(rs));
}

// ── The real modules joined: INT-049 to INT-054 on a real signed release ─────
// Real: runtime, registry, hardware policy, context, scheduler, benchmark harness, release path.
// Synthetic: the provider (a mock that holds no model), the registry entry, the hardware facts.
{
  const GiB = 1024 ** 3;
  const json = (f) => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
  const profileOf = (name, over = {}) => buildProfile({ ...json(`./fixtures/intel-hardware/${name}.json`).probe, ...over });
  const profile = profileOf('linux-x64-cpu-64g');
  const body = (n, over = {}) => ({ record_id: `rec_run_${n}`, kind: 'repair-pattern', title: `Retry limit ${n}`, data: { path: `src/m${n}.js`, commit: 'c'.repeat(40), line_start: 3, line_end: 4, text: `const limit = ${n};\nretry(limit);` }, ...over });
  const world = await realRelease([body(1), body(2), body(3, { depends_on: ['rec_run_1'] })]);
  let tick = world.now();
  const at = () => new Date((tick += 1000)).toISOString();
  const entry = { ...json('./fixtures/intel-models/entries.json').entries['apache-coder-v1'], model_id: MOCK_MODEL };
  const REVIEWER = { role: 'reviewer', id: 'reviewer-1' };
  const event = (registry, action, over = {}) => applyEvent(registry, { action, model_id: entry.model_id, version: 1, at: at(), by: REVIEWER, ...over }, { authorize: () => true });
  const modelRights = () => ({ permitted: true });
  const resolveBinding = (_p, id) => (id === entry.model_id ? { version: 1, source_revision: entry.source.revision } : null);

  // 1. A model whose rights are reviewed may be evaluated, and nothing else, before it is qualified.
  const registry = createRegistry();
  event(registry, 'register', { by: { role: 'processor', id: 'processor-1' }, entry });
  const budget = computeBudget(profile);
  const decisions = { evaluate_before_qualification: true }; // a test value: the owner has not decided this
  const select = (use) => selectModel(registry, { use, model_id: entry.model_id, version: 1, context_tokens: 4096 }, { budget, rights: modelRights, at: at(), decisions });
  const proposed = select('evaluation');
  event(registry, 'qualify-rights');
  check('joined: an unreviewed model is not evaluated; a rights-qualified one may be, and may do nothing else',
    !proposed.ok && select('evaluation').ok && !select('local-inference').ok && !select('output-in-repository').ok);
  const provider = createMockProvider({ behaviour: 'echo' });
  const gate = (use) => createRuntime({ providers: [provider], authorizeModel: runtimeAuthorizer(registry, { use, context_tokens: 4096, budget, rights: modelRights, at, resolveBinding, decisions }) });
  const dataset = loadDataset(json('../tools/intel/bench/tasks.synthetic.v1.json'), json('../tools/intel/bench/answers.synthetic.v1.json'));
  const model = { model_id: entry.model_id, digest: modelDigest(entry) };
  const measure = (use) => runBenchmark({ dataset, runtime: runtimeAdapter(gate(use), { provider: provider.id, kind: 'mock' }), model, protocol: { repetitions: 1, warmup_runs: 0 } });
  const denied = await measure('local-inference'), bench = await measure('evaluation');
  check('joined: the benchmark reaches the provider only through the registry gate', denied.record.metrics.outcomes.runtime_error === dataset.tasks.length
    && bench.record.metrics.outcomes.completed === dataset.tasks.length && provider.stats.calls === dataset.tasks.length, JSON.stringify(bench));

  // 2. The result record becomes the evidence of the qualification, and says what it is.
  const { evidence } = evaluationEvidence(bench.record, model);
  check('joined: evidence is the digest of the whole result record, and a mock run is synthetic', evidence.digest === bench.record.result_id.split(':')[1] && evidence.synthetic === true && evidence.measured_at === bench.record.provenance.generated_at);
  const edited = structuredClone(bench.record); edited.metrics.overall.accuracy = 1;
  check('joined: an edited record, or one of other weights, is no evidence', evaluationEvidence(edited, model).code === 'record_altered'
    && evaluationEvidence(bench.record, { ...model, digest: `sha256:${'0'.repeat(64)}` }).code === 'wrong_model' && evaluationEvidence(null, model).code === 'record_altered'
    && [undefined, null, ''].every((digest) => evaluationEvidence(bench.record, { ...model, digest }).code === 'wrong_model') && evaluationEvidence(bench.record, { ...model, model_id: 'mock/other' }).code === 'wrong_model');
  // The harness stamps the real time; the release above lives on its own clock.
  tick = Math.max(tick, Date.parse(evidence.measured_at));
  check('joined: the reviewer qualifies with it', event(registry, 'qualify', { evidence }).ok && status(registry, entry.model_id, 1) === 'qualified');

  // 3. A run.
  const grant = { model_id: entry.model_id, version: 1, kind: 'locate-test', risk_ceiling: 'medium', evidence_digest: evidence.digest };
  const runner = (over = {}) => createLocalRunner({
    provider, kind: 'mock', registry, resolveBinding, capabilities: [grant], modelRights, profile, context_tokens: 4096,
    knowledge: world.client, recordRights: () => true, mode: 'test', now: world.now, ...over,
  });
  const ask = (r, over = {}, options) => r.run({ query: 'Where is the retry limit?', budget_tokens: 1000, ...over, task: { task_id: 'run-1', kind: 'locate-test', risk: 'low', max_output_tokens: 64, ...over.task } }, options);
  const before = provider.stats.calls;
  const done = await ask(runner());
  const pv = done.provenance;
  check('joined: a run completes with the released records cited', done.ok && done.text.startsWith('echo:') && done.citations.length === 3 && done.human_review === false && provider.stats.calls === before + 1, JSON.stringify(done));
  check('joined: provenance names the exact model, revision, licence and evidence', pv?.record === RUN_RECORD && pv.mode === 'test' && pv.model.version === 1 && pv.model.source.revision === entry.source.revision
    && pv.model.digest === modelDigest(entry) && pv.model.licence.spdx === 'Apache-2.0' && pv.model.licence.text_sha256 === entry.licence.text_sha256 && pv.model.evidence.digest === evidence.digest && pv.model.evidence.synthetic === true);
  check('joined: provenance names the hardware, the budget and what the provider is', pv?.hardware.profile.cpu.logical_cores === profile.cpu.logical_cores && pv.hardware.backend === 'cpu' && pv.hardware.max_model_bytes === budget.max_model_bytes && pv.runtime.kind === 'mock' && pv.runtime.locality === 'in-process' && pv.runtime.binding === 'stated-by-host');
  check('joined: provenance binds the context, its release and the answer by digest, without their text', pv?.context.generation_id === 'g1' && /^sha256:[0-9a-f]{64}$/.test(pv.context.sha256) && pv.context.citations.length === 3 && pv.context.citations[0].commit === 'c'.repeat(40)
    && pv.result.sha256 === digestOf(done.text) && pv.result.finish_reason === 'stop' && !JSON.stringify(pv).includes('retry(limit)') && !JSON.stringify(pv).includes(done.text));
  check('joined: the same run gives the same context, prompt and answer digests', await ask(runner()).then((r) => r.provenance.context.sha256 === pv.context.sha256 && r.provenance.prompt_sha256 === pv.prompt_sha256 && r.provenance.result.sha256 === pv.result.sha256));
  check('joined: retrieval may be the caller\'s own', (await ask(runner(), { hits: [{ record_id: 'rec_run_2', score: 1 }] })).citations?.map((c) => c.record_id).join() === 'rec_run_2');

  // 4. Every gate is the real one: closing it stops the run before the provider is called.
  const calls = provider.stats.calls;
  const small = profileOf('linux-x64-cpu-64g', { total_memory_bytes: 16 * GiB, available_memory_bytes: 6 * GiB });
  const refusals = {
    'synthetic evidence in operational mode': [await ask(runner({ mode: 'operational' })), 'no_qualified_model'],
    'no capability grant': [await ask(runner({ capabilities: [] })), 'unsupported_task'],
    'a grant that names another evaluation run': [await ask(runner({ capabilities: [{ ...grant, evidence_digest: 'f'.repeat(64) }] })), 'unsupported_task'],
    'a grant with no evidence': [await ask(runner({ capabilities: [{ ...grant, evidence_digest: undefined }] })), 'unsupported_task'],
    'another kind of task': [await ask(runner(), { task: { kind: 'cite-line' } }), 'unsupported_task'],
    'a risk above the grant': [await ask(runner(), { task: { risk: 'high' } }), 'risk_exceeds_ceiling'],
    'a prompt and answer above the window': [await ask(runner({ context_tokens: 300 })), 'context_too_large'],
    'a machine with too little memory': [await ask(runner({ profile: small })), 'insufficient_memory'],
    'unknown hardware': [await ask(runner({ profile: profileOf('unknown-riscv') })), 'hardware_unknown'],
    'another revision loaded': [await ask(runner({ resolveBinding: () => ({ version: 1, source_revision: 'a'.repeat(40) }) })), 'no_qualified_model'],
    'nothing loaded': [await ask(runner({ resolveBinding: () => null })), 'no_qualified_model'],
    'model rights refused': [await ask(runner({ modelRights: () => ({ permitted: false }) })), 'no_qualified_model'],
    'a registry that cannot be read': [await ask(runner({ registry: { get log() { throw new Error('gone'); } } })), 'registry_unavailable'],
    'record rights refused': [await ask(runner({ recordRights: () => false })), 'no_admitted_evidence'],
    'held-out records': [await ask(runner({ heldout: new Set(['rec_run_1', 'rec_run_2', 'rec_run_3']) })), 'no_admitted_evidence'],
    'records that are not in the release': [await ask(runner(), { hits: [{ record_id: 'rec_run_9', score: 1 }] }), 'no_admitted_evidence'],
    'a context budget too small': [await ask(runner(), { budget_tokens: 5 }), 'budget_too_small'],
    'no verified generation': [await ask(runner({ knowledge: { ...world.client, contextGeneration: async () => ({ ok: false, reason: 'stale' }) } })), 'knowledge_unavailable'],
    'a search that is refused': [await ask(runner({ knowledge: { ...world.client, search: async () => ({ ok: false, reason: 'stale', hits: [] }) } })), 'knowledge_unavailable'],
    'a search that throws': [await ask(runner({ knowledge: { ...world.client, search: async () => { throw new Error('disk'); } } })), 'knowledge_unavailable'],
    'no request': [await runner().run(), 'invalid_request'],
    'a task that is no object': [await runner().run({ task: 'x', query: 'q', budget_tokens: 1000 }), 'invalid_request'],
    'a question that is no text': [await ask(runner(), { query: 7 }), 'invalid_request'],
    'an empty question': [await ask(runner(), { query: '' }), 'invalid_request'],
  };
  for (const [name, [r, code]] of Object.entries(refusals)) check(`joined: refused, ${name} (${code})`, r.ok === false && r.outcome === 'refused' && r.code === code && r.text === undefined && r.provenance === undefined, JSON.stringify(r));
  check('joined: no refused run reached the provider', provider.stats.calls === calls, `${provider.stats.calls - calls}`);
  const throws = (over) => { try { runner(over); return false; } catch (e) { return e instanceof TypeError; } };
  check('joined: a remote provider, a bare generation object and an unnamed kind are refused at once', throws({ provider: createMockProvider({ id: 'far', locality: 'remote', endpoint: 'https://models.example.com' }) })
    && throws({ knowledge: { generation_id: 'g1', verified: true, records: [] } }) && throws({ kind: undefined }));
  const names = (over, text) => { try { runner(over); return false; } catch (e) { return e instanceof TypeError && e.message.includes(text); } };
  check('joined: a bad option is named', names({ kind: '' }, 'kind') && names({ kind: 7 }, 'kind') && names({ context_tokens: 0 }, 'context_tokens') && names({ context_tokens: 1.5 }, 'context_tokens') && names({ knowledge: null }, 'sync client') && names({ knowledge: { contextGeneration() {} } }, 'sync client')
    && names({ provider: createMockProvider({ id: 'far', locality: 'remote', endpoint: 'https://models.example.com' }) }, 'provider refused'));
  const [first] = entry.files, digests = [entry, { ...entry, source: { ...entry.source, revision: 'b'.repeat(40) } }, { ...entry, files: [{ ...first, sha256: 'b'.repeat(64) }, ...entry.files.slice(1)] }, { ...entry, files: [...entry.files, { ...first, path: 'zz.bin' }] }].map(modelDigest);
  const twoFiles = [first, { ...first, path: 'zz.bin' }];
  check('joined: the model digest covers the source revision and every file, in any order', new Set(digests).size === 4 && modelDigest({ ...entry, files: twoFiles }) === modelDigest({ ...entry, files: [...twoFiles].reverse() }));
  check('joined: a runner keeps to one device, so its one memory account cannot be spent twice', (await ask(runner({ profile: profileOf('linux-x64-rtx4090'), device: { backend: 'cuda', device: 0 } }))).provenance?.hardware.backend === 'cuda'
    && (await ask(runner({ device: { backend: 'cuda', device: 0 } }))).code === 'hardware_unknown');

  // 5. Failure and cancellation pass through as outcomes, without the provider's text.
  const broken = await ask(runner({ provider: createMockProvider({ behaviour: 'throw' }) }));
  check('joined: a provider that fails gives a code, never its own text', broken.outcome === 'runtime_error' && broken.detail === 'provider-error' && !JSON.stringify(broken).includes('retry(limit)'), JSON.stringify(broken));
  const slow = createMockProvider({ behaviour: 'hang' }), ctl = new AbortController(), slowRunner = runner({ provider: slow });
  const pending = ask(slowRunner, {}, { signal: ctl.signal });
  await sleep(20); ctl.abort();
  check('joined: cancelling a run reaches the provider', (await pending).outcome === 'cancelled' && slow.stats.aborts === 1);
  check('joined: a task deadline ends the run', (await ask(slowRunner, { task: { timeout_ms: 20 } })).outcome === 'timeout');

  // 6. What is withdrawn while the model works takes the answer with it.
  const during = (act) => { const p = createMockProvider(); const real = p.generate; p.generate = async (...a) => { const out = await real(...a); await act(); return out; }; return p; };
  const lost = await ask(runner({ provider: during(() => world.revoke('rec_run_1')) }));
  check('joined: a record revoked during the run withholds the answer', lost.code === 'context_withdrawn' && lost.text === undefined, JSON.stringify(lost));
  const next = await ask(runner());
  check('joined: the next run no longer sees the record, nor what builds on it', next.ok && next.citations.map((c) => c.record_id).join() === 'rec_run_2');
  const suspended = await ask(runner({ provider: during(() => event(registry, 'suspend')) }));
  check('joined: a model suspended during the run withholds the answer', suspended.code === 'model_withdrawn', JSON.stringify(suspended));
  check('joined: the next run is refused', (await ask(runner())).code === 'no_qualified_model');
  check('joined: every refusal of the runner itself was produced here', ['invalid_request', 'knowledge_unavailable', 'no_admitted_evidence', 'context_withdrawn', 'model_withdrawn'].join() === RUN_REFUSALS.join() && contract.local_run.record === RUN_RECORD && contract.local_run.refusals.join() === RUN_REFUSALS.join());
  world.cleanup();
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
