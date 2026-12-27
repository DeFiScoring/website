/* Queue processing, retries and dead-letter handling (INT-017, #1085): idempotent
 * consumer, bounded retry, poison isolation, audited replay and partial-write
 * reconciliation. In-memory adapters and a queue emulator only; offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-queue.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../tools/intel/lib/quarantine.js";
import {
  QUEUE_CONTRACT_VERSION, MESSAGE_VERSION, KINDS, MESSAGE_FIELDS, MESSAGE_REQUIRED, FORBIDDEN_KEYS, MAX_BODY_BYTES, MAX_RESULT_BYTES,
  MAX_ERROR_CHARS, MAX_RAW_CHARS, MAX_REASON_CHARS, MAX_REPLAYS, QUEUE_PATTERNS, POLICY_DEFAULTS, POLICY_BOUNDS, LEDGER_STATES,
  CLAIMABLE_STATES, TRANSITIONS, OUTCOMES, REASONS, QUEUE_ACTIONS, QUEUE_POLICY, QUARANTINE_TRANSIENT, QUARANTINE_MISSING,
  DLQ_FIELDS, DLQ_STATES, AUDIT_FIELDS, AUDIT_ACTIONS, FINDING_KINDS, IDENTITY_ID_PATTERN, DEFAULT_CONSUMER_IDENTITY,
  PermanentError, TransientError, createConsumer, reconcile, validateMessage, validatePolicy, backoffDelay, redact, buildMessage,
  newMessageId, effectKeyOf, parseEffectKey, defaultQueuePolicy, SECRET_RULES, REPLAY_STEPS, memoryLedger as realLedger, memoryDlq as realDlq, memoryAudit as realAudit, memoryQueue, memoryInventory, r2Inventory,
} from "../tools/intel/lib/queue.js";
import { createQuarantine, defaultQuarantinePolicy, memoryObjects, memoryManifest as realManifest, keyFor, PATTERNS as Q_PATTERNS } from "../tools/intel/lib/quarantine.js";
import { d1BackedLedger, d1BackedDlq, d1BackedAudit, d1BackedManifest } from "./fixtures/intel/pipeline/d1-backed.mjs";

// INTEL_STORES=d1 runs every case below on the D1 adapters and the real intel
// migrations instead of the in-memory ones (test/intel-pipeline.mjs does so).
const onD1 = process.env.INTEL_STORES === "d1";
const [memoryLedger, memoryDlq, memoryAudit, memoryManifest] = onD1 ? [d1BackedLedger, d1BackedDlq, d1BackedAudit, d1BackedManifest] : [realLedger, realDlq, realAudit, realManifest];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- fixtures ---------- */
const T0 = Date.parse("2026-12-19T12:00:00Z");
function mkClock() {
  let t = T0;
  return { now: () => new Date(t).toISOString(), tick: (ms) => { t += ms; }, ms: () => t };
}
const HEX = (n) => n.toString(16).padStart(64, "0");
const DIG = (n) => "sha256:" + HEX(n);
const PROVID = "prov_" + "a".repeat(32);
let idn = 0;
const ULID = () => "01JF" + String(++idn).padStart(22, "0");
const REVIEWER = Object.freeze({ role: "reviewer", id: "rev-alice" });
const PROCESSOR = Object.freeze({ role: "processor", id: "intel-queue-consumer" });
const COLLECTOR = Object.freeze({ role: "collector", id: "gha-collector-1" });
function msgBody(over = {}) {
  return { v: 1, message_id: ULID(), kind: "artifact.ingested", digest: DIG(1), provenance_id: PROVID, enqueued_at: "2026-12-19T11:59:00Z", producer: "gha-collector-1", ...over };
}
/* Cloudflare-shaped message with observable settlement. */
function cfMsg(body, { id = "p" + (++idn), attempts = 1 } = {}) {
  const st = { acked: 0, retries: [] };
  return { st, id, body, attempts, timestamp: new Date(T0), ack() { st.acked++; }, retry(o) { st.retries.push(o); } };
}
/* Handler with an idempotent effect store (upsert by digest), counting runs. */
function mkEffects() {
  const store = new Map();
  let runs = 0;
  return {
    store, runs: () => runs,
    handler: async (ctx) => {
      runs++;
      store.set(ctx.digest, { digest: ctx.digest, status: "staged", provenance_id: ctx.provenance_id });
      return { staged: ctx.digest };
    },
  };
}
function mk(opts = {}) {
  const clock = opts.clock || mkClock();
  const ledger = memoryLedger(), dlq = memoryDlq(), audit = memoryAudit();
  const eff = mkEffects();
  const queue = memoryQueue({ now: clock.now, ...(opts.queue || {}) });
  const consumer = createConsumer({
    ledger, dlq, audit, producer: queue, handler: opts.handler || eff.handler, authorize: defaultQueuePolicy,
    now: clock.now, random: opts.random || (() => 0), policy: opts.policy || {}, ids: opts.ids || ULID, quarantine: opts.quarantine,
  });
  return { clock, ledger, dlq, audit, eff, queue, consumer };
}
/* Final state with volatile fields (attempts, owners, timestamps, message ids) removed. */
function finalState(ledger, eff) {
  return {
    effects: ledger.snapshot().effects.map((e) => ({ effect_key: e.effect_key, state: e.state, result: e.result, dead_reason: e.dead_reason })),
    store: eff ? [...eff.store.values()].sort((a, b) => a.digest.localeCompare(b.digest)) : null,
  };
}
const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };
const tickOnce = () => new Promise((r) => setTimeout(r, 1));

/* ---------- message contract ---------- */
{
  const good = msgBody();
  const v = validateMessage(good);
  check("valid v1 message accepted and returned as a frozen canonical copy", v.ok && Object.isFrozen(v.value) && eq(Object.keys(v.value), MESSAGE_REQUIRED), v);
  check("JSON string body accepted", validateMessage(JSON.stringify(good)).ok);
  check("UTF-8 bytes body accepted", validateMessage(new TextEncoder().encode(JSON.stringify(good))).ok);
  check("lowercase UUID message_id accepted", validateMessage(msgBody({ message_id: "123e4567-e89b-42d3-a456-426614174000" })).ok);
  check("null-prototype object accepted", validateMessage(Object.assign(Object.create(null), good)).ok);
  const cases = [
    ["not JSON", "{nope", REASONS.MALFORMED_BODY],
    ["array", [], REASONS.MALFORMED_BODY],
    ["null", null, REASONS.MALFORMED_BODY],
    ["number", 7, REASONS.MALFORMED_BODY],
    ["invalid UTF-8 bytes", new Uint8Array([0xff, 0xfe, 0x7b]), REASONS.MALFORMED_BODY],
    ["unknown field", { ...good, extra: 1 }, REASONS.UNKNOWN_FIELD],
    ["missing digest", (() => { const b = { ...good }; delete b.digest; return b; })(), REASONS.MISSING_FIELD],
    ["v=2", { ...good, v: 2 }, REASONS.BAD_VERSION],
    ["v as string", { ...good, v: "1" }, REASONS.BAD_VERSION],
    ["lowercase ULID", { ...good, message_id: good.message_id.toLowerCase() + "x" }, REASONS.BAD_MESSAGE_ID],
    ["uppercase UUID", { ...good, message_id: "123E4567-E89B-42D3-A456-426614174000" }, REASONS.BAD_MESSAGE_ID],
    ["unknown kind", { ...good, kind: "artifact.deleted" }, REASONS.BAD_KIND],
    ["bad digest (uppercase)", { ...good, digest: "sha256:" + "A".repeat(64) }, REASONS.BAD_DIGEST],
    ["bad digest (traversal)", { ...good, digest: "sha256:../../etc/passwd" }, REASONS.BAD_DIGEST],
    ["bad digest (bare hex)", { ...good, digest: HEX(1) }, REASONS.BAD_DIGEST],
    ["bad provenance id", { ...good, provenance_id: "prov_xyz" }, REASONS.BAD_PROVENANCE_ID],
    ["bad timestamp (offset)", { ...good, enqueued_at: "2026-12-19T11:59:00+01:00" }, REASONS.BAD_TIMESTAMP],
    ["impossible date", { ...good, enqueued_at: "2026-13-45T11:59:00Z" }, REASONS.BAD_TIMESTAMP],
    ["bad producer", { ...good, producer: "Evil Collector" }, REASONS.BAD_PRODUCER],
    ["replay_of without count", { ...good, replay_of: ULID() }, REASONS.BAD_REPLAY],
    ["replay_count above limit", { ...good, replay_of: ULID(), replay_count: MAX_REPLAYS + 1 }, REASONS.BAD_REPLAY],
    ["replay_of self", { ...good, replay_of: good.message_id, replay_count: 1 }, REASONS.BAD_REPLAY],
    ["oversized string", JSON.stringify({ ...good, pad: "x".repeat(MAX_BODY_BYTES) }), REASONS.TOO_LARGE],
    ["oversized bytes", new Uint8Array(MAX_BODY_BYTES + 1), REASONS.TOO_LARGE],
    ["__proto__ key via JSON", '{"__proto__":{"polluted":1},"v":1}', REASONS.FORBIDDEN_KEY],
    ["constructor key", { ...good, constructor: { prototype: { polluted: 1 } } }, REASONS.FORBIDDEN_KEY],
    ["object literal with __proto__ (non-plain prototype)", { __proto__: { polluted: 1 }, ...good }, REASONS.FORBIDDEN_KEY],
    ["class instance", new (class X { constructor() { Object.assign(this, good); } })(), REASONS.FORBIDDEN_KEY],
    ["accessor property", Object.defineProperty({ ...good }, "digest", { get() { return DIG(2); }, enumerable: true }), REASONS.MALFORMED_BODY],
    ["non-enumerable property", Object.defineProperty({ ...good }, "extra", { value: 1, enumerable: false }), REASONS.MALFORMED_BODY],
    ["symbol key", { ...good, [Symbol("x")]: 1 }, REASONS.MALFORMED_BODY],
    ["Proxy with throwing trap", new Proxy({ ...good }, { ownKeys() { throw new Error("trap"); } }), REASONS.MALFORMED_BODY],
    ["nested object as value", { ...good, digest: { toString: () => DIG(1) } }, REASONS.BAD_DIGEST],
  ];
  for (const [name, body, reason] of cases) {
    let r;
    try { r = validateMessage(body); } catch (e) { r = { threw: String(e) }; }
    check(`malformed message rejected: ${name} -> ${reason}`, !r.ok && r.reason === reason, r);
  }
  check("validation never pollutes Object.prototype", ({}).polluted === undefined);
  let getterCalls = 0;
  const g = Object.defineProperty({ ...good }, "producer", { get() { getterCalls++; return "gha-collector-1"; }, enumerable: true });
  validateMessage(g);
  check("validation never invokes getters on the body", getterCalls === 0);
  let threw = false;
  try { buildMessage({ message_id: "bad", digest: DIG(1), provenance_id: PROVID, producer: "p", enqueued_at: "2026-12-19T11:59:00Z" }); } catch { threw = true; }
  check("buildMessage refuses an invalid message and builds a valid one", threw && validateMessage(buildMessage({ message_id: ULID(), digest: DIG(1), provenance_id: PROVID, producer: "p", enqueued_at: "2026-12-19T11:59:00Z" })).ok);
  const ids = new Set(Array.from({ length: 200 }, () => newMessageId(T0)));
  check("newMessageId produces unique, valid ULIDs", ids.size === 200 && [...ids].every((x) => new RegExp(QUEUE_PATTERNS.message_id).test(x)));
  check("effect key is kind:digest:provenance_id", effectKeyOf(good) === "artifact.ingested:" + DIG(1) + ":" + PROVID && new RegExp(QUEUE_PATTERNS.effect_key).test(effectKeyOf(good)));
  check("parseEffectKey splits the effect key", eq(parseEffectKey(effectKeyOf(good)), { kind: "artifact.ingested", digest: DIG(1), provenance_id: PROVID }) && parseEffectKey("artifact.ingested:" + DIG(1)) === null);
}

