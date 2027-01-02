// All receipts of a block against its receipts root (#1874). Two blocks of Ethereum's public test chain, and a
// simulated chain read through the HTTPS adapter. Offline.
//   node --no-warnings test/chain-receipts-root.mjs
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { checkReceipts, listRoot, rlp } from "../worker/lib/chain/receipts-root.js";
import { bloomOf, readReceipt } from "../worker/lib/chain/receipt.js";
import { valueDigest } from "../worker/lib/chain/input-trace.js";
import { defineAdapter } from "../worker/lib/chain/interface.js";
import { createChain, createClock } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";
import { receiptsRootOf, rpcReceipt, treeRoot } from "./sim/rpc-records.mjs";
import VECTORS from "./fixtures/receipts-root/execution-apis.json" with { type: "json" };

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700))); };
const clone = (o) => structuredClone(o);
const why = (block, receipts) => { try { const r = checkReceipts(block, receipts); return `ok ${r.receipts}/${r.logs}`; } catch (e) { return e.code ? `${e.code} ${e.detail}` : `THREW ${e.message}`; } };
const valueOf = (h) => ({ number: Number(h.number), hash: h.hash, parentHash: h.parentHash, timestamp: Number(h.timestamp), raw: h });
const typed = (list) => list.map((r) => readReceipt(r, r.transactionHash));

/* ---------- blocks that were not made here ---------- */
for (const v of VECTORS.blocks) {
  const block = valueOf(v.header), rs = typed(v.receipts);
  check(`${v.name}: the receipts are the block's`, why(block, rs) === `ok ${rs.length}/0`, why(block, rs));
  check(`${v.name}: the test's own tree gives the same root`, receiptsRootOf(v.receipts) === v.header.receiptsRoot);
  const other = clone(v.receipts); if (other[0].status == null) other[0].root = "0x" + "1".repeat(64); else other[0].status = "0x1";
  check(`${v.name}: a changed result is found`, why(block, typed(other)) === "malformed receipts_root");
}
check("an empty block has the root every empty block has", listRoot([]) === "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421");
{
  // Sizes where the encoding or the tree changes shape: one byte, 55 and 56 bytes, 16 and 128 entries, short nodes.
  const hex = (b) => Buffer.from(b).toString("hex"), item = (i, len) => Uint8Array.from({ length: len }, (_, k) => (i * 7 + k) & 255);
  const off = [];
  for (const n of [1, 2, 15, 16, 17, 18, 127, 128, 129, 130, 255, 256, 257, 300]) for (const len of [1, 2, 30, 55, 56, 300]) { const v = Array.from({ length: n }, (_, i) => item(i, len)); if (listRoot(v) !== treeRoot(v.map(hex))) off.push([n, len]); }
  check("two implementations give one root for 84 lists of 1 to 300 entries", off.length === 0, off);
  check("the encoding of the yellow paper's examples", hex(rlp([new TextEncoder().encode("cat"), new TextEncoder().encode("dog")])) === "c88363617483646f67" && hex(rlp(new Uint8Array())) === "80" && hex(rlp([])) === "c0" && hex(rlp([[], [[]], [[], [[]]]])) === "c7c0c1c0c3c0c1c0");
}

