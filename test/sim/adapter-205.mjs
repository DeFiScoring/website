// Simulator operations for the #205 interface (worker/lib/chain/interface.js, PR #307).
//
// The interface module is injected rather than imported, so this file loads on
// a base where #205 has not merged yet; test/sim-chain.mjs imports the
// interface when it exists, builds the adapter with its own `defineAdapter`, and
// runs #205's `runConformance` kit unchanged. Once #205 merges, this becomes
// the simulator adapter and the provisional `adapter.mjs` is removed.
//
// Operations are only declared where the profile can answer: on the non-EVM
// (utxo) profile `callAt`, `getNonceAt` and `getLogs` are absent, so the
// interface answers `unsupported` for them rather than an empty value.
import { SimNodeError } from "./endpoints.mjs";
import { rpcBlock, rpcTransaction, rpcReceipt, logTopics, logData } from "./rpc-records.mjs";

const SELECTORS = { "0x70a08231": "balanceOf", "0x18160ddd": "totalSupply", "0x313ce567": "decimals" };
const word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");

/**
 * simOperations(endpoint, { expected, timeoutMs, ChainError })
 * → an operations object for interface.defineAdapter({ id, operations, clock }).
 */
export function simOperations(endpoint, { expected, timeoutMs = 5000, ChainError }) {
  if (!expected?.networkId || !expected?.genesisHash) throw new Error("expected_identity_required");
  if (typeof ChainError !== "function") throw new Error("ChainError (from worker/lib/chain/interface.js) required");
  const evm = endpoint.chain.family === "evm";

  // One node interaction: identity first, then the read; node failures and
  // virtual latency are translated into the closed error set.
  const run = (fn) => {
    try {
      const id = endpoint.identity();
      if (id.latencyMs > timeoutMs) throw new ChainError("timeout", "identity");
      if (id.value.networkId !== expected.networkId) throw new ChainError("wrong_network", "wrong_network_id");
      if (String(id.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase()) {
        throw new ChainError("wrong_network", "wrong_genesis");
      }
      return fn();
    } catch (e) {
      if (e instanceof SimNodeError) {
        if (e.kind === "rate_limited") throw new ChainError("rate_limited", e.kind);
        if (e.kind === "malformed") throw new ChainError("malformed", e.kind);
        throw new ChainError("unavailable", e.kind);
      }
      throw e;
    }
  };
  const answer = (r) => {
    if (r.latencyMs > timeoutMs) throw new ChainError("timeout", "latency");
    if (r.unsupported) throw new ChainError("unsupported", r.unsupported);
    if (r.range != null) throw new ChainError("range_too_large", "max_log_range=" + r.range);
    if (r.missing) throw new ChainError("unavailable", r.missing);
    return r.value;
  };
  // { block } | { blockHash } → the block on this view, or unavailable
  const blockOf = (req) => {
    const r = req.blockHash ? endpoint.blockByHash(req.blockHash) : endpoint.blockByNumber(req.block);
    if (r.latencyMs > timeoutMs) throw new ChainError("timeout", "latency");
    if (!r.value) throw new ChainError("unavailable", r.missing);
    if (r.value.orphaned) throw new ChainError("unavailable", "orphaned_block");
    return r.value;
  };
  const pin = (b) => ({ number: b.number, hash: b.hash });

  const ops = {
    async identifyNetwork() {
      return run(() => ({ value: answer(endpoint.identity()) }));
    },
    async getHead({ tag }) {
      return run(() => {
        const h = answer(endpoint.head());
        if (tag === "finalized" && !h.finalizedSupported) throw new ChainError("unsupported", "finalized_block");
        const b = tag === "finalized" ? h.finalized : h.latest;
        return { value: pin(b), block: pin(b), finality: tag };
      });
    },
    async getBlock(req) {
      return run(() => {
        const b = blockOf(req);
        return { value: { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp, ...(evm ? { raw: rpcBlock(b, endpoint.bodyOf(b.number)) } : {}) }, block: pin(b), finality: "at_block" };
      });
    },
    async getBalanceAt(req) {
      return run(() => {
        const b = blockOf(req);
        return { value: answer(endpoint.nativeBalance(req.address, b.number)), block: pin(b), finality: "at_block" };
      });
    },
  };
  if (evm) {
    ops.getBlockTransactions = async (req) => run(() => {
      const b = blockOf(req);
      return { value: answer(endpoint.body(b.number)), block: pin(b), finality: "at_block" };
    });
    // The typed fields come from the simulated chain itself, not from the RPC text in `raw`.
    const mined = (kind, view) => async (req) => run(() => {
      const t = answer(endpoint.transaction(String(req.hash).toLowerCase(), kind)), at = { blockNumber: t.blockNumber, blockHash: t.blockHash, transactionIndex: t.transactionIndex };
      return { value: view(t, at), block: { number: t.blockNumber, hash: t.blockHash }, finality: "at_block" };
    });
    ops.getTransaction = mined("transactions", (t, at) => ({ hash: t.hash, ...at, type: 0, from: t.from, to: t.to, value: t.value, nonce: t.nonce, gasLimit: t.gasLimit, input: t.input, raw: rpcTransaction(t) }));
    ops.getReceipt = mined("receipts", (t, at) => ({
      transactionHash: t.hash, ...at, type: 0, from: t.from, to: t.to, contractAddress: t.contractAddress, status: "success", gasUsed: t.gasUsed, cumulativeGasUsed: t.cumulativeGasUsed, effectiveGasPrice: "1500000000",
      logs: t.logs.map((l) => ({ blockNumber: t.blockNumber, blockHash: t.blockHash, logIndex: l.logIndex, address: l.address, topics: logTopics(l), data: logData(l) })), raw: rpcReceipt(t),
    }));
    ops.getNonceAt = async (req) => run(() => {
      const b = blockOf(req);
      return { value: Number(answer(endpoint.nonce(req.address, b.number))), block: pin(b), finality: "at_block" };
    });
    ops.getCodeAt = async (req) => run(() => {
      const b = blockOf(req), code = answer(endpoint.code(String(req.address).toLowerCase(), b.number));
      return { value: code === "0x" ? { none: true } : { code }, block: pin(b), finality: "at_block" };
    });
    ops.getStorageAt = async (req) => run(() => {
      const b = blockOf(req);
      return { value: answer(endpoint.storage(String(req.address).toLowerCase(), String(req.slot).toLowerCase(), b.number)), block: pin(b), finality: "at_block" };
    });
    // callAt carries opaque call data; the simulator understands the three
    // token selectors it models and returns an ABI word, as an RPC node would.
    ops.callAt = async (req) => run(() => {
      const b = blockOf(req);
      const fn = SELECTORS[String(req.data).slice(0, 10)];
      if (!fn) throw new ChainError("unsupported", "unknown_selector");
      const args = fn === "balanceOf" ? ["0x" + String(req.data).slice(-40).toLowerCase()] : [];
      return { value: word(answer(endpoint.call(req.to, fn, args, b.number))), block: pin(b), finality: "at_block" };
    });
    ops.getLogs = async (req) => run(() => {
      const logs = answer(endpoint.logs(req.fromBlock, req.toBlock, { address: req.address }));
      const to = blockOf({ block: req.toBlock });
      return {
        value: logs.map((l) => ({ blockNumber: l.blockNumber, blockHash: l.blockHash, logIndex: l.logIndex, address: l.address,
          event: l.event, from: l.from, to: l.to, amount: l.amount })),
        block: pin(to), finality: "at_block",
      };
    });
  }
  return ops;
}

/** Build the #205 adapter with the interface's own defineAdapter and the chain's virtual clock. */
export function createSimulator205Adapter(iface, endpoint, { endpointId = endpoint.id, expected, timeoutMs, attemptId } = {}) {
  return iface.defineAdapter({
    id: endpointId,
    operations: simOperations(endpoint, { expected, timeoutMs, ChainError: iface.ChainError }),
    clock: () => endpoint.chain.clock.now() * 1000,
    ...(attemptId ? { attemptId } : {}),
  });
}
