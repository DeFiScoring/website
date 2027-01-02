// Read-only JSON-RPC shim over a simulated endpoint (#206 scope item 4b).
//
// For tests and local development only: it lets an HTTP-speaking adapter
// (#212 scoped HTTPS, #213 connector) be pointed at the fixture chain. It binds
// to 127.0.0.1 only and implements a small set of read methods. Every write,
// signing, subscription, debug or admin method answers "method not found", the
// same as any unknown method, so the shim cannot be used to exercise a write
// path by accident.
import http from "node:http";
import { SimNodeError } from "./endpoints.mjs";
import { rpcTransaction, rpcReceipt } from "./rpc-records.mjs";

export const READ_METHODS = Object.freeze([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getBalance", "eth_getTransactionCount", "eth_call", "eth_getLogs", "eth_gasPrice",
  "eth_getCode", "eth_getStorageAt", "eth_getTransactionByHash", "eth_getTransactionReceipt",
]);

const SELECTORS = { "0x70a08231": "balanceOf", "0x18160ddd": "totalSupply", "0x313ce567": "decimals" };
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n) => "0x" + BigInt(n).toString(16);
const word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");
const topicAddr = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");

function err(id, code, message) { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }

/** Handle one JSON-RPC request object against an endpoint view. Pure apart from the endpoint's own counters. */
export function handleRpc(endpoint, req) {
  const { id, method, params = [] } = req || {};
  if (endpoint.chain.family !== "evm") return err(id, -32601, "method not found");
  if (!READ_METHODS.includes(method)) return err(id, -32601, "method not found");
  try {
    const head = () => endpoint.head().value;
    const numberOf = (tag) => {
      if (tag === "latest" || tag === undefined) return head().latest.number;
      if (tag === "finalized" || tag === "safe") {
        const h = head(); if (!h.finalized) throw Object.assign(new Error("finalized unsupported"), { rpc: -32601 });
        return h.finalized.number;
      }
      if (tag === "earliest") return 0;
      if (typeof tag === "string" && /^0x[0-9a-f]+$/i.test(tag)) return Number(BigInt(tag));
      throw Object.assign(new Error("invalid block tag"), { rpc: -32602 });
    };
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const fromAnswer = (a, f = (v) => v) => {
      if (a.unsupported) return err(id, -32601, "unsupported: " + a.unsupported);
      if (a.range != null) return err(id, -32005, "query exceeds max range " + a.range);
      if (a.missing) return err(id, -32000, a.missing === "pruned" ? "missing trie node" : "header not found");
      return ok(f(a.value));
    };
    // A node that deleted a block's body still gives the header; the list is then absent, not empty.
    const block = (b) => b && ({ number: hex(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: hex(b.timestamp), transactions: endpoint.bodyOf(b.number) });
    switch (method) {
      case "eth_chainId": case "net_version": {
        const net = endpoint.identity().value.networkId;
        const n = net.startsWith("eip155:") ? net.slice(7) : null;
        if (n == null) return err(id, -32601, "method not found");
        return ok(method === "eth_chainId" ? hex(n) : n);
      }
      case "eth_blockNumber": return ok(hex(head().latest.number));
      case "eth_gasPrice": return ok("0x59682f00"); // synthetic; this node offers no priority fee
      case "eth_getBlockByNumber": { const r = endpoint.blockByNumber(numberOf(params[0])); return ok(block(r.value) ?? null); }
      case "eth_getBlockByHash": { const r = endpoint.blockByHash(params[0]); return ok(r.value && !r.value.orphaned ? block(r.value) : null); }
      case "eth_getBalance": return fromAnswer(endpoint.nativeBalance(String(params[0]).toLowerCase(), numberOf(params[1])), hex);
      case "eth_getTransactionCount": return fromAnswer(endpoint.nonce(String(params[0]).toLowerCase(), numberOf(params[1])), hex);
      case "eth_getTransactionByHash": case "eth_getTransactionReceipt": {
        const receipt = method === "eth_getTransactionReceipt", r = endpoint.transaction(String(params[0]).toLowerCase(), receipt ? "receipts" : "transactions");
        return r.missing ? ok(null) : fromAnswer(r, receipt ? rpcReceipt : rpcTransaction);
      }
      case "eth_getCode": return fromAnswer(endpoint.code(String(params[0]).toLowerCase(), numberOf(params[1])));
      case "eth_getStorageAt": return fromAnswer(endpoint.storage(String(params[0]).toLowerCase(), String(params[1]).toLowerCase(), numberOf(params[2])));
      case "eth_call": {
        const { to, data = "" } = params[0] || {};
        const fn = SELECTORS[data.slice(0, 10)];
        if (!fn) return err(id, 3, "execution reverted");
        const args = fn === "balanceOf" ? ["0x" + data.slice(-40).toLowerCase()] : [];
        return fromAnswer(endpoint.call(String(to), fn, args, numberOf(params[1])), word);
      }
      case "eth_getLogs": {
        const f = params[0] || {};
        const from = numberOf(f.fromBlock ?? "latest"), to = numberOf(f.toBlock ?? "latest");
        return fromAnswer(endpoint.logs(from, to, { address: f.address }), (logs) => logs.map((l) => ({
          address: l.address, blockNumber: hex(l.blockNumber), blockHash: l.blockHash, logIndex: hex(l.logIndex),
          topics: [TRANSFER_TOPIC, topicAddr(l.from), topicAddr(l.to)], data: word(l.amount), removed: false,
        })));
      }
    }
  } catch (e) {
    if (e instanceof SimNodeError) {
      if (e.kind === "rate_limited") return err(id, 429, "rate limited");
      return err(id, -32603, "internal error");
    }
    if (e.rpc) return err(id, e.rpc, e.message);
    throw e;
  }
  return err(id, -32601, "method not found");
}

/**
 * serve(endpoint) → { url, close } on 127.0.0.1 with an ephemeral port.
 * A disconnected endpoint closes the socket without an answer, as a dead node would.
 */
export function serve(endpoint) {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on("end", () => {
      if (!endpoint.config.connected) { req.socket.destroy(); return; }
      let parsed;
      try { parsed = JSON.parse(body); } catch { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(err(null, -32700, "parse error"))); return; }
      const out = Array.isArray(parsed) ? parsed.map((r) => handleRpc(endpoint, r)) : handleRpc(endpoint, parsed);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) });
  }));
}
