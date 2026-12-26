// Contiguous ingestion with an idempotent outbox, in simulation (#788, pilot #712).
//
// The production shape is one Durable Object coordinator per source and
// chain, content-addressed R2 objects, one D1 transaction per window and a
// Queue that carries bounded references only. This module is that shape over
// injected stores, so every crash point can be exercised offline:
//
//   coordinator  generation + fenced lease (token rises on every grant),
//                12 s alarm target, 60 s watchdog
//   write path   R2 put (create-only, by digest) → one D1 batch recording the
//                window manifest, the digest and the pending work → enqueue
//                a reference { chain, generation, block_hash, range,
//                filter_version, op_id, schema }
//   consumer     applies each op once (effects keyed by op_id), then acks;
//                batches of 10, 5 retries, then a dead-letter route whose
//                replays leave a receipt
//   rewind       takes replaced windows out of the current manifests, so the
//                new branch can be written; work queued for them is refused
//   watermarks   received / decoded / reconciled / finalized contiguous
//                heights per partition; the release pointer advances only
//                over finalized windows with a manifest, written under the
//                current lease, and never by a stale generation
//
// Simulated and published data live in separate namespaces; a simulated
// writer refuses a published key and any production binding name.
// The settings below are starting values to be measured, not limits.

export const SETTINGS = Object.freeze({ alarm_ms: 12_000, watchdog_ms: 60_000, lease_ms: 30_000, batch_size: 10, max_retries: 5 });
export const CRASH_POINTS = Object.freeze(["after_object_write", "before_enqueue", "after_effect_before_ack"]);
export const STAGES = Object.freeze(["received", "decoded", "reconciled", "finalized"]);
export const NAMESPACES = Object.freeze(["simulated", "published"]);
export const REF_FIELDS = Object.freeze(["chain", "generation", "block_hash", "range", "filter_version", "op_id", "schema"]);

export class Crash extends Error { constructor(point) { super(`crash:${point}`); this.point = point; } }
export class Refused extends Error { constructor(code, detail) { super(code); this.code = code; this.detail = detail; } }

// ---- coordinator ----
export function createCoordinator({ chain, source, clock, settings = SETTINGS }) {
  let generation = 0, token = 0, lease = null, lastAlarm = null;
  const events = [];
  return {
    get generation() { return generation; },
    get lease() { return lease && { ...lease }; },
    /** Grant the lease; a new holder (or an expired lease) starts a new generation. */
    acquire(holder) {
      const now = clock();
      if (lease && lease.expires_at > now && lease.holder !== holder) throw new Refused("lease_held", lease.holder);
      if (!lease || lease.holder !== holder || lease.expires_at <= now) generation += 1;
      token += 1;
      lease = { holder, token, generation, expires_at: now + settings.lease_ms };
      events.push({ at: now, kind: "lease", holder, token, generation });
      return { ...lease };
    },
    renew(holder, fence) {
      const now = clock();
      if (!lease || lease.holder !== holder || lease.token !== fence || lease.expires_at <= now) throw new Refused("lease_lost", { holder, fence });
      lease.expires_at = now + settings.lease_ms;
      return { ...lease };
    },
    /** True when `fence` is the live lease token. */
    valid(fence) { return !!lease && lease.token === fence && lease.expires_at > clock(); },
    alarm() { lastAlarm = clock(); return lastAlarm + settings.alarm_ms; },
    /** The watchdog fires when no alarm ran within watchdog_ms. */
    watchdog() {
      const now = clock();
      const stalled = lastAlarm == null || now - lastAlarm > settings.watchdog_ms;
      if (stalled) events.push({ at: now, kind: "watchdog", last_alarm: lastAlarm });
      return { stalled, last_alarm: lastAlarm };
    },
    events: () => events.map((e) => ({ ...e })),
    chain, source,
  };
}

