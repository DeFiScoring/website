// Reference checkpoint follower (#206 → #208, #215).
//
// A small, test-only consumer that ingests one dataset from an ordered list of
// adapters with a hash-anchored checkpoint. It exists so fixture scenarios can
// assert the properties #208 and #215 require of the real ingestion code:
//
//   * continuity — a block is applied only if its parent hash equals the
//     checkpoint hash; otherwise the follower rewinds to the last common
//     ancestor, marks the orphaned observations and re-applies;
//   * exactly once — each observation key (block hash + index) is applied at
//     most once; replaying a range that is already applied changes nothing;
//   * bounded reorg — a rewind deeper than `maxReorgDepth`, or one that would
//     cross a block the follower has seen finalized, halts instead of
//     continuing silently;
//   * lineage — every applied block records the endpoint and attempt that
//     supplied it; canonical block ranges have no gap and no overlap;
//   * failover — when the serving adapter fails, the next one is used only
//     after its hash at the checkpoint matches (a finalized mismatch refuses
//     that source); failback to a preferred source re-checks the same way.
//
// It is NOT the #208 implementation and is not imported by worker/. #208 owns
// worker/lib/chain/checkpoint.js; when it lands, #215 drives that instead and
// keeps these assertions.
import { createHash } from "node:crypto";
import { canonical } from "./chain.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");

/** Default dataset for the EVM profile: token Transfer logs of one block. */
export async function transferLogs(adapter, block, ctx) {
  const r = await adapter.logs({ fromBlock: block.number, toBlock: block.number, address: ctx.tokenAddress });
  if (!r.ok) return { error: r };
  return {
    observations: r.value.map((l) => ({
      index: l.logIndex, kind: "transfer", from: l.from, to: l.to, amount: l.amount, blockHash: l.blockHash,
    })),
  };
}

/** Header-only dataset (works on every profile, including non-EVM). */
export async function headers(_adapter, block) {
  return { observations: [{ index: 0, kind: "header", timestamp: block.timestamp }] };
}

/**
 * createFollower({ sources, dataset, target, maxReorgDepth, tokenAddress, preferred })
 *   sources   ordered adapters (first = preferred)
 *   target    "finalized" (published data) or "latest" (interactive)
 */
