// Measures the two ways to lay out the Chain History index (#1880) on an invented chain.
//   node tools/history/index-bench.mjs [blocks]
// Object reads and bytes are exact for this data. Times are those of this computer with a
// store in memory: they say nothing about R2. Nothing is fetched and nothing is written.
import { appendBlocks, emptyManifest } from "./index-build.mjs";
import { createReader } from "./index-read.mjs";
import * as W from "../../test/fixtures/history-index-world.mjs";

const BLOCKS = Number(process.argv[2] ?? 2000), CALLS = 1000, ME = { scope: "bench", entitlement: 1 };
const user = (i) => "0x" + (i + 1).toString(16).padStart(40, "0"), r = W.random(1880), many = 5000;
// Half of the transfers touch one busy address. The rest is spread over 5,000 addresses.
const plan = () => Array.from({ length: 10 }, () => ({ from: user(r(many)), to: W.COIN, input: "0x01", logs: [W.erc20(W.COIN, r(2) ? W.BUSY : user(r(many)), user(r(many)), String(1 + r(1e6)))] }));
const world = W.createWorld({ plan }), blocks = world.blocks(0, BLOCKS - 1), txs = world.txs(0, BLOCKS - 1);
const pick = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const queries = {
  "transfers, ordinary address": (x) => x.transfers("1", ME, { address: user(r(many)) }),
  "transfers, busy address": (x) => x.transfers("1", ME, { address: W.BUSY, from: r(BLOCKS) }),
  "logs of one contract, 100 blocks": (x) => { const from = r(BLOCKS - 100); return x.logs("1", ME, { addresses: [W.COIN], from, to: from + 99 }); },
  "transaction by hash": (x) => x.transaction("1", txs[r(txs.length)].hash),
};
const at = (list, q) => list[Math.min(list.length - 1, Math.floor(q * list.length))];
const rows = [], sizes = [];
for (const covering of [true, false]) {
  const layout = covering ? "row under each key" : "row stored once", store = W.memoryStore();
  let manifest = emptyManifest({ chain: "1", generation: "gen_1", covering });
  for (let i = 0; i < blocks.length; i += 100) manifest = await appendBlocks({ store, manifest, blocks: blocks.slice(i, i + 100) });
  sizes.push({ layout, runs: manifest.runs.length, "index MB": (manifest.runs.reduce((a, x) => a + x.bytes, 0) / 1e6).toFixed(1), "manifest bytes": JSON.stringify(manifest).length });
  for (const [query, ask] of Object.entries(queries)) for (const state of ["cold", "warm"]) {
    const cache = state === "warm" ? new Map() : null, reader = createReader({ store, current: async () => manifest, secret: "bench", clock: () => 0, cache });
    if (cache) for (const _ of pick(CALLS, String)) await ask(reader);
    store.count.gets = store.count.bytes = 0;
    const ms = [];
    for (const _ of pick(CALLS, String)) { const t = performance.now(); await ask(reader); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b);
    rows.push({ layout, query, state, "reads / 1,000 calls": store.count.gets, "MB / 1,000 calls": (store.count.bytes / 1e6).toFixed(1), "p50 ms": at(ms, 0.5).toFixed(2), "p95 ms": at(ms, 0.95).toFixed(2) });
  }
}
console.log(`${BLOCKS} blocks, ${txs.length} transactions, ${CALLS} calls each, in-memory store, no compression`);
console.table(sizes); console.table(rows);
