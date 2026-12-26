// Contiguous ingestion with an idempotent outbox, in simulation (#788, pilot #712).
//
//   node test/ingest-outbox.mjs
//
// Offline and synthetic. Crash points, watermarks, the release pointer, queue
// batching with retries and a dead-letter route, and namespace isolation.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CRASH_POINTS, Crash, REF_FIELDS, Refused, SETTINGS, advanceRelease, consumeBatch, createCoordinator, createQueue,
  createStores, ingestWindow, markFinalized, reconcile, replayDeadLetter, rewindWindows, watermarks,
} from "../worker/lib/chain/ingest-outbox.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const throwsCode = async (fn, code) => { try { await fn(); return false; } catch (e) { return e instanceof Refused ? e.code === code : e instanceof Crash ? e.point === code : false; } };

function world({ namespace = "simulated" } = {}) {
  let t = Date.parse("2026-12-16T00:00:00Z");
  const clock = () => t;
  const coord = createCoordinator({ chain: "eip155:1", source: "cf-gateway", clock });
  const stores = createStores({ namespace });
  const queue = createQueue({ clock });
  const effects = [];
  return { coord, stores, queue, effects, clock, tick: (ms) => { t += ms; }, apply: (ref) => effects.push(ref.op_id) };
}
const win = (from, size = 10, events = [{ i: from }]) => ({ from, to: from + size - 1, block_hash: "0x" + from.toString(16).padStart(64, "0"), events });

// ---- coordinator: generation, fenced lease, alarm, watchdog ----
{
  const w = world();
  const a = w.coord.acquire("worker-a");
  check("first grant starts generation 1 with fence 1", a.generation === 1 && a.token === 1);
  check("another holder cannot take a live lease", await throwsCode(() => w.coord.acquire("worker-b"), "lease_held"));
  w.tick(SETTINGS.lease_ms + 1);
  const b = w.coord.acquire("worker-b");
  check("after expiry a new holder gets a new generation and a higher fence", b.generation === 2 && b.token === 2 && !w.coord.valid(a.token));
  check("the old holder cannot renew with its stale fence", await throwsCode(() => w.coord.renew("worker-a", a.token), "lease_lost"));
  const next = w.coord.alarm();
  check(`the alarm target is ${SETTINGS.alarm_ms / 1000} s ahead`, next - w.clock() === 12_000);
  w.tick(30_000);
  check("watchdog quiet within 60 s of the last alarm", !w.coord.watchdog().stalled);
  w.tick(31_000);
  check("watchdog fires past 60 s without an alarm, and records it", w.coord.watchdog().stalled && w.coord.events().some((e) => e.kind === "watchdog"));
}

// ---- crash points: one logical effect after repeated delivery ----
for (const point of CRASH_POINTS) {
  const w = world();
  const { token } = w.coord.acquire("worker-a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0" };
  let crashed = false;
  try { await ingestWindow({ ...base, window: win(0), crashAt: point === "after_effect_before_ack" ? null : point }); } catch (e) { crashed = e instanceof Crash; }
  if (point !== "after_effect_before_ack") check(`${point}: the crash is raised`, crashed);
  // The worker restarts and retries the same window, then reconciles.
  await ingestWindow({ ...base, window: win(0) });
  const rec = reconcile({ stores: w.stores, queue: w.queue });
  if (point === "after_effect_before_ack") consumeBatch({ ...base, apply: w.apply, crashAt: point });
  for (let i = 0; i < 4; i++) consumeBatch({ ...base, apply: w.apply });
  check(`${point}: exactly one logical effect, one object, one manifest`,
    w.effects.length === 1 && w.stores.r2.size === 1 && w.stores.d1.manifests.size === 1 && w.queue.depth === 0, { effects: w.effects, rec, depth: w.queue.depth });
  if (point === "after_effect_before_ack") check(`${point}: the redelivery is counted as a duplicate, not re-applied`, w.queue.metrics.attempts >= 2 && w.effects.length === 1);
}
{
  // A crash after the object write with no retry of the window leaves an orphan; reconcile reports it.
  const w = world();
  const { token } = w.coord.acquire("a");
  await ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0", window: win(0), crashAt: "after_object_write" }).catch(() => {});
  const r = reconcile({ stores: w.stores, queue: w.queue });
  check("an object with no manifest is reported as an orphan and nothing is queued for it", r.orphans.length === 1 && w.queue.depth === 0 && w.stores.d1.orphans.length === 1, r);
  const w2 = world();
  const t2 = w2.coord.acquire("a").token;
  await ingestWindow({ coord: w2.coord, stores: w2.stores, queue: w2.queue, fence: t2, partition: "p0", window: win(0), crashAt: "before_enqueue" }).catch(() => {});
  check("before_enqueue: the work is pending in D1 and not yet queued", w2.queue.depth === 0 && [...w2.stores.d1.pending.values()][0].state === "pending");
  const r2 = reconcile({ stores: w2.stores, queue: w2.queue });
  check("reconcile sends the unsent work once", r2.requeued === 1 && w2.queue.depth === 1 && reconcile({ stores: w2.stores, queue: w2.queue }).requeued === 0);
}