// ---- stores (in-memory shapes of R2, D1 and a Queue) ----
export function createStores({ namespace = "simulated", productionBindings = [], bindings = {} } = {}) {
  if (!NAMESPACES.includes(namespace)) throw new TypeError("namespace");
  for (const [role, name] of Object.entries(bindings)) {
    if (productionBindings.includes(name)) throw new Refused("production_binding", `${role}:${name}`);
  }
  const prefix = `${namespace}/`;
  const r2 = new Map();          // key → { bytes, digest }
  const d1 = { manifests: new Map(), pending: new Map(), effects: new Map(), receipts: [], orphans: [], fork_signals: [], retracted: [] };
  const received = new Map();   // coordinator storage: windows fetched, before any D1 write
  return {
    namespace, prefix, r2, d1, received,
    putObject(key, bytes, digest) {
      if (!key.startsWith(prefix)) throw new Refused("namespace_violation", key);
      if (r2.has(key)) return { created: false };
      r2.set(key, { bytes, digest });
      return { created: true };
    },
  };
}

export async function digestOf(bytes) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bytes));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function createQueue({ settings = SETTINGS, clock }) {
  const q = [], dlq = [];
  const metrics = { sent: 0, bytes: 0, attempts: 0, acked: 0, dead: 0 };
  return {
    send(msg) {
      for (const f of REF_FIELDS) if (!(f in msg)) throw new Refused("reference_incomplete", f);
      const body = JSON.stringify(msg);
      if (body.length > 1024) throw new Refused("reference_too_large", body.length);
      q.push({ body: msg, attempts: 0, enqueued_at: clock() });
      metrics.sent += 1; metrics.bytes += body.length;
    },
    batch() { return q.splice(0, settings.batch_size); },
    retry(m) {
      // Cloudflare Queues counts retries after the first delivery: 5 retries is 6 deliveries.
      if (m.attempts > settings.max_retries) { dlq.push(m); metrics.dead += 1; return "dead_letter"; }
      q.push(m); return "retry";
    },
    get depth() { return q.length; },
    get dead() { return dlq; },
    oldestAgeMs() { return q.length ? clock() - Math.min(...q.map((m) => m.enqueued_at)) : 0; },
    metrics,
  };
}

// ---- write path ----
/**
 * Ingest one window [from, to] of a partition. `crashAt` names a crash point
 * to simulate. Returns the reference that was (or would have been) queued.
 */
