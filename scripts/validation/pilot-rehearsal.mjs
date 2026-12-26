/* Isolated rehearsal of the network pipeline (#788, #789, #793; pilot #712).
 *
 * Joins the parts the qualification suites test one by one, on one synthetic
 * chain under the Sepolia test identity:
 *
 *   gateway fixture → HTTPS adapter → strict reader → range runner → outbox →
 *   queue → projection → fork classification → rewind → independent rebuild →
 *   finality → release pointer
 *
 * and counts what the run used. The counts feed the cost model with the
 * assumptions written into the record. Nothing here opens a socket, reads a
 * binding or measures a hosted service: every latency is `not_measured`.
 *
 *   node scripts/validation/pilot-rehearsal.mjs            compare with the committed record
 *   node scripts/validation/pilot-rehearsal.mjs --write    write it
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGatewayFixture } from '../../test/sim/gateway-fixture.mjs';
import { createHttpsRpcAdapter } from '../../worker/lib/chain/adapters/https-rpc.js';
import { createStrictReader } from '../../worker/lib/chain/strict-gateway.js';
import * as OB from '../../worker/lib/chain/ingest-outbox.js';
import * as FR from '../../worker/lib/chain/fork-recovery.js';
import { monthCost } from '../../worker/lib/cost-model.js';

export const RECORD_PATH = 'docs/rehearsals/2026-12-23-pilot-pipeline.json';
export const PLAN = Object.freeze({ from: 1000, to: 1299, window: 10, ancestor: 1284, finalized_before: 1279, reorg_growth: 1, seed: 'pilot-rehearsal' });
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GENESIS = '0x' + createHash('sha256').update('synthetic-sepolia-genesis').digest('hex');
const ADDR = '0x' + 'ab'.repeat(20), TOPIC = '0x' + '11'.repeat(32);
const PARTITION = 'p0';

/** Synthetic balance changes: the log's data is a signed amount, one per block. */
const amount = (n) => (n % 7 === 0 ? -9 : 2);
const logsAt = (from, to) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => from + i).map((n) => [n, [{ address: ADDR, topics: [TOPIC], data: `0x${n.toString(16).padStart(64, '0')}` }]]));