/* ---------- retry policy bounds and backoff ---------- */
{
  const bad = [{ max_attempts: 0 }, { max_attempts: 11 }, { max_attempts: 2.5 }, { max_attempts: "5" }, { max_attempts: -1 }, { base_delay_s: 0 }, { max_delay_s: 43201 },
    { base_delay_s: 100, max_delay_s: 50 }, { lease_s: 5 }, { lease_s: 901 }, { retries: 3 }, null, []];
  const threwAll = bad.every((p) => { try { validatePolicy(p); return false; } catch (e) { return e instanceof TypeError; } });
  check("policy outside bounds (max_attempts <1 or >10, non-integer, unknown field, max<base) is refused", threwAll);
  const threwCtor = (() => { try { createConsumer({ ledger: memoryLedger(), dlq: memoryDlq(), handler: async () => 1, policy: { max_attempts: 50 } }); return false; } catch { return true; } })();
  check("a consumer cannot be created with max_attempts above the cap", threwCtor);
  const badIds = [{ role: "reviewer", id: "x" }, "processor", { role: "processor", id: "Bad Id" }, { role: "processor" }];
  check("a consumer's own identity must be { role: processor, id }", badIds.every((identity) => { try { createConsumer({ ledger: memoryLedger(), dlq: memoryDlq(), handler: async () => 1, identity }); return false; } catch (e) { return e instanceof TypeError; } }));
  check("bounds endpoints are accepted (max_attempts 1 and 10)", validatePolicy({ max_attempts: 1 }).max_attempts === 1 && validatePolicy({ max_attempts: 10 }).max_attempts === 10);
  check("defaults are applied", eq({ ...validatePolicy({}) }, { ...POLICY_DEFAULTS }));
  const p = { base_delay_s: 10, max_delay_s: 600 };
  const d0 = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelay(n, p, () => 0));
  check("backoff grows exponentially from base and is capped", eq(d0, [10, 20, 40, 80, 160, 320, 600, 600]), d0);
  const dj = [1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(n, p, () => 0.99));
  check("jitter adds < base and never passes the cap", eq(dj, [19, 29, 49, 89, 169, 329, 600]), dj);
  const seq = [0.1, 0.7, 0.3, 0.9, 0.5];
  let i = 0;
  const r1 = seq.map((_, n) => backoffDelay(n + 1, p, () => seq[i++]));
  i = 0;
  const r2 = seq.map((_, n) => backoffDelay(n + 1, p, () => seq[i++]));
  check("jitter is deterministic for an injected random", eq(r1, r2));
  check("hostile random values are clamped", backoffDelay(1, p, () => NaN) === 10 && backoffDelay(1, p, () => 5) <= 19 && backoffDelay(1, p, () => -3) === 10);
  const mono = [];
  for (let n = 1; n <= 12; n++) mono.push(backoffDelay(n, p, Math.random));
  check("delays are non-decreasing for any random draw", mono.every((d, k) => k === 0 || d >= mono[k - 1] || d === 600));
}

/* ---------- happy path and duplicate delivery ---------- */
{
  const { consumer, ledger, eff } = mk();
  const body = msgBody();
  const m1 = cfMsg(body);
  const r = await consumer.processBatch({ messages: [m1] });
  check("valid message: handler runs once, message acked, ledger done", r.results[0].outcome === OUTCOMES.DONE && m1.st.acked === 1 && eff.runs() === 1
    && ledger.snapshot().effects[0].state === "done" && eq(ledger.snapshot().effects[0].result, { staged: DIG(1) }), r);
  const clean = finalState(ledger, eff);

  const m2 = cfMsg(body), m3 = cfMsg(body);
  const r2 = await consumer.processBatch({ messages: [m2, m3] });
  check("duplicate delivery in a later batch is acked without re-running the handler", eff.runs() === 1 && r2.results.every((x) => x.outcome === OUTCOMES.DUPLICATE) && m2.st.acked === 1 && m3.st.acked === 1, r2);
  for (let k = 0; k < 10; k++) await consumer.processBatch({ messages: [cfMsg(body)] });
  check("10x redelivery: handler still ran exactly once and final state is identical", eff.runs() === 1 && eq(finalState(ledger, eff), clean));
  const other = cfMsg(msgBody({ digest: DIG(1) }));
  const r3 = await consumer.processBatch({ messages: [other] });
  check("a different message_id for the same effect (kind, digest, provenance_id) is a duplicate by effect key", r3.results[0].outcome === OUTCOMES.DUPLICATE && eff.runs() === 1, r3);
  check("message index counts deliveries per message_id", (await ledger.getMessage(body.message_id)).deliveries === 13);
}
{
  const { consumer, eff, ledger } = mk();
  const body = msgBody({ digest: DIG(7) });
  const batch = [cfMsg(body), cfMsg(body), cfMsg(body)];
  const r = await consumer.processBatch({ messages: batch });
  check("duplicates inside one batch: handler runs once, all acked", eff.runs() === 1 && batch.every((m) => m.st.acked === 1) && r.counts.done === 1 && r.counts.duplicate === 2, r.counts);
  check("no message is both acked and retried", batch.every((m) => !(m.st.acked && m.st.retries.length)));
  check("ledger has exactly one effect row", ledger.snapshot().effects.length === 1);
}

/* ---------- concurrency: compare-and-set claim ---------- */
{
  const gate = deferred();
  let runs = 0;
  const handler = async (ctx) => { runs++; await gate.p; return { ok: ctx.digest }; };
  const clock = mkClock();
  const ledger = memoryLedger(), dlq = memoryDlq();
  const a = createConsumer({ ledger, dlq, handler, now: clock.now, random: () => 0 });
  const b = createConsumer({ ledger, dlq, handler, now: clock.now, random: () => 0 });
  const body = msgBody({ digest: DIG(3) });
  const ma = cfMsg(body), mb = cfMsg(body), mc = cfMsg(msgBody({ digest: DIG(3) }));
  const pa = a.processBatch({ messages: [ma] });
  const pb = b.processBatch({ messages: [mb, mc] });
  await new Promise((r) => setTimeout(r, 5));
  gate.resolve();
  const [ra, rb] = await Promise.all([pa, pb]);
  check("concurrent duplicate claims on two consumers: exactly one handler run", runs === 1, { runs, ra, rb });
  check("the losers are retried (busy) with the remaining lease as delay, not acked", rb.results.every((x) => x.outcome === OUTCOMES.BUSY) && mb.st.retries[0].delaySeconds === POLICY_DEFAULTS.lease_s && mb.st.acked === 0, rb);
  const later = cfMsg(body);
  await b.processBatch({ messages: [later] });
  check("after the winner completes, the redelivered loser is acked as a duplicate", later.st.acked === 1 && runs === 1);

  const l2 = memoryLedger();
  const claims = await Promise.all(Array.from({ length: 25 }, (_, k) => l2.claim({ effect_key: "artifact.ingested:" + DIG(4) + ":" + PROVID, message_id: ULID(), owner: "o" + k, now: clock.now(), lease_until: new Date(T0 + 60000).toISOString(), body: {} })));
  check("25 racing ledger claims: exactly one wins", claims.filter((c) => c.ok).length === 1);
}

/* ---------- interrupted processing converges ---------- */
{
  const ref = mk();
  const body = msgBody({ digest: DIG(5) });
  await ref.consumer.processBatch({ messages: [cfMsg(body)] });
  const cleanState = finalState(ref.ledger, ref.eff);

  // Crash: consumer A claims, writes a partial effect, then never returns (worker died).
  const clock = mkClock();
  const ledger = memoryLedger(), dlq = memoryDlq();
  const store = new Map();
  let runs = 0;
  const hang = deferred();
  const crashing = async (ctx) => { runs++; store.set(ctx.digest, { digest: ctx.digest, status: "partial" }); await hang.p; return { staged: "stale" }; };
  const healthy = async (ctx) => { runs++; store.set(ctx.digest, { digest: ctx.digest, status: "staged", provenance_id: ctx.provenance_id }); return { staged: ctx.digest }; };
  const A = createConsumer({ ledger, dlq, handler: crashing, now: clock.now, random: () => 0 });
  const B = createConsumer({ ledger, dlq, handler: healthy, now: clock.now, random: () => 0 });
  const mA = cfMsg(body);
  const pA = A.processBatch({ messages: [mA] });
  await tickOnce();
  check("interrupted holder leaves the effect in processing with a partial side effect", (await ledger.getEffect(effectKeyOf(body))).state === "processing" && store.get(DIG(5)).status === "partial");
  const early = cfMsg(body, { attempts: 2 });
  await B.processBatch({ messages: [early] });
  check("redelivery before the lease expires is deferred (busy), handler not run", early.st.retries.length === 1 && runs === 1);
  clock.tick((POLICY_DEFAULTS.lease_s + 1) * 1000);
  const mB = cfMsg(body, { attempts: 3 });
  const rB = await B.processBatch({ messages: [mB] });
  check("after lease expiry the message is re-claimed and completed", rB.results[0].outcome === OUTCOMES.DONE && mB.st.acked === 1 && store.get(DIG(5)).status === "staged", rB);
  hang.resolve();
  const rA = await pA;
  check("the stale holder's late completion is rejected (lease_lost) and acked because the effect is done", rA.results[0].outcome === OUTCOMES.LEASE_LOST && rA.results[0].final_state === "done" && mA.st.acked === 1, rA);
  check("ledger outcome equals the clean run despite the interruption", eq(finalState(ledger, null).effects, cleanState.effects), { got: finalState(ledger, null).effects, want: cleanState.effects });
  check("effect store equals the clean run despite the interruption", eq([...store.values()], cleanState.store), [...store.values()]);

  // Interruption by a transient error after a partial write converges too.
  const c2 = mk();
  let first = true;
  const flaky = async (ctx) => {
    c2.eff.store.set(ctx.digest, { digest: ctx.digest, status: "partial" });
    if (first) { first = false; throw new Error("connection reset mid-write"); }
    c2.eff.store.set(ctx.digest, { digest: ctx.digest, status: "staged", provenance_id: ctx.provenance_id });
    return { staged: ctx.digest };
  };
  const c2b = createConsumer({ ledger: c2.ledger, dlq: c2.dlq, handler: flaky, now: c2.clock.now, random: () => 0 });
  c2.queue.send(body);
  await c2.queue.drain(c2b, c2.clock.tick);
  check("transient failure after a partial write: retried and converges to the clean final state", eq(finalState(c2.ledger, c2.eff), cleanState), finalState(c2.ledger, c2.eff));

  // Crash loop: every claim dies. Bounded by the claim counter.
  const c3 = mkClock();
  const l3 = memoryLedger(), d3 = memoryDlq();
  let n3 = 0;
  const never = () => { n3++; return new Promise(() => {}); };
  const C = createConsumer({ ledger: l3, dlq: d3, handler: never, now: c3.now, policy: { max_attempts: 3, lease_s: 10 } });
  const b3 = msgBody({ digest: DIG(6) });
  for (let k = 1; k <= 3; k++) { C.processBatch({ messages: [cfMsg(b3, { attempts: k })] }); await tickOnce(); c3.tick(11000); }
  const last = cfMsg(b3, { attempts: 4 });
  const r3 = await C.processBatch({ messages: [last] });
  check("a handler that crashes every time is dead-lettered after max_attempts claims, without another run",
    r3.results[0].outcome === OUTCOMES.DEAD && r3.results[0].reason === REASONS.MAX_ATTEMPTS_EXCEEDED && last.st.acked === 1 && n3 === 3, { r3, n3 });
}

/* ---------- emulator end-to-end: duplicates and redelivery converge ---------- */
{
  const ref = mk();
  const bodies = [1, 2, 3, 4].map((n) => msgBody({ digest: DIG(100 + n) }));
  for (const b of bodies) ref.queue.send(b);
  await ref.queue.drain(ref.consumer, ref.clock.tick);
  const want = finalState(ref.ledger, ref.eff);

  const dup = mk();
  for (const b of bodies) { dup.queue.send(b); dup.queue.send(b); }
  dup.queue.send(bodies[0]);
  await dup.queue.deliver(dup.consumer);
  for (const id of dup.queue.acked().map((m) => m.id)) dup.queue.redeliver(id);
  await dup.queue.drain(dup.consumer, dup.clock.tick);
  check("emulated at-least-once with duplicates and redelivery: same final state as a clean run", eq(finalState(dup.ledger, dup.eff), want) && dup.eff.runs() === 4, { runs: dup.eff.runs() });
  check("emulator: nothing left pending, nothing in the platform dead-letter queue", dup.queue.pendingCount() === 0 && dup.queue.deadLetters().length === 0);

  const thr = mk();
  thr.queue.send(msgBody({ digest: DIG(110) }));
  await thr.queue.deliver({ processBatch: async () => { throw new Error("consumer crashed"); } });
  check("emulator: a consumer that throws gets the whole batch redelivered with attempts+1", thr.queue.pending()[0]?.attempts === 2);
}

