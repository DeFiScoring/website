// worker/lib/chain/receipts-root.js
// ----------------------------------------------------------------------------
// Are these all receipts of this block, and unchanged? (#1874)
//
// A block header holds `receiptsRoot`, one hash over every receipt of the
// block: status, gas so far, filter, and each event with its address, topics
// and data. So with all receipts at hand a missing or changed event shows,
// which one receipt alone cannot show (receipt.js).
//
// Three things are outside that hash and are checked beside it: the order
// against the header's own list, the event numbers, and the gas of each
// receipt. Outside it and not checked: `from`, `to`, `contractAddress` and
// `effectiveGasPrice`.
//
// The receipts root does not name the transactions. Without them a receipt can
// carry another transaction's hash, and the result says so:
// `transaction_hashes: "unchecked"`. With the full transactions each hash is
// computed again, and the header's `transactionsRoot` from all of them.
//
// Only for a network whose rules are listed here. Others leave receipts out of
// the root or count gas in another way: Polygon's state-sync receipt does both
// and looks like an ordinary one, so a source that hides it would pass.
//
// The header stays the source's word: nothing here computes the block's own
// hash. A source that makes up both is only found by a second source.
//
// Pure: no request is sent. The caller reads the block and the receipts.
// ----------------------------------------------------------------------------
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainError } from "./interface.js";
import { readBody, bloomOf } from "./receipt.js";

