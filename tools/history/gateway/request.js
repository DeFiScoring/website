// A customer's request → a bounded, normalized operation (#1881). Nothing here
// waits or asks anyone. What is not in the contract (#1873) is refused by name.
//
// operation: { chain, method, kind, … } with lower-case hex and plain numbers.
// A height is a number, or "finalized" until resolve() has seen the checkpoint.
import { CHAINS, LIMITS, RPC_METHODS, TRANSFER_KINDS } from "../../../scripts/chain-history-spec.mjs";

export class Refusal extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; }
}
export const refuse = (code, extra) => { throw new Refusal(code, extra); };

const HASH = /^0x[0-9a-fA-F]{64}$/, ADDRESS = /^0x[0-9a-fA-F]{40}$/, QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,63})$/, WHOLE = /^(0|[1-9][0-9]{0,77})$/;
/** Rights, tariff and key grants name the REST routes by the same words as the RPC methods. */
export const METHODS = Object.freeze([...Object.keys(RPC_METHODS).filter((m) => m !== "eth_chainId"), "transfers"]);
const DATA_TYPES = Object.freeze({ block: ["block"], transaction: ["transaction"], receipt: ["receipt", "log"], logs: ["log"], transfers: ["transfer"], state: ["state"] });
/** Every type of data that the answer to this operation carries. Each needs its own right. */
export const dataTypes = (op) => (op.kind === "block" && op.full ? [...DATA_TYPES.block, "transaction"] : DATA_TYPES[op.kind]);
const KNOWN = new Set(CHAINS.map((c) => c.id));

const hash = (v) => (typeof v === "string" && HASH.test(v) ? v.toLowerCase() : refuse("invalid_params"));
const address = (v) => (typeof v === "string" && ADDRESS.test(v) ? v.toLowerCase() : refuse("invalid_params"));
// A height that is too large for an exact number is above every checkpoint, so it only has to stay large.
const number = (v) => { const n = BigInt(v); return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n); };
const whole = (v) => (WHOLE.test(v) ? number(v) : refuse("invalid_params"));
function tag(v) {
  if (v === "latest" || v === "safe" || v === "pending") refuse("unsupported_block_tag");
  if (v === "finalized") return v;
  if (v === "earliest") return 0;
  return typeof v === "string" && QUANTITY.test(v) ? number(v) : refuse("invalid_params");
}
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** What needs no checkpoint is refused before anyone is asked. */
function width(from, to) {
  if (typeof from !== "number" || typeof to !== "number") return;
  if (from > to) refuse("invalid_params");
  if (to !== Number.MAX_SAFE_INTEGER && to - from + 1 > LIMITS.log_range_blocks) refuse("range_too_large");
}
function topicList(list) {
  const out = list.map((t) => (t === null ? null : [t].flat().map(hash)));
  if (out.length > 4 || out.some((t) => t && (!t.length || t.length > LIMITS.topic_alternatives))) refuse("invalid_params");
  while (out.length && out.at(-1) === null) out.pop();   // an open last position means nothing
  return out.map((t) => t && [...new Set(t)].sort());
}
function logs(filter, more) {
  if (!filter.addresses && !filter.topics[0]) refuse("invalid_params");
  if (filter.addresses && (!filter.addresses.length || filter.addresses.length > LIMITS.log_addresses)) refuse("invalid_params");
  width(filter.from, filter.to);
  return { method: "eth_getLogs", kind: "logs", ...filter, addresses: filter.addresses && [...new Set(filter.addresses)].sort(), ...more };
}

// ---- REST
function query(url, allowed) {
  const q = {};
  for (const [k, v] of url.searchParams) { if (!allowed.includes(k) || Object.hasOwn(q, k)) refuse("invalid_request"); q[k] = v; }
  return q;
}
function paging(q) {
  const limit = q.limit === undefined ? LIMITS.page_default : whole(q.limit);
  if (limit < 1 || limit > LIMITS.page_max) refuse("invalid_params");
  return { limit, cursor: q.cursor ?? null };
}
/** { route: "chains" | "coverage" | "read", chain?, op? } */
export function parseRest(url) {
  const [v, chains, chain, what, id, sub, ...rest] = url.pathname.split("/").slice(1);
  if (v !== "v1" || chains !== "chains" || rest.length) refuse("method_not_supported");
  if (chain === undefined) { query(url, []); return { route: "chains" }; }
  if (!KNOWN.has(chain)) refuse("chain_not_supported");
  const read = (op) => ({ route: "read", chain, op: { chain, ...op } });
  if (what === "coverage" && id === undefined) { query(url, []); return { route: "coverage", chain }; }
  if (sub === undefined && id !== undefined) {
    if (what === "blocks") { query(url, []); return read({ method: "eth_getBlockByNumber", kind: "block", height: whole(id), full: false }); }
    if (what === "transactions") { query(url, []); return read({ method: "eth_getTransactionByHash", kind: "transaction", hash: hash(id) }); }
    if (what === "receipts") { query(url, []); return read({ method: "eth_getTransactionReceipt", kind: "receipt", hash: hash(id) }); }
  }
  if (what === "logs" && id === undefined) {
    const q = query(url, ["from_block", "to_block", "address", "topic0", "topic1", "topic2", "topic3", "limit", "cursor"]);
    if (q.from_block === undefined || q.to_block === undefined) refuse("invalid_params");
    const topics = topicList([0, 1, 2, 3].map((i) => (q["topic" + i] === undefined ? null : q["topic" + i].split(","))));
    return read(logs({ from: whole(q.from_block), to: whole(q.to_block), addresses: q.address === undefined ? null : [address(q.address)], topics }, { page: paging(q) }));
  }
  if (what === "addresses" && sub === "transfers") {
    const q = query(url, ["kind", "from_block", "to_block", "limit", "cursor"]), kinds = q.kind === undefined ? [...TRANSFER_KINDS] : [...new Set(q.kind.split(","))];
    if (!kinds.every((k) => TRANSFER_KINDS.includes(k))) refuse("invalid_params");
    const from = q.from_block === undefined ? 0 : whole(q.from_block), to = q.to_block === undefined ? "finalized" : whole(q.to_block);
    if (to !== "finalized" && from > to) refuse("invalid_params");
    return read({ method: "transfers", kind: "transfers", address: address(id), kinds: kinds.sort(), from, to, page: paging(q) });
  }
  return refuse("method_not_supported");
}

