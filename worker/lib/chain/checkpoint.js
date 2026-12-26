// worker/lib/chain/checkpoint.js
// ----------------------------------------------------------------------------
// Hash-anchored checkpointing, failover and failback for one chain dataset
// (#208). Contract: docs/data-contracts/finality-and-checkpoints.md
//
// A checkpointer follows one (chain, dataset) through an ordered list of
// sources, each a #205 adapter (worker/lib/chain/interface.js). It:
//
//   * advances only on verified continuity: block n is applied only when its
//     parentHash equals the checkpoint hash;
//   * reads published data up to the policy's finalized pointer only
//     (finality.js); interactive following may use `latest`;
//   * on a hash mismatch, finds the last common ancestor. Interactive: rewinds
//     and re-applies, each observation exactly once (key = block hash +
//     index), unless the depth exceeds `max_reorg_depth` or crosses a block
//     already seen finalized — then it halts and raises one alert. Published:
//     a mismatch at a block treated as final is never rewound — the serving
//     source is refused if another source agrees with the stored hash,
//     otherwise the dataset halts with an alert;
//   * fails over when the serving source errors or is reported unhealthy
//     (#209): the next source is used only after its hash at the checkpoint
//     matches (a mismatch refuses that source) and its head has reached the
//     checkpoint;
//   * fails back to the preferred source only after it re-passes the same
//     check for `healthyRounds` consecutive rounds, with at most
//     `maxSwitches` switches per `windowRounds`;
//   * records which endpoint and attempt supplied every block (lineage);
//   * can rebuild from block N into a fresh store and compare it with the
//     current result before promotion.
//
// No I/O except through the adapters passed in. The store is in memory with
// a fixed shape (`createMemoryStore`); persistence to D1 is a separate slice
// (migration slot pending on #200).
// ----------------------------------------------------------------------------

import { targetPointer, publishable, FinalityError } from "./finality.js";

export const CHECKPOINT_STATES = Object.freeze([
  "advancing", "waiting_for_finality", "rewinding", "rebuilding", "halted", "failed_over", "failing_back",
]);

export function createMemoryStore() {
  return {
    checkpoint: null,            // { number, hash }
    blocks: new Map(),           // number -> { number, hash, parentHash, endpoint_id, attempt_id }
    observations: new Map(),     // `${number}:${index}` -> { number, index, blockHash, data, endpoint_id, attempt_id }
    orphaned: [],                // observations replaced by a rewind (kept for audit)
    applied: new Set(),          // `${blockHash}:${index}` ever applied
    applyCount: 0,
    events: [],
  };
}

// Canonical JSON (sorted keys) so digests do not depend on insertion order.
export function canonical(v) {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}

/** Dataset: one header observation per block (works on every profile). */
export async function headerDataset(_adapter, block) {
  return { ok: true, observations: [{ index: 0, data: { kind: "header", timestamp: block.timestamp } }] };
}

/** Dataset factory: logs of one block, optionally for one address. */
export function logDataset({ address = null } = {}) {
  return async (adapter, block) => {
    const r = await adapter.getLogs({ fromBlock: block.number, toBlock: block.number, ...(address ? { address } : {}) });
    if (!r.ok) return { ok: false, error: r.error };
    if (r.value.some((l) => l.blockHash !== block.hash)) return { ok: false, error: { code: "malformed", detail: "log from another block" } };
    return {
      ok: true, attemptId: r.attemptId,
      observations: r.value.map((l) => {
        const { blockHash, blockNumber, logIndex, ...rest } = l;
        return { index: logIndex, data: rest };
      }),
    };
  };
}

/** Canonical rows (lineage excluded) and their digest, for byte-equal comparisons. */
export function canonicalRows(store, { from = 0, to = Infinity } = {}) {
  return [...store.observations.values()]
    .filter((o) => o.number >= from && o.number <= to)
    .sort((a, b) => a.number - b.number || a.index - b.index)
    .map((o) => canonical({ number: o.number, index: o.index, blockHash: o.blockHash, data: o.data }));
}

