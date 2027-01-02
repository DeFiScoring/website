// Simulated endpoints (#206): independent views of one fixture chain.
//
// Each endpoint answers node-level reads (identity, head, blocks, state, logs)
// with a configurable behaviour, so one chain can be seen by an in-sync node,
// a lagging one, a stalled one, a node on the wrong network, a pruned node, a
// divergent node and a flaky or slow one at the same time. The adapter
// (adapter.mjs) maps these node-level answers and failures onto the closed
// error set of the typed read-only interface (#205).
//
// Everything is deterministic: error draws come from a PRNG seeded by the
// endpoint id, and latency is virtual milliseconds, never a real timer.
import { createHash } from "node:crypto";
import { prng, SimRefused } from "./chain.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");

/** A failure as the node (or the transport to it) would produce it. */
export class SimNodeError extends Error {
  constructor(kind, detail) { super(kind); this.kind = kind; this.detail = detail; }
}
// kinds: disconnected | server_error | rate_limited | malformed

export const ENDPOINT_STATES = Object.freeze([
  "in-sync", "lagging", "stalled", "disconnected", "wrong-network", "pruned", "divergent", "erroring",
]);

const DEFAULT_CAPS = Object.freeze({
  latest_block: true, finalized_block: true, state_at_block: true,
  archive: true, earliest_block: 0, logs: true, max_log_range: 1000,
  recent_window: 128, // state reads allowed without `archive`, counted back from the view head
});

/**
 * createEndpoint(chain, options)
 *   id             stable endpoint id (also seeds error draws)
 *   lag            view head = chain head - lag
 *   stalledAt      view head frozen at this number (null = follows chain)
 *   connected      false = every request fails as disconnected
 *   wrongNetwork   true, or { networkId, genesisHash }: reports another identity
 *   divergeFrom    block number from which this view's hashes and state differ
 *   divergeDelta   amount added to token/native values on the divergent branch
 *   errorRate      0..1, share of requests failing with `errorKind`
 *   errorKind      server_error | rate_limited | malformed
 *   latencyMs      number or (op, rand) => number, virtual milliseconds
 *   capabilities   overrides of DEFAULT_CAPS (false removes a capability)
 *   earliestBlock  pruning: state below this is gone on this node
 *   holes          { bodies | transactions | receipts | logs | state | calls: [[from, to], …] }: blocks this node
 *                  cannot answer for, per kind of read (#1874)
 */