// ---- references are bounded ----
{
  const w = world();
  const { token } = w.coord.acquire("a");
  const ref = await ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0", window: win(0, 10, Array.from({ length: 500 }, (_, i) => ({ i, data: "x".repeat(50) }))) });
  check("a queued reference carries exactly chain, generation, block hash, range, filter version, op id and schema",
    JSON.stringify(Object.keys(ref).sort()) === JSON.stringify([...REF_FIELDS].sort()));
  check("event bytes go to R2, not the queue (reference under 1 KiB for a 25 KiB window)", w.queue.metrics.bytes < 1024 && [...w.stores.r2.values()][0].bytes.length > 25_000, w.queue.metrics);
  check("a reference missing a field is refused", await throwsCode(() => w.queue.send({ chain: "x" }), "reference_incomplete"));
  check("an empty window is a valid manifest (event_count 0)", await (async () => {
    await ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0", window: win(10, 10, []) });
    return w.stores.d1.manifests.get("p0:10").event_count === 0;
  })());
}

// ---- watermarks and the release pointer ----
{
  const w = world();
  const { token, generation } = w.coord.acquire("a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0" };
  for (const f of [0, 10, 20, 30]) await ingestWindow({ ...base, window: win(f) });
  // window 40 fetched but crashed before its manifest
  await ingestWindow({ ...base, window: win(40), crashAt: "after_object_write" }).catch(() => {});
  consumeBatch({ ...base, apply: w.apply });
  markFinalized(w.stores, "p0", 29);
  const wm = watermarks(w.stores, "p0");
  check("four stages tracked: received 49, decoded 39, reconciled 39, finalized 29", JSON.stringify(wm) === JSON.stringify({ received: 49, decoded: 39, reconciled: 39, finalized: 29 }), wm);
  const p1 = advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: token, generation, pointer: { height: -1 } });
  check("the release pointer advances to the finalized watermark only", p1.moved && p1.height === 29, p1);
  markFinalized(w.stores, "p0", 1_000);
  const p2 = advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: token, generation, pointer: p1 });
  check("a window with no manifest (40–49) stops the pointer at 39", p2.height === 39, p2);
  // gap: window 60 present, 50 missing
  await ingestWindow({ ...base, window: win(60) });
  consumeBatch({ ...base, apply: w.apply }); markFinalized(w.stores, "p0", 1_000);
  check("a gap keeps every stage below it", watermarks(w.stores, "p0").finalized === 39);
  w.tick(SETTINGS.lease_ms + 1);
  check("an expired writer cannot advance the pointer", await throwsCode(() => advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: token, generation, pointer: p2 }), "expired_writer"));
  check("an expired writer cannot write a window", await throwsCode(() => ingestWindow({ ...base, window: win(70) }), "expired_writer"));
  const b = w.coord.acquire("b");
  check("a retry carrying the old generation cannot advance the pointer",
    await throwsCode(() => advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: b.token, generation, pointer: p2 }), "stale_generation"));
  const p3 = advanceRelease({ stores: w.stores, coord: w.coord, partition: "p0", fence: b.token, generation: b.generation, pointer: p2 });
  check("the current generation with nothing new leaves the pointer where it was", !p3.moved && p3.height === 39);
}

