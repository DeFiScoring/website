// What a source returned → is it an answer to this question, and how does it
// look to the customer (#1881)
//
// value: { data, next? }. `data` null is a proven absence. `next` is the place
// of the next page, or null. A value holds no request id, time, key or cursor,
// so a cached one says nothing about who asked first.
import { COVERAGE_METHODS } from "../../../scripts/chain-history-spec.mjs";

const H32 = /^0x[0-9a-f]{64}$/, ADDR = /^0x[0-9a-f]{40}$/, INT = /^(0|[1-9][0-9]*)$/, HEX = /^0x([0-9a-f]{2})*$/;
const n = (v) => (INT.test(v ?? "") ? BigInt(v) : -1n);
const final = (v, top) => INT.test(v ?? "") && BigInt(v) <= BigInt(top);
const before = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
const ascending = (rows, place) => rows.every((r, i) => !i || before(place(rows[i - 1]), place(r)));

const CHECK = {
  block: (op, { block: b, transactions: t }, top) => H32.test(b?.hash) && final(b.number, top) && Array.isArray(b.transactions)
    && (op.hash ? b.hash === op.hash : b.number === String(op.height))
    && (op.full ? t?.length === b.transactions.length && t.every((x, i) => x.hash === b.transactions[i] && x.block_hash === b.hash) : t === undefined),
  transaction: (op, t, top) => t.hash === op.hash && final(t.block_number, top) && H32.test(t.block_hash),
  receipt: (op, r, top) => r.transaction_hash === op.hash && final(r.block_number, top) && H32.test(r.block_hash) && Array.isArray(r.logs) && r.logs.every((l) => l.transaction_hash === op.hash && l.block_hash === r.block_hash),
  logs: (op, rows, top) => Array.isArray(rows) && rows.length <= op.limit && ascending(rows, (l) => [n(l.block_number), n(l.log_index)]) && rows.every((l) => final(l.block_number, top) && INT.test(l.log_index)
    && (op.block_hash ? l.block_hash === op.block_hash : n(l.block_number) >= BigInt(op.from) && n(l.block_number) <= BigInt(op.to))
    && (!op.addresses || op.addresses.includes(l.address)) && op.topics.every((t, i) => t === null || t.includes(l.topics[i]))),
  // A movement without a log comes before those of the logs in its transaction.
  transfers: (op, rows, top) => Array.isArray(rows) && rows.length <= op.limit && ascending(rows, (t) => [n(t.block_number), n(t.transaction_index), t.log_index === null ? -1n : n(t.log_index), n(t.sub_index)])
    && rows.every((t) => final(t.block_number, top) && n(t.block_number) >= BigInt(op.from) && n(t.block_number) <= BigInt(op.to) && op.kinds.includes(t.kind) && INT.test(t.amount)
      && t.direction === (t.from === t.to ? "self" : t.from === op.address ? "out" : "in") && (t.from === op.address || t.to === op.address)),
  state: (op, v) => typeof v === "string" && (op.what === "code" ? HEX : op.what === "storage" ? H32 : INT).test(v),
};
/** False when the value answers another question, is out of order or reaches above the checkpoint. */
export function answers(op, value, checkpoint) {
  try {
    if (!value || !("data" in value)) return false;
    const paged = op.kind === "logs" || op.kind === "transfers";
    if (paged ? !(value.next === null || (typeof value.next === "string" && value.next.length > 0 && value.next.length <= 512)) : value.next !== undefined) return false;
    // Only a hash can be absent. A height at or below the checkpoint always has an answer.
    if (value.data === null) return op.hash !== undefined && op.kind !== "logs";
    return CHECK[op.kind](op, value.data, checkpoint.number);
  } catch { return false; }
}

// ---- JSON-RPC: the field names of the chains, whole numbers in canonical hex
const HEXED = new Set(["number", "timestamp", "gas_limit", "gas_used", "base_fee_per_gas", "block_number", "transaction_index", "type", "value", "nonce", "gas_price", "log_index", "cumulative_gas_used", "effective_gas_price", "status"]);
const LEFT_OUT = { base_fee_per_gas: true, status: true };   // not a field before its fork; null would be a claim
const camel = (k) => k.replace(/_([a-z0-9])/g, (_, x) => x.toUpperCase());
export const hex = (v) => "0x" + BigInt(v).toString(16);
const raw = (o, names = {}) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !(v === null && LEFT_OUT[k])).map(([k, v]) => [names[k] ?? camel(k), HEXED.has(k) && v !== null ? hex(v) : v]));
const rpcLog = (l) => ({ ...raw(l), removed: false });
const rpcTransaction = (t) => raw(t, { gas_limit: "gas" });
function rpcReceipt({ status_reason: _, chain_fields, ...r }) {
  return { ...raw(r), logs: r.logs.map(rpcLog), ...Object.fromEntries(Object.entries(chain_fields ?? {}).map(([k, v]) => [k === "gas_used_for_l1" ? "gasUsedForL1" : camel(k), hex(v)])) };
}
export function rpcResult(op, { data }) {
  if (data === null) return null;
  switch (op.kind) {
    case "block": return { ...raw(data.block, { producer: "miner" }), transactions: op.full ? data.transactions.map(rpcTransaction) : data.block.transactions };
    case "transaction": return rpcTransaction(data);
    case "receipt": return rpcReceipt(data);
    case "logs": return data.map(rpcLog);
    default: return op.what === "code" || op.what === "storage" ? data : hex(data);
  }
}
export const restData = (op, { data }) => (op.kind === "block" && data ? data.block : data);