/* ---------- transient errors: bounded, growing retries, then DLQ ---------- */
{
  let runs = 0;
  const handler = async () => { runs++; throw new TransientError("upstream 503"); };
  const env = mk({ handler, policy: { max_attempts: 4, base_delay_s: 5, max_delay_s: 30 } });
  const body = msgBody({ digest: DIG(8) });
  env.queue.send(body);
  const rounds = await env.queue.drain(env.consumer, env.clock.tick);
  const outs = rounds.flatMap((r) => r.results);
  const delays = outs.filter((o) => o.outcome === OUTCOMES.RETRY).map((o) => o.delay_s);
  check("transient error is retried with growing capped delays", eq(delays, [5, 10, 20]), outs);
  check("after max_attempts the message is dead-lettered and acked", runs === 4 && outs.at(-1).outcome === OUTCOMES.DEAD && outs.at(-1).reason === REASONS.MAX_ATTEMPTS_EXCEEDED && env.queue.pendingCount() === 0, outs.at(-1));
  const rec = await env.dlq.get(body.message_id);
  check("DLQ record carries message, error class, message, attempts, first/last seen",
    rec && rec.state === "dead" && eq(rec.body, body) && rec.error_class === "TransientError" && rec.error_message === "upstream 503" && rec.attempts === 4
      && rec.platform_attempts === 4 && rec.first_seen_at && rec.last_seen_at && rec.effect_key === effectKeyOf(body) && !rec.poison, rec);
  check("DLQ record has exactly the contract fields", eq(Object.keys(rec).sort(), [...DLQ_FIELDS].sort()), Object.keys(rec));
  check("ledger effect is dead with the reason", (await env.ledger.getEffect(effectKeyOf(body))).dead_reason === REASONS.MAX_ATTEMPTS_EXCEEDED);
  const dup = cfMsg(body);
  const r = await env.consumer.processBatch({ messages: [dup] });
  check("a duplicate of a dead-lettered message is acked without running the handler", r.results[0].outcome === OUTCOMES.DEAD_DUPLICATE && runs === 4 && dup.st.acked === 1, r);

  let n1 = 0;
  const one = mk({ handler: async () => { n1++; throw new Error("boom"); }, policy: { max_attempts: 1 } });
  one.queue.send(msgBody({ digest: DIG(9) }));
  await one.queue.drain(one.consumer, one.clock.tick);
  check("max_attempts=1: one run, then dead-lettered", n1 === 1 && one.dlq.list().length === 1 && one.dlq.list()[0].reason === REASONS.MAX_ATTEMPTS_EXCEEDED);

  let n2 = 0;
  const recover = mk({ handler: async () => { if (++n2 < 3) throw new Error("flaky"); return { ok: 1 }; } });
  recover.queue.send(msgBody({ digest: DIG(10) }));
  await recover.queue.drain(recover.consumer, recover.clock.tick);
  check("transient errors that clear before the limit end in done, no DLQ record", n2 === 3 && recover.dlq.list().length === 0 && recover.ledger.snapshot().effects[0].state === "done");
}

/* ---------- permanent errors ---------- */
{
  let runs = 0;
  const env = mk({ handler: async () => { runs++; throw new PermanentError("schema rejected"); } });
  const m = cfMsg(msgBody({ digest: DIG(11) }));
  const r = await env.consumer.processBatch({ messages: [m] });
  check("PermanentError: dead-lettered immediately, acked, never retried", r.results[0].outcome === OUTCOMES.DEAD && r.results[0].reason === REASONS.PERMANENT_ERROR && m.st.acked === 1 && m.st.retries.length === 0 && runs === 1, r);
  check("permanent DLQ record names the error class", env.dlq.list()[0].error_class === "PermanentError" && env.dlq.list()[0].attempts === 1);

  const env2 = mk({ handler: async () => ({ permanent: true, reason: "not-a-known-reason", message: "unsupported artifact" }) });
  const m2 = cfMsg(msgBody({ digest: DIG(12) }));
  const r2 = await env2.consumer.processBatch({ messages: [m2] });
  check("handler returning { permanent: true } dead-letters; unknown reason maps to permanent_error", r2.results[0].outcome === OUTCOMES.DEAD && r2.results[0].reason === REASONS.PERMANENT_ERROR && m2.st.retries.length === 0, r2);

  const env3 = mk({ handler: async () => ({ blob: "x".repeat(MAX_RESULT_BYTES + 10) }) });
  const r3 = await env3.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(13) }))] });
  check("oversized handler result is a permanent bad_result", r3.results[0].reason === REASONS.BAD_RESULT, r3);
  const cyc = {}; cyc.self = cyc;
  const env4 = mk({ handler: async () => cyc });
  const r4 = await env4.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(14) }))] });
  check("non-serialisable handler result is a permanent bad_result", r4.results[0].reason === REASONS.BAD_RESULT, r4);
  const env5 = mk({ handler: async () => { throw null; } });
  const m5 = cfMsg(msgBody({ digest: DIG(15) }));
  const r5 = await env5.consumer.processBatch({ messages: [m5] });
  check("a handler throwing null is treated as transient (retry), not a crash", r5.results[0].outcome === OUTCOMES.RETRY && m5.st.retries.length === 1, r5);
}

/* ---------- poison isolation ---------- */
{
  const env = mk();
  const good1 = msgBody({ digest: DIG(20) }), good2 = msgBody({ digest: DIG(21) });
  const poison = [
    "{not json",
    JSON.stringify({ ...msgBody(), extra: "x" }),
    { ...msgBody(), digest: "sha256:zz" },
    "x".repeat(MAX_BODY_BYTES + 1),
    '{"__proto__":{"isAdmin":true},"v":1}',
    { ...msgBody(), constructor: { prototype: { isAdmin: true } } },
    new Uint8Array([0xc3, 0x28]),
    undefined,
  ];
  const msgs = [cfMsg(good1), ...poison.map((p) => cfMsg(p)), cfMsg(good2)];
  const r = await env.consumer.processBatch({ messages: msgs });
  check("poison messages in a batch do not block the valid ones", r.results[0].outcome === OUTCOMES.DONE && r.results.at(-1).outcome === OUTCOMES.DONE && env.eff.runs() === 2, r.counts);
  check("every poison message is dead-lettered and acked, never retried", r.results.slice(1, -1).every((x) => x.outcome === OUTCOMES.POISON) && msgs.every((m) => m.st.acked === 1 && m.st.retries.length === 0), r.results);
  const recs = env.dlq.list().filter((x) => x.poison);
  check("poison DLQ records are keyed by a content hash, carry a reason and a truncated raw body", recs.length === poison.length && recs.every((x) => /^poison_[0-9a-f]{32}$/.test(x.dlq_id) && x.reason && x.raw.length <= MAX_RAW_CHARS && x.message_id === null), recs.map((x) => [x.dlq_id, x.reason]));
  check("prototype pollution attempts did not pollute Object.prototype", ({}).isAdmin === undefined);
  await env.consumer.processBatch({ messages: [cfMsg("{not json"), cfMsg("{not json")] });
  check("re-delivered poison upserts the same DLQ record (no duplicates)", env.dlq.list().filter((x) => x.poison).length === poison.length);

  const id = ULID();
  const a = cfMsg(msgBody({ message_id: id, digest: DIG(22) }));
  const b = cfMsg(msgBody({ message_id: id, digest: DIG(23) }));
  const rr = await env.consumer.processBatch({ messages: [a, b] });
  check("a message_id reused for a different digest is poison (message_id_conflict); the original effect stands",
    rr.results[0].outcome === OUTCOMES.DONE && rr.results[1].outcome === OUTCOMES.POISON && rr.results[1].reason === REASONS.MESSAGE_ID_CONFLICT
      && !(await env.ledger.getEffect("artifact.ingested:" + DIG(23))), rr);
  const replayPoison = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "try" });
  check("a conflicting poison cannot be replayed through the original message's id", !replayPoison.ok && replayPoison.reason === REASONS.NOT_IN_DLQ, replayPoison);
  const poisonId = env.dlq.list().find((x) => x.poison).dlq_id;
  const rp = await env.consumer.replay({ identity: REVIEWER, message_id: poisonId, reason: "try" });
  check("a poison DLQ id is not a valid replay target", !rp.ok && rp.reason === REASONS.BAD_MESSAGE_ID, rp);
}

/* ---------- redaction ---------- */
{
  const cases = [
    ["ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4", "A1b2C3d4E5f6"], ["github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnop", "11ABCDEFG012"],
    ["xoxb-1234567890-abcdefghij", "1234567890-abc"], ["AKIA" + "ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "dozjgNryP4J3"],
    ["sk_live_" + "abcdefghijklmnop1234", "abcdefghijklmnop"], ["Bearer abc.def-ghi_jkl", "abc.def-ghi"], ["password=hunter2hunter2", "hunter2"],
    ["api_key: 'zzzyyyxxx111'", "zzzyyyxxx111"], ["https://user:s3cretpw@example.invalid/x", "s3cretpw"],
    ["-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----", "MIIBVQIBADAN"],
    ["Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFy0123ABCD", "Zm9vYmFyYmF6"],
  ];
  const leaks = cases.filter(([s, core]) => redact("context " + s + " tail").includes(core));
  check("redact strips token, key, credential and opaque-blob shapes", leaks.length === 0, leaks.map(([s]) => redact(s)));
  check("redact keeps a 40-hex git commit SHA readable", redact("commit " + "0fb0165a".repeat(5) + " failed").includes("0fb0165a".repeat(5)));
  check("redact does not exempt 64-hex runs in free text (raw private key shape), digest-prefixed or not", !redact("digest sha256:" + HEX(255)).includes(HEX(255)) && !redact("k " + "ab".repeat(32)).includes("ab".repeat(32)));
  const tok = "ghp_" + "Z".repeat(36);
  const env = mk({ handler: async () => { throw new PermanentError("auth failed with token " + tok + " and Authorization: Bearer " + "q".repeat(40) + " " + "y".repeat(2000)); } });
  const body = msgBody({ digest: DIG(30) });
  await env.consumer.processBatch({ messages: [cfMsg(body)] });
  const rec = await env.dlq.get(body.message_id);
  check("DLQ error text is redacted and truncated", !rec.error_message.includes(tok) && !rec.error_message.includes("q".repeat(40)) && rec.error_message.includes("[redacted]") && rec.error_message.length <= MAX_ERROR_CHARS, rec.error_message);
  const pe = mk();
  await pe.consumer.processBatch({ messages: [cfMsg(JSON.stringify({ token: tok, v: 1 }))] });
  check("raw poison bodies are redacted too", pe.dlq.list().length === 1 && pe.dlq.list().every((x) => !x.raw.includes(tok)), pe.dlq.list().map((x) => x.raw));
  const env3 = mk({ handler: async () => { const e = new PermanentError("z"); e.name = "Evil<script>Name"; throw e; } });
  await env3.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(32) }))] });
  check("an unsafe error.name is recorded as 'Error'", env3.dlq.list()[0].error_class === "Error");
}