export async function ingestWindow({ coord, stores, queue, fence, partition, window, filterVersion = "f1", schema = "chain-window/1", crashAt = null }) {
  if (!coord.valid(fence)) throw new Refused("expired_writer", { fence });
  const { from, to, block_hash, events = [] } = window;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || typeof block_hash !== "string" || !block_hash) {
    throw new Refused("invalid_window", { from, to, block_hash: block_hash ?? null });
  }
  // A window already recorded for this partition must arrive again with the
  // same range and block hash. Anything else is a fork signal: refused before
  // any byte is written, recorded, and handed to fork classification (#789).
  const prior = stores.d1.manifests.get(`${partition}:${from}`);
  const overlap = prior ? null : [...stores.d1.manifests.values()].find((m) => m.partition === partition && m.from <= to && from <= m.to);
  if ((prior && (prior.to !== to || prior.block_hash !== block_hash)) || overlap) {
    const held = prior ?? overlap;
    const signal = {
      kind: prior ? "conflicting_duplicate" : "overlapping_window", chain: coord.chain, partition,
      range: [from, to], held_range: [held.from, held.to], held_hash: held.block_hash, incoming_hash: block_hash,
      generation: coord.generation, route: "fork-recovery.classifyFork",
    };
    stores.d1.fork_signals.push(signal);
    throw new Refused(signal.kind, signal);
  }
  // A partition holds one filter version. Accepting another one here would
  // match the recorded window and never be processed.
  if (prior && prior.filter_version !== filterVersion) {
    throw new Refused("filter_version_changed", { partition, range: [from, to], held: prior.filter_version, incoming: filterVersion });
  }
  const bytes = JSON.stringify({ partition, from, to, block_hash, events });
  const digest = await digestOf(bytes);
  // The same blocks with other contents: one of the two answers was wrong,
  // and nothing here can tell which. Refused and recorded, never dropped.
  if (prior && prior.digest !== digest) {
    const signal = {
      kind: "conflicting_payload", chain: coord.chain, partition, range: [from, to], block_hash,
      held_digest: prior.digest, incoming_digest: digest, held_events: prior.event_count, incoming_events: events.length,
      generation: coord.generation, route: "source-review",
    };
    stores.d1.fork_signals.push(signal);
    throw new Refused(signal.kind, signal);
  }
  const key = `${stores.prefix}${coord.chain}/${partition}/${digest}`;
  stores.received.set(`${partition}:${from}`, { partition, from, to });
  stores.putObject(key, bytes, digest);
  if (crashAt === "after_object_write") throw new Crash(crashAt);
  // A window written after a rewind is new work even when the chain came back
  // to the same blocks: the earlier effect was retracted, so it must run again.
  const rewinds = stores.d1.retracted.filter((m) => m.partition === partition && m.from <= to && from <= m.to).length;
  const op_id = `${coord.chain}:${partition}:${from}-${to}:${block_hash}:${filterVersion}${rewinds ? `:r${rewinds}` : ""}`;
  const ref = { chain: coord.chain, generation: coord.generation, block_hash, range: [from, to], filter_version: filterVersion, op_id, schema };
  // One D1 batch: manifest (empty windows included), digest and pending work.
  const mkey = `${partition}:${from}`;
  if (!stores.d1.manifests.has(mkey)) {
    stores.d1.manifests.set(mkey, { partition, from, to, block_hash, digest, key, op_id, filter_version: filterVersion, event_count: events.length, generation: coord.generation, fence, stage: "decoded" });
    stores.d1.pending.set(op_id, { ref, state: "pending" });
  }
  if (crashAt === "before_enqueue") throw new Crash(crashAt);
  if (stores.d1.pending.get(op_id)?.state === "pending") { queue.send(ref); stores.d1.pending.get(op_id).state = "enqueued"; }
  return ref;
}

/** Repair after a crash: report orphan objects, enqueue pending work that was never sent. */
export function reconcile({ stores, queue }) {
  const referenced = new Set([...stores.d1.manifests.values(), ...stores.d1.retracted].map((m) => m.key));
  const orphans = [...stores.r2.keys()].filter((k) => !referenced.has(k));
  for (const k of orphans) if (!stores.d1.orphans.includes(k)) stores.d1.orphans.push(k);
  let requeued = 0;
  for (const p of stores.d1.pending.values()) if (p.state === "pending") { queue.send(p.ref); p.state = "enqueued"; requeued += 1; }
  return { orphans, requeued };
}

/**
 * Take back every window that holds a block above `ancestor` (from
 * fork-recovery.classifyFork), whole windows only. Each moves to `retracted`
 * with the hash it held; its unsent work is dropped, and references already
 * queued or dead-lettered for it are refused later, because no manifest holds
 * them. A finalized window is never taken back here: that is a finalized
 * conflict and needs quarantine and an independent review.
 * Returns where to read again from, and which applied effects to undo.
 */
export function rewindWindows({ coord, stores, fence, partition, ancestor, reason = "shallow_reorg" }) {
  if (!coord.valid(fence)) throw new Refused("expired_writer", { fence });
  if (!Number.isSafeInteger(ancestor) || ancestor < -1) throw new Refused("invalid_ancestor", { ancestor: ancestor ?? null });
  const hit = [...stores.d1.manifests.entries()].filter(([, m]) => m.partition === partition && m.to > ancestor).sort(([, a], [, b]) => a.from - b.from);
  const final = hit.find(([, m]) => m.stage === "finalized");
  if (final) throw new Refused("finalized_conflict", { partition, ancestor, range: [final[1].from, final[1].to] });
  const undo = [];
  for (const [k, m] of hit) {
    const applied = stores.d1.effects.has(m.op_id);
    stores.d1.manifests.delete(k);
    stores.d1.pending.delete(m.op_id);
    stores.d1.retracted.push({ ...m, reason, applied, retracted_in: coord.generation });
    if (applied) undo.push(m.op_id);
  }
  for (const [k, w] of stores.received) if (w.partition === partition && w.to > ancestor) stores.received.delete(k);
  return { retracted: hit.length, resume_from: hit.length ? hit[0][1].from : null, undo };
}