// ---- rewind: a replaced branch leaves, its work never lands, the new branch can be written ----
{
  const w = world();
  const { token } = w.coord.acquire("a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0" };
  const alt = (from) => ({ ...win(from), block_hash: "0x" + "b" + from.toString(16).padStart(63, "0") });
  for (const f of [0, 10]) await ingestWindow({ ...base, window: win(f) });
  consumeBatch({ ...base, apply: w.apply });
  await ingestWindow({ ...base, window: win(20) });                       // queued, not applied
  await ingestWindow({ ...base, window: win(30), crashAt: "before_enqueue" }).catch(() => {}); // recorded, not sent
  check("rewind: without one, the new branch is refused as a fork", await throwsCode(() => ingestWindow({ ...base, window: alt(10) }), "conflicting_duplicate"));
  const r = rewindWindows({ ...base, ancestor: 14 });
  check("rewind: every window above the ancestor is taken back whole, and reading resumes at the first of them", r.retracted === 3 && r.resume_from === 10 && r.undo.length === 1, r);
  check("rewind: the watermarks fall back to the window below", watermarks(w.stores, "p0").received === 9 && watermarks(w.stores, "p0").reconciled === 9, watermarks(w.stores, "p0"));
  check("rewind: work never sent for the old branch is not sent by a repair, and its objects are not orphans", (() => { const x = reconcile({ stores: w.stores, queue: w.queue }); return x.requeued === 0 && x.orphans.length === 0; })());
  const before = w.effects.length;
  const late = consumeBatch({ ...base, apply: w.apply });
  check("rewind: work already queued for the old branch is refused, in the same generation", late.refused_stale === 1 && late.applied === 0 && w.effects.length === before, late);
  for (const f of [10, 20, 30]) await ingestWindow({ ...base, window: alt(f) });
  check("rewind: the new branch is written and applied once", consumeBatch({ ...base, apply: w.apply }).applied === 3 && watermarks(w.stores, "p0").reconciled === 39);
  // the chain comes back to the first branch
  rewindWindows({ ...base, ancestor: 9 });
  await ingestWindow({ ...base, window: win(10) });
  const back = consumeBatch({ ...base, apply: w.apply });
  check("rewind: when the chain returns to the first branch, that work runs again and is not taken for a duplicate", back.applied === 1 && back.duplicates === 0 && watermarks(w.stores, "p0").reconciled === 19, back);
  markFinalized(w.stores, "p0", 9);
  const held = w.stores.d1.manifests.size;
  check("rewind: a finalized window is not taken back, and nothing else is either", await throwsCode(() => rewindWindows({ ...base, ancestor: 4 }), "finalized_conflict") && w.stores.d1.manifests.size === held);
  check("rewind: a missing ancestor is refused", await throwsCode(() => rewindWindows({ ...base }), "invalid_ancestor"));
  w.tick(SETTINGS.lease_ms + 1);
  check("rewind: an expired writer cannot rewind", await throwsCode(() => rewindWindows({ ...base, ancestor: 9 }), "expired_writer"));
}
{
  const w = world();
  const { token } = w.coord.acquire("a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0" };
  await ingestWindow({ ...base, window: win(0) });
  for (let i = 0; i <= SETTINGS.max_retries; i++) consumeBatch({ ...base, apply: w.apply, fail: () => true });
  rewindWindows({ ...base, ancestor: -1 });
  const receipt = replayDeadLetter({ ...base, index: 0, actor: "role:operator", reason: "test", apply: w.apply, clock: w.clock });
  check("rewind: replaying a dead letter of a retracted window applies nothing and says so", receipt.outcome === "retracted" && w.effects.length === 0, receipt);
}

// ---- queue: batches of 10, 5 retries, dead letters with replay receipts, metrics ----
{
  const w = world();
  const { token } = w.coord.acquire("a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p1" };
  for (let i = 0; i < 25; i++) await ingestWindow({ ...base, window: win(i * 10) });
  const first = consumeBatch({ ...base, apply: w.apply, fail: (ref) => ref.range[0] === 30 });
  check("a batch holds at most 10 messages", first.applied + first.retried === 10, first);
  const poison = (ref) => ref.range[0] === 30;
  let rounds = 0;
  while (w.queue.depth && rounds++ < 50) consumeBatch({ ...base, apply: w.apply, fail: poison });
  check("24 effects applied; the poison message is dead-lettered after the first delivery and 5 retries", w.effects.length === 24 && w.queue.dead.length === 1 && w.queue.dead[0].attempts === SETTINGS.max_retries + 1, { e: w.effects.length, dead: w.queue.dead });
  check("metrics record bytes, attempts and the oldest age", w.queue.metrics.bytes > 0 && w.queue.metrics.attempts === 24 + 6 && w.queue.oldestAgeMs() === 0, w.queue.metrics);
  check("a replay without actor and reason is refused", await throwsCode(() => replayDeadLetter({ ...base, index: 0, clock: w.clock }), "receipt_incomplete"));
  const receipt = replayDeadLetter({ ...base, index: 0, actor: "operator-1", reason: "fixed decoder", apply: w.apply, clock: w.clock });
  check("a dead-letter replay applies once and leaves a receipt", receipt.outcome === "applied" && w.effects.length === 25 && w.stores.d1.receipts.length === 1 && w.queue.dead.length === 0, receipt);
  check("the settings are recorded as starting values (10 / 5)", SETTINGS.batch_size === 10 && SETTINGS.max_retries === 5);
  const cpu = { units: 0 };
  await ingestWindow({ ...base, window: win(1000) });
  consumeBatch({ ...base, apply: w.apply, cpu });
  check("a simulated CPU counter is charged per delivery", cpu.units === 1);
  w.tick(5_000);
  await ingestWindow({ ...base, window: win(2000) });
  w.tick(3_000);
  check("oldest age is measured from the enqueue time", w.queue.oldestAgeMs() === 3_000, w.queue.oldestAgeMs());
}

