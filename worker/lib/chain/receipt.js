// worker/lib/chain/receipt.js
// ----------------------------------------------------------------------------
// Transactions and receipts as a node gives them over JSON-RPC (#1874), read
// into the typed records of interface.js. A record has two parts: the fields
// every source gives in one form, and `raw`, the node's own answer unchanged,
// for a reader that needs the RPC shape. Scoring reads the first part only.
//
// Nothing here sends a request. What needs a second answer (is the block the
// canonical one, does its list name this transaction) is checked by the caller.
//
// A receipt's events are checked against its own bloom filter and numbering.
// That finds a wrong address or topic, and a hole between two events. It cannot
// find changed `data`, which the filter does not cover, nor a missing first or
// last event whose address and topics all occur in the events that are left.
// The numbers of all receipts of a block start at 0 without a hole, so those
// show a missing first event; the header's `receiptsRoot` shows all three.
// Neither is checked here.
// ----------------------------------------------------------------------------
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainError } from "./interface.js";

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,63})$/i;
const bad = (detail) => new ChainError("malformed", detail);
const low = (s) => s.toLowerCase();
const same = (a, b) => typeof a === "string" && typeof b === "string" && low(a) === low(b);
const bytes = (n) => (s) => typeof s === "string" && new RegExp(`^0x[0-9a-f]{${2 * n}}$`, "i").test(s);
const isHash = bytes(32), isAddress = bytes(20), isBloom = bytes(256);
const isData = (s) => typeof s === "string" && /^0x([0-9a-f]{2})*$/i.test(s);

function amount(v, name) { if (typeof v !== "string" || !QUANTITY.test(v)) throw bad(name); return BigInt(v).toString(); }
function whole(v, name) { const n = Number(amount(v, name)); if (!Number.isSafeInteger(n)) throw bad(name); return n; }
const optional = (v, read, name) => (v == null ? null : read(v, name));
/** The record's type. Before the Berlin fork there was one type, and a node may leave it out. */
const typeOf = (raw) => (raw.type == null ? 0 : whole(raw.type, "type"));
function address(v, name) { if (!isAddress(v)) throw bad(name); return low(v); }

/** The 2048-bit filter over the addresses and topics of events, as block headers and receipts carry it. */
export function bloomOf(logs) {
  const out = new Uint8Array(256);
  const add = (hex) => {
    const h = keccak_256(Uint8Array.from(hex.slice(2).match(/../g), (b) => parseInt(b, 16)));
    for (const i of [0, 2, 4]) { const bit = ((h[i] << 8) | h[i + 1]) & 2047; out[255 - (bit >> 3)] |= 1 << (bit & 7); }
  };
  for (const l of logs) { add(l.address); l.topics.forEach(add); }
  return "0x" + Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Where a transaction sits. `null` is what a node says of one it does not know, has not mined or has deleted: none of them is an absence. */
function place(raw, hash, field) {
  if (raw === null) throw new ChainError("unavailable", "not_found");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("transaction");
  if (!same(raw[field], hash)) throw bad("foreign_transaction");
  if (raw.blockHash === null) throw new ChainError("unavailable", "pending");
  if (!isHash(raw.blockHash)) throw bad("block_hash");
  return { blockNumber: whole(raw.blockNumber, "block_number"), blockHash: low(raw.blockHash), transactionIndex: whole(raw.transactionIndex, "transaction_index") };
}

export function readTransaction(raw, hash) {
  const at = place(raw, hash, "hash");
  if (!isData(raw.input)) throw bad("input");
  return {
    hash: low(hash), ...at, type: typeOf(raw), from: address(raw.from, "from"), to: optional(raw.to, address, "to"),   // null: it creates a contract
    value: amount(raw.value, "value"), nonce: whole(raw.nonce, "nonce"), gasLimit: amount(raw.gas, "gas"), input: low(raw.input), raw,
  };
}

export function readReceipt(raw, hash) {
  const at = place(raw, hash, "transactionHash");
  // Before the Byzantium fork a receipt had a state root and did not say whether the transaction succeeded.
  const status = raw.status === "0x1" ? "success" : raw.status === "0x0" ? "reverted" : raw.status == null && isHash(raw.root) ? null : undefined;
  if (status === undefined) throw bad("status");
  if (!Array.isArray(raw.logs)) throw bad("logs");
  let previous = null;
  const logs = raw.logs.map((l) => {
    if (!l || typeof l !== "object" || !isAddress(l.address) || !Array.isArray(l.topics) || l.topics.length > 4 || !l.topics.every(isHash) || !isData(l.data)) throw bad("log");
    if (l.removed === true) throw new ChainError("unavailable", "log_removed");  // its block was replaced
    if (!same(l.transactionHash, hash) || !same(l.blockHash, at.blockHash) || whole(l.blockNumber, "log") !== at.blockNumber || whole(l.transactionIndex, "log") !== at.transactionIndex) throw bad("foreign_log");
    const logIndex = whole(l.logIndex, "log");
    if (previous !== null && logIndex !== previous + 1) throw bad("log_sequence");
    previous = logIndex;
    return { blockNumber: at.blockNumber, blockHash: at.blockHash, logIndex, address: low(l.address), topics: l.topics.map(low), data: low(l.data) };
  });
  if (status === "reverted" && logs.length) throw bad("logs_of_a_reverted_transaction");
  if (!isBloom(raw.logsBloom) || !same(raw.logsBloom, bloomOf(logs))) throw bad("logs_bloom");
  return {
    transactionHash: low(hash), ...at, type: typeOf(raw), from: address(raw.from, "from"), to: optional(raw.to, address, "to"), contractAddress: optional(raw.contractAddress, address, "contract_address"),
    status, gasUsed: amount(raw.gasUsed, "gas_used"), cumulativeGasUsed: amount(raw.cumulativeGasUsed, "cumulative_gas_used"), effectiveGasPrice: optional(raw.effectiveGasPrice, amount, "effective_gas_price"),
    logs, raw,
  };
}

/** The transaction hashes of a block, in order. */
export function readBody(list) {
  if (list == null) throw new ChainError("unavailable", "no_body");
  if (!Array.isArray(list) || !list.every(isHash)) throw bad("transactions");
  const out = list.map(low);
  if (new Set(out).size !== out.length) throw bad("transactions");
  return out;
}