export async function rehearse({ plan = PLAN, drop = null } = {}) {
  let t = 1_700_000_000_000;
  const clock = () => t;
  const steps = [];
  const step = (id, ok, detail) => { steps.push({ id, ok: !!ok, ...detail }); };

  const gw = createGatewayFixture({ chainId: 11155111, genesisHash: GENESIS, seed: plan.seed, head: plan.to, finalityLag: plan.to - plan.finalized_before, maxLogRange: 50, logsAt: logsAt(plan.from, plan.to + 10) });
  const { adapter } = createHttpsRpcAdapter({ endpointId: 'fixture:sepolia', readClass: 'interactive', clock, expected: { networkId: 'eip155:11155111', genesisHash: GENESIS }, transport: gw.transport });
  const reader = createStrictReader({ adapter, network: 'sepolia', sleep: async (ms) => { t += ms; } });

  const coord = OB.createCoordinator({ chain: 'eip155:11155111', source: 'fixture', clock });
  const stores = OB.createStores({ namespace: 'simulated' });
  const queue = OB.createQueue({ clock });
  const lease = coord.acquire('rehearsal');
  const base = { coord, stores, queue, fence: lease.token, partition: PARTITION };

  // Everything downstream works from stored bytes, never from the reader's memory.
  const stored = () => [...stores.d1.manifests.values()].sort((a, b) => a.from - b.from).flatMap((m) => JSON.parse(stores.r2.get(m.key).bytes).events);
  const applied = new Map(); // op_id → times applied and not undone
  const apply = (ref) => applied.set(ref.op_id, (applied.get(ref.op_id) ?? 0) + 1);
  const maxDepth = { value: 0 };
  const readBlock = async (n) => { const r = await reader.read('getBlock', { block: n }); return r.ok ? { number: r.value.number, hash: r.value.hash, parentHash: r.value.parentHash } : null; };

  async function fetchRange(a, b) {
    const logs = await reader.getLogsPaged({ fromBlock: a, toBlock: b, address: ADDR }, { maxRange: 50 });
    if (!logs.ok) return { ok: false, error: logs.failure_class };
    const blocks = [];
    for (let n = a; n <= b; n++) {
      if (n === drop) continue;
      const h = await readBlock(n);
      if (!h) return { ok: false, error: 'unavailable' };
      if (logs.value.some((l) => l.blockNumber === n && l.blockHash !== h.hash)) return { ok: false, error: 'unavailable' };
      blocks.push({ ...h, events: logs.value.filter((l) => l.blockNumber === n).map(() => ({ account: 'acct-1', delta: String(amount(n)) })) });
    }
    return { ok: true, blocks };
  }
  async function forward(from, to, checkpoint, crash = {}) {
    const got = [];
    const run = await FR.runRange({ from, to, fetchRange, checkpoint, settings: { ...FR.RUNNER, start: plan.window }, sink: (b) => got.push(...b) });
    for (let i = 0; i < got.length; i += plan.window) {
      const part = got.slice(i, i + plan.window);
      const window = { from: part[0].number, to: part.at(-1).number, block_hash: part.at(-1).hash, events: part };
      const crashAt = crash[window.from] ?? null;
      try { await OB.ingestWindow({ ...base, window, crashAt }); } catch (e) {
        if (!(e instanceof OB.Crash)) throw e;
        await OB.ingestWindow({ ...base, window }); OB.reconcile({ stores, queue });
      }
      maxDepth.value = Math.max(maxDepth.value, queue.depth);
      coord.renew('rehearsal', lease.token);
    }
    return run;
  }
  const drain = (opts = {}) => { const sum = {}; for (let i = 0; queue.depth && i < 200; i++) for (const [k, v] of Object.entries(OB.consumeBatch({ ...base, apply, ...(typeof opts === 'function' ? opts(i) : opts) }))) sum[k] = (sum[k] ?? 0) + v; return sum; };

  // 1. Forward read with one rate limit, one timeout and two crashes.
  gw.fault({ http: 429 }, { timeout: true });
  const first = await forward(plan.from, plan.to, { next: plan.from }, { [plan.from + 50]: 'after_object_write', [plan.from + 100]: 'before_enqueue' });
  step('forward_read', first.status === 'complete', { status: first.status, reason: first.reason ?? null, blocks: first.recovered });
  if (first.status !== 'complete') return { ok: false, steps };
  // 2. Delivery: one window fails until it is dead, one is redelivered after its effect.
  const doomed = [...stores.d1.manifests.values()].find((m) => m.from === plan.from + 20).op_id;
  const sum1 = drain((i) => ({ fail: (ref) => ref.op_id === doomed, crashAt: i === 0 ? 'after_effect_before_ack' : null }));
  step('dead_letter_holds_the_watermark', queue.dead.length === 1 && OB.watermarks(stores, PARTITION, { start: plan.from }).reconciled === plan.from + 19, { dead: queue.dead.length });
  const receipt = OB.replayDeadLetter({ ...base, index: 0, actor: 'role:operator', reason: 'rehearsal', apply, clock });
  step('dead_letter_replayed_once', receipt.outcome === 'applied' && applied.get(doomed) === 1, { outcome: receipt.outcome });
  step('redelivery_is_one_effect', sum1.duplicates > 0 && [...applied.values()].every((n) => n === 1), { duplicates: sum1.duplicates });
  // 3. Finality and the release pointer.
  const finalized = async () => gw.finalized;
  OB.markFinalized(stores, PARTITION, await finalized());
  let pointer = OB.advanceRelease({ ...base, generation: coord.generation, pointer: { start: plan.from, height: plan.from - 1 } });
  step('release_stops_at_finalized', pointer.height === plan.finalized_before, { height: pointer.height });
  // 4. The chain replaces everything above the ancestor.
  const before = stored(), state = { generation: 1, blocks: before, projection: FR.project(before) };
  gw.reorgFrom(plan.ancestor + 1); gw.advance(plan.reorg_growth);
  const view = new Map(); for (let n = plan.from; n <= gw.head; n++) view.set(n, await readBlock(n));
  const fork = FR.classifyFork({ stored: before, incoming: view.get(gw.head), source: { header: (n) => view.get(n) ?? null }, finalized: pointer.height });
  step('fork_classified', fork.kind === 'shallow_reorg' && fork.ancestor === plan.ancestor, { kind: fork.kind, ancestor: fork.ancestor ?? null, replaced: fork.replaced?.length ?? 0 });
  if (!steps.at(-1).ok) return { ok: false, steps }; // a finalized conflict or an unknown ancestor needs quarantine and a reviewer
  const back = OB.rewindWindows({ ...base, ancestor: fork.ancestor });
  for (const op of back.undo) applied.delete(op);
  const keep = before.filter((b) => b.number < back.resume_from);
  const again = await forward(back.resume_from, gw.head, { next: back.resume_from, hash: keep.at(-1).hash });
  drain();
  step('new_branch_ingested', again.status === 'complete' && OB.watermarks(stores, PARTITION, { start: plan.from }).reconciled === gw.head, { resumed_from: back.resume_from, windows_retracted: back.retracted });
  // 5. Two rebuilds: from stored evidence, and from the source by the fork module.
  const after = stored();
  const source = new Map((await fetchRange(back.resume_from, gw.head)).blocks.map((b) => [b.number, b]));
  const candidate = await FR.rebuild({ state, fork, fetchBlock: (n) => source.get(n) ?? null });
  const upTo = after.filter((b) => b.number <= plan.to);
  const independentDigest = await FR.generationDigest(upTo, FR.project(upTo));
  const sw = FR.activate({ state, candidate, independentDigest, receipts: [PARTITION], requiredShards: [PARTITION], authorityEpoch: 1, currentEpoch: 1 });
  step('rebuilds_agree', sw.switched, { reason: sw.reason ?? null });
  const wrong = await FR.generationDigest(before, FR.project(before));
  step('old_branch_cannot_be_activated', !FR.activate({ state, candidate, independentDigest: wrong, receipts: [PARTITION], requiredShards: [PARTITION], authorityEpoch: 1, currentEpoch: 1 }).switched, {});
  // 6. Finality catches up.
  gw.advance(plan.to - plan.finalized_before);
  OB.markFinalized(stores, PARTITION, gw.finalized, { hashAt: (n) => view.get(n)?.hash });
  pointer = OB.advanceRelease({ ...base, generation: coord.generation, pointer });
  step('release_reaches_the_new_branch', pointer.height >= plan.to, { height: pointer.height });
  step('every_window_applied_once', [...stores.d1.manifests.values()].every((m) => applied.get(m.op_id) === 1) && applied.size === stores.d1.manifests.size, {});
  step('simulated_namespace_only', [...stores.r2.keys()].every((k) => k.startsWith('simulated/')), {});

  const methods = {}; for (const m of gw.methodsSeen) methods[m] = (methods[m] ?? 0) + 1;
  const blocks = plan.to - plan.from + 1, calls = gw.methodsSeen.length + 2; // the two faults never reached the fixture's method list
  const r2Bytes = [...stores.r2.values()].reduce((s, o) => s + Buffer.byteLength(o.bytes), 0);
  const windows = stores.d1.manifests.size + stores.d1.retracted.length;
  return {
    ok: steps.every((s) => s.ok), steps,
    counts: {
      blocks_forward: blocks, blocks_replaced: fork.replaced.length, rpc_calls: calls, rpc_by_method: methods,
      windows_written: windows, windows_retracted: stores.d1.retracted.length, r2_objects: stores.r2.size, r2_bytes: r2Bytes,
      queue_messages: queue.metrics.sent, queue_deliveries: queue.metrics.attempts, queue_bytes: queue.metrics.bytes, max_queue_depth: maxDepth.value,
      retry_amplification: (queue.metrics.attempts / queue.metrics.sent).toFixed(3),
    },
  };
}