// ---- stale-generation references and isolation ----
{
  const w = world();
  const a = w.coord.acquire("a");
  await ingestWindow({ coord: w.coord, stores: w.stores, queue: w.queue, fence: a.token, partition: "p0", window: win(0) });
  // Rewind replaced the manifest before the old reference was consumed.
  w.stores.d1.manifests.clear();
  w.tick(SETTINGS.lease_ms + 1);
  w.coord.acquire("b");
  const r = consumeBatch({ coord: w.coord, stores: w.stores, queue: w.queue, apply: w.apply });
  check("a late reference from an older generation whose manifest was replaced is refused, not applied", r.refused_stale === 1 && w.effects.length === 0, r);
}
{
  const sim = createStores({ namespace: "simulated" });
  check("a simulated writer refuses a published key", await throwsCode(() => sim.putObject("published/eip155:1/p0/x", "{}", "x"), "namespace_violation"));
  const wrangler = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
  const prod = [...wrangler.matchAll(/"(?:binding|database_name|bucket_name|queue)"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  check("production binding names are read from wrangler.jsonc", prod.includes("HEALTH_DB") && prod.includes("DEFI_CACHE"), prod);
  check("stores bound to a production binding name are refused",
    await throwsCode(() => createStores({ namespace: "simulated", productionBindings: prod, bindings: { d1: "HEALTH_DB" } }), "production_binding"));
  check("stores bound to a separate simulation binding are accepted", !!createStores({ namespace: "simulated", productionBindings: prod, bindings: { d1: "SIM_INGEST_DB", r2: "SIM_EVIDENCE" } }));
  const src = fs.readFileSync(path.join(root, "worker/lib/chain/ingest-outbox.js"), "utf8");
  check("the module has no env binding access and no fetch", !/\benv\./.test(src) && !/\bfetch\s*\(/.test(src));
}

// ---- windows that must be refused, never dropped ----
{
  const w = world();
  const { token } = w.coord.acquire("worker-a");
  const base = { coord: w.coord, stores: w.stores, queue: w.queue, fence: token, partition: "p0" };
  await ingestWindow({ ...base, window: win(0, 10, []) });
  const objects = w.stores.r2.size;
  check("the same block hash with other events is refused (conflicting_payload)", await throwsCode(() => ingestWindow({ ...base, window: win(0, 10, [{ i: 1 }]) }), "conflicting_payload"));
  const s = w.stores.d1.fork_signals.at(-1);
  check("and recorded with both digests and event counts, before any object is written",
    s.kind === "conflicting_payload" && s.held_digest !== s.incoming_digest && s.held_events === 0 && s.incoming_events === 1 && w.stores.r2.size === objects, s);
  check("a new filter version on a recorded window is refused instead of never being processed", await throwsCode(() => ingestWindow({ ...base, window: win(0, 10, []), filterVersion: "f2" }), "filter_version_changed"));
  await ingestWindow({ ...base, window: win(0, 10, []) });
  check("an exact redelivery is still idempotent", w.queue.depth === 1 && w.stores.d1.pending.size === 1 && w.stores.d1.manifests.size === 1);
  await ingestWindow({ ...base, partition: "p0-f2", window: win(0, 10, []), filterVersion: "f2" });
  check("the new filter version is processed in its own partition", w.queue.depth === 2);
  for (const [name, window] of [["inverted", { ...win(20), to: 12 }], ["negative", { ...win(20), from: -1 }], ["fractional", { ...win(20), from: 20.5 }], ["hashless", { ...win(20), block_hash: undefined }]]) {
    check(`a window that is ${name} → invalid_window, nothing written`, await throwsCode(() => ingestWindow({ ...base, window }), "invalid_window") && w.stores.d1.manifests.size === 2);
  }
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
