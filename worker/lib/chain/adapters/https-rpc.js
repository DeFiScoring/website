// Scoped HTTPS RPC adapter (#212) over the typed read-only interface (#205).
//
// One adapter instance per provider-chain endpoint from the registry (#204).
// The adapter never sees a URL or a credential: it is handed a `transport`
// that sends one JSON-RPC request body (or a batch array) and returns the
// response body. In the Worker the transport wraps #210's egress.rpcCall
// (registry-fixed host, host allowlist, credential by reference in a header,
// redirect refusal, per-isolate rate/concurrency budget) via egressTransport()
// below. Tests pass a loopback transport to the fixture-chain shim (#206).
//
// What this module adds on top of the transport:
//   - a fixed method allowlist: typed operations map to READ_METHODS only and
//     nothing else can be expressed;
//   - a network identity gate (eth_chainId + genesis hash) before any data
//     read, on first use, periodically, and after any transport failure;
//   - capability probes (finalized tag, archival depth, log range, batch)
//     recorded as verified capability rows in the #204 shape;
//   - a daily request ceiling and batch-size cap, counted per JSON-RPC call,
//     returning `rate_limited` (retryable, so the router falls back) once
//     exhausted, never sending past the ceiling;
//   - read-class pinning: a `published` adapter refuses reads above the
//     verified finalized block (#208), an `interactive` one may read the head;
//   - errors reduced to the closed #205 set with code-only detail, so no
//     upstream message, URL or credential reaches an envelope or a log.
import { ChainError, defineAdapter } from "../interface.js";
import { readBody, readReceipt, readTransaction } from "../receipt.js";
import { checkCoverage, floorOf } from "../coverage.js";

export const READ_METHODS = Object.freeze([
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getBalance", "eth_getTransactionCount", "eth_call", "eth_getLogs",
  "eth_getCode", "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",   // owner decision D08 (#787): receipts yes, eth_getProof no
  "eth_gasPrice", "eth_maxPriorityFeePerGas", // getFeeData (#1722)
]);

export const ENDPOINT_STATES = Object.freeze([
  "unverified", "verified", "wrong-network", "capability-missing", "rate-limited", "unavailable", "revoked",
]);

export const READ_CLASSES = Object.freeze(["published", "interactive"]);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const DAY_MS = 86_400_000;
const LOG_RANGE_LADDER = Object.freeze([10_000, 2_000, 1_000, 500, 100, 50, 10, 5, 2, 1]);

const hexN = (n) => "0x" + Number(n).toString(16);
const num = (h) => {
  if (typeof h !== "string" || !/^0x[0-9a-f]+$/i.test(h)) throw new ChainError("malformed", "quantity");
  const n = Number(BigInt(h));
  if (!Number.isSafeInteger(n)) throw new ChainError("malformed", "quantity_range");
  return n;
};
/** An amount as EIP-1474 writes a quantity: no bare prefix, no leading zero, at most 256 bits. */
const dec = (h) => {
  if (typeof h !== "string" || !/^0x(0|[1-9a-f][0-9a-f]{0,63})$/i.test(h)) throw new ChainError("malformed", "quantity");
  return BigInt(h).toString();
};
/** A fee. Unlike `dec`, an empty answer is no zero. */
const feeOf = (h) => {
  if (typeof h !== "string" || !/^0x[0-9a-f]+$/i.test(h)) throw new ChainError("malformed", "fee");
  return BigInt(h).toString();
};
const isHash = (s) => typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
const isData = (s) => typeof s === "string" && /^0x([0-9a-f]{2})*$/i.test(s);
const isAddr = (s) => typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s);
const lower = (s) => String(s).toLowerCase();

/**
 * Map a JSON-RPC error object to the closed set. Detail is the numeric code only.
 * -32005 is "limit exceeded" (EIP-1474). For a log query the limit is the range,
 * and the caller asks for a shorter one. Any other read has no range: there it
 * is the node's request limit, and another node may answer.
 */