/* ---------- replay ---------- */
async function deadLettered(opts = {}) {
  let failing = true;
  const env = mk({ handler: async (ctx) => { if (failing) throw new PermanentError("bad input"); env.eff.store.set(ctx.digest, { digest: ctx.digest, status: "staged" }); return { staged: ctx.digest }; }, ...opts });
  const body = msgBody({ digest: DIG(40) });
  await env.consumer.processBatch({ messages: [cfMsg(body)] });
  return { ...env, body, heal: () => { failing = false; } };
}
{
  const env = await deadLettered();
  const id = env.body.message_id;
  const denied = [
    [{ role: "processor", id: "proc-1" }, REASONS.DENIED], [COLLECTOR, REASONS.DENIED], [{ role: "release", id: "rel-1" }, REASONS.DENIED],
    [{ role: "sync", id: "laptop-1" }, REASONS.LOCAL_CLIENT_DENIED], [{ role: "admin", id: "a" }, REASONS.DENIED],
    ["reviewer", REASONS.INVALID_IDENTITY], ["sync", REASONS.INVALID_IDENTITY], [null, REASONS.INVALID_IDENTITY],
    [{ role: "reviewer" }, REASONS.INVALID_IDENTITY], [{ role: "reviewer", id: "Bad Id!" }, REASONS.INVALID_IDENTITY],
    [Object.defineProperty({ role: "reviewer" }, "id", { get: () => "rev-alice", enumerable: true }), REASONS.INVALID_IDENTITY],
  ];
  for (const [identity, reason] of denied) {
    const r = await env.consumer.replay({ identity, message_id: id, reason: "operator retry" });
    check(`replay by ${JSON.stringify(identity)} refused (${reason})`, !r.ok && r.reason === reason, r);
  }
  check("refused replays enqueue nothing and leave the DLQ record dead", env.queue.pendingCount() === 0 && (await env.dlq.get(id)).state === "dead");
  check("refused replays are audited as queue.replay.denied", env.audit.entries().filter((a) => a.action === "queue.replay.denied").length === denied.length);
  check("denied audit rows never echo a malformed actor id", env.audit.entries().every((a) => a.actor_id === null || new RegExp(IDENTITY_ID_PATTERN).test(a.actor_id)));

  const noAuth = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: env.queue, handler: async () => 1, now: env.clock.now });
  const rn = await noAuth.replay({ identity: REVIEWER, message_id: id, reason: "x" });
  check("no authorizer: even a reviewer is denied (default deny)", !rn.ok && rn.reason === REASONS.DENIED, rn);
  const wide = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: env.queue, handler: async () => 1, now: env.clock.now, authorize: () => true });
  const rw = await wide.replay({ identity: PROCESSOR, message_id: id, reason: "x" });
  const rs = await wide.replay({ identity: { role: "sync", id: "laptop-1" }, message_id: id, reason: "x" });
  check("an allow-all authorizer cannot grant replay to processor (role ceiling) or sync (hard rule)", rw.reason === REASONS.DENIED && rs.reason === REASONS.LOCAL_CLIENT_DENIED, [rw, rs]);
  const thrower = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: env.queue, handler: async () => 1, now: env.clock.now, authorize: () => { throw new Error("x"); } });
  check("an authorizer that throws denies", (await thrower.replay({ identity: REVIEWER, message_id: id, reason: "x" })).reason === REASONS.DENIED);
  const truthy = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: env.queue, handler: async () => 1, now: env.clock.now, authorize: () => 1 });
  check("an authorizer returning a truthy non-true value denies", (await truthy.replay({ identity: REVIEWER, message_id: id, reason: "x" })).reason === REASONS.DENIED);
  let seen = null;
  const binder = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: env.queue, handler: async () => 1, now: env.clock.now, authorize: (snap) => { seen = snap; return snap.id === "rev-bob"; } });
  const rbind = await binder.replay({ identity: REVIEWER, message_id: id, reason: "x" });
  check("authorize receives a frozen identity snapshot and can bind role+id to a principal", Object.isFrozen(seen) && seen.role === "reviewer" && seen.id === "rev-alice" && rbind.reason === REASONS.DENIED);

  for (const reason of [undefined, "", "   ", 42, "x".repeat(MAX_REASON_CHARS + 1), "bad\u0007bell"]) {
    const r = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason });
    check(`replay without a usable reason refused (${JSON.stringify(reason)?.slice(0, 20)})`, !r.ok && r.reason === REASONS.REASON_REQUIRED, r);
  }
  const rb = await env.consumer.replay({ identity: REVIEWER, message_id: "../../x", reason: "x" });
  check("replay with a malformed message_id refused", rb.reason === REASONS.BAD_MESSAGE_ID);
  const rnot = await env.consumer.replay({ identity: REVIEWER, message_id: ULID(), reason: "x" });
  check("replay of a message not in the DLQ refused", !rnot.ok && rnot.reason === REASONS.NOT_IN_DLQ, rnot);

  // Audit written before re-enqueue.
  let auditAtSend = -1;
  const order = [];
  const watchedProducer = { send: async (b) => { auditAtSend = env.audit.entries().filter((a) => a.action === "queue.replay").length; order.push("send"); env.queue.send(b); } };
  const reviewer = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: watchedProducer, handler: async (ctx) => { env.eff.store.set(ctx.digest, { digest: ctx.digest, status: "staged" }); return { staged: ctx.digest }; }, now: env.clock.now, authorize: defaultQueuePolicy, ids: ULID });
  env.audit.failNext(1);
  const rf = await reviewer.replay({ identity: REVIEWER, message_id: id, reason: "fixed upstream schema" });
  check("audit failure refuses the replay and enqueues nothing", !rf.ok && rf.reason === REASONS.AUDIT_FAILED && order.length === 0 && (await env.dlq.get(id)).state === "dead", rf);
  const ok = await reviewer.replay({ identity: REVIEWER, message_id: id, reason: "fixed upstream schema" });
  check("reviewer replay succeeds with audit id, new message id and lineage", ok.ok && /^aud_/.test(ok.audit_id) && ok.new_message_id !== id && ok.replay_of === id && ok.replay_count === 1, ok);
  check("the audit record was written before the message was re-enqueued", auditAtSend === 1, auditAtSend);
  const a = env.audit.entries().find((x) => x.action === "queue.replay");
  check("audit record says who, when, why, which message and the prior state",
    a.actor_role === "reviewer" && a.actor_id === "rev-alice" && a.at && a.reason === "fixed upstream schema" && a.message_id === id && a.prior_state.dlq === "dead" && a.prior_state.effect === "dead"
      && a.prior_state.dead_reason === REASONS.PERMANENT_ERROR && a.new_message_id === ok.new_message_id && a.replay_count === 1, a);
  check("audit records only use contract fields and actions", env.audit.entries().every((r) => Object.keys(r).every((k) => AUDIT_FIELDS.includes(k)) && AUDIT_ACTIONS.includes(r.action)));
  check("a result record follows the replay record", env.audit.entries().at(-1).action === "queue.replay.result" && env.audit.entries().at(-1).outcome === "enqueued");
  check("DLQ record is marked replayed with the audit id", (await env.dlq.get(id)).state === "replayed" && (await env.dlq.get(id)).replayed_by === ok.audit_id);
  const again = await reviewer.replay({ identity: REVIEWER, message_id: id, reason: "again" });
  check("the same DLQ record cannot be replayed twice", !again.ok && again.reason === REASONS.ALREADY_REPLAYED, again);
  const sent = env.queue.pending().at(-1).body;
  check("replayed body keeps lineage and passes the contract", validateMessage(sent).ok && sent.replay_of === id && sent.replay_count === 1 && sent.digest === env.body.digest && sent.message_id === ok.new_message_id, sent);
  await env.queue.drain(reviewer, env.clock.tick);
  check("replayed message is processed to done after the fix", (await env.ledger.getEffect(effectKeyOf(env.body))).state === "done");
  const late = await reviewer.replay({ identity: REVIEWER, message_id: ok.new_message_id, reason: "x" });
  check("replay of a message that completed is refused (not in DLQ)", late.reason === REASONS.NOT_IN_DLQ);
}
{
  const env = await deadLettered();
  let current = env.body.message_id;
  const outs = [];
  for (let k = 0; k < MAX_REPLAYS + 1; k++) {
    const r = await env.consumer.replay({ identity: REVIEWER, message_id: current, reason: "retry " + k });
    outs.push(r);
    if (!r.ok) break;
    await env.queue.drain(env.consumer, env.clock.tick);
    current = r.new_message_id;
  }
  check(`replay is limited to ${MAX_REPLAYS} per lineage`, outs.slice(0, MAX_REPLAYS).every((r) => r.ok) && outs[MAX_REPLAYS].reason === REASONS.REPLAY_LIMIT, outs.map((r) => r.ok || r.reason));
  check("every replay in the lineage points at the root message", outs.slice(0, MAX_REPLAYS).every((r) => r.replay_of === env.body.message_id) && eq(outs.slice(0, MAX_REPLAYS).map((r) => r.replay_count), [1, 2, 3]));
}
{
  const env = await deadLettered();
  const broken = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: { send: async () => { throw new Error("queue down"); } }, handler: async () => 1, now: env.clock.now, authorize: defaultQueuePolicy, ids: ULID });
  const r = await broken.replay({ identity: REVIEWER, message_id: env.body.message_id, reason: "retry" });
  const effAfter = await env.ledger.getEffect(effectKeyOf(env.body));
  check("enqueue failure: replay refused, DLQ and ledger restored to dead (replay count undone), outcome audited with the step",
    !r.ok && r.reason === REASONS.ENQUEUE_FAILED && (await env.dlq.get(env.body.message_id)).state === "dead" && effAfter.state === "dead" && effAfter.replays === 0
      && effAfter.message_id === env.body.message_id && env.audit.entries().at(-1).action === "queue.replay.result" && env.audit.entries().at(-1).outcome === "failed" && env.audit.entries().at(-1).step === "send", { r, effAfter, a: env.audit.entries().at(-1) });
  const noAudit = createConsumer({ ledger: env.ledger, dlq: env.dlq, producer: env.queue, handler: async () => 1, now: env.clock.now, authorize: defaultQueuePolicy });
  check("replay without an audit adapter is refused", (await noAudit.replay({ identity: REVIEWER, message_id: env.body.message_id, reason: "x" })).reason === REASONS.AUDIT_FAILED);
}
{
  // A dead DLQ row whose effect later completed through another message: the
  // platform dead letter was recorded while the ledger had no row, then a second
  // message for the same effect finished the work.
  const env = mk();
  const body = msgBody({ digest: DIG(41) });
  env.ledger.setFailing(true);
  await env.consumer.processBatch({ messages: [cfMsg(body)] });
  env.ledger.setFailing(false);
  await env.consumer.intakeDeadLetters({ messages: [cfMsg(body)] });
  await env.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(41) }))] });
  const rd = await env.consumer.replay({ identity: REVIEWER, message_id: body.message_id, reason: "x" });
  check("replay refused when the effect is already done", (await env.ledger.getEffect(effectKeyOf(body))).state === "done" && rd.reason === REASONS.EFFECT_DONE, rd);
}

/* ---------- platform dead-letter intake and store failures ---------- */
{
  const env = mk({ queue: { maxRetries: 2 } });
  env.ledger.setFailing(true);
  const body = msgBody({ digest: DIG(50) });
  env.queue.send(body);
  const rounds = await env.queue.drain(env.consumer, env.clock.tick, 10);
  check("ledger outage: messages are retried, never acked or dead-lettered by the consumer", rounds.flatMap((r) => r.results).every((x) => x.outcome === OUTCOMES.STORE_ERROR) && env.dlq.list().length === 0);
  check("emulated platform moves the message to its dead-letter queue after max_retries", env.queue.deadLetters().length === 1);
  env.ledger.setFailing(false);
  const dl = env.queue.deadLetters()[0];
  const m = cfMsg(dl.body, { attempts: dl.attempts });
  const r = await env.consumer.intakeDeadLetters({ messages: [m] });
  check("platform dead letters are recorded in the DLQ store as platform_dead_letter and acked", r.results[0].outcome === OUTCOMES.DEAD && m.st.acked === 1 && (await env.dlq.get(body.message_id)).reason === REASONS.PLATFORM_DEAD_LETTER, r);
  const rp = await env.consumer.replay({ identity: REVIEWER, message_id: body.message_id, reason: "ledger outage over" });
  await env.queue.drain(env.consumer, env.clock.tick);
  check("a platform dead letter can be replayed by a reviewer and then completes", rp.ok && (await env.ledger.getEffect(effectKeyOf(body))).state === "done", rp);
  const done = cfMsg(body);
  const rdone = await env.consumer.intakeDeadLetters({ messages: [done] });
  check("a platform dead letter for already-done work is acked without a DLQ record", rdone.results[0].outcome === OUTCOMES.DUPLICATE && done.st.acked === 1);
  const env2 = mk();
  env2.dlq.setFailing(true);
  const pm = cfMsg("{bad");
  const r2 = await env2.consumer.processBatch({ messages: [pm] });
  check("DLQ outage: poison is not acked (no silent loss), it is retried", r2.results[0].outcome === OUTCOMES.STORE_ERROR && pm.st.acked === 0 && pm.st.retries.length === 1, r2);
  const env3 = mk();
  const empty = await env3.consumer.processBatch(undefined);
  check("an empty or missing batch is a no-op", eq(empty.results, []));
  const badClock = createConsumer({ ledger: memoryLedger(), dlq: memoryDlq(), handler: async () => 1, now: () => "not a time" });
  const bm = cfMsg(msgBody());
  const rbc = await badClock.processBatch({ messages: [bm] });
  check("a broken clock retries instead of acking", rbc.results[0].outcome === OUTCOMES.STORE_ERROR && bm.st.acked === 0 && bm.st.retries.length === 1);
}