export function createFollower({ sources, dataset = transferLogs, target = "finalized", maxReorgDepth = 64, tokenAddress = null, mutation = null }) {
  // `mutation` exists only for the #215 mutation fixtures, which must prove
  // that the acceptance assertions fail when a property is broken:
  //   "reapply" — ignore the exactly-once key check on replay.
  const st = {
    checkpoint: { number: 0, hash: null }, // hash filled from the first source's genesis
    history: new Map(),                     // number -> canonical hash as applied
    blockSource: new Map(),                 // number -> { endpoint_id, attempt_id }
    observations: new Map(),                // key -> observation (with status)
    applyCount: new Map(),                  // key -> times applied
    finalizedSeen: 0,                       // highest number a source reported finalized
    serving: null,                          // endpoint id currently used
    refused: new Map(),                     // endpoint id -> reason (identity/checkpoint)
    events: [],                             // failover/failback/reorg/halt log
    status: "advancing",
    reorgDepthMax: 0,
  };
  const log = (type, detail) => st.events.push({ type, ...detail });

  async function hashAt(src, n) {
    const r = await src.block({ number: n });
    return r.ok ? r.value.hash : null;
  }
  // Is `src` consistent with what we've applied at the checkpoint?
  async function verifyAtCheckpoint(src) {
    if (st.checkpoint.hash == null) return { ok: true };
    const h = await hashAt(src, st.checkpoint.number);
    if (h == null) return { ok: false, reason: "checkpoint_unreadable" };
    if (h === st.checkpoint.hash) return { ok: true };
    if (st.checkpoint.number <= st.finalizedSeen) return { ok: false, reason: "checkpoint_hash_mismatch_finalized" };
    return { ok: true, reorg: true };
  }

  async function rewind(src) {
    let n = st.checkpoint.number;
    const from = n;
    while (n > 0) {
      const h = await hashAt(src, n);
      if (h == null) return { halted: "rewind_unreadable" };
      if (h === st.history.get(n)) break;
      if (n <= st.finalizedSeen) { st.status = "halted"; log("halt", { reason: "reorg_below_finalized", at: n }); return { halted: "reorg_below_finalized" }; }
      n--;
      if (from - n > maxReorgDepth) { st.status = "halted"; log("halt", { reason: "reorg_too_deep", depth: from - n }); return { halted: "reorg_too_deep" }; }
    }
    const depth = from - n;
    for (let m = n + 1; m <= from; m++) {
      const h = st.history.get(m);
      for (const o of st.observations.values()) if (o.blockHash === h && o.status === "canonical") o.status = "orphaned";
      st.history.delete(m); st.blockSource.delete(m);
    }
    st.checkpoint = { number: n, hash: st.history.get(n) };
    st.reorgDepthMax = Math.max(st.reorgDepthMax, depth);
    log("reorg", { ancestor: n, depth, source: src.endpointId });
    return { depth };
  }

  /** Pick the first usable source in preference order; record switches. */
  async function pick(skip) {
    for (const src of sources) {
      if (st.refused.has(src.endpointId) || skip.has(src.endpointId)) continue;
      const id = await src.identifyNetwork();
      if (!id.ok) {
        if (id.error === "wrong_network") { st.refused.set(src.endpointId, "wrong_network"); log("refused", { source: src.endpointId, reason: "wrong_network" }); }
        continue;
      }
      const head = await src.head();
      if (!head.ok) continue;
      if (st.checkpoint.hash == null) {
        const g = await src.block({ number: 0 });
        if (!g.ok) continue;
        st.checkpoint = { number: 0, hash: g.value.hash }; st.history.set(0, g.value.hash);
      }
      const v = await verifyAtCheckpoint(src);
      if (!v.ok) {
        if (v.reason === "checkpoint_hash_mismatch_finalized") { st.refused.set(src.endpointId, v.reason); log("refused", { source: src.endpointId, reason: v.reason }); }
        continue;
      }
      // a lagging source behind the checkpoint cannot serve yet
      const tip = target === "finalized" ? head.value.finalized : head.value.latest;
      if (!tip || tip.number < st.checkpoint.number) continue;
      if (st.serving !== src.endpointId) {
        const prefIdx = (id) => sources.findIndex((s) => s.endpointId === id);
        const type = st.serving == null ? "start" : prefIdx(src.endpointId) < prefIdx(st.serving) ? "failback" : "failover";
        log(type, { from: st.serving, to: src.endpointId, at: st.checkpoint.number });
        st.serving = src.endpointId;
      }
      if (v.reorg) { const r = await rewind(src); if (r.halted) return null; }
      return { src, head: head.value };
    }
    return null;
  }

  /** Advance as far as the serving source allows, failing over on errors. */
  async function step({ maxBlocks = Infinity } = {}) {
    if (st.status === "halted") return { applied: 0, status: st.status };
    let applied = 0, blocks = 0;
    const skip = new Set(); // sources that failed during this step
    for (let guard = 0; guard < sources.length + 2; guard++) {
      const p = await pick(skip);
      if (!p) { st.status = st.status === "halted" ? "halted" : "no_eligible_source"; break; }
      st.status = "advancing";
      const { src, head } = p;
      if (head.finalized) st.finalizedSeen = Math.max(st.finalizedSeen, head.finalized.number);
      const tip = (target === "finalized" ? head.finalized : head.latest).number;
      let failed = false;
      while (st.checkpoint.number < tip && blocks < maxBlocks) {
        const n = st.checkpoint.number + 1;
        const b = await src.block({ number: n });
        if (!b.ok) { failed = true; log("source_error", { source: src.endpointId, error: b.error, at: n }); break; }
        if (b.value.parentHash !== st.checkpoint.hash) {
          const r = await rewind(src);
          if (r.halted) return { applied, status: st.status };
          continue;
        }
        const data = await dataset(src, b.value, { tokenAddress });
        if (data.error) { failed = true; log("source_error", { source: src.endpointId, error: data.error.error, at: n }); break; }
        for (const o of data.observations) {
          const key = `${b.value.hash}:${o.index}`;
          const prev = st.observations.get(key);
          if (prev && prev.status === "canonical" && mutation !== "reapply") continue; // exactly once
          st.observations.set(key, { key, number: n, ...o, blockHash: b.value.hash, status: "canonical",
            endpoint_id: b.endpoint_id, session_id: b.session_id ?? null, attempt_id: b.attempt_id });
          st.applyCount.set(key, (st.applyCount.get(key) || 0) + 1);
          applied++;
        }
        st.history.set(n, b.value.hash);
        st.blockSource.set(n, { endpoint_id: b.endpoint_id, session_id: b.session_id ?? null, attempt_id: b.attempt_id });
        st.checkpoint = { number: n, hash: b.value.hash };
        blocks++;
      }
      if (!failed) break;
      skip.add(src.endpointId); // try the next source for the rest of this step
    }
    return { applied, status: st.status, checkpoint: { ...st.checkpoint } };
  }

  /** Re-read and re-apply from `fromNumber` on the serving source: a no-op when nothing changed. */
  async function replayFrom(fromNumber) {
    const before = canonical([...st.applyCount]);
    st.checkpoint = { number: fromNumber, hash: st.history.get(fromNumber) };
    for (const n of [...st.history.keys()]) if (n > fromNumber) { st.history.delete(n); st.blockSource.delete(n); }
    const r = await step();
    return { ...r, changed: before !== canonical([...st.applyCount]) };
  }

  /** Canonical block ranges per source, in block order. */
  function lineage() {
    const out = [];
    for (const n of [...st.blockSource.keys()].sort((a, b) => a - b)) {
      const s = st.blockSource.get(n);
      const last = out[out.length - 1];
      if (last && last.endpoint_id === s.endpoint_id && last.to === n - 1) last.to = n;
      else out.push({ endpoint_id: s.endpoint_id, from: n, to: n });
    }
    return out;
  }

  /** Features derived from canonical observations only (token balances + supply). */
  function features() {
    const bal = new Map(); let supply = 0n;
    const ZERO = "0x0000000000000000000000000000000000000000";
    const obs = [...st.observations.values()].filter((o) => o.status === "canonical" && o.kind === "transfer")
      .sort((a, b) => a.number - b.number || a.index - b.index);
    for (const o of obs) {
      const amt = BigInt(o.amount);
      if (o.from === ZERO) supply += amt; else bal.set(o.from, (bal.get(o.from) || 0n) - amt);
      if (o.to === ZERO) supply -= amt; else bal.set(o.to, (bal.get(o.to) || 0n) + amt);
    }
    const balances = {};
    for (const [k, v] of [...bal].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (v !== 0n) balances[k] = v.toString();
    return { as_of: { ...st.checkpoint }, supply: supply.toString(), balances };
  }
  const snapshotHash = (f = features()) => sha(canonical(f));

  return { state: st, step, replayFrom, lineage, features, snapshotHash };
}
