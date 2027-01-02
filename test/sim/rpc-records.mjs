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

export const rpcTransaction = (t) => ({ hash: t.hash, ...place(t), from: t.from, to: t.to, value: hex(t.value), nonce: hex(t.nonce), gas: hex(t.gasLimit), gasPrice: "0x59682f00", input: t.input, type: "0x0" });
export function rpcReceipt(t) {
  const logs = t.logs.map((l) => ({ address: l.address, topics: logTopics(l), data: logData(l), ...place(t), transactionHash: t.hash, logIndex: hex(l.logIndex), removed: false }));
  return {
    transactionHash: t.hash, ...place(t), from: t.from, to: t.to, contractAddress: t.contractAddress, status: "0x1", type: "0x0",
    gasUsed: hex(t.gasUsed), cumulativeGasUsed: hex(t.cumulativeGasUsed), effectiveGasPrice: "0x59682f00", logs, logsBloom: bloom(logs),
  };
}
