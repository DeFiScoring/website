// Simulator adapter (#206) for the typed read-only interface described in #205.
//
// PROVISIONAL INTERFACE. #205 owns the interface (`worker/lib/chain/interface.js`)
// and the conformance kit (`test/chain-conformance.mjs`); neither exists yet.
// This file mirrors the #205 issue text so the fixture chain can be exercised
// now: the operation names, the closed error set and the result envelope below
// are the ones #205 specifies. When #205 lands, the adapter is re-pointed at
// its interface module and its kit is run unchanged; any naming difference is
// resolved in #205's favour.
//
// This module lives under test/ and is never imported by worker/, so it cannot
// reach the production bundle (asserted in test/sim-chain.mjs).
import { SimNodeError } from "./endpoints.mjs";

/** The only operations an adapter may implement (#205 scope item 1). */
export const OPERATIONS = Object.freeze([
  "identifyNetwork",      // network id + genesis hash
  "head",                 // latest and finalized block number + hash
  "block",                // by number or hash
  "stateRead",            // call | native_balance | nonce, at a specified block
  "logs",                 // bounded range
  "indexTokenHoldings",   // optional indexer operations
  "indexTransferHistory",
  "indexFirstTx",
]);

/** Closed error set (#205). Nothing else may be returned as an error. */
export const ERRORS = Object.freeze([
  "unsupported", "unavailable", "rate_limited", "wrong_network", "range_too_large", "timeout", "malformed",
]);

/**
 * Wrap an implementation as an adapter. Any key that is not a typed operation
 * (send, sign, subscribe, debug, admin, a raw `request`, …) is refused at load
 * time, so a write-capable method can never be registered.
 */
export function defineAdapter(meta, impl) {
  const extra = Object.keys(impl).filter((k) => !OPERATIONS.includes(k));
  if (extra.length) {
    const e = new Error("adapter_operation_not_allowed:" + extra.join(","));
    e.code = "adapter_operation_not_allowed"; e.operations = extra;
    throw e;
  }
  const ops = {};
  for (const op of OPERATIONS) {
    ops[op] = impl[op] || (async () => ({ ok: false, error: "unsupported", detail: "operation_not_implemented",
      endpoint_id: meta.endpointId, attempt_id: null, observed_at: null }));
  }
  return Object.freeze({ ...meta, ...ops });
}

/**
 * createSimulatorAdapter(endpoint, { endpointId, expected, timeoutMs })
 *   expected   { networkId, genesisHash } the registry holds for the chain
 *   timeoutMs  virtual-latency budget; a slower answer is a `timeout`
 */
