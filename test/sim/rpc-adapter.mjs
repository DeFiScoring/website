// Fake read-only JSON-RPC adapter (#215 test double for a second adapter kind).
//
// It speaks JSON-RPC over HTTP to the loopback shim (rpc-shim.mjs), the way a
// scoped HTTPS adapter (#212) or a connector (#213) would talk to a node, and
// exposes the same provisional operation set and envelope as adapter.mjs. That
// gives the acceptance suite two adapter *kinds* with different transports and
// decoding (in-process reads vs. JSON-RPC hex encoding) over one fixture chain.
// It is not #212 and is never imported by worker/.
//
// Identity is verified once per transport session (genesis from block 0 and
// eth_chainId) and again after any transport failure; a session id is carried
// on every envelope so lineage can name the session that supplied a read.
import { defineAdapter } from "./adapter.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SELECTORS = { balanceOf: "0x70a08231", totalSupply: "0x18160ddd", decimals: "0x313ce567" };
const dec = (h) => BigInt(h).toString();
const num = (h) => Number(BigInt(h));
const hexN = (n) => "0x" + Number(n).toString(16);
const addrFromTopic = (t) => "0x" + t.slice(-40);

/**
 * createRpcAdapter({ url, endpointId, expected, clock, kind })
 *   url       loopback URL from rpc-shim serve()
 *   expected  { networkId, genesisHash } from the registry
 *   clock     the fixture chain's virtual clock (for observed_at)
 */
export function createRpcAdapter({ url, endpointId, expected, clock, kind = "fake_rpc" }) {
  if (!expected?.networkId || !expected?.genesisHash) throw new Error("expected_identity_required");
  let attempt = 0, session = 0, verified = false, rpcId = 0;
  const env = () => ({ endpoint_id: endpointId, session_id: `${endpointId}/s${session}`, attempt_id: `${endpointId}#${++attempt}`, observed_at: clock.now() });
  const fail = (e, error, detail) => ({ ok: false, error, detail: detail ?? null, ...e });

  class RpcFail extends Error { constructor(error, detail) { super(error); this.error = error; this.detail = detail; } }
  async function rpc(method, params = []) {
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
    } catch {
      verified = false; // a new connection is a new session and must re-verify
      throw new RpcFail("unavailable", { reason: "transport" });
    }
    let j;
    try { j = await res.json(); } catch { throw new RpcFail("malformed", { reason: "bad_json" }); }
    if (j.error) {
      const c = j.error.code;
      if (c === -32601) throw new RpcFail("unsupported", { reason: j.error.message });
      if (c === -32005) throw new RpcFail("range_too_large", { reason: j.error.message });
      if (c === 429) throw new RpcFail("rate_limited");
      if (c === -32000) throw new RpcFail("unavailable", { reason: /trie/.test(j.error.message) ? "pruned" : "beyond_head" });
      throw new RpcFail("unavailable", { reason: "rpc_" + c });
    }
    if (!("result" in j)) throw new RpcFail("malformed", { reason: "no_result" });
    return j.result;
  }
  async function handshake() {
    if (verified) return;
    session++;
    const chainId = await rpc("eth_chainId");
    const g = await rpc("eth_getBlockByNumber", ["0x0", false]);
    if (!g || typeof g.hash !== "string") throw new RpcFail("malformed", { reason: "no_genesis" });
    const net = "eip155:" + num(chainId);
    if (net !== expected.networkId) throw new RpcFail("wrong_network", { reason: "wrong_network_id" });
    if (g.hash.toLowerCase() !== expected.genesisHash.toLowerCase()) throw new RpcFail("wrong_network", { reason: "wrong_genesis" });
    verified = true;
  }
  const blockOf = (b) => ({ number: num(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: num(b.timestamp) });
  async function finalizedNumber() {
    try { const f = await rpc("eth_getBlockByNumber", ["finalized", false]); return f ? num(f.number) : -1; }
    catch (e) { if (e.error === "unsupported") return -1; throw e; }
  }
  async function resolve(at) {
    const tag = !at || at.tag === "latest" ? "latest" : at.tag === "finalized" ? "finalized" : hexN(at.number);
    const b = await rpc("eth_getBlockByNumber", [tag, false]);
    if (!b) throw new RpcFail("unavailable", { reason: "beyond_head" });
    return blockOf(b);
  }
  const pinned = (e, value, block, fin) => ({
    ok: true, value, block: { number: block.number, hash: block.hash },
    finality: block.number <= fin ? "finalized" : "latest", ...e,
  });
  async function guarded(fn) {
    const e = env();
    try { await handshake(); return await fn(e); }
    catch (x) { if (x instanceof RpcFail) return fail(e, x.error, x.detail); throw x; }
  }

  return defineAdapter({ kind, endpointId, family: "evm" }, {
    identifyNetwork() {
      return guarded(async (e) => {
        const b = await resolve({ tag: "latest" });
        return pinned(e, { networkId: expected.networkId, genesisHash: expected.genesisHash }, b, await finalizedNumber());
      });
    },
    head() {
      return guarded(async (e) => {
        const latest = await resolve({ tag: "latest" });
        let fin = null;
        try { fin = await resolve({ tag: "finalized" }); } catch (x) { if (x.error !== "unsupported") throw x; }
        return pinned(e, {
          latest: { number: latest.number, hash: latest.hash, timestamp: latest.timestamp },
          finalized: fin ? { number: fin.number, hash: fin.hash, timestamp: fin.timestamp } : null,
        }, latest, fin ? fin.number : -1);
      });
    },
    block(at) {
      return guarded(async (e) => {
        let b;
        if (at?.hash != null) {
          const r = await rpc("eth_getBlockByHash", [at.hash, false]);
          if (!r) throw new RpcFail("unavailable", { reason: "unknown_hash" });
          b = blockOf(r);
        } else b = await resolve(at);
        return pinned(e, { ...b }, b, await finalizedNumber());
      });
    },
    stateRead(req) {
      return guarded(async (e) => {
        const b = await resolve(req.at);
        const tag = hexN(b.number);
        let v;
        if (req.kind === "native_balance") v = dec(await rpc("eth_getBalance", [req.address, tag]));
        else if (req.kind === "nonce") v = dec(await rpc("eth_getTransactionCount", [req.address, tag]));
        else if (req.kind === "call") {
          const sel = SELECTORS[req.fn];
          if (!sel) throw new RpcFail("unsupported", { reason: "unknown_function" });
          const data = sel + (req.fn === "balanceOf" ? req.args[0].slice(2).toLowerCase().padStart(64, "0") : "");
          v = dec(await rpc("eth_call", [{ to: req.to, data }, tag]));
        } else throw new RpcFail("unsupported", { reason: "unknown_state_read:" + req.kind });
        return pinned(e, v, b, await finalizedNumber());
      });
    },
    logs({ fromBlock, toBlock, address }) {
      return guarded(async (e) => {
        const to = await resolve({ number: toBlock });
        const raw = await rpc("eth_getLogs", [{ fromBlock: hexN(fromBlock), toBlock: hexN(toBlock), address }]);
        if (!Array.isArray(raw)) throw new RpcFail("malformed", { reason: "logs_not_array" });
        const logs = raw.filter((l) => l.topics?.[0] === TRANSFER_TOPIC).map((l) => ({
          address: l.address, event: "Transfer", from: addrFromTopic(l.topics[1]), to: addrFromTopic(l.topics[2]),
          amount: dec(l.data), logIndex: num(l.logIndex), blockNumber: num(l.blockNumber), blockHash: l.blockHash,
        }));
        return pinned(e, logs, to, await finalizedNumber());
      });
    },
  });
}
