// worker/lib/chain/interface.js
// ----------------------------------------------------------------------------
// Typed, read-only chain-source interface (#205). Every source — managed
// provider, scoped HTTPS RPC (#212), outbound connector (#213), simulator
// (#206) — implements a subset of OPERATIONS and nothing else.
//
// Boundary types are chain-agnostic: block numbers are non-negative safe
// integers, hashes/addresses/data are opaque strings, amounts are decimal
// strings (never JS numbers, never hex). No EVM encoding is assumed here.
//
// Every call returns an envelope:
//   { ok: true,  value, block: { number, hash }, finality, endpointId, observedAt, attemptId }
//   { ok: false, error: { code, detail }, endpointId, observedAt, attemptId }
// with `code` from the closed ERROR_CODES set. "Unknown" is an error, never
// 0, [] or null. The envelope fields are provisional until the evidence
// taxonomy (#194, chain_state / chain_index) lands; they are a superset of
// what it needs (value, block identity, source, time).
// ----------------------------------------------------------------------------

export const ERROR_CODES = Object.freeze([
  "unsupported", "unavailable", "rate_limited", "wrong_network", "range_too_large", "timeout", "malformed",
]);
export const RETRYABLE = Object.freeze(["unavailable", "rate_limited", "timeout"]);
export const FINALITY = Object.freeze(["latest", "finalized", "at_block"]);

const isBlockNo = (n) => Number.isSafeInteger(n) && n >= 0;
// Event topics by position; null leaves a position open, a list accepts any of its values.
const isTopicFilter = (t) => Array.isArray(t) && t.length >= 1 && t.length <= 4 && t.every((x) => x === null || isStr(x) || (Array.isArray(x) && x.length > 0 && x.every(isStr)));
const hasTopics = (l, filter) => Array.isArray(l?.topics) && filter.every((t, i) => t === null || [t].flat().some((x) => String(l.topics[i]).toLowerCase() === x.toLowerCase()));
/**
 * The one shape of a log request: a block range, and optionally one address and
 * topics. Any other field is refused, because a filter nobody applies would
 * return the events of others as if they had been asked for.
 */
const LOG_FIELDS = ["fromBlock", "toBlock", "address", "topics"];
export const isLogRequest = (r) => !!r && typeof r === "object" && Object.keys(r).every((k) => LOG_FIELDS.includes(k) || r[k] === undefined)
  && isBlockNo(r.fromBlock) && isBlockNo(r.toBlock) && r.fromBlock <= r.toBlock && (r.address == null || isStr(r.address)) && (r.topics == null || isTopicFilter(r.topics));
/** True when a log is inside what was asked for: range, address and topics. */
export const isLogOf = (l, r) => !!l && l.blockNumber >= r.fromBlock && l.blockNumber <= r.toBlock
  && (r.address == null || String(l.address).toLowerCase() === r.address.toLowerCase()) && (r.topics == null || hasTopics(l, r.topics));
const isStr = (s) => typeof s === "string" && s.length > 0;
const isDec = (s) => typeof s === "string" && /^(0|[1-9][0-9]*)$/.test(s);
const blockRef = (r) => r && (isBlockNo(r.block) || isStr(r.blockHash));

/**
 * The closed operation set. `capability` is the registry capability (#204)
 * a source must have *verified* to be routed this operation; `request`
 * validates input; `value` validates the adapter's value; `pinned` says the
 * result must name the block it was read at.
 */