// ---- coverage
/** One question for each coverage method, whose rights decide whether its ranges are shown. Any of them is enough. */
const state = ["eth_getBalance", "eth_getTransactionCount", "eth_getCode", "eth_getStorageAt"].map((method) => ({ kind: "state", method }));
const blocks = (full) => ["eth_getBlockByNumber", "eth_getBlockByHash"].map((method) => ({ kind: "block", method, full }));
const ASKED_AS = Object.freeze({
  headers: blocks(false), bodies: blocks(true), transactions: [{ kind: "transaction", method: "eth_getTransactionByHash" }], receipts: [{ kind: "receipt", method: "eth_getTransactionReceipt" }], logs: [{ kind: "logs", method: "eth_getLogs" }], state,
});
export const askedAs = (method) => ASKED_AS[method] ?? [{ kind: "transfers", method: "transfers" }];
/** Every method that an answer carries: each has to be checked. An absence carries no logs and no transactions of a block. */
export function servedFrom(op, absent = false) {
  switch (op.kind) {
    case "block": return ["headers", "bodies", ...(op.full && !absent ? ["transactions"] : [])];
    case "transaction": return ["transactions"];
    case "receipt": return absent ? ["receipts"] : ["receipts", "logs"];
    case "transfers": return op.kinds.map((k) => "transfers." + k);
    default: return [op.kind];
  }
}
/** Where an answer comes from: [from, to], or null when the source did not say. An absence comes from all of it. */
export function heightsOf(op, { data, height }, top) {
  if (op.height !== undefined) return [op.height, op.height];
  if (op.from !== undefined) return [op.from, op.to];
  if (data === null) return [0, Number(top)];
  const at = op.kind === "block" ? data?.block?.number : op.kind === "logs" ? height : data?.block_number;
  return INT.test(at ?? "") ? [Number(at), Number(at)] : null;
}
/**
 * One method: { ranges, gaps, measured }, or null when they do not fill 0 to `end`. Ranges that no second source
 * has checked are gaps (#1874). Strict by default; whether they may be served with a mark is the owner's decision.
 */
function rowOf(m, end) {
  if (!m || !Array.isArray(m.ranges) || !Array.isArray(m.gaps)) return null;
  const all = [...m.ranges.map(({ from, to }) => ({ from, to, ...(m.measured ? {} : { reason: "not_checked" }) })), ...m.gaps].sort((a, b) => (n(a.from) < n(b.from) ? -1 : 1));
  let at = 0n;
  for (const p of all) { if (n(p.from) !== at || n(p.to) < at) return null; at = n(p.to) + 1n; }
  return at === end + 1n ? { ranges: all.filter((p) => !p.reason), gaps: all.filter((p) => p.reason), measured: m.ranges.length ? m.measured ?? null : null } : null;
}
/** The gaps of `methods` between two heights, or null when the coverage cannot be read. */
export function gapsBetween(coverage, methods, [from, to]) {
  const out = [];
  for (const method of methods) {
    const row = rowOf(coverage?.methods?.[method], n(coverage?.checkpoint?.number));
    if (!row) return null;
    out.push(...row.gaps.filter((g) => n(g.from) <= BigInt(to) && n(g.to) >= BigInt(from)));
  }
  return out;
}
/**
 * The list of the contract, or null when the parts do not fill 0 to the checkpoint.
 * A method that `allowed` refuses is shown as one gap, whatever the store has.
 */
export function coverageList(methods, checkpoint, allowed) {
  const end = BigInt(checkpoint.number), out = [];
  for (const method of COVERAGE_METHODS) {
    if (!allowed(method)) { out.push({ method, status: "none", ranges: [], gaps: [{ from: "0", to: String(end), reason: "no_right" }], measured: null }); continue; }
    const m = rowOf(methods?.[method], end);
    if (!m) return null;
    out.push({ method, status: !m.ranges.length ? "none" : m.gaps.length ? "partial" : "complete", ...m });
  }
  return out;
}