export function rpcErrorCode(error, method = null) {
  const c = Number(error && error.code);
  if (c === -32601) return new ChainError("unsupported", "rpc_" + c);
  if (c === -32005) return new ChainError(method === "eth_getLogs" ? "range_too_large" : "rate_limited", "rpc_" + c);
  if (c === 429 || c === -32029) return new ChainError("rate_limited", "rpc_" + c);
  if (c === -32602 || c === -32600 || c === -32700) return new ChainError("malformed", "rpc_" + c);
  return new ChainError("unavailable", Number.isFinite(c) ? "rpc_" + c : "rpc_error");
}

/**
 * egressTransport(rpcCall, env, endpointId, opts) → transport for the Worker.
 * `rpcCall` is #210's egress.rpcCall (injected so this module has no binding
 * to D1 or the credential store). The egress call answers one request at a
 * time and throws EgressError/CredentialError with a code; they are mapped
 * to JSON-RPC-shaped error bodies here, without any message text.
 */
export function egressTransport(rpcCall, env, endpointId, opts = {}) {
  const one = async (req) => {
    try {
      const r = await rpcCall(env, { endpointId, method: req.method, params: req.params }, opts);
      return { jsonrpc: "2.0", id: req.id, result: r.result };
    } catch (e) {
      const code = e && e.code;
      const rpc = e && e.detail && e.detail.rpc_code;
      if (code === "rpc_error" && rpc != null) return { jsonrpc: "2.0", id: req.id, error: { code: rpc } };
      if (code === "rate_exhausted" || code === "concurrency_exhausted") return { jsonrpc: "2.0", id: req.id, error: { code: 429 } };
      if (code === "upstream_error" && e.detail && e.detail.status === 429) return { jsonrpc: "2.0", id: req.id, error: { code: 429 } };
      throw new TransportError(code === "upstream_malformed" ? "malformed" : "unavailable", typeof code === "string" ? code : "transport");
    }
  };
  // egress has no batch call; a batch is sent as sequential single calls, so
  // the batch capability is never verified through this transport.
  return { batch: false, async send(body) { return Array.isArray(body) ? Promise.all(body.map(one)) : one(body); } };
}

/** A transport failure with a closed-set code and a code-only reason. */
export class TransportError extends Error {
  constructor(code, reason) { super(code); this.code = code; this.reason = reason; }
}

/**
 * createHttpsRpcAdapter(options) → { adapter, control }
 *   endpointId   registry endpoint id (also the adapter id)
 *   expected     { networkId: "eip155:<n>", genesisHash } from the registry chain row
 *   transport    { send(body) → response body, batch?: boolean }
 *   readClass    "published" (default) | "interactive"
 *   budget       { dailyCeiling, batchMax } from the registry row; null = not enforced here
 *   recentWindow blocks below head a non-archival node can still serve (default 128)
 *   reverifyMs   identity re-check interval (default 10 min)
 *   timeoutMs    per-request timeout (default 10 s)
 *   clock        () => ms
 *   onRequest    optional (method) => void, for cost tracking (#118)
 */