const bad = (detail) => new ChainError("malformed", detail);
const isHash = (s) => typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const bytesOf = (hex) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], (b) => parseInt(b, 16));
const hexOf = (bytes) => "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
function join(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A whole number as its shortest bytes; zero has none. */
function numberBytes(n) { const h = BigInt(n).toString(16); return BigInt(n) === 0n ? new Uint8Array() : bytesOf("0x" + (h.length % 2 ? "0" : "") + h); }
/** RLP: bytes, or a list of items. `Encoded` marks an item that is RLP already. */
class Encoded { constructor(bytes) { this.bytes = bytes; } }
export function rlp(item) {
  if (item instanceof Encoded) return item.bytes;
  const list = Array.isArray(item), body = list ? join(item.map(rlp)) : item, base = list ? 0xc0 : 0x80;
  if (!list && body.length === 1 && body[0] < 0x80) return body;
  if (body.length < 56) return join([[base + body.length], body]);
  const size = numberBytes(body.length);
  return join([[base + 55 + size.length], size, body]);
}

/** The root of the Merkle Patricia tree that holds `values` under the RLP of their index. */
export function listRoot(values) {
  const entries = values.map((value, i) => ({ path: [...rlp(numberBytes(i))].flatMap((b) => [b >> 4, b & 15]), value }));
  return hexOf(keccak_256(entries.length ? node(entries, 0) : rlp(new Uint8Array())));
}
function packed(path, leaf) {
  const odd = path.length % 2, flag = (leaf ? 2 : 0) + odd, nibbles = odd ? [flag, ...path] : [flag, 0, ...path];
  return Uint8Array.from({ length: nibbles.length / 2 }, (_, i) => nibbles[2 * i] * 16 + nibbles[2 * i + 1]);
}
function node(entries, depth) {
  if (entries.length === 1) return rlp([packed(entries[0].path.slice(depth), true), entries[0].value]);
  const first = entries[0].path;
  let end = depth;
  while (entries.every((e) => e.path[end] === first[end])) end++;   // no key starts another, so the paths do part
  if (end > depth) return rlp([packed(first.slice(depth, end), false), child(entries, end)]);
  const slots = Array.from({ length: 16 }, (_, n) => entries.filter((e) => e.path[depth] === n));
  return rlp([...slots.map((s) => (s.length ? child(s, depth + 1) : new Uint8Array())), new Uint8Array()]);
}
/** A node of 32 bytes or more is named by its hash, a shorter one stands there itself. */
function child(entries, depth) { const n = node(entries, depth); return n.length < 32 ? new Encoded(n) : keccak_256(n); }

// Networks with Ethereum's rules for both roots. Add one only with its own check against real blocks.
const NETWORKS = Object.freeze(["eip155:1"]);
const known = (type, detail) => { if (!(type >= 0 && type <= 4)) throw new ChainError("unsupported", detail); return type; };   // another type may have other fields
const typed = (type, fields) => (type ? join([[type], rlp(fields)]) : rlp(fields));

/** One receipt as the tree holds it. */
function receiptLeaf(r) {
  const result = r.status === null ? bytesOf(r.raw.root) : r.status === "success" ? Uint8Array.of(1) : new Uint8Array();
  return typed(known(r.type, "receipt_type"), [result, numberBytes(r.cumulativeGasUsed), bytesOf(bloomOf(r.logs)), r.logs.map((l) => [bytesOf(l.address), l.topics.map(bytesOf), bytesOf(l.data)])]);
}

/** One signed transaction as the tree holds it, from the node's own record. Its hash is the hash of these bytes. */
function transactionLeaf({ type, raw: t }) {
  const n = (v) => { if (typeof v !== "string" || !/^0x[0-9a-f]+$/i.test(v)) throw bad("transaction"); return numberBytes(v); };
  const b = (v) => { if (typeof v !== "string" || !/^0x([0-9a-f]{2})*$/i.test(v)) throw bad("transaction"); return bytesOf(v); };
  const to = t.to == null ? new Uint8Array() : b(t.to), call = [n(t.gas), to, n(t.value), b(t.input)], end = [n(t.yParity ?? t.v), n(t.r), n(t.s)];
  if (known(type, "transaction_type") === 0) return rlp([n(t.nonce), n(t.gasPrice), ...call, n(t.v), n(t.r), n(t.s)]);
  const access = t.accessList.map((a) => [b(a.address), a.storageKeys.map(b)]);
  const fee = type === 1 ? [n(t.gasPrice)] : [n(t.maxPriorityFeePerGas), n(t.maxFeePerGas)];
  const more = type === 3 ? [n(t.maxFeePerBlobGas), t.blobVersionedHashes.map(b)]
    : type === 4 ? [t.authorizationList.map((a) => [n(a.chainId), b(a.address), n(a.nonce), n(a.yParity), n(a.r), n(a.s)])] : [];
  return typed(type, [n(t.chainId), n(t.nonce), ...fee, ...call, access, ...more, ...end]);
}

/**
 * checkReceipts({ networkId, block, receipts, transactions })
 *   networkId     the network the source was verified for; one without listed rules is refused
 *   block         the value of getBlock, with the node's own header in `raw`
 *   receipts      the values of getReceipt for every transaction of the block, in order
 *   transactions  the values of getTransaction for the same, or left out
 * Returns { receipts, logs, transaction_hashes }: how many of each the block
 * has, and "checked" or "unchecked". Without transactions it is "unchecked":
 * the events are the block's, but which transaction made them is the source's
 * word. Throws a ChainError: malformed when they are not the block's,
 * unsupported when this cannot be told.
 */
export function checkReceipts({ networkId, block, receipts, transactions = null } = {}) {
  if (!NETWORKS.includes(networkId)) throw new ChainError("unsupported", "network_rules");
  try { return check(block, receipts, transactions); }
  catch (e) { throw e instanceof ChainError ? e : bad("record"); }   // a field that is not there is a record that cannot be read
}

function check(block, receipts, transactions) {
  const header = block?.raw;
  if (!header || !isHash(header.receiptsRoot)) throw new ChainError("unsupported", "no_receipts_root");
  if (!same(header.hash, block.hash) || Number(header.number) !== block.number) throw bad("foreign_header");
  const body = readBody(header.transactions);
  if (!Array.isArray(receipts) || receipts.length !== body.length) throw bad("receipt_count");
  const leaves = receipts.map(receiptLeaf);   // first: of a receipt type this does not know, it says nothing
  const placed = (x, i) => same(x.blockHash, block.hash) && x.blockNumber === block.number && x.transactionIndex === i;
  let logs = 0, gas = 0n;
  receipts.forEach((r, i) => {
    if (!same(r.transactionHash, body[i]) || !placed(r, i)) throw bad("foreign_receipt");
    for (const l of r.logs) if (l.logIndex !== logs++) throw bad("block_log_sequence");
    gas += BigInt(r.gasUsed);
    if (gas !== BigInt(r.cumulativeGasUsed)) throw bad("receipt_gas");
  });
  if (!/^0x[0-9a-f]+$/i.test(header.gasUsed ?? "") || BigInt(header.gasUsed) !== gas) throw bad("block_gas");
  if (!same(listRoot(leaves), header.receiptsRoot)) throw bad("receipts_root");
  if (transactions !== null) checkTransactions(header, body, transactions, placed);
  return { receipts: receipts.length, logs, transaction_hashes: transactions === null ? "unchecked" : "checked" };
}

function checkTransactions(header, body, transactions, placed) {
  if (!isHash(header.transactionsRoot)) throw new ChainError("unsupported", "no_transactions_root");
  if (!Array.isArray(transactions) || transactions.length !== body.length) throw bad("transaction_count");
  const leaves = transactions.map(transactionLeaf);
  transactions.forEach((t, i) => {
    if (!same(t.hash, body[i]) || !placed(t, i)) throw bad("foreign_transaction");
    if (!same(hexOf(keccak_256(leaves[i])), body[i])) throw bad("transaction_hash");
  });
  if (!same(listRoot(leaves), header.transactionsRoot)) throw bad("transactions_root");
}