/* ---------- through the adapter ---------- */
const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20), T0 = 1_700_000_000;
const chain = createChain({ profile: "evm", seed: "root-1874", networkId: "eip155:1", clock: createClock(T0) });
chain.fund(A, 1_000_000n);
for (let n = 1; n <= 6; n++) { chain.mint(A, 9n).transfer(A, B, 2n).transfer(A, B, 2n).transfer(A, B, 2n).pay(A, B, 3n); chain.advance(1); }
chain.finalize(6);
function node(change = (m, r) => r) {
  const ep = createEndpoint(chain, { id: "node" }), sent = [];
  const one = (q) => {
    sent.push(q.method); const a = clone(handleRpc(ep, q)), r = a.result;
    if (r && q.method.startsWith("eth_getBlockBy")) { const raws = chain.transactions(Number(r.number)).map(rpcReceipt); Object.assign(r, { receiptsRoot: receiptsRootOf(raws), gasUsed: raws.length ? raws.at(-1).cumulativeGasUsed : "0x0", miner: B, gasLimit: "0x1c9c380" }); }
    return r ? { ...a, result: change(q.method, r, q.params) ?? r } : a;
  };
  return { sent, ...createHttpsRpcAdapter({ endpointId: "node", readClass: "published", clock: () => T0 * 1000, expected: { networkId: chain.networkId, genesisHash: chain.genesisHash }, transport: { async send(b) { return Array.isArray(b) ? b.map(one) : one(b); } } }) };
}
/** The block and all its receipts, each read by itself: a receipt that is refused alone is not at issue here. */
async function read(change) {
  const { adapter } = node(change), b = await adapter.getBlock({ block: 3 }), rs = [];
  for (const hash of b.value.raw.transactions) { const r = await adapter.getReceipt({ hash }); if (!r.ok) return `single ${r.error.detail}`; rs.push(r.value); }
  return why(b.value, rs);
}
const R = "eth_getTransactionReceipt", at = (i, f) => (m, r) => { if (m === R && r.transactionIndex === "0x" + i) { f(r); r.logsBloom = bloomOf(r.logs); } };
{
  const { adapter } = node(), b = await adapter.getBlock({ block: 3 });
  check("a block names its own header fields", b.ok && b.value.raw.gasUsed === "0x19a28" && b.value.raw.miner === B && b.value.raw.hash === b.value.hash && b.value.raw.transactions.length === 5, b);
  check("five receipts with four events are the block's", (await read()) === "ok 5/4", await read());
  const none = await adapter.getBlock({ block: 0 });
  check("so is none for a block without transactions", why(none.value, []) === "ok 0/0", why(none.value, []));
  const big = "0x" + "0".repeat(63) + "9";
  for (const [name, want, change] of [
    ["changed data, which the filter does not cover", "malformed receipts_root", at(1, (r) => { r.logs[0].data = big; })],
    ["the last event of the block left out, with its filter", "malformed receipts_root", at(3, (r) => { r.logs = []; })],
    ["an event in the middle left out, with its filter", "malformed block_log_sequence", at(1, (r) => { r.logs = []; })],
    ["the first event left out, with its filter", "malformed block_log_sequence", at(0, (r) => { r.logs = []; })],
    ["an event added at the end, with its filter", "malformed receipts_root", at(4, (r) => { const t = r; t.logs = [{ address: A, topics: [], data: "0x", blockHash: r.blockHash, blockNumber: r.blockNumber, transactionHash: r.transactionHash, transactionIndex: r.transactionIndex, logIndex: "0x4" }]; })],
    ["another result", "malformed receipts_root", at(4, (r) => { r.status = "0x0"; })],
    ["the gas of one receipt changed", "malformed receipt_gas", at(2, (r) => { r.gasUsed = "0x1"; })],
    ["another gas in the header", "malformed block_gas", (m, r) => { if (m !== R && r.gasUsed) r.gasUsed = "0x1"; }],
    ["no gas in the header", "malformed block_gas", (m, r) => { if (m !== R) delete r.gasUsed; }],
    ["no root in the header", "unsupported no_receipts_root", (m, r) => { if (m !== R) delete r.receiptsRoot; }],
    ["a receipt type of another network", "unsupported receipt_type", at(4, (r) => { r.type = "0x7e"; })],
    ["the type of one receipt changed", "malformed receipts_root", at(4, (r) => { r.type = "0x2"; })],
  ]) { const got = await read(change); check(`${name} → ${want}`, got === want, got); }

  const all = []; for (const hash of b.value.raw.transactions) all.push((await adapter.getReceipt({ hash })).value);
  const { raw, ...bare } = b.value, next = await adapter.getBlock({ block: 4 });
  for (const [name, got, want] of [
    ["one receipt short", why(b.value, all.slice(0, 4)), "malformed receipt_count"], ["one too many", why(b.value, [...all, all[4]]), "malformed receipt_count"], ["no list", why(b.value, null), "malformed receipt_count"],
    ["two receipts in the other order", why(b.value, [all[1], all[0], ...all.slice(2)]), "malformed foreign_receipt"], ["receipts of another block", why(next.value, all), "malformed foreign_receipt"],
    ["a receipt that names another transaction at the right place", why(b.value, [{ ...all[0], transactionHash: all[1].transactionHash }, ...all.slice(1)]), "malformed foreign_receipt"], ["one that names another place", why(b.value, [...all.slice(0, 4), { ...all[4], transactionIndex: 5 }]), "malformed foreign_receipt"],
    ["a source without its own header", why(bare, all), "unsupported no_receipts_root"], ["the header of another block", why({ ...b.value, raw: next.value.raw }, all), "malformed foreign_header"],
    ["a header without its transactions", why({ ...b.value, raw: { ...raw, transactions: undefined } }, all), "unavailable no_body"],
  ]) check(`${name} → ${want}`, got === want, got);

  const say = (value) => defineAdapter({ id: "x", operations: { async getBlock() { return { value, block: { number: 3, hash: bare.hash } }; } } }).getBlock({ block: 3 });
  check("a source may give no header of its own, but not something else in its place", (await say(bare)).ok && (await say(b.value)).ok && !(await say({ ...bare, raw: null })).ok && !(await say({ ...bare, raw: "0x" })).ok);
  check("an input trace compares what sources have in common: another header field is no other value, another time is", valueDigest(b.value) === valueDigest(bare) && valueDigest({ ...b.value, raw: { ...raw, size: "0x1" } }) === valueDigest(b.value) && valueDigest({ ...b.value, timestamp: 1 }) !== valueDigest(b.value) && valueDigest([{ raw: 1 }]) !== valueDigest([{ raw: 2 }]));
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exitCode = results.every(Boolean) ? 0 : 1;