export function createHttpsRpcAdapter({
  endpointId, expected, transport, readClass = "published", budget = {}, recentWindow = 128,
  reverifyMs = 600_000, timeoutMs = 10_000, clock = () => Date.now(), onRequest = () => {},
}) {
  if (typeof endpointId !== "string" || !endpointId) throw new TypeError("endpointId required");
  if (!expected || !/^eip155:\d+$/.test(expected.networkId || "") || !isHash(expected.genesisHash)) throw new TypeError("expected identity required");
  if (!transport || typeof transport.send !== "function") throw new TypeError("transport required");
  if (!READ_CLASSES.includes(readClass)) throw new TypeError("readClass");

  let state = "unverified";
  let verifiedAt = null;
  let rpcSeq = 0;
  const usage = { day: null, count: 0, refused: 0, byMethod: {} };
  const caps = { latest_block: null, finalized_block: null, state_at_block: null, archive: null, logs: null, batch: null, max_log_range: null, archive_probe_block: null, verified_at: null };
  let knownHead = null;      // last head seen (number), for the archive guard
  let knownFinal = null;     // last finalized number seen, for published pinning
  let broken = new Set();    // capabilities the last probe got a malformed answer for
  let coverage = null;       // checked history per method (coverage.js), or null
  let unmet = false;         // a required capability is not verified; no identity check or read clears this

  /** "revoked" wins over every later state. It can come while an answer is awaited, so each state set after a wait goes through here. */
  const live = () => { if (state === "revoked") throw new ChainError("unavailable", "revoked"); };
  const become = (next) => { live(); state = next; };

  const dayOf = (t) => Math.floor(t / DAY_MS);
  function reserve(n) {
    const t = clock();
    if (usage.day !== dayOf(t)) { usage.day = dayOf(t); usage.count = 0; }
    const ceiling = budget && budget.dailyCeiling;
    if (ceiling != null && usage.count + n > ceiling) {
      usage.refused += n;
      state = state === "verified" ? "rate-limited" : state;
      throw new ChainError("rate_limited", "daily_ceiling");
    }
    usage.count += n;
  }

  const withTimeout = (p) => {
    let timer;
    const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new TransportError("timeout", "timeout")), timeoutMs); });
    return Promise.race([p, t]).finally(() => clearTimeout(timer));
  };

  async function send(calls) {
    live();
    for (const c of calls) if (!READ_METHODS.includes(c.method)) throw new ChainError("unsupported", "method_not_allowed");
    const max = budget && budget.batchMax;
    if (calls.length > 1 && max != null && calls.length > max) throw new ChainError("range_too_large", "batch_max");
    reserve(calls.length);
    const reqs = calls.map((c) => ({ jsonrpc: "2.0", id: ++rpcSeq, method: c.method, params: c.params || [] }));
    for (const r of reqs) { usage.byMethod[r.method] = (usage.byMethod[r.method] || 0) + 1; onRequest(r.method); }
    let body;
    try { body = await withTimeout(Promise.resolve().then(() => transport.send(reqs.length === 1 ? reqs[0] : reqs))); }
    catch (e) {
      live();
      verifiedAt = null;   // a failed transport session must re-verify identity before the next data read
      if (state === "verified") state = "unavailable";
      if (e instanceof ChainError) throw e;
      throw new ChainError(e instanceof TransportError ? e.code : "unavailable", e instanceof TransportError ? e.reason : "transport");
    }
    live();
    const list = reqs.length === 1 ? [body] : body;
    if (!Array.isArray(list) || list.length !== reqs.length) throw new ChainError("malformed", "batch_shape");
    const byId = new Map();
    for (const r of list) {
      if (!r || typeof r !== "object" || r.jsonrpc !== "2.0") throw new ChainError("malformed", "envelope");
      byId.set(r.id, r);
    }
    return reqs.map((q) => {
      const r = byId.get(q.id);
      if (!r) throw new ChainError("malformed", "response_id_mismatch");
      if (r.error) {
        const err = rpcErrorCode(r.error, q.method);
        if (err.code === "rate_limited" && state === "verified") state = "rate-limited";
        throw err;
      }
      if (!("result" in r)) throw new ChainError("malformed", "no_result");
      return r.result;
    });
  }
  const call = async (method, params) => (await send([{ method, params }]))[0];

  async function verifyIdentity() {
    const [chainIdHex, genesis] = await send([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["0x0", false] },
    ]).catch(async (e) => {
      // A transport without batch answers the two calls one by one.
      if (e instanceof ChainError && (e.detail === "batch_shape" || e.detail === "batch_max")) {
        return [await call("eth_chainId", []), await call("eth_getBlockByNumber", ["0x0", false])];
      }
      throw e;
    });
    if (!genesis || !isHash(genesis.hash)) throw new ChainError("malformed", "no_genesis");
    if ("eip155:" + num(chainIdHex) !== expected.networkId) { become("wrong-network"); throw new ChainError("wrong_network", "wrong_network_id"); }
    if (lower(genesis.hash) !== lower(expected.genesisHash)) { become("wrong-network"); throw new ChainError("wrong_network", "wrong_genesis"); }
    become(unmet ? "capability-missing" : "verified");
    verifiedAt = clock();
  }

  /** Identity gate in front of every data read. A wrong-network endpoint stays refused. */
  async function gate() {
    live();
    if (state === "wrong-network") throw new ChainError("wrong_network", "quarantined");
    if (verifiedAt == null || clock() - verifiedAt >= reverifyMs) await verifyIdentity();
    if (state === "rate-limited" || state === "unavailable") become(unmet ? "capability-missing" : "verified");
  }

  const blockOf = (b) => {
    if (!b || !isHash(b.hash) || !isHash(b.parentHash)) throw new ChainError("malformed", "block");
    return { number: num(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: num(b.timestamp), transactions: b.transactions, raw: b };
  };
  const pin = (b) => ({ number: b.number, hash: b.hash });

  async function headOf(tag) {
    const b = await call("eth_getBlockByNumber", [tag, false]);
    if (!b) throw new ChainError("unavailable", "no_block");
    const blk = blockOf(b);
    if (tag === "latest") knownHead = Math.max(knownHead ?? 0, blk.number);
    if (tag === "finalized") knownFinal = Math.max(knownFinal ?? 0, blk.number);
    return blk;
  }

  // A node also answers by hash for a block that a reorg replaced, but state is
  // read by number. The block at that height must be the one the answer names.
  async function stillAt(b, detail) {
    const now = await call("eth_getBlockByNumber", [hexN(b.number), false]);
    if (!now || lower(blockOf(now).hash) !== lower(b.hash)) throw new ChainError("unavailable", detail);
  }

  /** Resolve { block } | { blockHash } to a canonical block, then apply read-class pinning. */
  async function resolve(req, { state: isState = false } = {}) {
    let b;
    if (req.blockHash) {
      const r = await call("eth_getBlockByHash", [req.blockHash, false]);
      if (!r) throw new ChainError("unavailable", "unknown_hash");
      b = blockOf(r);
    } else {
      const r = await call("eth_getBlockByNumber", [hexN(req.block), false]);
      if (!r) throw new ChainError("unavailable", "beyond_head");
      b = blockOf(r);
    }
    if (readClass === "published") {
      if (knownFinal == null || b.number > knownFinal) await headOf("finalized").catch((e) => { if (e.code !== "unsupported") throw e; });
      if (knownFinal == null || b.number > knownFinal) throw new ChainError("unavailable", "beyond_finalized");
      if (req.blockHash) await stillAt(b, "not_canonical");
    }
    if (isState && caps.archive === false) {
      if (knownHead == null) await headOf("latest");
      if (b.number < knownHead - recentWindow) throw new ChainError("unavailable", "no_archive");
    }
    return b;
  }

  /** One state read at the resolved block. A final block cannot change; any other is checked again after the read. */
  async function stateAt(req, method, params) {
    const b = await resolve(req, { state: true });
    const v = await call(method, [...params, hexN(b.number)]);
    if (readClass !== "published") await stillAt(b, req.blockHash ? "not_canonical" : "reorged_during_read");
    return { v, block: pin(b) };
  }

  /** A transaction or its receipt. The block it names must be the canonical one, and that block's own list must have it in the same place. */
  async function mined({ hash }, method, readOne) {
    await gate();
    if (!isHash(hash)) throw new ChainError("malformed", "hash");
    const value = readOne(await call(method, [lower(hash)]), hash);
    const b = await resolve({ block: value.blockNumber });
    if (lower(b.hash) !== value.blockHash) throw new ChainError("unavailable", "not_canonical");
    if (readBody(b.transactions)[value.transactionIndex] !== lower(hash)) throw new ChainError("malformed", "transaction_index");
    return { value, block: pin(b), finality: "at_block" };
  }

  const operations = {
    async identifyNetwork() {
      await gate();
      return { value: { networkId: expected.networkId, genesisHash: expected.genesisHash } };
    },
    async getHead({ tag }) {
      await gate();
      const b = await headOf(tag);
      return { value: pin(b), block: pin(b), finality: tag };
    },
    async getBlock(req) {
      await gate();
      const b = await resolve(req);
      return { value: { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp, raw: b.raw }, block: pin(b), finality: "at_block" };
    },
    async getBlockTransactions(req) {
      await gate();
      const b = await resolve(req);
      return { value: readBody(b.transactions), block: pin(b), finality: "at_block" };
    },
    getTransaction: (req) => mined(req, "eth_getTransactionByHash", readTransaction),
    getReceipt: (req) => mined(req, "eth_getTransactionReceipt", readReceipt),
    async getBalanceAt(req) {
      await gate();
      if (!isAddr(req.address)) throw new ChainError("malformed", "address");
      const { v, block } = await stateAt(req, "eth_getBalance", [lower(req.address)]);
      return { value: dec(v), block, finality: "at_block" };
    },
    async getNonceAt(req) {
      await gate();
      if (!isAddr(req.address)) throw new ChainError("malformed", "address");
      const { v, block } = await stateAt(req, "eth_getTransactionCount", [lower(req.address)]);
      return { value: num(v), block, finality: "at_block" };
    },
    async callAt(req) {
      await gate();
      if (!isAddr(req.to) || !/^0x([0-9a-f]{2})*$/i.test(req.data)) throw new ChainError("malformed", "call");
      const { v, block } = await stateAt(req, "eth_call", [{ to: lower(req.to), data: req.data }]);
      if (typeof v !== "string" || !/^0x[0-9a-f]*$/i.test(v)) throw new ChainError("malformed", "call_result");
      return { value: v, block, finality: "at_block" };
    },
    async getFeeData() {
      if (readClass === "published") throw new ChainError("unsupported", "latest_only"); // no final block holds a fee
      await gate();
      const b = await headOf("latest"), gasPrice = feeOf(await call("eth_gasPrice", []));
      const tip = await call("eth_maxPriorityFeePerGas", []).then(feeOf, (e) => { if (e.code !== "unsupported") throw e; return null; });
      return { value: { gasPrice, maxPriorityFeePerGas: tip }, block: pin(b), finality: "latest" };
    },
    async getCodeAt(req) {
      await gate();
      if (!isAddr(req.address)) throw new ChainError("malformed", "address");
      const { v, block } = await stateAt(req, "eth_getCode", [lower(req.address)]);
      if (typeof v !== "string" || !/^0x([0-9a-f]{2})*$/i.test(v)) throw new ChainError("malformed", "code");
      return { value: v === "0x" ? { none: true } : { code: lower(v) }, block, finality: "at_block" };
    },
    async getStorageAt(req) {
      await gate();
      if (!isAddr(req.address) || !isHash(req.slot)) throw new ChainError("malformed", "slot");
      const { v, block } = await stateAt(req, "eth_getStorageAt", [lower(req.address), lower(req.slot)]);
      // The full word or nothing: "0x" is not an empty slot.
      if (!isHash(v)) throw new ChainError("malformed", "storage_word");
      return { value: lower(v), block, finality: "at_block" };
    },
    async getLogs(req) {
      await gate();
      if (req.address != null && !isAddr(req.address)) throw new ChainError("malformed", "address");
      if (req.topics && !req.topics.every((t) => t === null || [t].flat().every(isHash))) throw new ChainError("malformed", "topics");
      if (caps.max_log_range != null && req.toBlock - req.fromBlock + 1 > caps.max_log_range) throw new ChainError("range_too_large", "max_log_range=" + caps.max_log_range);
      const to = await resolve({ block: req.toBlock });
      const raw = await call("eth_getLogs", [{ fromBlock: hexN(req.fromBlock), toBlock: hexN(req.toBlock), ...(req.address ? { address: lower(req.address) } : {}), ...(req.topics ? { topics: req.topics.map((t) => (t === null ? null : Array.isArray(t) ? t.map(lower) : lower(t))) } : {}) }]);
      if (!Array.isArray(raw)) throw new ChainError("malformed", "logs");
      const value = raw.map((l) => {
        if (!l || !isHash(l.blockHash) || !Array.isArray(l.topics) || !isData(l.data)) throw new ChainError("malformed", "log");
        if (l.removed === true) throw new ChainError("unavailable", "log_removed");   // its block was replaced
        const out = { blockNumber: num(l.blockNumber), blockHash: l.blockHash, logIndex: num(l.logIndex), address: lower(l.address) };
        if (out.blockNumber < req.fromBlock || out.blockNumber > req.toBlock || (req.address && out.address !== lower(req.address))) throw new ChainError("malformed", "log_outside_request");
        if (out.blockNumber === to.number && lower(out.blockHash) !== lower(to.hash)) throw new ChainError("unavailable", "reorged_during_read");
        // An amount is one whole word. A Transfer with other data stays as the node gave it: "0x" is not an amount of 0.
        if (l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3 && isHash(l.data)) {
          Object.assign(out, { event: "Transfer", from: "0x" + lower(l.topics[1]).slice(-40), to: "0x" + lower(l.topics[2]).slice(-40), amount: BigInt(l.data).toString() });
          if (req.topics) out.topics = l.topics.map(lower);   // the interface checks the answer against the filter
        } else {
          Object.assign(out, { topics: l.topics.map(lower), data: l.data });
        }
        if (isHash(l.transactionHash)) out.transactionHash = lower(l.transactionHash);
        return out;
      });
      return { value, block: pin(to), finality: "at_block" };
    },
  };

  const adapter = defineAdapter({ id: endpointId, operations, clock });

  /**
   * Capability probes. Each sets the matching flag from an observed answer,
   * never from a declaration, and only when the answer can be read: an envelope
   * without an error proves nothing. `required` names capabilities the registry
   * row needs; a missing one moves the endpoint to capability-missing. What an
   * earlier probe verified does not outlive a probe that could not finish.
   */
  async function probeCapabilities(options) {
    try { return await probe(options); }
    catch (e) {
      for (const c of Object.keys(caps)) caps[c] = null;
      coverage = null;
      broken = new Set();
      unmet = !!options?.required?.length;
      if (unmet && state === "verified") state = "capability-missing";
      throw e;
    }
  }
  async function probe({ archiveBlock = 1, required = [] } = {}) {
    await gate();
    const head = await headOf("latest");
    const bad = new Set();
    caps.latest_block = true;
    try { await headOf("finalized"); caps.finalized_block = true; }
    catch (e) { if (e.code !== "unsupported") throw e; caps.finalized_block = false; }
    // state at a recent block, then at an old block for archival depth
    const stateAnswers = async (capability, block) => {
      try { dec(await call("eth_getBalance", ["0x" + "00".repeat(20), hexN(block)])); return true; }
      catch (e) { if (e.code === "malformed") bad.add(capability); else if (e.code !== "unavailable") throw e; return false; }
    };
    const old = Math.min(archiveBlock, head.number);
    caps.state_at_block = await stateAnswers("state_at_block", head.number);
    caps.archive = caps.state_at_block && await stateAnswers("archive", old);
    caps.archive_probe_block = caps.archive ? old : null;   // one block that was answered, not a first block
    // log range: the widest range on the ladder the node accepts
    caps.logs = false; caps.max_log_range = null;
    // A span wider than the chain is tested as the whole chain and recorded as
    // that (verified up to), never as a wider limit than was observed.
    const spans = [...new Set(LOG_RANGE_LADDER.map((s) => Math.min(s, head.number + 1)))];
    for (const span of spans) {
      const from = head.number - span + 1;
      try {
        const logs = await call("eth_getLogs", [{ fromBlock: hexN(from), toBlock: hexN(head.number) }]);
        if (!Array.isArray(logs)) { bad.add("logs"); break; }
        caps.logs = true; caps.max_log_range = span; break;
      } catch (e) { if (e.code !== "range_too_large") { if (e.code === "unsupported") break; throw e; } }
    }
    // batch: two calls in one body, answered by id
    caps.batch = false;
    if (transport.batch !== false && (budget.batchMax == null || budget.batchMax >= 2)) {
      try { (await send([{ method: "eth_chainId", params: [] }, { method: "eth_blockNumber", params: [] }])).forEach(num); caps.batch = true; }
      catch (e) { if (!["malformed", "unsupported", "range_too_large"].includes(e.code)) throw e; }
    }
    caps.verified_at = clock();
    broken = bad;
    const missing = required.filter((c) => !caps[c]);
    unmet = missing.length > 0;
    become(unmet ? "capability-missing" : "verified");
    return { capabilities: { ...caps }, missing };
  }

  /** Verified capabilities as #204 registry capability rows. */
  function capabilityRows() {
    const rows = [];
    for (const c of ["latest_block", "finalized_block", "state_at_block", "archive", "logs"]) {
      const v = caps[c];
      rows.push({
        endpoint_id: endpointId, capability: c,
        state: v === true ? "verified" : broken.has(c) ? "failed_verification" : v === false ? "not_offered" : "declared",
        earliest_block: c === "archive" && v ? floorOf(coverage, "state", clock()) : null,
        max_log_range: c === "logs" && v ? caps.max_log_range : null,
        verified_at: v === true ? caps.verified_at : null,
      });
    }
    return rows;
  }

  const control = {
    verify: async () => { await verifyIdentity(); return state; },
    probeCapabilities,
    /** Check this endpoint against known answers (coverage.js). A check that could not finish leaves no earlier one in force. */
    async checkCoverage(options) { coverage = null; coverage = await checkCoverage({ now: clock(), ...options, adapter }); return coverage; },
    capabilityRows,
    revoke() { state = "revoked"; verifiedAt = null; return state; },
    get state() { return state; },
    get coverage() { return coverage; },
    get capabilities() { return { ...caps }; },
    get usage() { return { day: usage.day, count: usage.count, refused: usage.refused, byMethod: { ...usage.byMethod } }; },
    readClass,
  };
  return { adapter, control };
}