export function createSimulatorAdapter(endpoint, { endpointId = endpoint.id, expected, timeoutMs = 5000, kind = "simulator" } = {}) {
  if (!expected?.networkId || !expected?.genesisHash) throw new Error("expected_identity_required");
  const clock = endpoint.chain.clock;
  let attempt = 0;
  const envelope = () => ({ endpoint_id: endpointId, attempt_id: `${endpointId}#${++attempt}`, observed_at: clock.now() });
  const fail = (env, error, detail) => ({ ok: false, error, detail: detail ?? null, ...env });
  const okAt = (env, value, block, finalizedNumber) => ({
    ok: true, value,
    block: { number: block.number, hash: block.hash },
    finality: block.number <= finalizedNumber ? "finalized" : "latest",
    ...env,
  });

  // Run one node interaction and translate its failure modes.
  async function guarded(fn) {
    const env = envelope();
    try {
      // identity is checked on first use and on every later use: a node that
      // changes network under us is refused from that moment
      const id = endpoint.identity();
      if (id.latencyMs > timeoutMs) return fail(env, "timeout");
      if (id.value.networkId !== expected.networkId) return fail(env, "wrong_network", { reason: "wrong_network_id" });
      if (String(id.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase()) {
        return fail(env, "wrong_network", { reason: "wrong_genesis" });
      }
      return await fn(env);
    } catch (e) {
      if (e instanceof SimNodeError) {
        if (e.kind === "rate_limited") return fail(env, "rate_limited");
        if (e.kind === "malformed") return fail(env, "malformed");
        return fail(env, "unavailable", { reason: e.kind });
      }
      throw e;
    }
  }
  const slow = (r) => r.latencyMs > timeoutMs;
  // Resolve { tag } | { number } | { hash } to a block on this view.
  function resolveAt(at, env) {
    const h = endpoint.head();
    if (slow(h)) return { err: fail(env, "timeout") };
    const head = h.value;
    const fin = head.finalized ? head.finalized.number : -1;
    if (!at || at.tag === "latest") return { block: head.latest, fin };
    if (at.tag === "finalized") {
      if (!head.finalizedSupported) return { err: fail(env, "unsupported", { reason: "finalized_block" }) };
      return { block: head.finalized, fin };
    }
    const r = at.hash != null ? endpoint.blockByHash(at.hash) : endpoint.blockByNumber(Number(at.number));
    if (slow(r)) return { err: fail(env, "timeout") };
    if (!r.value) return { err: fail(env, "unavailable", { reason: r.missing }) };
    if (r.value.orphaned) return { err: fail(env, "unavailable", { reason: "orphaned_block" }) };
    return { block: r.value, fin };
  }
  const translate = (env, r, block, fin) => {
    if (slow(r)) return fail(env, "timeout");
    if (r.unsupported) return fail(env, "unsupported", { reason: r.unsupported });
    if (r.range != null) return fail(env, "range_too_large", { max_log_range: r.range });
    if (r.missing) return fail(env, "unavailable", { reason: r.missing });
    if (r.value == null) return fail(env, "malformed", { reason: "empty_answer" });
    return okAt(env, r.value, block, fin);
  };

  return defineAdapter({ kind, endpointId, family: endpoint.chain.family }, {
    async identifyNetwork() {
      const env = envelope();
      try {
        const r = endpoint.identity();
        if (slow(r)) return fail(env, "timeout");
        const h = endpoint.head();
        const ok = r.value.networkId === expected.networkId &&
          String(r.value.genesisHash).toLowerCase() === String(expected.genesisHash).toLowerCase();
        if (!ok) return fail(env, "wrong_network", { observed: r.value });
        return okAt(env, r.value, h.value.latest, h.value.finalized ? h.value.finalized.number : -1);
      } catch (e) {
        if (e instanceof SimNodeError) return fail(env, e.kind === "rate_limited" ? "rate_limited" : e.kind === "malformed" ? "malformed" : "unavailable", { reason: e.kind });
        throw e;
      }
    },
    head() {
      return guarded((env) => {
        const r = endpoint.head();
        if (slow(r)) return fail(env, "timeout");
        const { latest, finalized } = r.value;
        return okAt(env, {
          latest: { number: latest.number, hash: latest.hash, timestamp: latest.timestamp },
          finalized: finalized ? { number: finalized.number, hash: finalized.hash, timestamp: finalized.timestamp } : null,
        }, latest, finalized ? finalized.number : -1);
      });
    },
    block(at) {
      return guarded((env) => {
        const r = resolveAt(at, env); if (r.err) return r.err;
        return okAt(env, { ...r.block }, r.block, r.fin);
      });
    },
    /** stateRead({ kind: "native_balance"|"nonce"|"call", address, to, fn, args, at }) */
    stateRead(req) {
      return guarded((env) => {
        const r = resolveAt(req.at, env); if (r.err) return r.err;
        const n = r.block.number;
        let ans;
        if (req.kind === "native_balance") ans = endpoint.nativeBalance(req.address, n);
        else if (req.kind === "nonce") ans = endpoint.nonce(req.address, n);
        else if (req.kind === "call") ans = endpoint.call(req.to, req.fn, req.args, n);
        else return fail(env, "unsupported", { reason: "unknown_state_read:" + req.kind });
        return translate(env, ans, r.block, r.fin);
      });
    },
    /** logs({ fromBlock, toBlock, address }) — numeric, inclusive range. */
    logs({ fromBlock, toBlock, address }) {
      return guarded((env) => {
        const to = resolveAt({ number: toBlock }, env); if (to.err) return to.err;
        const ans = endpoint.logs(Number(fromBlock), Number(toBlock), { address });
        return translate(env, ans, to.block, to.fin);
      });
    },
    // The simulator has no indexer: these are explicitly unsupported rather
    // than answered with an empty list.
  });
}