/** Calls, objects, rows and queue operations for one quiet forward pass of `blocks` in windows of `window`. */
export async function forwardUse({ blocks = 300, window }) {
  const gw = createGatewayFixture({ chainId: 11155111, genesisHash: GENESIS, seed: 'use', head: 1000 + blocks, logsAt: logsAt(1000, 1000 + blocks), maxLogRange: 1000 });
  const { adapter } = createHttpsRpcAdapter({ endpointId: 'fixture:sepolia', readClass: 'interactive', clock: () => 0, expected: { networkId: 'eip155:11155111', genesisHash: GENESIS }, transport: gw.transport });
  const reader = createStrictReader({ adapter, network: 'sepolia', sleep: async () => {} });
  await reader.read('getBlock', { block: 1000 }); // identity checks happen once, before counting
  const start = gw.methodsSeen.length;
  for (let a = 1000; a < 1000 + blocks; a += window) {
    const b = Math.min(1000 + blocks, a + window) - 1;
    await reader.getLogsPaged({ fromBlock: a, toBlock: b, address: ADDR }, { maxRange: 1000 });
    for (let n = a; n <= b; n++) await reader.read('getBlock', { block: n });
  }
  return { window, rpc_calls_per_block: (gw.methodsSeen.length - start) / blocks, windows_per_block: Math.ceil(blocks / window) / blocks };
}