// ---- ETH_RPC_URL compatibility profile (#212, scope item 7) --------------------
// The legacy environment overrides are represented as registry endpoints, so a
// read that used to go straight to `env.ETH_RPC_URL` can go through the registry
// row, egress (#210) and this adapter instead. The overrides are mapped, not
// removed: until a caller is moved onto the profile and the endpoint is enrolled,
// the existing fallback in lib/providers.js stays as it is.
//
// Two providers keep the (provider_id, chain_id) key unique and mirror the order
// lib/providers.js publicRpcFor() uses for the sign-in fallback: a per-chain
// RPC_URL_<chainId> first, then the legacy ETH_RPC_URL (chain 1 only). The gas
// reader's ARB_RPC_URL / POLY_RPC_URL are legacy bindings too. Every entry
// names the binding only; nothing here reads or returns its value.
export const COMPAT_PROVIDERS = Object.freeze({ perChain: "env-rpc", legacy: "env-rpc-legacy" });
export const COMPAT_LEGACY_BINDINGS = Object.freeze({ ethereum: "ETH_RPC_URL", arbitrum: "ARB_RPC_URL", polygon: "POLY_RPC_URL" });
// After the managed providers (10/20/30 in migration 0017), as in providers.ethCall.
export const COMPAT_PRIORITY = Object.freeze({ perChain: 40, legacy: 41 });