/* ---------- reconciliation ---------- */
{
  const clock = mkClock();
  const objects = memoryObjects(), manifest = memoryManifest();
  const q = createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy, now: clock.now });
  const PROV = { repository: "DeFiScoring/website", commit: "0fb0165a" + "0".repeat(32), workflow: "intel-collect.yml", run_id: "9000000001", run_attempt: 1, artifact: "intel-bundle", collector: "gha-collector-1" };
  const enc = (s) => new TextEncoder().encode(s);
  const okA = await q.put({ identity: COLLECTOR, bytes: enc("A"), provenance: PROV });
  const okB = await q.put({ identity: COLLECTOR, bytes: enc("B"), provenance: { ...PROV, artifact: "b" } });
  const okC = await q.put({ identity: COLLECTOR, bytes: enc("C"), provenance: { ...PROV, artifact: "c" } });
  const okD = await q.put({ identity: COLLECTOR, bytes: enc("D"), provenance: { ...PROV, artifact: "d" } });
  check("reconcile fixture: four quarantine puts succeed", [okA, okB, okC, okD].every((x) => x.ok), [okA, okB, okC, okD]);
  objects.forcePut(keyFor("e".repeat(64)), enc("orphan"), { digest: "sha256:" + "e".repeat(64) });
  objects.forcePut("quarantine/elsewhere.txt", enc("x"));
  objects.remove(okB.key);
  objects.remove(okC.key);
  const ledger = memoryLedger(), dlq = memoryDlq();
  const mkMsg = (put) => buildMessage({ message_id: ULID(), digest: put.digest, provenance_id: put.provenance_id, producer: "gha-collector-1", enqueued_at: clock.now() });
  const pending = mkMsg(okB), done = mkMsg(okC), stuck = mkMsg(okD);
  const lease = (s) => new Date(T0 + s * 1000).toISOString();
  await ledger.claim({ effect_key: effectKeyOf(pending), message_id: pending.message_id, owner: "x", now: clock.now(), lease_until: lease(10), body: pending });
  await ledger.release({ effect_key: effectKeyOf(pending), owner: "x", error_class: "Error", error_message: "e", at: clock.now() });
  await ledger.claim({ effect_key: effectKeyOf(done), message_id: done.message_id, owner: "y", now: clock.now(), lease_until: lease(10), body: done });
  await ledger.complete({ effect_key: effectKeyOf(done), owner: "y", result: { ok: 1 }, at: clock.now() });
  await ledger.claim({ effect_key: effectKeyOf(stuck), message_id: stuck.message_id, owner: "z", now: clock.now(), lease_until: lease(10), body: stuck });
  clock.tick(60_000);
  const inv = memoryInventory(objects, manifest);
  const args = { identity: PROCESSOR, authorize: defaultQueuePolicy, inventory: inv, ledger, dlq, now: clock.now };

  const denied = await reconcile({ ...args, identity: { role: "sync", id: "laptop-1" } });
  const denied2 = await reconcile({ ...args, identity: COLLECTOR });
  const denied3 = await reconcile({ ...args, authorize: undefined });
  const denied4 = await reconcile({ ...args, identity: "processor" });
  check("reconcile is gated: sync, collector, a string role and a missing authorizer are refused",
    denied.reason === REASONS.LOCAL_CLIENT_DENIED && denied2.reason === REASONS.DENIED && denied3.reason === REASONS.DENIED && denied4.reason === REASONS.INVALID_IDENTITY);

  const objectKeysBefore = objects.keys();
  const r1 = await reconcile(args);
  check("(c) a processing entry past its lease is released for retry", r1.ok && r1.stale_leases.released === 1 && (await ledger.getEffect(effectKeyOf(stuck))).state === "retry", r1);
  check("(a) an object without a manifest row is reported as an orphan finding", r1.orphans.found === 1 && r1.orphans.recorded === 1 && r1.orphans.items[0] === "sha256:" + "e".repeat(64), r1.orphans);
  check("(a) orphans are never deleted and no provenance is invented", eq(objects.keys(), objectKeysBefore) && manifest.allProvenance().length === 4 && manifest.objectRows().length === 4);
  check("non-quarantine keys under the prefix are reported separately", r1.foreign_keys.found === 1);
  check("(b) manifest rows without objects are reported", r1.missing.found === 2 && r1.missing.recorded === 2, r1.missing);
  check("(b) pending work on a missing object is dead-lettered with artifact_missing", r1.missing.dead_lettered === 1 && (await ledger.getEffect(effectKeyOf(pending))).state === "dead"
    && (await dlq.get(pending.message_id)).reason === REASONS.ARTIFACT_MISSING && eq((await dlq.get(pending.message_id)).body, pending), r1.missing);
  check("(b) completed work whose object later vanished is flagged missing_after_done, not changed", r1.missing.after_done === 1 && (await ledger.getEffect(effectKeyOf(done))).state === "done");
  const findings = (await ledger.listFindings()).map((f) => f.kind).sort();
  check("findings use contract kinds", findings.every((k) => FINDING_KINDS.includes(k)) && eq(findings, ["foreign_key", "missing_after_done", "missing_object", "missing_object", "orphan_object"]), findings);

  const snap1 = JSON.stringify({ l: ledger.snapshot(), d: dlq.list() });
  const r2 = await reconcile(args);
  const snap2 = JSON.stringify({ l: ledger.snapshot(), d: dlq.list() });
  check("reconcile is idempotent: a second run changes nothing", snap1 === snap2);
  check("second run reports the same findings but records/releases/dead-letters nothing new",
    r2.orphans.found === 1 && r2.orphans.recorded === 0 && r2.missing.found === 2 && r2.missing.recorded === 0 && r2.missing.dead_lettered === 0 && r2.missing.after_done === 0 && r2.stale_leases.released === 0 && r2.foreign_keys.recorded === 0, r2);

  const live = mkMsg(okB);
  const l2 = memoryLedger();
  await l2.claim({ effect_key: effectKeyOf(live), message_id: live.message_id, owner: "w", now: clock.now(), lease_until: new Date(clock.ms() + 60000).toISOString(), body: live });
  const r3 = await reconcile({ ...args, ledger: l2, dlq: memoryDlq() });
  check("(b) work with a live lease on a missing object is deferred, not dead-lettered", r3.missing.deferred === 1 && (await l2.getEffect(effectKeyOf(live))).state === "processing", r3.missing);
  const l3 = memoryLedger(); l3.setFailing(true);
  const r4 = await reconcile({ ...args, ledger: l3 });
  check("reconcile store failure returns store_error, no throw", !r4.ok && r4.reason === REASONS.STORE_ERROR);
  const r5 = await reconcile({ ...args, inventory: null });
  check("reconcile without an inventory is refused", !r5.ok && r5.reason === REASONS.STORE_ERROR);
  const c = createConsumer({ ledger, dlq, handler: async () => 1, now: clock.now, authorize: defaultQueuePolicy });
  const r6 = await c.reconcile({ identity: REVIEWER, inventory: inv });
  check("consumer.reconcile delegates with its own ledger and dlq", r6.ok && r6.orphans.found === 1 && r6.orphans.recorded === 0, r6);
}
{
  const pages = [{ objects: [{ key: "quarantine/sha256/" + HEX(1) }], truncated: true, cursor: "c1" }, { objects: [{ key: "quarantine/sha256/" + HEX(2) }], truncated: false }];
  const calls = [];
  const inv = r2Inventory({ async list(o) { calls.push(o); return pages[calls.length - 1]; } }, async () => []);
  const listed = await inv.listObjectKeys();
  check("r2Inventory follows the list cursor on the quarantine prefix and reports a complete listing", listed.complete === true && listed.keys.length === 2 && calls[0].prefix === "quarantine/" && calls[1].cursor === "c1", listed);
  const noObjects = await r2Inventory({ async list() { return { truncated: false }; } }, async () => []).listObjectKeys();
  const capped = await r2Inventory({ async list() { return { objects: [{ key: "quarantine/sha256/" + HEX(3) }], truncated: true, cursor: "c" }; } }, async () => [], "quarantine/", 3).listObjectKeys();
  const noCursor = await r2Inventory({ async list() { return { objects: [], truncated: true }; } }, async () => []).listObjectKeys();
  check("r2Inventory marks the listing incomplete: page without objects, page cap hit, truncated without cursor", noObjects.complete === false && capped.complete === false && capped.keys.length === 3 && noCursor.complete === false, [noObjects, capped, noCursor]);
}

/* ---------- integration with the real quarantine module ---------- */
{
  const clock = mkClock();
  const objects = memoryObjects(), manifest = memoryManifest();
  const q = createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy, now: clock.now });
  const PROV = { repository: "DeFiScoring/website", commit: "0fb0165a" + "0".repeat(32), workflow: "intel-collect.yml", run_id: "9000000002", run_attempt: 1, artifact: "intel-bundle", collector: "gha-collector-1" };
  const bytes = new TextEncoder().encode('{"synthetic":"artifact","n":42}');
  const put = await q.put({ identity: COLLECTOR, bytes, provenance: PROV });
  check("integration fixture: collector put succeeds", put.ok && new RegExp(QUEUE_PATTERNS.provenance_id).test(put.provenance_id), put);
  const staged = new Map();
  let ctxIdentity = null;
  const handler = async (ctx) => {
    ctxIdentity = ctx.identity;
    const r = await ctx.readArtifact();
    staged.set(ctx.digest, { size: r.size, text: new TextDecoder().decode(r.bytes) });
    return { size: r.size };
  };
  const env = mk({ handler, quarantine: q, clock });
  const body = buildMessage({ message_id: ULID(), digest: put.digest, provenance_id: put.provenance_id, producer: "gha-collector-1", enqueued_at: clock.now() });
  env.queue.send(body);
  env.queue.send(body);
  await env.queue.drain(env.consumer, clock.tick);
  check("integration: collector put -> enqueue -> processor reads verified bytes via quarantine", staged.get(put.digest)?.text === '{"synthetic":"artifact","n":42}' && (await env.ledger.getEffect(effectKeyOf(body))).state === "done", [...staged]);
  check("integration: the handler reads as the consumer's { role: processor, id } identity", ctxIdentity && ctxIdentity.role === "processor" && ctxIdentity.id === DEFAULT_CONSUMER_IDENTITY.id && Object.isFrozen(ctxIdentity));

  const bytes2 = new TextEncoder().encode('{"synthetic":"artifact","n":43}');
  const put2 = await q.put({ identity: COLLECTOR, bytes: bytes2, provenance: { ...PROV, artifact: "two" } });
  objects.tamper(put2.key, (b) => { b[0] ^= 1; return b; });
  const body2 = buildMessage({ message_id: ULID(), digest: put2.digest, provenance_id: put2.provenance_id, producer: "gha-collector-1", enqueued_at: clock.now() });
  const m2 = cfMsg(body2);
  const r2 = await env.consumer.processBatch({ messages: [m2] });
  check("integration: tampered object -> artifact_rejected -> DLQ immediately, not retried", r2.results[0].outcome === OUTCOMES.DEAD && r2.results[0].reason === REASONS.ARTIFACT_REJECTED && m2.st.retries.length === 0 && !staged.has(put2.digest), r2);
  check("integration: quarantine recorded a tamper incident", manifest.incidents().some((i) => i.kind === "tampered"));

  const body3 = buildMessage({ message_id: ULID(), digest: put.digest, provenance_id: "prov_" + "f".repeat(32), producer: "gha-collector-1", enqueued_at: clock.now() });
  const fresh = mk({ handler, quarantine: q, clock });
  const r3 = await fresh.consumer.processBatch({ messages: [cfMsg(body3)] });
  check("integration: a provenance_id not recorded for the digest is rejected permanently", r3.results[0].reason === REASONS.ARTIFACT_REJECTED, r3);

  const r4 = await fresh.consumer.processBatch({ messages: [cfMsg(buildMessage({ message_id: ULID(), digest: DIG(77), provenance_id: PROVID, producer: "p", enqueued_at: clock.now() }))] });
  check("integration: digest never quarantined -> artifact_missing (permanent)", r4.results[0].reason === REASONS.ARTIFACT_MISSING, r4);
  objects.forcePut(keyFor(HEX(78)), new TextEncoder().encode("u"), { digest: DIG(78) });
  const mu = cfMsg(buildMessage({ message_id: ULID(), digest: DIG(78), provenance_id: PROVID, producer: "p", enqueued_at: clock.now() }));
  const r5 = await fresh.consumer.processBatch({ messages: [mu] });
  check("integration: unregistered object (partial collector write) is transient -> retry", r5.results[0].outcome === OUTCOMES.RETRY && mu.st.retries.length === 1, r5);

  const denyQ = createQuarantine({ objects, manifest, authorize: (snap) => snap.id === "some-other-processor", now: clock.now });
  const env6 = mk({ handler, quarantine: denyQ, clock });
  const r6 = await env6.consumer.processBatch({ messages: [cfMsg(buildMessage({ message_id: ULID(), digest: put.digest, provenance_id: put.provenance_id, producer: "p", enqueued_at: clock.now() }))] });
  check("integration: quarantine denial of the consumer identity is permanent (artifact_rejected), not a retry loop", r6.results[0].reason === REASONS.ARTIFACT_REJECTED, r6);
  check("queue identity id pattern is quarantine's identity_id pattern", IDENTITY_ID_PATTERN === Q_PATTERNS.identity_id);
}