// ---- JSON-RPC
function filterOf(f) {
  if (!plain(f) || Object.keys(f).some((k) => !["fromBlock", "toBlock", "blockHash", "address", "topics"].includes(k))) refuse("invalid_params");
  if (f.topics !== undefined && (!Array.isArray(f.topics) || !f.topics.length)) refuse("invalid_params");
  const addresses = f.address === undefined ? null : [f.address].flat().map(address), topics = topicList(f.topics ?? []);
  if (f.blockHash !== undefined) {
    if (f.fromBlock !== undefined || f.toBlock !== undefined) refuse("invalid_params");
    return logs({ block_hash: hash(f.blockHash), addresses, topics }, { page: null });
  }
  if (f.fromBlock === undefined || f.toBlock === undefined) refuse("invalid_params");
  return logs({ from: tag(f.fromBlock), to: tag(f.toBlock), addresses, topics }, { page: null });
}
const flag = (v) => (typeof v === "boolean" ? v : refuse("invalid_params"));
const STATE = { eth_getBalance: "balance", eth_getTransactionCount: "nonce", eth_getCode: "code", eth_getStorageAt: "storage" };

/** One member → { id, op } or a Refusal that carries the id. `id` undefined: a notification, which is not run. */
export function parseRpc(member, chain) {
  const idOk = plain(member) && (member.id === undefined || member.id === null || typeof member.id === "string" || Number.isSafeInteger(member.id));
  const id = idOk ? member.id : null;
  try {
    if (!idOk || member.jsonrpc !== "2.0" || typeof member.method !== "string" || (member.params !== undefined && !Array.isArray(member.params))
      || Object.keys(member).some((k) => !["jsonrpc", "id", "method", "params"].includes(k))) refuse("invalid_request");
    if (id === undefined) return { id, op: null };
    const { method, params = [] } = member;
    if (!Object.hasOwn(RPC_METHODS, method)) refuse("method_not_supported");
    if (params.length !== RPC_METHODS[method].params.length) refuse("invalid_params");
    const [a, b, c] = params, at = { chain, method };
    switch (method) {
      case "eth_chainId": return { id, op: { ...at, kind: "chain_id" } };
      case "eth_getBlockByNumber": return { id, op: { ...at, kind: "block", height: tag(a), full: flag(b) } };
      case "eth_getBlockByHash": return { id, op: { ...at, kind: "block", hash: hash(a), full: flag(b) } };
      case "eth_getTransactionByHash": return { id, op: { ...at, kind: "transaction", hash: hash(a) } };
      case "eth_getTransactionReceipt": return { id, op: { ...at, kind: "receipt", hash: hash(a) } };
      case "eth_getLogs": return { id, op: { chain, ...filterOf(a) } };
      case "eth_getStorageAt": return { id, op: { ...at, kind: "state", what: "storage", address: address(a), slot: QUANTITY.test(b) ? b : refuse("invalid_params"), height: tag(c) } };
      default: return { id, op: { ...at, kind: "state", what: STATE[method], address: address(a), slot: null, height: tag(b) } };
    }
  } catch (e) { if (e instanceof Refusal) return { id: id ?? null, refused: e }; throw e; }
}
/** The chain of an RPC path, or a Refusal. */
export function rpcChain(url) {
  const m = /^\/rpc\/v1\/([0-9]{1,20})$/.exec(url.pathname);
  if (!m || url.search) refuse("method_not_supported");
  return KNOWN.has(m[1]) ? m[1] : refuse("chain_not_supported");
}

/** The operation at one checkpoint: every height is a number, and none is above it. */
export function resolve(op, checkpoint) {
  const top = Number(checkpoint.number), out = { ...op };
  for (const k of ["height", "from", "to"]) {
    if (out[k] === undefined) continue;
    if (out[k] === "finalized") out[k] = top;
    if (out[k] > top) refuse("height_not_final", { checkpoint });
  }
  if (out.kind === "logs" && out.from !== undefined) width(out.from, out.to);
  if (out.from !== undefined && out.from > out.to) refuse("invalid_params");
  delete out.page;
  return out;
}
