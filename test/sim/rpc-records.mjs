// Simulated transactions and receipts as a JSON-RPC node writes them (#1874).
// The bloom filter is computed here on its own, with integers, so the decoder
// in worker/lib/chain/receipt.js is checked against a second implementation.
import { keccak_256 } from "@noble/hashes/sha3.js";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n) => "0x" + BigInt(n).toString(16);
const word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");
const topicAddr = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");

export function bloom(logs) {
  let bits = 0n;
  for (const item of logs.flatMap((l) => [l.address, ...l.topics])) {
    const h = Buffer.from(keccak_256(Buffer.from(item.slice(2), "hex")));
    for (const at of [0, 2, 4]) bits |= 1n << BigInt(h.readUInt16BE(at) % 2048);
  }
  return "0x" + bits.toString(16).padStart(512, "0");
}
const place = (t) => ({ blockHash: t.blockHash, blockNumber: hex(t.blockNumber), transactionIndex: hex(t.transactionIndex) });
export const logTopics = (l) => [TRANSFER_TOPIC, topicAddr(l.from), topicAddr(l.to)];
export const logData = (l) => word(l.amount);

/** A node that deleted a block's body still gives the header; the list is then absent, not empty. */
export const rpcBlock = (b, hashes) => ({ number: hex(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: hex(b.timestamp), ...(hashes ? { transactions: hashes } : {}) });
export const rpcTransaction = (t) => ({ hash: t.hash, ...place(t), from: t.from, to: t.to, value: hex(t.value), nonce: hex(t.nonce), gas: hex(t.gasLimit), gasPrice: "0x59682f00", input: t.input, type: "0x0" });
export function rpcReceipt(t) {
  const logs = t.logs.map((l) => ({ address: l.address, topics: logTopics(l), data: logData(l), ...place(t), transactionHash: t.hash, logIndex: hex(l.logIndex), removed: false }));
  return {
    transactionHash: t.hash, ...place(t), from: t.from, to: t.to, contractAddress: t.contractAddress, status: "0x1", type: "0x0",
    gasUsed: hex(t.gasUsed), cumulativeGasUsed: hex(t.cumulativeGasUsed), effectiveGasPrice: "0x59682f00", logs, logsBloom: bloom(logs),
  };
}

// The receipts root, computed apart from worker/lib/chain/receipts-root.js: the tree grows by one insertion at a
// time, as strings of hex digits, where the other builds it from the whole list.
const even = (h) => (h.length % 2 ? "0" + h : h);
const num = (q) => (BigInt(q) === 0n ? "" : even(BigInt(q).toString(16)));
const kec = (h) => Buffer.from(keccak_256(Buffer.from(h, "hex"))).toString("hex");
const head = (n, base) => (n < 56 ? (base + n).toString(16) : (base + 55 + num(n).length / 2).toString(16) + num(n));
const str = (h) => (h.length === 2 && parseInt(h, 16) < 128 ? h : head(h.length / 2, 128) + h);
const seq = (items) => { const b = items.join(""); return head(b.length / 2, 192) + b; };
const shared = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
function insert(t, key, value) {
  if (!t) return { key, value };
  if (t.kids) { if (t.key) { const n = shared(t.key, key); if (n < t.key.length) return insert({ key: t.key.slice(0, n), kids: { [t.key[n]]: { ...t, key: t.key.slice(n + 1) } } }, key, value); } const rest = key.slice(t.key.length); return { ...t, kids: { ...t.kids, [rest[0]]: insert(t.kids[rest[0]], rest.slice(1), value) } }; }
  const n = shared(t.key, key);
  return { key: key.slice(0, n), kids: { [t.key[n]]: { key: t.key.slice(n + 1), value: t.value }, [key[n]]: { key: key.slice(n + 1), value } } };
}
const path = (k, leaf) => str((k.length % 2 ? (leaf ? "3" : "1") : leaf ? "20" : "00") + k);
const ref = (h) => (h.length < 64 ? h : str(kec(h)));
function write(t) {
  if (!t.kids) return seq([path(t.key, true), str(t.value)]);
  const branch = seq([..."0123456789abcdef"].map((d) => (t.kids[d] ? ref(write(t.kids[d])) : "80")).concat("80"));
  return t.key ? seq([path(t.key, false), ref(branch)]) : branch;
}
export function treeRoot(values) { let t = null; values.forEach((v, i) => { t = insert(t, str(num(i)), v); }); return "0x" + kec(t ? write(t) : "80"); }
export function receiptsRootOf(receipts) {
  return treeRoot(receipts.map((r) => (Number(r.type) ? num(r.type) : "") + seq([
    str(r.status == null ? r.root.slice(2) : num(r.status)), str(num(r.cumulativeGasUsed)), str(r.logsBloom.slice(2)),
    seq(r.logs.map((l) => seq([str(l.address.slice(2)), seq(l.topics.map((x) => str(x.slice(2)))), str(l.data.slice(2))]))),
  ])));
}

/** A signed transaction as it stands in a block, in hex, apart from worker/lib/chain/receipts-root.js. Field lists of EIP-155, 2930, 1559, 4844 and 7702. */
export function signedTransaction(t) {
  const n = (k) => str(num(t[k])), b = (v) => str((v ?? "0x").slice(2)), call = [n("gas"), b(t.to), n("value"), b(t.input)];
  const access = () => seq(t.accessList.map((a) => seq([b(a.address), seq(a.storageKeys.map(b))]))), tip = () => [n("maxPriorityFeePerGas"), n("maxFeePerGas")];
  const signature = ["v", "r", "s"].map(n), start = () => [n("chainId"), n("nonce")];
  return [
    () => seq([n("nonce"), n("gasPrice"), ...call, ...signature]),
    () => "01" + seq([...start(), n("gasPrice"), ...call, access(), ...signature]),
    () => "02" + seq([...start(), ...tip(), ...call, access(), ...signature]),
    () => "03" + seq([...start(), ...tip(), ...call, access(), n("maxFeePerBlobGas"), seq(t.blobVersionedHashes.map(b)), ...signature]),
    () => "04" + seq([...start(), ...tip(), ...call, access(), seq(t.authorizationList.map((a) => seq([str(num(a.chainId)), b(a.address), ...["nonce", "yParity", "r", "s"].map((k) => str(num(a[k])))]))), ...signature]),
  ][Number(t.type)]();
}
export const hashOf = (h) => "0x" + kec(h);