const bindingSet = (env, name) => !!env && Object.prototype.hasOwnProperty.call(env, name) && typeof env[name] === "string" && env[name].length > 0;

/**
 * compatProfile(env, chains) → endpoint descriptors for the overrides that are
 * set, most preferred first within a chain. `chains` are registry chain rows
 * ({ id, expected_network_id }). A descriptor:
 *   { endpoint_id, provider_id, chain_id, binding, locator_ref: "bind:<NAME>", priority, read_class }
 */
export function compatProfile(env, chains) {
  const out = [];
  for (const c of chains || []) {
    const m = /^eip155:(\d+)$/.exec(String(c.expected_network_id || ""));
    if (!m) continue;
    const perChain = "RPC_URL_" + m[1];
    const legacy = COMPAT_LEGACY_BINDINGS[c.id];
    if (bindingSet(env, perChain)) out.push({ endpoint_id: COMPAT_PROVIDERS.perChain + ":" + c.id, provider_id: COMPAT_PROVIDERS.perChain, chain_id: c.id, binding: perChain, locator_ref: "bind:" + perChain, priority: COMPAT_PRIORITY.perChain, read_class: "interactive" });
    if (legacy && bindingSet(env, legacy)) out.push({ endpoint_id: COMPAT_PROVIDERS.legacy + ":" + c.id, provider_id: COMPAT_PROVIDERS.legacy, chain_id: c.id, binding: legacy, locator_ref: "bind:" + legacy, priority: COMPAT_PRIORITY.legacy, read_class: "interactive" });
  }
  return out;
}