export const OPERATIONS = Object.freeze({
  identifyNetwork: {
    capability: "latest_block",
    request: (r) => r == null || typeof r === "object",
    value: (v) => v && isStr(v.networkId) && isStr(v.genesisHash),
    pinned: false,
  },
  getHead: {
    capability: (r) => (r && r.tag === "finalized" ? "finalized_block" : "latest_block"),
    request: (r) => r && (r.tag === "latest" || r.tag === "finalized"),
    value: (v) => v && isBlockNo(v.number) && isStr(v.hash),
    pinned: true,
  },
  getBlock: {
    capability: "latest_block",
    request: (r) => blockRef(r),
    value: (v) => v && isBlockNo(v.number) && isStr(v.hash) && isStr(v.parentHash) && Number.isFinite(v.timestamp),
    pinned: true,
  },
  callAt: {
    capability: "state_at_block",
    request: (r) => r && isStr(r.to) && typeof r.data === "string" && blockRef(r),
    value: (v) => typeof v === "string",
    pinned: true,
  },
  getBalanceAt: {
    capability: "state_at_block",
    request: (r) => r && isStr(r.address) && blockRef(r),
    value: isDec,
    pinned: true,
  },
  getNonceAt: {
    capability: "state_at_block",
    request: (r) => r && isStr(r.address) && blockRef(r),
    value: isBlockNo,
    pinned: true,
  },
  getCodeAt: {
    capability: "state_at_block",
    request: (r) => r && isStr(r.address) && blockRef(r),
    // `none` is a confirmed absence of code, distinct from an unknown (an error).
    value: (v) => v && (v.none === true ? v.code === undefined : isStr(v.code)),
    pinned: true,
  },
  getStorageAt: {
    capability: "state_at_block",
    request: (r) => r && isStr(r.address) && isStr(r.slot) && blockRef(r),
    value: isStr,   // one whole word; an empty slot is a word of zeros, never ""
    pinned: true,
  },
  getLogs: {
    capability: "logs",
    request: isLogRequest,
    value: (v) => Array.isArray(v) && v.every((l) => l && isBlockNo(l.blockNumber) && isStr(l.blockHash) && Number.isSafeInteger(l.logIndex)),
    pinned: true,
  },
  // What a transaction costs now, in the chain's smallest unit. `maxPriorityFeePerGas` is null when the
  // source does not offer it. The block is the head read just before: a fee belongs to no block.
  getFeeData: {
    capability: "latest_block",
    request: (r) => r == null || typeof r === "object",
    value: (v) => v && isDec(v.gasPrice) && (v.maxPriorityFeePerGas === null || isDec(v.maxPriorityFeePerGas)),
    pinned: true,
  },
  indexTokenHoldings: {
    capability: "index_token_discovery",
    request: (r) => r && isStr(r.address),
    value: (v) => Array.isArray(v) && v.every((h) => h && isStr(h.token) && isDec(h.amount)),
    pinned: true,
  },
  indexTransfers: {
    capability: "index_transfer_history",
    request: (r) => r && isStr(r.address),
    value: (v) => Array.isArray(v),
    pinned: true,
  },
  indexFirstTransaction: {
    capability: "index_first_tx",
    request: (r) => r && isStr(r.address),
    // `none` is a confirmed absence, distinct from an unknown (an error).
    value: (v) => v && (v.none === true || (isBlockNo(v.blockNumber) && Number.isFinite(v.timestamp))),
    pinned: true,
  },
});

export class ChainError extends Error {
  constructor(code, detail) {
    super(code);
    if (!ERROR_CODES.includes(code)) throw new TypeError("not a chain error code: " + code);
    this.code = code; this.detail = detail;
  }
}

export function capabilityFor(op, request) {
  const c = OPERATIONS[op]?.capability;
  return typeof c === "function" ? c(request) : c;
}

let attemptSeq = 0;
const nextAttempt = () => "att_" + Date.now().toString(36) + "_" + (++attemptSeq).toString(36);

/**
 * Wrap an adapter implementation. Throws at load time when it declares an
 * operation outside OPERATIONS (e.g. a send or debug method). Each wrapped
 * operation validates its request, catches anything the implementation
 * throws, and validates the result shape — a non-conforming answer becomes
 * `malformed`, never a value.
 *
 *   const adapter = defineAdapter({ id: "node-a:ethereum", operations: {
 *     async getHead(req, ctx) { return { value: { number, hash }, block: { number, hash }, finality: "latest" }; },
 *   }});
 *
 * `clock` and `attemptId` are injectable so that a replay with a controlled
 * clock and a seeded id source gives byte-identical results (#206).
 */
export function defineAdapter({ id, operations, clock = () => Date.now(), attemptId = nextAttempt }) {
  if (!isStr(id)) throw new TypeError("adapter id required");
  const unknown = Object.keys(operations || {}).filter((k) => !OPERATIONS[k]);
  if (unknown.length) throw new TypeError("adapter " + id + " declares operations outside the read-only set: " + unknown.join(", "));
  const wrapped = {};
  for (const op of Object.keys(OPERATIONS)) {
    const impl = operations[op];
    wrapped[op] = async (request = {}, ctx = {}) => {
      const base = { endpointId: id, attemptId: ctx.attemptId || attemptId() };
      const fail = (code, detail) => ({ ok: false, error: { code, detail: detail == null ? undefined : String(detail).slice(0, 200) }, ...base, observedAt: clock() });
      if (!OPERATIONS[op].request(request)) return fail("malformed", "invalid request for " + op);
      if (!impl) return fail("unsupported", op);
      let out;
      try { out = await impl(request, ctx); }
      catch (e) { return e instanceof ChainError ? fail(e.code, e.detail) : fail("unavailable", e && e.message); }
      if (!out || typeof out !== "object" || !OPERATIONS[op].value(out.value)) return fail("malformed", "result value");
      // A source that ignores the filter would hand over the events of others.
      if (op === "getLogs" && request.topics && !out.value.every((l) => hasTopics(l, request.topics))) return fail("malformed", "log_outside_request");
      const spec = OPERATIONS[op];
      if (spec.pinned && !(out.block && isBlockNo(out.block.number) && isStr(out.block.hash))) return fail("malformed", "result not pinned to a block");
      if (out.finality && !FINALITY.includes(out.finality)) return fail("malformed", "finality");
      return {
        ok: true, value: out.value,
        block: out.block ? { number: out.block.number, hash: out.block.hash } : null,
        finality: out.finality || (request.block != null || request.blockHash ? "at_block" : "latest"),
        ...base, observedAt: clock(),
      };
    };
  }
  wrapped.id = id;
  wrapped.supports = (op) => !!operations[op];
  return Object.freeze(wrapped);
}