/** Whether a window still holds this operation. The manifest is written before its reference is queued, so no manifest means it was taken back. */
const holds = (stores, op_id) => [...stores.d1.manifests.values()].some((x) => x.op_id === op_id);

// ---- consumer ----
/**
 * Drain one batch. `apply(ref)` performs the effect; `fail(ref, attempt)`
 * may return true to simulate a failure; `crashAt` simulates a crash after
 * the effect but before the ack (the message is redelivered).
 */
export function consumeBatch({ stores, queue, coord, apply = () => {}, fail = () => false, crashAt = null, cpu = { units: 0 } }) {
  const batch = queue.batch();
  const out = { applied: 0, duplicates: 0, retried: 0, dead: 0, crashed: 0, refused_stale: 0 };
  for (const m of batch) {
    m.attempts += 1; queue.metrics.attempts += 1; cpu.units += 1;
    const { op_id } = m.body;
    // A reference is applied only through the current manifest, which a rewind
    // may have taken back in this generation or an earlier one.
    if (!holds(stores, op_id)) { out.refused_stale += 1; queue.metrics.acked += 1; continue; }
    if (fail(m.body, m.attempts)) {
      const r = queue.retry(m);
      if (r === "dead_letter") out.dead += 1; else out.retried += 1;
      continue;
    }
    if (stores.d1.effects.has(op_id)) { out.duplicates += 1; queue.metrics.acked += 1; continue; }
    // An effect that throws fails its own message. The rest of the batch still
    // runs: a message lost here would stop the partition with nothing to show it.
    try { apply(m.body); } catch {
      if (queue.retry(m) === "dead_letter") out.dead += 1; else out.retried += 1;
      continue;
    }
    stores.d1.effects.set(op_id, { applied_at_attempt: m.attempts });
    for (const x of stores.d1.manifests.values()) if (x.op_id === op_id && x.stage === "decoded") x.stage = "reconciled";
    if (crashAt === "after_effect_before_ack") { out.crashed += 1; queue.retry(m); continue; }
    queue.metrics.acked += 1;
    out.applied += 1;
  }
  return out;
}

/** Replay a dead letter; the replay leaves a receipt whatever its outcome. */
export function replayDeadLetter({ stores, queue, coord, index, actor, reason, apply = () => {}, clock }) {
  const m = queue.dead[index];
  if (!m) throw new Refused("no_dead_letter", index);
  if (!actor || !reason) throw new Refused("receipt_incomplete", { actor, reason });
  const already = stores.d1.effects.has(m.body.op_id);
  const retracted = !holds(stores, m.body.op_id);
  if (!already && !retracted) {
    apply(m.body); stores.d1.effects.set(m.body.op_id, { applied_at_attempt: "replay" });
    for (const x of stores.d1.manifests.values()) if (x.op_id === m.body.op_id && x.stage === "decoded") x.stage = "reconciled";
  }
  const receipt = { op_id: m.body.op_id, actor, reason, at: clock(), outcome: retracted ? "retracted" : already ? "already_applied" : "applied", generation: coord.generation };
  stores.d1.receipts.push(receipt);
  queue.dead.splice(index, 1);
  return receipt;
}

// ---- watermarks and the release pointer ----
/**
 * Contiguous height per stage for one partition, from its manifests.
 * `stageOf(manifest)` gives how far each window got. A gap stops every stage.
 */