/* ---------- review regressions (independent review of #1085) ---------- */
const PROV_B = "prov_" + "b".repeat(32);
/* F1: the effect key includes provenance; nothing dead is acked without a DLQ row. */
{
  const env = mk({ handler: async (ctx) => { if (ctx.provenance_id !== PROVID) throw new PermanentError("provenance not recorded", { reason: REASONS.ARTIFACT_REJECTED }); env.eff.store.set(ctx.digest, { digest: ctx.digest }); return { ok: 1 }; } });
  const bad = msgBody({ digest: DIG(200), provenance_id: PROV_B }), good = msgBody({ digest: DIG(200) });
  const mb = cfMsg(bad), mg = cfMsg(good);
  const r = await env.consumer.processBatch({ messages: [mb, mg] });
  check("F1: a bad-provenance message for a digest cannot dead-letter a valid message for the same digest (separate effects)",
    r.results[0].outcome === OUTCOMES.DEAD && r.results[1].outcome === OUTCOMES.DONE && (await env.ledger.getEffect(effectKeyOf(good))).state === "done" && (await env.ledger.getEffect(effectKeyOf(bad))).state === "dead" && mg.st.acked === 1, r.results);
  const dupSame = cfMsg(bad), dupOther = cfMsg(msgBody({ digest: DIG(200), provenance_id: PROV_B }));
  const before = await env.dlq.get(bad.message_id);
  const r2 = await env.consumer.processBatch({ messages: [dupSame, dupOther] });
  const other = await env.dlq.get(dupOther.body.message_id);
  check("F1: every dead_duplicate has a DLQ row: same message keeps its row unchanged, another message gets a superseded row naming the dead-letter",
    r2.results.every((x) => x.outcome === OUTCOMES.DEAD_DUPLICATE) && eq(await env.dlq.get(bad.message_id), before) && other && other.state === "superseded" && other.error_class === "DeadDuplicate"
      && other.error_message.includes(bad.message_id) && dupSame.st.acked === 1 && dupOther.st.acked === 1, { r2: r2.results, other });
  const rs = await env.consumer.replay({ identity: REVIEWER, message_id: dupOther.body.message_id, reason: "x" });
  check("F1: a superseded row is not replayable", !rs.ok && rs.reason === REASONS.NOT_IN_DLQ, rs);

  // Crash between the ledger CAS and the DLQ write: the row is rebuilt from the ledger on redelivery.
  const crash = mk({ handler: async () => { throw new PermanentError("schema rejected"); } });
  const cb = msgBody({ digest: DIG(201) });
  const realPut = crash.dlq.put;
  crash.dlq.put = async () => { throw new Error("dlq write lost"); };
  const m1 = cfMsg(cb);
  const c1 = await crash.consumer.processBatch({ messages: [m1] });
  crash.dlq.put = realPut;
  check("F1: DLQ write failure after the ledger marked dead: message not acked (retried)", c1.results[0].outcome === OUTCOMES.STORE_ERROR && m1.st.acked === 0 && m1.st.retries.length === 1 && !(await crash.dlq.get(cb.message_id)), c1);
  const m2 = cfMsg(cb);
  const c2 = await crash.consumer.processBatch({ messages: [m2] });
  const rebuilt = await crash.dlq.get(cb.message_id);
  check("F1: its redelivery rebuilds a replayable dead row from the ledger before acking", c2.results[0].outcome === OUTCOMES.DEAD_DUPLICATE && m2.st.acked === 1 && rebuilt && rebuilt.state === "dead"
    && rebuilt.reason === REASONS.PERMANENT_ERROR && rebuilt.error_class === "PermanentError" && rebuilt.error_message === "schema rejected" && eq(rebuilt.body, cb), rebuilt);
  const rr = await crash.consumer.replay({ identity: REVIEWER, message_id: cb.message_id, reason: "fixed" });
  check("F1: the rebuilt row is replayable", rr.ok, rr);
}
/* F2: r1 G — stale holder must not overwrite the newer claimant's DLQ row. */
{
  let call = 0;
  const gate = deferred();
  const env = mk({ handler: async () => { call++; if (call === 1) { await gate.p; throw new PermanentError("stale A fails"); } throw new PermanentError("B legit permanent failure"); } });
  const b = msgBody({ digest: DIG(210) });
  const mA = cfMsg(b), mB = cfMsg(b);
  const pA = env.consumer.processBatch({ messages: [mA] });
  await tickOnce();
  env.clock.tick((POLICY_DEFAULTS.lease_s + 1) * 1000);
  const rB = await env.consumer.processBatch({ messages: [mB] });
  const afterB = await env.dlq.get(b.message_id);
  gate.resolve();
  const rA = await pA;
  const afterA = await env.dlq.get(b.message_id);
  check("F2: the newer claimant dead-letters (row dead, its error)", rB.results[0].outcome === OUTCOMES.DEAD && afterB.state === "dead" && afterB.error_message === "B legit permanent failure", { rB, afterB });
  check("F2: the stale holder gets lease_lost, is acked (effect dead) and leaves the row untouched", rA.results[0].outcome === OUTCOMES.LEASE_LOST && rA.results[0].final_state === "dead" && mA.st.acked === 1 && eq(afterA, afterB), { rA, afterA });
  const log = await env.ledger.listAttempts();
  check("F2: the stale holder's failure is in the attempts log instead", log.length === 1 && log[0].outcome === OUTCOMES.LEASE_LOST && log[0].error_message === "stale A fails" && log[0].message_id === b.message_id, log);
  const rp = await env.consumer.replay({ identity: REVIEWER, message_id: b.message_id, reason: "retry" });
  check("F2: the record stays replayable", rp.ok, rp);
  check("dlq.put refuses to downgrade a dead row to superseded and never changes a replayed row",
    (await env.dlq.put({ ...afterB, state: "superseded", error_message: "x" })) === false && (await env.dlq.get(b.message_id)).state === "replayed" && (await env.dlq.put({ ...afterB, error_message: "y" })) === false);
}
/* F3: replay failure at each step is compensated, audited and resumable. */
async function replayFixture() {
  const env = await deadLettered();
  env.heal();
  return env;
}
const resultRows = (env) => env.audit.entries().filter((a) => a.action === "queue.replay.result");
const authorizedHaveResults = (env) => env.audit.entries().filter((a) => a.action === "queue.replay").every((a) => resultRows(env).some((r) => r.new_message_id === a.new_message_id));
{
  const env = await replayFixture();
  const id = env.body.message_id, key = effectKeyOf(env.body);
  const orig = env.ledger.revive;
  env.ledger.revive = async () => { throw new Error("D1 blip"); };
  const r1 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "retry" });
  env.ledger.revive = orig;
  const last = resultRows(env).at(-1);
  check("F3 revive throws: refused, record and effect still dead, nothing sent, result audited failed/revive",
    !r1.ok && (await env.dlq.get(id)).state === "dead" && (await env.ledger.getEffect(key)).state === "dead" && env.queue.pendingCount() === 0 && last.outcome === "failed" && last.step === "revive", { r1, last });
  const r2 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "retry again" });
  await env.queue.drain(env.consumer, env.clock.tick);
  check("F3 revive throws: a second replay succeeds and the effect completes", r2.ok && r2.replay_count === 1 && (await env.ledger.getEffect(key)).state === "done", r2);
  check("F3: every authorized replay has a result row", authorizedHaveResults(env));
}
{
  const env = await replayFixture();
  const id = env.body.message_id, key = effectKeyOf(env.body);
  const flaky = { send: async () => { throw new Error("queue down"); } };
  const brokenBoth = createConsumer({ ledger: env.ledger, dlq: env.dlq, audit: env.audit, producer: flaky, handler: async () => 1, now: env.clock.now, authorize: defaultQueuePolicy, ids: ULID });
  const origUn = env.ledger.unrevive;
  env.ledger.unrevive = async () => { throw new Error("D1 blip"); };
  const r1 = await brokenBoth.replay({ identity: REVIEWER, message_id: id, reason: "retry" });
  env.ledger.unrevive = origUn;
  const eff = await env.ledger.getEffect(key);
  check("F3 send and unrevive both throw: enqueue_failed, audited failed/send, effect left received under the replay id (recoverable)",
    !r1.ok && r1.reason === REASONS.ENQUEUE_FAILED && resultRows(env).at(-1).step === "send" && eff.state === "received" && eff.replays === 1 && (await env.dlq.get(id)).state === "dead" && env.queue.pendingCount() === 0, { r1, eff });
  const r2 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "resume" });
  check("F3 resume: re-sends the recorded replay message, marks the record, same replay number (no second revive)",
    r2.ok && r2.resumed === true && r2.resent === true && r2.replay_count === 1 && env.queue.pendingCount() === 1 && env.queue.pending()[0].body.message_id === eff.message_id
      && (await env.dlq.get(id)).state === "replayed" && resultRows(env).at(-1).outcome === "resumed" && env.audit.entries().filter((a) => a.action === "queue.replay").at(-1).outcome === "resume", r2);
  await env.queue.drain(env.consumer, env.clock.tick);
  check("F3 resume: the replay completes", (await env.ledger.getEffect(key)).state === "done");
  check("F3: every authorized replay has a result row (send path)", authorizedHaveResults(env));
}
{
  for (const drainFirst of [false, true]) {
    const env = await replayFixture();
    const id = env.body.message_id, key = effectKeyOf(env.body);
    const orig = env.dlq.markReplayed;
    env.dlq.markReplayed = async () => { throw new Error("D1 blip"); };
    const r1 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "retry" });
    env.dlq.markReplayed = orig;
    check(`F3 markReplayed throws${drainFirst ? " (then drained)" : ""}: replay_incomplete with the enqueued id, audited failed/mark_replayed, record still dead`,
      !r1.ok && r1.reason === REASONS.REPLAY_INCOMPLETE && r1.detail.step === "mark_replayed" && env.queue.pendingCount() === 1 && (await env.dlq.get(id)).state === "dead" && resultRows(env).at(-1).step === "mark_replayed", r1);
    if (drainFirst) await env.queue.drain(env.consumer, env.clock.tick);
    const r2 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "resume" });
    check(`F3 markReplayed resume${drainFirst ? " after the replay ran: no re-send" : " before delivery: re-send is a harmless duplicate"}`,
      r2.ok && r2.resumed && r2.resent === !drainFirst && r2.new_message_id === r1.detail.new_message_id && (await env.dlq.get(id)).state === "replayed" && (await env.dlq.get(id)).replay_message_id === r1.detail.new_message_id, r2);
    await env.queue.drain(env.consumer, env.clock.tick);
    check(`F3 markReplayed${drainFirst ? " (drained)" : ""}: effect done, handler ran once for the replay`, (await env.ledger.getEffect(key)).state === "done" && env.eff.store.size === 1);
    const r3 = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "again" });
    check(`F3 markReplayed${drainFirst ? " (drained)" : ""}: after resume the record is already_replayed`, r3.reason === REASONS.ALREADY_REPLAYED, r3);
  }
  const env = await replayFixture();
  const id = env.body.message_id;
  const orig = env.dlq.markReplayed;
  env.dlq.markReplayed = async () => false;
  const r = await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "retry" });
  env.dlq.markReplayed = orig;
  check("F3 markReplayed returns false (concurrent change): replay_incomplete, resumable", r.reason === REASONS.REPLAY_INCOMPLETE && (await env.consumer.replay({ identity: REVIEWER, message_id: id, reason: "resume" })).resumed === true, r);
  check("REPLAY_STEPS are revive, send, mark_replayed", eq(REPLAY_STEPS, ["revive", "send", "mark_replayed"]));
}
/* F4: r1 I — reconcile after an undelivered replay writes a new row under the replay's id. */
{
  const env = mk({ handler: async () => { throw new PermanentError("x"); } });
  const hex = HEX(220);
  const b = msgBody({ digest: DIG(220) });
  await env.consumer.processBatch({ messages: [cfMsg(b)] });
  const rp = await env.consumer.replay({ identity: REVIEWER, message_id: b.message_id, reason: "retry" });
  const oldRow = await env.dlq.get(b.message_id);
  const inv = { listObjectKeys: async () => [], listObjectRows: async () => [{ digest: DIG(220), key: "quarantine/sha256/" + hex, size: 1 }] };
  const rr = await env.consumer.reconcile({ identity: REVIEWER, inventory: inv });
  const newRow = await env.dlq.get(rp.new_message_id);
  check("F4: reconcile dead-letters the revived effect under the replay's message id as a new dead row",
    rr.ok && rr.missing.dead_lettered === 1 && newRow && newRow.state === "dead" && newRow.reason === REASONS.ARTIFACT_MISSING && newRow.body.message_id === rp.new_message_id && newRow.body.replay_of === b.message_id, { rr, newRow });
  check("F4: the replayed row is not changed (reason, state)", eq(await env.dlq.get(b.message_id), oldRow) && oldRow.state === "replayed" && oldRow.reason === REASONS.PERMANENT_ERROR);
  const late = cfMsg(env.queue.pending()[0].body);
  const rl = await env.consumer.processBatch({ messages: [late] });
  check("F4: the late replay message is a dead_duplicate of its own (existing) row", rl.results[0].outcome === OUTCOMES.DEAD_DUPLICATE && late.st.acked === 1 && eq(await env.dlq.get(rp.new_message_id), newRow), rl);
  const rp2 = await env.consumer.replay({ identity: REVIEWER, message_id: rp.new_message_id, reason: "object restored" });
  const rpOld = await env.consumer.replay({ identity: REVIEWER, message_id: b.message_id, reason: "again" });
  check("F4: the new row is replayable (replay 2 of the effect); the old one is already_replayed", rp2.ok && rp2.replay_count === 2 && rp2.replay_of === b.message_id && rpOld.reason === REASONS.ALREADY_REPLAYED, [rp2, rpOld]);
  const snap = JSON.stringify({ l: env.ledger.snapshot(), d: env.dlq.list() });
  await env.consumer.reconcile({ identity: REVIEWER, inventory: { listObjectKeys: async () => ["quarantine/sha256/" + hex], listObjectRows: inv.listObjectRows } });
  check("F4: reconcile with the object present changes nothing", snap === JSON.stringify({ l: env.ledger.snapshot(), d: env.dlq.list() }));
}
/* F5: redaction gaps from the review, plus short fixtures so each rule is load-bearing. */
{
  const cases = [
    ["access_token=abcd1234efgh", "abcd1234efgh"], ["client_secret=s3cr3tValue99", "s3cr3tValue99"], ["aws_secret_access_key=wJalrXUtnFEMI/K7MDENG", "wJalrXUtnFEMI"],
    ["https://mainnet.infura.io/v3/9aa3d95b3bc440fa88ea12eaa4456161", "9aa3d95b3bc440fa"], ["https://eth-mainnet.g.alchemy.com/v2/abcDEF123", "abcDEF123"],
    ["X-Api-Key abcd1234efgh5678", "abcd1234efgh5678"], ["api_key abcd1234efgh5678", "abcd1234efgh5678"], ["apikey: " + HEX(7), HEX(7)],
    ["{\"\\u0070assword\":\"hunter2x\"}", "hunter2x"], ["{\"pass\\u0077ord\":\"hunter3y\"}", "hunter3y"],
    ["mnemonic: abandon ability able about above absent absorb abstract absurd abuse access accident", "absorb abstract"],
    ["seed phrase is abandon ability able about above absent absorb abstract absurd abuse access accident", "absurd abuse"],
    ["0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318", "4c0883a69102937d"], ["4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318", "4c0883a69102937d"],
    ["privkey=Kx1shortkey", "Kx1shortkey"], ["private_key: abc123def", "abc123def"], ["seed=wordwordword", "wordwordword"],
    // Shorter than 32 characters: only the specific rule catches these.
    ["-----BEGIN PRIVATE KEY-----\nMIIBshort\n-----END PRIVATE KEY-----", "MIIBshort"],
    ["ghp_" + "A1b2C3d4E5f6G7h8I9j0", "A1b2C3d4E5f6"],
    ["eyJhbGciOi.eyJzdWIiOi.sig4567", "eyJzdWIiOi"],
    ["xoxb-12345-abcde", "12345-abcde"], ["AKIA" + "ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"], ["sk_live_" + "abcd1234", "abcd1234"],
    ["https://u:pw12345@host.invalid/", "pw12345"], ["Bearer abc.def-ghi_jkl", "abc.def-ghi"], ["password=hunter2hunter2", "hunter2"],
  ];
  const leaks = cases.filter(([s, core]) => redact("context " + s + " tail").includes(core));
  check("F5: redaction covers access_token, client_secret, space-separated api keys, provider URL keys, 64-hex keys (0x optional), \\u-escaped keys, privkey/seed/mnemonic, and short PEM/ghp_/JWT", leaks.length === 0, leaks.map(([s]) => redact("context " + s + " tail")));
  check("F5: redaction keeps ordinary text and a git commit SHA", redact("upstream 503 after 3 tries at commit " + "0fb0165a".repeat(5)) === "upstream 503 after 3 tries at commit " + "0fb0165a".repeat(5));
  check("F5: SECRET_RULES is frozen", Object.isFrozen(SECRET_RULES));
  const env = mk({ handler: async () => { throw new PermanentError("rpc https://eth-mainnet.g.alchemy.com/v2/abcDEF123 failed; access_token=abcd1234efgh"); } });
  const b = msgBody({ digest: DIG(230) });
  await env.consumer.processBatch({ messages: [cfMsg(b)] });
  const rec = await env.dlq.get(b.message_id);
  check("F5: DLQ free text is redacted but the structured digest fields stay readable", !rec.error_message.includes("abcDEF123") && !rec.error_message.includes("abcd1234efgh") && rec.body.digest === DIG(230) && rec.effect_key === effectKeyOf(b), rec);
}
/* Stored text passes INT-015's detectors: a body with a credential or customer data is not kept at all. */
{
  const AK = "AK" + "IA" + "ABCDEFGHIJKLMNOP", MAIL = "real.person" + "@" + "corp-mail.io";
  const stranger = [
    [{ v: 1, contact: MAIL }, ["real.person", "corp-mail"], "email"], [{ v: 1, peer: "8.8.4.4" }, ["8.8.4.4"], "ipv4_public"],
    [`{"v":1,"note":"KEY_${AK}"}`, [AK], "aws_access_key_id"], ['{"v":1,"password":"my dog rex 1984"}', ["dog", "rex", "1984"], "secret_assignment"],
    ['{"v":1,"pass\\u0077ord":"my cat tom 1985"}', ["cat", "tom", "1985"], "secret_assignment"],
  ];
  for (const [b, parts, id] of stranger) {
    const env = mk();
    await env.consumer.processBatch({ messages: [cfMsg(b)] });
    const [rec] = env.dlq.list(), text = JSON.stringify(rec), raw = typeof b === "string" ? b : JSON.stringify(b);
    check(`poison body with ${id}: withheld; reason, kind, size and digest are kept`, parts.every((p) => !text.includes(p)) && rec.raw === `(body withheld: ${id}; ${typeof b}, ${raw.length} characters)` && !!rec.reason
      && rec.dlq_id === "poison_" + (await sha256Hex(new TextEncoder().encode(raw))).slice(0, 32), rec);
  }
  const plain = mk();
  await plain.consumer.processBatch({ messages: [cfMsg('{"v":9,"note":"wrong version"}')] });
  check("poison body without a finding: still readable", plain.dlq.list()[0].raw === '{"v":9,"note":"wrong version"}', plain.dlq.list()[0]);
  const err = mk({ handler: async () => { throw new PermanentError("owner " + MAIL + " at 8.8.4.4 used KEY_" + AK + ' password="my dog rex 1984"'); } });
  await err.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(231) }))] });
  const msg = err.dlq.list()[0].error_message;
  check("stored error text: customer data and quoted values are replaced, the rest stays", ["person", "8.8.4.4", AK, "dog", "rex", "1984"].every((p) => !msg.includes(p)) && msg.startsWith("owner [REDACTED:email] at [REDACTED:ipv4_public] used KEY_"), msg);
  // Repeated pieces of a rule at the size redact() reads: linear, so far below the bound.
  const slow = [];
  for (const [pre, p] of [["", "token-"], ["", "secret."], ["", "ey" + "Jaaaaaa-"], ["", "a"], ["seed", " "], ["mnemonic", " "], ["password", " "], ["", "seed "]]) {
    const t0 = performance.now(); redact(pre + p.repeat(Math.ceil(8192 / p.length)) + "!"); const ms = performance.now() - t0;
    if (ms > 1000) slow.push([pre, p, Math.round(ms)]);
  }
  check("redact takes linear time on repeated pieces of its own rules", slow.length === 0, slow);
}
/* A holder that lost its lease cannot finish or release the effect while the next holder works on it. */
{
  const ledger = memoryLedger(), body = msgBody({ digest: DIG(232) }), effect_key = effectKeyOf(body);
  const at = (s) => new Date(T0 + s * 1000).toISOString();
  const claim = (owner, s) => ledger.claim({ effect_key, message_id: body.message_id, owner, now: at(s), lease_until: at(s + 10), body });
  const a = await claim("holder-a", 0), b = await claim("holder-b", 20);
  const held = async () => { const e = await ledger.getEffect(effect_key); return e.state === "processing" && e.owner === "holder-b"; };
  check("setup: the second holder has the expired lease", a.ok && b.ok && await held(), [a, b]);
  check("a stale holder cannot complete the effect while the next one holds it", await ledger.complete({ effect_key, owner: "holder-a", result: { from: "a" }, at: at(21) }) === false && await held());
  check("a stale holder cannot release the effect while the next one holds it", await ledger.release({ effect_key, owner: "holder-a", error_class: "Error", error_message: "e", at: at(22) }) === false && await held());
  check("a stale holder cannot dead-letter the effect while the next one holds it", await ledger.markDead({ effect_key, owner: "holder-a", reason: "permanent_error", at: at(23) }) === false && await held());
  check("the current holder still completes it", await ledger.complete({ effect_key, owner: "holder-b", result: { from: "b" }, at: at(24) }) === true && (await ledger.getEffect(effect_key)).state === "done");
}
/* F6: lineage fields are only accepted from the replay path. */
{
  const env = mk({ handler: async () => { throw new PermanentError("x"); } });
  const forged = msgBody({ digest: DIG(240), replay_of: ULID(), replay_count: 3 });
  const mf = cfMsg(forged);
  const r = await env.consumer.processBatch({ messages: [mf] });
  check("F6: a producer-sent message with replay_of/replay_count is poison lineage_forged; no effect is created", r.results[0].outcome === OUTCOMES.POISON && r.results[0].reason === REASONS.LINEAGE_FORGED && mf.st.acked === 1
    && !(await env.ledger.getEffect(effectKeyOf(forged))) && env.dlq.list().some((x) => x.poison && x.reason === REASONS.LINEAGE_FORGED && x.message_id === forged.message_id), r);
  const legit = msgBody({ digest: DIG(241) });
  await env.consumer.processBatch({ messages: [cfMsg(legit)] });
  const okR = await env.consumer.replay({ identity: REVIEWER, message_id: legit.message_id, reason: "first" });
  check("F6: a forged message cannot burn the replay budget (the effect's first replay is replay 1)", okR.ok && okR.replay_count === 1, okR);
  const sent = env.queue.pending()[0].body;
  const wrongCount = cfMsg({ ...sent, replay_count: 2 });
  const otherRoot = cfMsg({ ...sent, replay_of: forged.message_id });
  const unknownId = cfMsg({ ...sent, message_id: ULID() });
  const rx = await env.consumer.processBatch({ messages: [wrongCount, otherRoot, unknownId] });
  check("F6: wrong replay_count, a replay_of from another effect, and an unrecorded message id are lineage_forged", rx.results.every((x) => x.outcome === OUTCOMES.POISON && x.reason === REASONS.LINEAGE_FORGED), rx.results);
  const ri = await env.consumer.intakeDeadLetters({ messages: [cfMsg(msgBody({ digest: DIG(242), replay_of: ULID(), replay_count: 1 }))] });
  check("F6: platform dead-letter intake applies the same lineage check", ri.results[0].outcome === OUTCOMES.POISON && ri.results[0].reason === REASONS.LINEAGE_FORGED, ri);
  const real = cfMsg(sent);
  const rr = await env.consumer.processBatch({ messages: [real] });
  check("F6: the genuine replay message passes the lineage check", rr.results[0].outcome === OUTCOMES.DEAD && rr.results[0].message_id === sent.message_id, rr);
  const r2 = await env.consumer.replay({ identity: REVIEWER, message_id: sent.message_id, reason: "second" });
  const again = cfMsg(sent);
  const ra = await env.consumer.processBatch({ messages: [again] });
  check("F6: a late redelivery of an earlier replay message is not forged; it is superseded (acked, its row exists) and does not run", r2.ok && ra.results[0].outcome === OUTCOMES.SUPERSEDED && again.st.acked === 1 && (await env.dlq.get(sent.message_id)).state === "replayed", ra);
  const orig = cfMsg(legit);
  const ro = await env.consumer.processBatch({ messages: [orig] });
  check("F6: a redelivery of the original (replayed) message cannot claim the effect", ro.results[0].outcome === OUTCOMES.SUPERSEDED && orig.st.acked === 1, ro);
}
/* F7: replays are counted per effect and refused while the effect is in flight. */
{
  const env = mk({ handler: async () => { throw new PermanentError("x"); } });
  const dg = DIG(250);
  const b1 = msgBody({ digest: dg }), b2 = msgBody({ digest: dg });
  await env.consumer.processBatch({ messages: [cfMsg(b1)] });
  const ri = await env.consumer.intakeDeadLetters({ messages: [cfMsg(b2)] });
  const a = await env.consumer.replay({ identity: REVIEWER, message_id: b1.message_id, reason: "a" });
  const b = await env.consumer.replay({ identity: REVIEWER, message_id: b2.message_id, reason: "b" });
  check("F7: r1 L — a platform dead letter of an already-dead effect gets a superseded row; only one replay of the effect is sent",
    ri.results[0].outcome === OUTCOMES.DEAD_DUPLICATE && (await env.dlq.get(b2.message_id)).state === "superseded" && a.ok && !b.ok && b.reason === REASONS.NOT_IN_DLQ && env.queue.pendingCount() === 1, [ri.results, a, b]);
  const c = await env.consumer.replay({ identity: REVIEWER, message_id: b1.message_id, reason: "c" });
  check("F7: replaying again while the replay is pending is refused (already_replayed)", c.reason === REASONS.ALREADY_REPLAYED, c);

  // Dead row with no ledger row (ledger outage), then another message for the effect is in flight.
  const gate = deferred();
  const env2 = mk({ handler: async () => { await gate.p; return { ok: 1 }; } });
  const x = msgBody({ digest: DIG(251) });
  env2.ledger.setFailing(true);
  await env2.consumer.processBatch({ messages: [cfMsg(x)] });
  env2.ledger.setFailing(false);
  await env2.consumer.intakeDeadLetters({ messages: [cfMsg(x)] });
  const z = msgBody({ digest: DIG(251) });
  const pz = env2.consumer.processBatch({ messages: [cfMsg(z)] });
  await tickOnce();
  const rProc = await env2.consumer.replay({ identity: REVIEWER, message_id: x.message_id, reason: "x" });
  gate.resolve(); await pz;
  check("F7: replay refused while the effect is processing (effect_in_flight)", rProc.reason === REASONS.EFFECT_IN_FLIGHT && rProc.detail === "processing" && env2.queue.pendingCount() === 0, rProc);
  const env3 = mk({ handler: async () => { throw new TransientError("flaky"); } });
  const y = msgBody({ digest: DIG(252) });
  env3.ledger.setFailing(true);
  await env3.consumer.processBatch({ messages: [cfMsg(y)] });
  env3.ledger.setFailing(false);
  await env3.consumer.intakeDeadLetters({ messages: [cfMsg(y)] });
  await env3.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(252) }))] });
  const rRetry = await env3.consumer.replay({ identity: REVIEWER, message_id: y.message_id, reason: "x" });
  check("F7: replay refused while the effect is waiting to retry (effect_in_flight)", rRetry.reason === REASONS.EFFECT_IN_FLIGHT && rRetry.detail === "retry", rRetry);
  const rAbsent = await (async () => { const e4 = mk(); const w = msgBody({ digest: DIG(253) }); e4.ledger.setFailing(true); await e4.consumer.processBatch({ messages: [cfMsg(w)] }); e4.ledger.setFailing(false); await e4.consumer.intakeDeadLetters({ messages: [cfMsg(w)] });
    const r = await e4.consumer.replay({ identity: REVIEWER, message_id: w.message_id, reason: "x" }); const eff = await e4.ledger.getEffect(effectKeyOf(w)); return { r, eff }; })();
  check("F7: a record with no ledger row is replayable and creates the effect as received (replay 1)", rAbsent.r.ok && rAbsent.eff.state === "received" && rAbsent.eff.replays === 1, rAbsent);
}
/* F8: hostile error objects and results. */
{
  const hostile = () => { const err = new Error("x"); Object.defineProperty(err, "message", { get() { throw new Error("boom"); } }); return err; };
  const proxyErr = () => new Proxy({}, { getPrototypeOf() { throw new Error("trap"); }, get() { throw new Error("trap"); }, has() { throw new Error("trap"); } });
  for (const [name, make] of [["throwing message getter", hostile], ["Proxy with throwing traps", proxyErr], ["object whose message toString throws", () => ({ message: { toString() { throw new Error("t"); } } })]]) {
    let runs = 0;
    const env = mk({ handler: async () => { runs++; throw make(); }, policy: { max_attempts: 2 } });
    const b = msgBody({ digest: DIG(260 + runs + name.length) });
    env.queue.send(b);
    const rounds = await env.queue.drain(env.consumer, env.clock.tick);
    const outs = rounds.flatMap((r) => r.results);
    const rec = await env.dlq.get(b.message_id);
    check(`F8: ${name}: classified as transient unreadable_error, retried, then dead-lettered at max_attempts (no store_error loop)`,
      outs[0].outcome === OUTCOMES.RETRY && outs[0].error_class === "UnreadableError" && outs.at(-1).outcome === OUTCOMES.DEAD && outs.at(-1).reason === REASONS.MAX_ATTEMPTS_EXCEEDED && runs === 2
        && rec.error_message === REASONS.UNREADABLE_ERROR && rec.error_class === "UnreadableError" && !outs.some((o) => o.outcome === OUTCOMES.STORE_ERROR), outs);
  }
  // "then" must read as undefined or the promise machinery itself rejects (a transient throw).
  const env = mk({ handler: async () => new Proxy({}, { get(_, k) { if (k === "then") return undefined; throw new Error("trap"); }, ownKeys() { throw new Error("trap"); } }) });
  const r = await env.consumer.processBatch({ messages: [cfMsg(msgBody({ digest: DIG(270) }))] });
  check("F8: a hostile handler result is a permanent bad_result, not a consumer error", r.results[0].outcome === OUTCOMES.DEAD && r.results[0].reason === REASONS.BAD_RESULT, r);
}
/* Reconcile never acts on an incomplete inventory. */
{
  const clock = mkClock();
  const ledger = memoryLedger(), dlq = memoryDlq();
  const body = msgBody({ digest: DIG(280) });
  await ledger.claim({ effect_key: effectKeyOf(body), message_id: body.message_id, owner: "x", now: clock.now(), lease_until: new Date(T0 + 10000).toISOString(), body });
  await ledger.release({ effect_key: effectKeyOf(body), owner: "x", error_class: "Error", error_message: "e", at: clock.now() });
  const stale = msgBody({ digest: DIG(281) });
  await ledger.claim({ effect_key: effectKeyOf(stale), message_id: stale.message_id, owner: "y", now: clock.now(), lease_until: new Date(T0 + 10000).toISOString(), body: stale });
  clock.tick(60000);
  const rows = async () => [{ digest: DIG(280), key: "quarantine/sha256/" + HEX(280), size: 1 }];
  const base = { identity: PROCESSOR, authorize: defaultQueuePolicy, ledger, dlq, now: clock.now };
  const before = JSON.stringify({ l: ledger.snapshot(), d: dlq.list() });
  const variants = [
    ["keys listing marked incomplete", { listObjectKeys: async () => ({ keys: [], complete: false }), listObjectRows: rows }],
    ["keys listing throws", { listObjectKeys: async () => { throw new Error("R2 down"); }, listObjectRows: rows }],
    ["keys listing not a list", { listObjectKeys: async () => undefined, listObjectRows: rows }],
    ["rows listing incomplete", { listObjectKeys: async () => [], listObjectRows: async () => ({ rows: [], complete: false }) }],
    ["malformed entries", { listObjectKeys: async () => [42], listObjectRows: rows }],
    ["r2Inventory page without objects", r2Inventory({ async list() { return { truncated: false }; } }, rows)],
    ["r2Inventory page cap hit", r2Inventory({ async list() { return { objects: [], truncated: true, cursor: "c" }; } }, rows, "quarantine/", 2)],
  ];
  for (const [name, inventory] of variants) {
    const r = await reconcile({ ...base, inventory });
    check(`reconcile: ${name} -> inventory_incomplete and nothing changed`, !r.ok && r.reason === REASONS.INVENTORY_INCOMPLETE && before === JSON.stringify({ l: ledger.snapshot(), d: dlq.list() }), r);
  }
  const ok = await reconcile({ ...base, inventory: r2Inventory({ async list() { return { objects: [], truncated: false }; } }, rows) });
  check("reconcile: a complete r2Inventory listing proceeds (dead-letters the pending work, releases the stale lease)", ok.ok && ok.missing.dead_lettered === 1 && ok.stale_leases.released === 1, ok);
}
/* No lease renewal (documented): a handler slower than lease_s runs twice and uses two attempts. */
{
  const gate = deferred();
  let runs = 0;
  const env = mk({ handler: async () => { runs++; if (runs === 1) await gate.p; return { ok: 1 }; }, policy: { lease_s: 10 } });
  const b = msgBody({ digest: DIG(290) });
  const p1 = env.consumer.processBatch({ messages: [cfMsg(b)] });
  await tickOnce();
  env.clock.tick(11000);
  const r2 = await env.consumer.processBatch({ messages: [cfMsg(b)] });
  gate.resolve();
  const r1 = await p1;
  check("no lease renewal: a handler slower than lease_s runs twice, uses two attempts, one outcome is recorded", runs === 2 && r2.results[0].outcome === OUTCOMES.DONE && r2.results[0].attempts === 2 && r1.results[0].outcome === OUTCOMES.LEASE_LOST, { r1, r2 });
}