export const ASSUMPTIONS = Object.freeze({
  blocks_per_month: 216000, // one block each 12 s for 30 days
  d1_rows_per_window: 5,    // manifest, pending, pending → enqueued, effect, manifest → reconciled; index rows not counted
  r2_class_a_per_window: 1, // one create-only put
  queue_operations_per_window: 3, // write, read and delete of a message under 64 KB
  worker_requests_per_window: 2,  // one coordinator pass and one consumer invocation, no batching
  not_counted: ['retries', 'reorg re-reads', 'D1 index rows', 'D1 and R2 storage', 'Durable Object duration', 'logs', 'every read by users', 'allowances already used by the rest of the platform'],
});
export function monthly(use, prices) {
  const w = use.windows_per_block * ASSUMPTIONS.blocks_per_month, n = (x) => String(Math.ceil(Number(x.toFixed(6))));
  const usage = {
    rpc_calls: n(use.rpc_calls_per_block * ASSUMPTIONS.blocks_per_month), d1_rows_written: n(w * ASSUMPTIONS.d1_rows_per_window),
    r2_class_a: n(w * ASSUMPTIONS.r2_class_a_per_window), queue_operations: n(w * ASSUMPTIONS.queue_operations_per_window), worker_requests: n(w * ASSUMPTIONS.worker_requests_per_window),
  };
  const c = monthCost({ prices, profile: { id: 'development', usage }, month: 1 });
  return { window_blocks: use.window, rpc_calls_per_block: use.rpc_calls_per_block.toFixed(3), usage, plan_fee_usd: c.categories.platform.cost, usage_above_allowance_usd: String(Object.values(c.lines).reduce((s, l) => s + Number(l.cost ?? 0), 0)), lower_bound: c.gross_is_lower_bound, unpriced: c.unknown };
}

export async function record() {
  const run = await rehearse();
  const prices = JSON.parse(readFileSync(ROOT + 'docs/architecture/load-prices.json', 'utf8'));
  const cost = [];
  for (const window of [1, 10, 100]) cost.push(monthly(await forwardUse({ window }), prices));
  return {
    schema: 'pilot-rehearsal/1', issues: [712, 788, 789, 793], mode: 'synthetic_local', source: 'fixture gateway, Sepolia test identity', network_calls: 0, deployed: false,
    plan: PLAN, ok: run.ok, steps: run.steps, counts: run.counts,
    cost: { basis: 'one test network, forward ingestion only; prices from docs/architecture/load-prices.json', assumptions: ASSUMPTIONS, by_window: cost },
    not_measured: ['hosted latency (p50, p95)', 'Worker CPU', 'queue age on a real queue', 'restore time on Cloudflare', 'real gateway limits, archive depth and price'],
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = JSON.stringify(await record(), null, 2) + '\n';
  if (process.argv.includes('--write')) writeFileSync(ROOT + RECORD_PATH, text);
  let same = false; try { same = readFileSync(ROOT + RECORD_PATH, 'utf8') === text; } catch { /* no record yet */ }
  const r = JSON.parse(text);
  for (const s of r.steps) console.log(`${s.ok ? 'ok  ' : 'FAIL'}  ${s.id}`);
  console.log(JSON.stringify(r.counts)); console.log(JSON.stringify(r.cost.by_window));
  if (!same) console.log(`stale: ${RECORD_PATH} (run with --write)`);
  process.exit(r.ok && same ? 0 : 1);
}