export function createEndpoint(chain, opts = {}) {
  const id = opts.id || "sim-" + chain.seed;
  let cfg = {
    lag: 0, stalledAt: null, connected: true, wrongNetwork: false,
    divergeFrom: null, divergeDelta: "1", errorRate: 0, errorKind: "server_error",
    latencyMs: 0, earliestBlock: null, holes: {}, ...opts,
  };
  let caps = { ...DEFAULT_CAPS, ...(opts.capabilities || {}) };
  const rand = prng("endpoint:" + id);
  const stats = { requests: 0, failures: 0, virtualMs: 0, byOp: {} };

  const identity = () => {
    if (!cfg.wrongNetwork) return { networkId: chain.networkId, genesisHash: chain.genesisHash };
    const w = cfg.wrongNetwork === true ? {} : cfg.wrongNetwork;
    const prefix = chain.genesisHash.startsWith("0x") ? "0x" : "";
    return {
      networkId: w.networkId || chain.networkId,
      genesisHash: w.genesisHash || prefix + sha("wrong-network:" + chain.genesisHash),
    };
  };
  const wrong = () => !!cfg.wrongNetwork;
  const viewHead = () => {
    let h = chain.head.number - (cfg.lag || 0);
    if (cfg.stalledAt != null) h = Math.min(h, cfg.stalledAt);
    return Math.max(0, h);
  };
  const viewFinalized = () => Math.min(chain.finalizedNumber, viewHead());
  const diverged = (n) => cfg.divergeFrom != null && n >= cfg.divergeFrom;
  // A wrong-network or divergent view re-salts hashes so they never collide
  // with the canonical chain's.
  const viewHash = (h, n) => {
    if (wrong()) return (h.startsWith("0x") ? "0x" : "") + sha("wrong:" + h);
    if (diverged(n)) return (h.startsWith("0x") ? "0x" : "") + sha("diverge:" + id + ":" + h);
    return h;
  };
  const viewValue = (v, n) => (v != null && diverged(n) ? (BigInt(v) + BigInt(cfg.divergeDelta)).toString() : v);

  /** Every request passes the gate: connection, latency, error draw. */
  function gate(op) {
    stats.requests++;
    stats.byOp[op] = (stats.byOp[op] || 0) + 1;
    const draw = rand();
    const latency = typeof cfg.latencyMs === "function" ? cfg.latencyMs(op, draw) : cfg.latencyMs;
    stats.virtualMs += latency;
    if (!cfg.connected) { stats.failures++; throw new SimNodeError("disconnected"); }
    if (cfg.errorRate > 0 && draw < cfg.errorRate) { stats.failures++; throw new SimNodeError(cfg.errorKind); }
    return latency;
  }
  const exposeBlock = (b) => b && ({
    number: b.number,
    hash: viewHash(b.hash, b.number),
    parentHash: b.number === 0 ? b.parentHash : viewHash(b.parentHash, b.number - 1),
    timestamp: b.timestamp,
    logCount: b.logs.length,
  });
  const inHole = (kind, a, b = a) => (cfg.holes?.[kind] ?? []).some(([from, to]) => a <= to && b >= from);
  const stateAvailable = (n, kind = "state") => {
    if (n > viewHead()) return { ok: false, reason: "beyond_head" };
    const earliest = Math.max(chain.prunedBefore, cfg.earliestBlock ?? 0, caps.archive ? (caps.earliest_block ?? 0) : 0);
    if (!caps.archive && n < viewHead() - caps.recent_window) return { ok: false, reason: "no_archive" };
    if (kind && inHole(kind, n)) return { ok: false, reason: "pruned" };
    if (n < earliest) return { ok: false, reason: "pruned" };
    return { ok: true };
  };

  const contractState = (op, n, value) => {
    const latencyMs = gate(op);
    if (chain.family !== "evm") return { unsupported: "contract_state", latencyMs };
    if (!caps.state_at_block) return { unsupported: "state_at_block", latencyMs };
    const av = stateAvailable(n);
    return av.ok ? { value: value(), latencyMs } : { missing: av.reason, latencyMs };
  };

  const ep = {
    id, chain,
    get capabilities() { return { ...caps }; },
    get stats() { return JSON.parse(JSON.stringify(stats)); },
    get config() { return { ...cfg }; },

    // ---- control (the test script) ---------------------------------------
    disconnect() { cfg.connected = false; return ep; },
    reconnect() { cfg.connected = true; return ep; },
    setLag(n) { cfg.lag = n; return ep; },
    stallAt(n) { cfg.stalledAt = n; return ep; },
    configure(patch) {
      const { capabilities, ...rest } = patch;
      cfg = { ...cfg, ...rest };
      if (capabilities) caps = { ...caps, ...capabilities };
      return ep;
    },
    /** The behaviour this view exhibits now, in the #206 vocabulary. */
    state() {
      if (!cfg.connected) return "disconnected";
      if (wrong()) return "wrong-network";
      if (cfg.divergeFrom != null && cfg.divergeFrom <= viewHead()) return "divergent";
      if (cfg.errorRate > 0) return "erroring";
      if (cfg.stalledAt != null && cfg.stalledAt < chain.head.number) return "stalled";
      if (viewHead() < chain.head.number) return "lagging";
      if ((cfg.earliestBlock ?? 0) > 0 || chain.prunedBefore > 0) return "pruned";
      return "in-sync";
    },

    // ---- node-level reads ---------------------------------------------------
    // Each returns { value, latencyMs } or throws SimNodeError. Capability and
    // range problems come back as { unsupported | unavailable | range } markers
    // for the adapter to translate; the node itself does not know the
    // interface's error vocabulary.
    identity() { const latencyMs = gate("identity"); return { value: identity(), latencyMs }; },
    head() {
      const latencyMs = gate("head");
      const latest = exposeBlock(chain.blockByNumber(viewHead()));
      const fin = caps.finalized_block ? exposeBlock(chain.blockByNumber(viewFinalized())) : null;
      return { value: { latest, finalized: fin, finalizedSupported: !!caps.finalized_block }, latencyMs };
    },
    blockByNumber(n) {
      const latencyMs = gate("block");
      if (n > viewHead()) return { value: null, missing: "beyond_head", latencyMs };
      return { value: exposeBlock(chain.blockByNumber(n)), latencyMs };
    },
    blockByHash(h) {
      const latencyMs = gate("block");
      // translate a view hash back: only canonical blocks at or below the view head
      for (let n = viewHead(); n >= 0; n--) {
        const b = chain.blockByNumber(n);
        if (viewHash(b.hash, n) === h) return { value: exposeBlock(b), latencyMs };
      }
      const orphan = !wrong() && chain.blockByHash(h);
      if (orphan && orphan.orphaned) return { value: { ...exposeBlock(orphan), orphaned: true }, latencyMs };
      return { value: null, missing: "unknown_hash", latencyMs };
    },
    nativeBalance(address, n) {
      const latencyMs = gate("native_balance");
      if (!caps.state_at_block) return { unsupported: "state_at_block", latencyMs };
      const av = stateAvailable(n); if (!av.ok) return { missing: av.reason, latencyMs };
      return { value: viewValue(chain.nativeBalance(address, n), n), latencyMs };
    },
    nonce(address, n) {
      const latencyMs = gate("nonce");
      if (chain.family !== "evm") return { unsupported: "account_nonce", latencyMs };
      if (!caps.state_at_block) return { unsupported: "state_at_block", latencyMs };
      const av = stateAvailable(n); if (!av.ok) return { missing: av.reason, latencyMs };
      return { value: chain.nonce(address, n), latencyMs };
    },
    code(address, n) { return contractState("code", n, () => chain.code(address, n)); },
    storage(address, slot, n) { return contractState("storage", n, () => chain.storage(address, slot, n)); },
    call(to, fn, args, n) {
      const latencyMs = gate("call");
      if (chain.family !== "evm") return { unsupported: "contract_call", latencyMs };
      if (!caps.state_at_block) return { unsupported: "state_at_block", latencyMs };
      if (!chain.token || to.toLowerCase() !== chain.token.address.toLowerCase()) return { unsupported: "no_contract_at_address", latencyMs };
      const av = stateAvailable(n, "calls"); if (!av.ok) return { missing: av.reason, latencyMs };
      const v = chain.tokenCall(fn, args, n);
      if (v === undefined) return { unsupported: "unknown_function", latencyMs };
      return { value: fn === "decimals" ? v : viewValue(v, n), latencyMs };
    },
    /** The same list as part of a block answer, which is one request and not two. */
    bodyOf(n) { return inHole("bodies", n) ? undefined : chain.transactions(n)?.map((t) => t.hash); },
    /** A block's transactions. History that is pruned for state may still have them. */
    body(n) {
      const latencyMs = gate("body");
      if (chain.family !== "evm") return { unsupported: "transactions", latencyMs };
      if (n > viewHead()) return { missing: "beyond_head", latencyMs };
      return inHole("bodies", n) ? { missing: "pruned", latencyMs } : { value: chain.transactions(n).map((t) => t.hash), latencyMs };
    },
    /** One transaction of this view with what its receipt needs; `kind` is "transactions" or "receipts". */
    transaction(hash, kind) {
      const latencyMs = gate(kind);
      if (chain.family !== "evm" || caps[kind] === false) return { unsupported: kind, latencyMs };
      for (let n = viewHead(); n >= 0; n--) {
        const t = chain.transactions(n).find((x) => x.hash === hash);
        if (!t) continue;
        if (inHole(kind, n)) break;   // a node that deleted it knows it no more
        return { value: { ...t, blockHash: viewHash(t.blockHash, n), logs: t.logs.map((l) => ({ ...l, amount: viewValue(l.amount, n) })) }, latencyMs };
      }
      return { missing: "not_found", latencyMs };
    },
    logs(from, to, filter = {}) {
      const latencyMs = gate("logs");
      if (chain.family !== "evm" || !caps.logs) return { unsupported: "logs", latencyMs };
      if (caps.max_log_range != null && to - from + 1 > caps.max_log_range) return { range: caps.max_log_range, latencyMs };
      if (to > viewHead()) return { missing: "beyond_head", latencyMs };
      if (inHole("logs", from, to)) return { missing: "pruned", latencyMs };
      const av = stateAvailable(from, null); if (!av.ok && av.reason !== "no_archive") return { missing: av.reason, latencyMs };
      let out = chain.logs(from, to).map((l) => ({ ...l, blockHash: viewHash(l.blockHash, l.blockNumber),
        amount: viewValue(l.amount, l.blockNumber) }));
      if (filter.address) out = out.filter((l) => l.address.toLowerCase() === filter.address.toLowerCase());
      return { value: out, latencyMs };
    },
  };
  return ep;
}

/** Several views of one chain, keyed by id. */
export function createEndpointSet(chain, list) {
  const map = new Map();
  for (const o of list) {
    if (map.has(o.id)) throw new SimRefused("duplicate_endpoint", o.id);
    map.set(o.id, createEndpoint(chain, o));
  }
  return map;
}