/* ---------- contract file agrees with the module ---------- */
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/queue-message.v1.json"), "utf8"));
  check("contract version and message version match", c.contract_version === QUEUE_CONTRACT_VERSION && c.message.version === MESSAGE_VERSION && c.message.properties.v.const === MESSAGE_VERSION);
  check("contract message fields, required list and order match", eq(c.message.field_order, MESSAGE_FIELDS) && eq(c.message.required, MESSAGE_REQUIRED) && eq(Object.keys(c.message.properties), MESSAGE_FIELDS) && c.message.additionalProperties === false);
  check("contract message patterns match", ["message_id", "digest", "provenance_id", "producer"].every((k) => c.message.properties[k].pattern === QUEUE_PATTERNS[k]) && c.message.properties.enqueued_at.pattern === QUEUE_PATTERNS.timestamp && c.message.properties.replay_of.pattern === QUEUE_PATTERNS.message_id);
  check("contract kinds, size limit, forbidden keys and replay max match", eq(c.message.properties.kind.enum, KINDS) && c.message.max_bytes === MAX_BODY_BYTES && eq(c.message.forbidden_keys, FORBIDDEN_KEYS) && c.replay.max_replays === MAX_REPLAYS && c.message.properties.replay_count.maximum === MAX_REPLAYS);
  check("contract effect key pattern matches", c.effect_key.pattern === QUEUE_PATTERNS.effect_key);
  check("contract ledger states, claimable states and transitions match", eq(c.ledger.states, LEDGER_STATES) && eq(c.ledger.claimable_states, CLAIMABLE_STATES) && eq(c.ledger.transitions, TRANSITIONS));
  check("contract retry defaults and bounds match", eq(c.retry_policy.defaults, { ...POLICY_DEFAULTS }) && eq(c.retry_policy.bounds, JSON.parse(JSON.stringify(POLICY_BOUNDS))) && c.retry_policy.max_result_bytes === MAX_RESULT_BYTES);
  check("contract max_attempts cap is 10 and floor is 1", c.retry_policy.bounds.max_attempts.min === 1 && c.retry_policy.bounds.max_attempts.max === 10);
  check("contract outcomes and reasons match exactly", eq(c.outcomes, { ...OUTCOMES }) && eq(c.reasons, { ...REASONS }), { c: c.reasons });
  check("REASONS and OUTCOMES are frozen", Object.isFrozen(REASONS) && Object.isFrozen(OUTCOMES));
  check("contract DLQ and audit records match", eq(c.dlq_record.fields, DLQ_FIELDS) && eq(c.dlq_record.states, DLQ_STATES) && c.dlq_record.max_error_chars === MAX_ERROR_CHARS && c.dlq_record.max_raw_chars === MAX_RAW_CHARS
    && eq(c.audit_record.fields, AUDIT_FIELDS) && eq(c.audit_record.actions, AUDIT_ACTIONS) && c.audit_record.max_reason_chars === MAX_REASON_CHARS);
  check("contract identity shape matches", c.identity.id_pattern === IDENTITY_ID_PATTERN && eq(c.identity.required, ["role", "id"]) && eq(c.identity.consumer_default, { ...DEFAULT_CONSUMER_IDENTITY }));
  check("contract actions, policy map, finding kinds and quarantine classification match", eq(c.actions, { ...QUEUE_ACTIONS }) && eq(c.policy, JSON.parse(JSON.stringify(QUEUE_POLICY)))
    && eq(c.reconcile.finding_kinds, FINDING_KINDS) && eq(c.quarantine_classification.transient, QUARANTINE_TRANSIENT) && eq(c.quarantine_classification.missing, QUARANTINE_MISSING));
  check("only reviewer may replay; sync and release get nothing", Object.entries(QUEUE_POLICY).every(([r, a]) => (r === "reviewer") === a.includes("queue.replay")) && QUEUE_POLICY.sync.length === 0 && QUEUE_POLICY.release.length === 0);
  check("defaultQueuePolicy ignores string identities", defaultQueuePolicy("reviewer", "queue.replay") === false && defaultQueuePolicy(REVIEWER, "queue.replay") === true);
  check("proposed tables cover the DLQ and audit fields", eq(c.ledger.proposed_tables.intel_queue_dlq, DLQ_FIELDS) && eq(c.ledger.proposed_tables.intel_queue_audit, AUDIT_FIELDS));
  check("contract replay steps, scope and new tables match", eq(c.audit_record.steps, REPLAY_STEPS) && c.replay.max_replays === MAX_REPLAYS && /per effect/.test(c.replay.limit_scope)
    && eq(c.ledger.proposed_tables.intel_queue_replays, ["effect_key", "message_id", "count", "parent", "root", "audit_id", "at"]) && c.ledger.proposed_tables.intel_queue_effects.includes("provenance_id") && c.effect_key.format === "<kind>:<digest>:<provenance_id>");
}