export function watermarks(stores, partition, { start = 0 } = {}) {
  const wins = [...stores.d1.manifests.values()].filter((m) => m.partition === partition).sort((a, b) => a.from - b.from);
  const out = Object.fromEntries(STAGES.map((s) => [s, start - 1]));
  {
    const got = [...stores.received.values()].filter((w) => w.partition === partition).sort((a, b) => a.from - b.from);
    let next = start;
    for (const w of got) { if (w.from !== next) break; next = w.to + 1; }
    out.received = next - 1;
  }
  for (const s of STAGES.slice(1)) {
    let next = start;
    for (const w of wins) {
      if (w.from !== next) break;
      if (STAGES.indexOf(w.stage) < STAGES.indexOf(s)) break;
      next = w.to + 1;
    }
    out[s] = next - 1;
  }
  return out;
}

/**
 * The missing block ranges of one partition between `start` and `through`
 * (inclusive), per stage source: windows fetched (`received`) and windows
 * with a manifest (`manifest`). A held watermark alone does not say what is
 * missing; this does. `alert` is true whenever any range is missing.
 */
export function missingRanges(stores, partition, { start = 0, through } = {}) {
  const spans = (list) => list.filter((w) => w.partition === partition).map((w) => [w.from, w.to]).sort((a, b) => a[0] - b[0]);
  const holes = (list) => {
    const out = [];
    let next = start;
    for (const [a, b] of list) {
      if (b < next) continue;
      if (a > next) out.push({ from: next, to: Math.min(a - 1, through ?? a - 1), blocks: Math.min(a - 1, through ?? a - 1) - next + 1 });
      next = Math.max(next, b + 1);
      if (through != null && next > through) break;
    }
    if (through != null && next <= through) out.push({ from: next, to: through, blocks: through - next + 1 });
    return out.filter((g) => g.blocks > 0);
  };
  const received = holes(spans([...stores.received.values()]));
  const manifest = holes(spans([...stores.d1.manifests.values()]));
  const wm = watermarks(stores, partition, { start });
  return { partition, start, through: through ?? null, received, manifest, held_at: wm, alert: received.length > 0 || manifest.length > 0 };
}

/** The name S14's probe suggested (docs/verification/2026-12-16-qualification.md, task 8). */
export const gaps = missingRanges;

/**
 * Move reconciled windows at or below the chain's finalized height to finalized.
 * A height alone does not say which branch became final, so `hashAt(height)`,
 * the source's final hash there, is compared with the hash the window holds. A
 * window that differs, or that the source has no hash for, stays reconciled,
 * and a difference is recorded as a fork signal. Without `hashAt` only the
 * height is checked: for callers that have just compared the branch themselves.
 */
export function markFinalized(stores, partition, finalizedHeight, { hashAt = null } = {}) {
  let n = 0;
  for (const m of stores.d1.manifests.values()) {
    if (m.partition !== partition || m.stage !== "reconciled" || m.to > finalizedHeight) continue;
    if (hashAt) {
      const final = hashAt(m.to) ?? null;
      if (final !== m.block_hash) {
        if (final && !stores.d1.fork_signals.some((s) => s.kind === "final_hash_mismatch" && s.held_hash === m.block_hash && s.incoming_hash === final)) {
          stores.d1.fork_signals.push({ kind: "final_hash_mismatch", partition, range: [m.from, m.to], held_hash: m.block_hash, incoming_hash: final, route: "fork-recovery.classifyFork" });
        }
        continue;
      }
    }
    m.stage = "finalized"; n += 1;
  }
  return n;
}

/**
 * Advance the release pointer to the finalized watermark. Refused when the
 * writer's lease is not current, when a window in range has no manifest, or
 * when the caller's generation is not the coordinator's.
 */
export function advanceRelease({ stores, coord, partition, fence, generation, pointer }) {
  if (!coord.valid(fence)) throw new Refused("expired_writer", { fence });
  if (generation !== coord.generation) throw new Refused("stale_generation", { generation, current: coord.generation });
  const wm = watermarks(stores, partition, { start: pointer.start ?? 0 });
  if (wm.finalized <= pointer.height) return { ...pointer, moved: false };
  return { start: pointer.start ?? 0, height: wm.finalized, generation, moved: true };
}