/**
 * createCheckpointer({ chainId, policy, sources, expected, dataset, readClass,
 *                      store, start, healthyRounds, maxSwitches, windowRounds,
 *                      batch, health })
 *   sources   [{ id, adapter }] in preference order (index 0 = preferred)
 *   expected  { networkId, genesisHash } of the chain
 *   start     { number, hash } to anchor at (default: the preferred source's block 0)
 *   health    () => { [sourceId]: "healthy" | "degraded" | "unhealthy" }  (#209)
 */
export function createCheckpointer(opts) {
  const {
    chainId, policy, sources, expected, dataset = headerDataset, readClass = "published",
    store = createMemoryStore(), start = null, healthyRounds = 3, maxSwitches = 4, windowRounds = 50,
    batch = 64, health = () => ({}),
  } = opts;
  if (!Array.isArray(sources) || !sources.length) throw new TypeError("sources required");
  // Finality is a per-chain rule (#208): another chain's policy, even an
  // approved one, must never decide what is final here.
  if (policy && policy.chain_id !== chainId) throw new FinalityError("policy_chain_mismatch", `policy is for ${policy.chain_id}, checkpointer is for ${chainId}`);
  const st = {
    round: 0, serving: 0, status: "advancing", haltReason: null,
    refused: new Map(),          // source index -> reason (permanent for this checkpointer)
    backStreak: 0, switches: [], // rounds at which a switch happened
    identityChecked: false,      // serving source re-verified by this instance (restart with a stored checkpoint)
    finalizedFloor: 0,           // highest block this follower treated as final
    alerts: new Set(),
  };
  const ev = (type, detail = {}) => { const e = { type, round: st.round, chain_id: chainId, ...detail }; store.events.push(e); return e; };
  const alert = (incident, detail) => {
    if (st.alerts.has(incident)) return;      // one alert per incident
    st.alerts.add(incident);
    ev("alert", { incident, ...detail });
  };
  const halt = (reason, detail = {}) => {
    st.status = "halted"; st.haltReason = reason;
    ev("halted", { reason, ...detail });
  };
  const src = (i) => sources[i];

  async function anchor() {
    if (store.checkpoint) return true;
    if (start) { store.checkpoint = { number: start.number, hash: start.hash }; return true; }
    const a = src(0).adapter;
    const b = await a.getBlock({ block: 0 });
    if (!b.ok) return false;
    if (expected && b.value.hash.toLowerCase() !== String(expected.genesisHash).toLowerCase()) { halt("genesis_mismatch", { source: src(0).id }); return false; }
    store.checkpoint = { number: 0, hash: b.value.hash };
    store.blocks.set(0, { number: 0, hash: b.value.hash, parentHash: b.value.parentHash, endpoint_id: src(0).id, attempt_id: b.attemptId });
    return true;
  }

  // Can source i serve from the current checkpoint?
  async function eligible(i) {
    const a = src(i).adapter;
    const id = await a.identifyNetwork({});
    if (!id.ok) return { ok: false, reason: id.error.code, refuse: id.error.code === "wrong_network" };
    if (expected && (id.value.networkId !== expected.networkId || String(id.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase())) {
      return { ok: false, reason: "wrong_network", refuse: true };
    }
    const h = await a.getHead({ tag: "latest" });
    if (!h.ok) return { ok: false, reason: h.error.code };
    const cp = store.checkpoint;
    if (h.value.number < cp.number) return { ok: false, reason: "lagging_behind_checkpoint" };
    const b = await a.getBlock({ block: cp.number });
    if (!b.ok) return { ok: false, reason: b.error.code };
    if (b.value.hash !== cp.hash) {
      // An interactive checkpoint is not final: the chain may have moved while
      // the serving source was down. A source that still agrees with everything
      // this follower knows to be final is honest, and is not refused for it.
      const floor = readClass === "interactive" ? store.blocks.get(st.finalizedFloor) : null;
      const f = floor && await a.getBlock({ block: floor.number });
      if (f && !f.ok) return { ok: false, reason: f.error.code };
      return { ok: false, reason: "checkpoint_hash_mismatch", refuse: !f || f.value.hash !== floor.hash };
    }
    return { ok: true };
  }

  async function identityOk(i) {
    const id = await src(i).adapter.identifyNetwork({});
    if (!id.ok) return { ok: false, reason: id.error.code, refuse: id.error.code === "wrong_network" };
    if (expected && (id.value.networkId !== expected.networkId || String(id.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase())) {
      return { ok: false, reason: "wrong_network", refuse: true };
    }
    return { ok: true };
  }

  const switchesInWindow = () => st.switches.filter((r) => r > st.round - windowRounds).length;

  function switchTo(i, reason) {
    const from = src(st.serving).id;
    st.serving = i;
    st.switches.push(st.round);
    st.backStreak = 0;
    ev(i === 0 ? "failback" : "failover", { from, to: src(i).id, reason, at: { ...store.checkpoint } });
    st.status = i === 0 ? "advancing" : "failed_over";
  }

  async function failover(reason) {
    let moved = -1;   // the first honest source on another branch, used only when none agrees
    for (let k = 1; k < sources.length; k++) {
      const i = (st.serving + k) % sources.length;
      if (st.refused.has(i)) continue;
      const e = await eligible(i);
      if (e.ok) { switchTo(i, reason); return true; }
      if (e.refuse) { st.refused.set(i, e.reason); ev("source_refused", { source: src(i).id, reason: e.reason, at: { ...store.checkpoint } }); }
      else if (e.reason === "checkpoint_hash_mismatch" && moved < 0) moved = i;
    }
    // The next rounds find the common ancestor and rewind within the policy's depth.
    if (moved >= 0) { switchTo(moved, reason); return true; }
    halt("no_eligible_endpoint", { cause: reason, from: src(st.serving).id });
    alert("no_eligible_endpoint@" + store.checkpoint.number, { cause: reason });
    return false;
  }

  // Does another source agree with the checkpoint? Its own hash is used: a
  // follower started at a given anchor has no stored block there.
  async function othersAgree({ number: n, hash }) {
    for (let i = 0; i < sources.length; i++) {
      if (i === st.serving || st.refused.has(i)) continue;
      const b = await src(i).adapter.getBlock({ block: n });
      if (b.ok && b.value.hash === hash) return i;
    }
    return -1;
  }

  async function commonAncestor(a) {
    // Start at the source's head when it is below the checkpoint (a shorter
    // replacement chain has no block at the checkpoint height).
    const h = await a.getHead({ tag: "latest" });
    const top = h.ok ? Math.min(store.checkpoint.number, h.value.number) : store.checkpoint.number;
    for (let m = top; m >= 0; m--) {
      const mine = store.blocks.get(m);
      if (!mine) return { ancestor: -1 };
      const b = await a.getBlock({ block: m });
      if (!b.ok) return { error: b.error };
      if (b.value.hash === mine.hash) return { ancestor: m };
    }
    return { ancestor: -1 };
  }

  function rewindTo(ancestor) {
    const cp = store.checkpoint;
    for (let m = cp.number; m > ancestor; m--) {
      for (const [k, o] of store.observations) if (o.number === m) { store.orphaned.push({ ...o, status: "orphaned" }); store.observations.delete(k); }
      store.blocks.delete(m);
    }
    const anc = store.blocks.get(ancestor);
    store.checkpoint = { number: ancestor, hash: anc.hash };
  }

  // The floor rises only over blocks this follower holds on the final branch.
  // After a reorg the final height can pass the checkpoint while the follower
  // still holds the replaced branch: those blocks were never final, and calling
  // them so would refuse the rewind that has to follow.
  async function raiseFloor(a, final) {
    const n = Math.min(final.number, store.checkpoint.number);
    if (n <= st.finalizedFloor) return;
    const mine = n === store.checkpoint.number ? store.checkpoint : store.blocks.get(n);
    const b = n === final.number ? { ok: true, value: final } : await a.getBlock({ block: n });
    if (mine && b.ok && b.value.hash === mine.hash) { st.finalizedFloor = n; noteFloor(mine); }
  }

  // The floor is saved with the store, as an event: another instance that opens
  // the same store must not rewind a block this one knew to be final. Without
  // the record, a source that now calls another block final would look like a
  // reorganisation below the policy's depth.
  const noteFloor = (b) => ev("final_floor", { number: st.finalizedFloor, hash: b.hash });
  function restoreFloor() {
    st.floorRestored = true;
    const e = store.events.findLast((x) => x.type === "final_floor");
    // Rewinds never cross the floor, so the block is still held, unless this is
    // a rebuild that copied only part of the store.
    if (e && (store.blocks.get(e.number)?.hash === e.hash || (store.checkpoint?.number === e.number && store.checkpoint.hash === e.hash))) st.finalizedFloor = Math.max(st.finalizedFloor, e.number);
  }

  // Mismatch between the next block's parent and the checkpoint.
  async function onMismatch(a) {
    const cp = store.checkpoint;
    if (readClass === "published") {
      // Never rewind a block treated as final.
      const agree = await othersAgree(cp);
      if (agree >= 0) {
        st.refused.set(st.serving, "finalized_mismatch");
        ev("source_refused", { source: src(st.serving).id, reason: "finalized_mismatch", at: { ...cp } });
        switchTo(agree, "finalized_mismatch");
        return;
      }
      halt("reorg_below_final", { at: { ...cp } });
      alert("reorg_below_final@" + cp.number, { at: { ...cp }, source: src(st.serving).id });
      return;
    }
    st.status = "rewinding";
    const r = await commonAncestor(a);
    if (r.error) { await failover(r.error.code); return; }
    const depth = cp.number - r.ancestor;
    // Without a policy there is no depth to allow.
    if (!policy || r.ancestor < 0 || depth > policy.max_reorg_depth || r.ancestor < st.finalizedFloor) {
      halt("reorg_too_deep", { depth: r.ancestor < 0 ? null : depth, at: { ...cp } });
      alert("reorg_too_deep@" + cp.number, { depth, max: policy ? policy.max_reorg_depth : null });
      return;
    }
    rewindTo(r.ancestor);
    ev("reorg", { depth, ancestor: r.ancestor, source: src(st.serving).id });
    st.status = "advancing";
  }

  // Exactly once means one live row per (block hash, index). `applied` is the
  // record of every key ever applied, not the test: when a chain returns to a
  // block it had left, that block's rows were orphaned and must come back.
  function writeRows(block, obs, attemptId) {
    const sid = src(st.serving).id;
    let n = 0;
    for (const o of obs) {
      const key = block.number + ":" + o.index;
      if (store.observations.get(key)?.blockHash === block.hash) continue;
      store.applied.add(block.hash + ":" + o.index);
      store.observations.set(key, { number: block.number, index: o.index, blockHash: block.hash, data: o.data, endpoint_id: sid, attempt_id: attemptId });
      n++;
    }
    store.applyCount += n;
    return n;
  }

  function apply(block, obs, attemptId) {
    const sid = src(st.serving).id;
    const n = writeRows(block, obs, attemptId);
    store.blocks.set(block.number, { number: block.number, hash: block.hash, parentHash: block.parentHash, endpoint_id: sid, attempt_id: attemptId });
    store.checkpoint = { number: block.number, hash: block.hash };
    return n;
  }

  /** One round: failback probe, health, target pointer, then advance up to `batch` blocks. */
  async function round() {
    st.round++;
    if (st.status === "halted" && st.haltReason !== "no_eligible_endpoint") return status();
    if (readClass === "published") {
      const pub = publishable(policy);
      if (!pub.ok) { if (st.status !== "halted") halt("policy_not_approved", { reason: pub.reason }); return status(); }
    }
    if (!st.floorRestored && readClass === "interactive") restoreFloor();
    if (!(await anchor())) return status();
    // A restarted follower (stored checkpoint, fresh instance) re-verifies the
    // serving source's network identity before using it. Only identity: a
    // checkpoint hash that no longer matches is a reorg while down, which the
    // advance loop rewinds and records; it must not refuse honest sources.
    if (!st.identityChecked && st.status !== "halted") {
      const e = await identityOk(st.serving);
      if (!e.ok) {
        if (e.refuse) { st.refused.set(st.serving, e.reason); ev("source_refused", { source: src(st.serving).id, reason: e.reason, at: { ...store.checkpoint } }); }
        if (!(await failover(e.reason))) return status();
      }
      st.identityChecked = true;
    }
    if (st.status === "halted") {                         // retry after no_eligible_endpoint
      st.status = "advancing";
      const e = await eligible(st.serving);
      if (!e.ok && !(await failover("still_unavailable"))) return status();
    }

    // Failback probe.
    if (st.serving !== 0 && !st.refused.has(0)) {
      const e = await eligible(0);
      if (e.ok) st.backStreak++;
      else { st.backStreak = 0; if (e.refuse) { st.refused.set(0, e.reason); ev("source_refused", { source: src(0).id, reason: e.reason }); } }
      if (st.backStreak >= healthyRounds) {
        if (switchesInWindow() < maxSwitches - 1) { st.status = "failing_back"; switchTo(0, "recovered"); }
        else if (st.backStreak === healthyRounds) ev("failback_suppressed", { switches: switchesInWindow() });
      }
    }

    if ((health() || {})[src(st.serving).id] === "unhealthy") {
      if (!(await failover("unhealthy"))) return status();
    }

    let a = src(st.serving).adapter;
    const t = await targetPointer(a, policy, readClass);
    if (!t.ok) { if (!(await failover(t.error.code))) return status(); a = src(st.serving).adapter; return status(); }
    let final = null;                                    // interactive: never rewind across a block the policy calls final
    if (readClass === "published") st.finalizedFloor = Math.max(st.finalizedFloor, Math.min(t.number, store.checkpoint.number));
    else if (policy) {
      const f = await targetPointer(a, policy, "published");
      if (f.ok) { final = f; await raiseFloor(a, final); }
    }

    let advanced = 0;
    while (advanced < batch && store.checkpoint.number < t.number) {
      const n = store.checkpoint.number + 1;
      const b = await a.getBlock({ block: n });
      if (!b.ok) { await failover(b.error.code); return status(); }
      if (b.value.parentHash !== store.checkpoint.hash) { await onMismatch(a); return status(); }
      const d = await dataset(a, b.value);
      if (!d.ok) { await failover(d.error.code); return status(); }
      apply(b.value, d.observations, d.attemptId || b.attemptId);
      advanced++;
    }
    if (readClass === "published") st.finalizedFloor = Math.max(st.finalizedFloor, store.checkpoint.number);
    else if (final && advanced) await raiseFloor(a, final);   // blocks just applied may already be final
    // Published blocks are final. If the source now calls another block final at
    // a height held here, nothing new arrives to show it, so compare here too.
    if (readClass === "published" && advanced === 0 && t.hash) {
      const mine = t.number === store.checkpoint.number ? store.checkpoint : store.blocks.get(t.number);
      if (mine && mine.hash !== t.hash) { await onMismatch(a); return status(); }
    }
    // In interactive mode, a reorg can also replace the checkpoint itself.
    if (readClass === "interactive" && advanced === 0) {
      if (t.number < store.checkpoint.number) {
        // The source's head is below the checkpoint: it lags, or a reorg replaced
        // the tip with a shorter chain. Compare at its head: a different hash there
        // is a reorg (rewind now); the same hash is lag, left to health.
        const mine = store.blocks.get(t.number);
        const b = await a.getBlock({ block: t.number });
        if (mine && b.ok && b.value.hash !== mine.hash) { await onMismatch(a); return status(); }
      } else {
        const b = await a.getBlock({ block: store.checkpoint.number });
        if (b.ok && b.value.hash !== store.checkpoint.hash) {
          const parent = store.blocks.get(store.checkpoint.number - 1);
          if (parent) { await onMismatch(a); return status(); }
        }
      }
    }
    if (st.status !== "halted") st.status = store.checkpoint.number >= t.number ? (st.serving === 0 ? "waiting_for_finality" : "failed_over") : (st.serving === 0 ? "advancing" : "failed_over");
    return status();
  }

  /** Re-run the dataset over canonical blocks [from, checkpoint]; returns the number of new applies (0 if exactly-once holds). */
  async function reapply(from = 1) {
    const a = src(st.serving).adapter;
    let n = 0;
    for (let m = from; m <= store.checkpoint.number; m++) {
      const blk = store.blocks.get(m);
      if (!blk) continue;
      const d = await dataset(a, { number: blk.number, hash: blk.hash, parentHash: blk.parentHash, timestamp: (await a.getBlock({ block: m })).value?.timestamp });
      if (!d.ok) continue;
      // Rows only: a replay never moves the checkpoint or rewrites who supplied a block.
      n += writeRows(blk, d.observations, d.attemptId);
    }
    return n;
  }

  /** Operator resume after a halt (e.g. a reviewed deep reorg): clears the halt; the next round re-evaluates. */
  function resume(note) { if (st.status === "halted") { ev("resumed", { from: st.haltReason, note }); st.status = "advancing"; st.haltReason = null; } }

  function status() {
    return {
      chain_id: chainId, status: st.status, halt_reason: st.haltReason, checkpoint: store.checkpoint ? { ...store.checkpoint } : null,
      serving: src(st.serving).id, refused: Object.fromEntries([...st.refused].map(([i, r]) => [src(i).id, r])),
      finalized_floor: st.finalizedFloor, round: st.round, switches: st.switches.length,
      // The chain-specific policy this checkpoint follows: its cited source and version (#208).
      policy: policy ? { chain_id: policy.chain_id, version: policy.version ?? 1, source_ref: policy.source_ref, status: policy.status } : null,
    };
  }

  return { round, reapply, resume, status, store, get serving() { return src(st.serving).id; } };
}

/** Lineage: contiguous block ranges per endpoint, plus gap/overlap checks over [from, to]. */
export function lineage(store, { from = 1 } = {}) {
  const nums = [...store.blocks.keys()].filter((n) => n >= from).sort((a, b) => a - b);
  const ranges = [];
  for (const n of nums) {
    const b = store.blocks.get(n);
    const last = ranges[ranges.length - 1];
    if (last && last.endpoint_id === b.endpoint_id && last.to === n - 1) last.to = n;
    else ranges.push({ endpoint_id: b.endpoint_id, from: n, to: n });
  }
  const gaps = [], overlaps = [];
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].from > ranges[i - 1].to + 1) gaps.push([ranges[i - 1].to + 1, ranges[i].from - 1]);
    if (ranges[i].from <= ranges[i - 1].to) overlaps.push([ranges[i].from, ranges[i - 1].to]);
  }
  const unattributed = [...store.observations.values()].filter((o) => !o.endpoint_id || store.blocks.get(o.number)?.hash !== o.blockHash).length;
  return { ranges, gaps, overlaps, unattributed };
}