/* ---------- static: Worker-compatible, no network, docs rules ---------- */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/queue.js"), "utf8");
  check("module has no node: imports and no require()", !/from\s+["']node:/.test(src) && !/import\(\s*["']node:/.test(src) && !/\brequire\s*\(/.test(src));
  check("module makes no network calls (no fetch, no connect, no WebSocket)", !/\bfetch\s*\(/.test(src) && !/\bconnect\s*\(/.test(src) && !/WebSocket/.test(src));
  check("module imports only the quarantine and redaction modules", eq([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["./quarantine.js", "./redaction.js"]));
  check("module never deletes from the object store (no delete on objects, bucket or quarantine)", !/\b(?:objects|bucket|quarantine|env\.[A-Z_]+|BUCKET|R2)\.delete\s*\(/.test(src) && [...src.matchAll(/\.delete\s*\(/g)].length === 1 && /effects\.delete\(effect_key\)/.test(src));
  const doc = fs.readFileSync(path.join(root, "docs/intel/queue.md"), "utf8");
  check("docs/intel/queue.md has no github.com links and no 'real-time' wording", !/github\.com/i.test(doc) && !/real[- ]time/i.test(doc));
  check("docs name every reason and outcome", [...Object.values(REASONS), ...Object.values(OUTCOMES)].every((r) => doc.includes("`" + r + "`")), [...Object.values(REASONS), ...Object.values(OUTCOMES)].filter((r) => !doc.includes("`" + r + "`")));
  check("docs name every ledger state", LEDGER_STATES.every((s) => doc.includes("`" + s + "`")));
  check("docs mark the wrangler config as proposed, not applied", /not applied/i.test(doc) && /max_retries/.test(doc) && /dead_letter_queue/.test(doc));
  const wr = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
  check("wrangler.jsonc does not define an intel queue (nothing provisioned by this change)", !/intel-ingest/.test(wr));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-queue checks passed`);
process.exit(nfail ? 1 : 0);