/** The binding lib/providers.js would use for the sign-in fallback on `chain` (null = none). */
export function compatSignInBinding(env, chain) {
  const m = /^eip155:(\d+)$/.exec(String(chain && chain.expected_network_id || ""));
  if (!m) return null;
  const first = compatProfile(env, [chain]).find((d) => d.binding === "RPC_URL_" + m[1] || d.binding === "ETH_RPC_URL");
  return first ? first.binding : null;
}

/**
 * createCompatAdapter(env, descriptor, { rpcCall, expected, fetch, budget, clock })
 * → { adapter, control } for one profile entry: #210 egress (registry-fixed
 * host from the binding, https only, no redirects, budgets) under this adapter
 * (identity gate, read allowlist). Interactive read class: the legacy calls read
 * the head, not a finalized block.
 */
export function createCompatAdapter(env, descriptor, { rpcCall, expected, fetch, budget, clock } = {}) {
  if (!descriptor || typeof rpcCall !== "function") throw new TypeError("descriptor and rpcCall required");
  return createHttpsRpcAdapter({
    endpointId: descriptor.endpoint_id, expected, readClass: descriptor.read_class || "interactive",
    transport: egressTransport(rpcCall, env, descriptor.endpoint_id, { ...(fetch ? { fetch } : {}), ...(budget ? { budget } : {}) }),
    ...(clock ? { clock } : {}),
  });
}

/**
 * compatEthCall(adapter)(to, data) → the legacy `eth_call` at "latest", as the
 * typed callAt at the head block the adapter just read. Answers
 * { ok: true, value, block } or { ok: false, error: { code, detail } }; on
 * !ok a caller keeps its previous fallback, as #212's rollback note requires.
 */
export function compatEthCall(adapter) {
  return async (to, data) => {
    const head = await adapter.getHead({ tag: "latest" });
    if (!head.ok) return { ok: false, error: head.error };
    const r = await adapter.callAt({ to, data, block: head.value.number });
    return r.ok ? { ok: true, value: r.value, block: r.block } : { ok: false, error: r.error };
  };
}