/**
 * Rebuild from block N into a fresh store (blocks < N copied as evidence),
 * follow to the current checkpoint, and compare canonical rows with the
 * current store. Promotion is the caller's decision and only when `equal`.
 */
export async function rebuildFrom(current, fromBlock, makeCheckpointer) {
  const fresh = createMemoryStore();
  for (const [n, b] of current.blocks) if (n < fromBlock) fresh.blocks.set(n, { ...b });
  for (const [k, o] of current.observations) if (o.number < fromBlock) { fresh.observations.set(k, { ...o }); fresh.applied.add(o.blockHash + ":" + o.index); }
  const anchor = current.blocks.get(fromBlock - 1);
  fresh.checkpoint = { number: anchor.number, hash: anchor.hash };
  fresh.events.push({ type: "rebuild_started", from: fromBlock });
  const cp = makeCheckpointer(fresh);
  const target = current.checkpoint.number;
  for (let i = 0; i < 10_000 && fresh.checkpoint.number < target; i++) {
    const s = await cp.round();
    if (s.status === "halted") break;
  }
  const a = canonicalRows(current, { to: target }), b = canonicalRows(fresh, { to: target });
  const equal = fresh.checkpoint.number === target && fresh.checkpoint.hash === current.checkpoint.hash && a.length === b.length && a.every((x, i) => x === b[i]);
  return { equal, store: fresh, rows: { current: a.length, rebuilt: b.length }, checkpoint: { ...fresh.checkpoint } };
}
