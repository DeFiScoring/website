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
// receipt. `from`, `to`, `contractAddress` and `effectiveGasPrice` are outside
// it too and stay the source's word. So does the header: nothing here computes
// the block's own hash, and a source that makes up both is only found by a
// second source.
//
// Ethereum's rules. Another network may leave receipts out of the root or count
// their gas in another way (Polygon's state-sync receipt does both), so a
// refusal there does not show that the source is wrong.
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

/** One receipt as the tree holds it. Ethereum's types 0 to 4; another type may have other fields, so it is refused. */
function encoded(r) {
  const type = r.raw.type == null ? 0 : /^0x[0-9a-f]{1,2}$/i.test(r.raw.type) ? Number(r.raw.type) : NaN;
  if (!(type >= 0 && type <= 4)) throw new ChainError("unsupported", "receipt_type");
  const result = r.status === null ? bytesOf(r.raw.root) : r.status === "success" ? Uint8Array.of(1) : new Uint8Array();
  const body = rlp([result, numberBytes(r.cumulativeGasUsed), bytesOf(bloomOf(r.logs)), r.logs.map((l) => [bytesOf(l.address), l.topics.map(bytesOf), bytesOf(l.data)])]);
  return type ? join([[type], body]) : body;
}

/**
 * checkReceipts(block, receipts)
 *   block     the value of getBlock, with the node's own header in `raw`
 *   receipts  the values of getReceipt for every transaction of the block, in order
 * Returns { receipts, logs }: how many of each the block has. Throws a
 * ChainError: malformed when they are not the block's receipts, unsupported
 * when this cannot be told.
 */
export function checkReceipts(block, receipts) {
  const header = block?.raw;
  if (!header || !isHash(header.receiptsRoot)) throw new ChainError("unsupported", "no_receipts_root");
  if (!same(header.hash, block.hash)) throw bad("foreign_header");
  const body = readBody(header.transactions);
  if (!Array.isArray(receipts) || receipts.length !== body.length) throw bad("receipt_count");
  const leaves = receipts.map(encoded);   // first: of a receipt type this does not know, it says nothing
  let logs = 0, gas = 0n;
  receipts.forEach((r, i) => {
    if (!same(r?.transactionHash, body[i]) || !same(r.blockHash, block.hash) || r.blockNumber !== block.number || r.transactionIndex !== i) throw bad("foreign_receipt");
    for (const l of r.logs) if (l.logIndex !== logs++) throw bad("block_log_sequence");
    gas += BigInt(r.gasUsed);
    if (gas !== BigInt(r.cumulativeGasUsed)) throw bad("receipt_gas");
  });
  if (!/^0x[0-9a-f]+$/i.test(header.gasUsed ?? "") || BigInt(header.gasUsed) !== gas) throw bad("block_gas");
  if (!same(listRoot(leaves), header.receiptsRoot)) throw bad("receipts_root");
  return { receipts: receipts.length, logs };
}
