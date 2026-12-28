// A scripted JSON-RPC gateway for offline qualification tests (#787).
//
// It answers like a managed Ethereum gateway with bounded history: state reads
// older than `archiveDepth` blocks below the head fail with a JSON-RPC error,
// log queries wider than `maxLogRange` fail with -32005, and logs before
// `logHistoryFrom` are not served. Faults can be queued per call: an HTTP 429,
// an HTTP 200 carrying a JSON-RPC error, a malformed body or a timeout.
//
// Synthetic: block hashes are derived from a seed, the chain identity is what
// the caller passes. It never opens a socket; `transport.send` is in-process.
import { createHash } from "node:crypto";
import { TransportError } from "../../worker/lib/chain/adapters/https-rpc.js";

const hx = (n) => "0x" + Number(n).toString(16);
const sha = (s) => "0x" + createHash("sha256").update(s).digest("hex");

export function createGatewayFixture({
  chainId = 1, genesisHash, seed = "gw", head = 1000, finalityLag = 64, archiveDepth = 128,
  maxLogRange = 800, logHistoryFrom = 0, logsAt = {}, methods = null, t0 = 1_700_000_000,
} = {}) {
  let tip = head;
  let forkFrom = Infinity;   // blocks at or above this height use the alternate branch
  let forkTag = 0;
  const faults = [];
  const seen = [];
  const hashOf = (n) => (n === 0 && genesisHash ? genesisHash : sha(`${seed}:${chainId}:${n >= forkFrom ? `fork${forkTag}` : "main"}:${n}`));
  const block = (n) => (n < 0 || n > tip ? null : { number: hx(n), hash: hashOf(n), parentHash: n === 0 ? "0x" + "00".repeat(32) : hashOf(n - 1), timestamp: hx(t0 + 12 * n) });
  const finalized = () => Math.max(0, tip - finalityLag);
  const byTag = (t) => (t === "latest" ? tip : t === "finalized" ? finalized() : t === "earliest" ? 0 : /^0x[0-9a-f]+$/i.test(t) ? Number(BigInt(t)) : NaN);
  const err = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
  const stateGuard = (id, n) => (archiveDepth != null && n < tip - archiveDepth ? err(id, -32000, "missing trie node") : null);

  function answer(req) {
    const { id, method, params = [] } = req;
    seen.push(method);
    if (methods && !methods.includes(method)) return err(id, -32601, "method not found");
    switch (method) {
      case "eth_chainId": return ok(id, hx(chainId));
      case "eth_blockNumber": return ok(id, hx(tip));
      case "eth_getBlockByNumber": return ok(id, block(byTag(params[0])));
      case "eth_getBlockByHash": {
        for (let n = tip; n >= 0; n--) if (hashOf(n) === String(params[0]).toLowerCase()) return ok(id, block(n));
        return ok(id, null);
      }
      case "eth_getBalance": case "eth_getTransactionCount": case "eth_call": case "eth_getCode": case "eth_getStorageAt": {
        const n = byTag(params[method === "eth_getStorageAt" ? 2 : 1]);
        if (!(n >= 0) || n > tip) return err(id, -32000, "header not found");
        const g = stateGuard(id, n);
        if (g) return g;
        if (method === "eth_getCode") return ok(id, "0x");
        if (method === "eth_getStorageAt") return ok(id, "0x" + "0".repeat(64));
        if (method === "eth_call") return ok(id, "0x" + createHash("sha256").update(`call:${n}:${JSON.stringify(params[0])}`).digest("hex"));
        return ok(id, hx(1000 + n));
      }
      case "eth_getLogs": {
        const f = params[0] || {};
        const from = byTag(f.fromBlock), to = byTag(f.toBlock);
        if (!(from >= 0) || !(to >= from)) return err(id, -32602, "invalid range");
        if (to - from + 1 > maxLogRange) return err(id, -32005, "query exceeds max block range");
        if (from < logHistoryFrom) return err(id, -32000, "history not available");
        const out = [];
        for (let n = from; n <= Math.min(to, tip); n++) {
          for (const [i, l] of (logsAt[n] ?? []).entries()) {
            if (f.address && l.address !== f.address) continue;
            out.push({ blockNumber: hx(n), blockHash: hashOf(n), logIndex: hx(i), address: l.address, topics: l.topics, data: l.data ?? "0x" });
          }
        }
        return ok(id, out);
      }
      default: return err(id, -32601, "method not found");
    }
  }

  const transport = {
    batch: true,
    async send(body) {
      const f = faults.shift();
      if (f?.http === 429) throw new TransportError("rate_limited", "http_429");
      if (f?.timeout) throw new TransportError("timeout", "timeout");
      if (f?.malformed) return { unexpected: true };
      const list = Array.isArray(body) ? body : [body];
      const out = list.map((r) => (f?.rpcError ? err(r.id, f.rpcError, "synthetic") : answer(r)));
      return Array.isArray(body) ? out : out[0];
    },
  };

  return {
    transport,
    hashOf,
    get head() { return tip; },
    get finalized() { return finalized(); },
    advance(n = 1) { tip += n; },
    reorgFrom(height) { forkFrom = height; forkTag += 1; },
    fault(...fs) { faults.push(...fs); },
    clearFaults() { faults.length = 0; },
    get pendingFaults() { return faults.length; },
    get methodsSeen() { return [...seen]; },
  };
}
