// Transactions, receipts and the history an endpoint can answer for (#1874).
// Offline: a simulated chain and scripted JSON-RPC answers, with a fixed clock.
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { createStrictReader, classifyFailure } from "../worker/lib/chain/strict-gateway.js";
import { bloomOf } from "../worker/lib/chain/receipt.js";
import { COVERAGE_METHODS, checkCoverage, coveredAdapter, covers, floorOf } from "../worker/lib/chain/coverage.js";
import { probe } from "../worker/lib/chain/enrollment.js";
import { capabilityFor, defineAdapter, OPERATIONS } from "../worker/lib/chain/interface.js";
import { CAPABILITIES } from "../worker/lib/provider-registry.js";
import * as iface from "../worker/lib/chain/interface.js";
import { createChain, createClock } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";
import { bloom } from "./sim/rpc-records.mjs";
import { keccak_256 } from "@noble/hashes/sha3.js";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900))); };
const clone = (o) => JSON.parse(JSON.stringify(o));
const refused = (r, code, detail) => !r.ok && r.error.code === code && (detail === undefined || r.error.detail === detail) && !("value" in r);

// One token event, one payment and one deployment in most blocks, for 40 blocks.
const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20), T0 = 1_700_000_000;
const SLOT = "0x" + "0".repeat(63) + "1", WORD = "0x" + "0".repeat(63) + "7", CODE = "0x6001", AT = "0x" + "c0".repeat(20);
const makeChainOf = () => {
  const c = createChain({ profile: "evm", seed: "history-1874", networkId: "eip155:1", clock: createClock(T0) });
  c.fund(A, 1_000_000n);
  for (let n = 1; n <= 40; n++) { c.mint(A, 5n).transfer(A, B, 2n).pay(A, B, 3n); if (n === 1) c.deploy(AT, CODE).store(AT, SLOT, WORD); c.advance(1); }
  return c.finalize(36);
};
const chain = makeChainOf();
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
let now = T0 * 1000;
/** An HTTPS adapter over a simulated node. `mutate(method, result, params)` may change what the node says. */
function https(opts = {}, { mutate = (m, r) => r, readClass = "published", chain: c = chain } = {}) {
  const ep = createEndpoint(c, { id: "node", ...opts }), sent = [];
  const one = (q) => { sent.push(q.method); const a = handleRpc(ep, q); return "result" in a ? { ...a, result: mutate(q.method, clone(a.result), q.params) } : a; };
  const transport = { async send(b) { return Array.isArray(b) ? b.map(one).reverse() : one(b); } };   // a batch is answered in reverse order
  return { ep, sent, ...createHttpsRpcAdapter({ endpointId: "node", expected, readClass, transport, clock: () => now }) };
}
const sim = (opts = {}) => createSimulator205Adapter(iface, createEndpoint(chain, { id: "sim", ...opts }), { expected });
const tx = (n, i = 0) => chain.transactions(n)[i];

// ---- the bloom filter -----------------------------------------------------------
{
  // go-ethereum's own test vector: 100 strings, and the hash of the filter they give.
  const items = Array.from({ length: 100 }, (_, i) => "0x" + Buffer.from(`xxxxxxxxxx data ${i} yyyyyyyyyyyyyy`).toString("hex"));
  const filter = bloomOf([{ address: items[0], topics: items.slice(1) }]);
  check("the filter equals go-ethereum's test vector", Buffer.from(keccak_256(Buffer.from(filter.slice(2), "hex"))).toString("hex") === "c8d3ca65cdb4874300a9e39475508f23ed6da09fdbc487f89a2dcf50b09eb263", filter.slice(0, 40));
  check("no events give an empty filter, and the simulator's own filter agrees", /^0x0{512}$/.test(bloomOf([])) && bloom([{ address: A, topics: [WORD] }]) === bloomOf([{ address: A, topics: [WORD] }]));
}

// ---- the same answers from two sources ---------------------------------------------
{
  const { adapter } = https(), s = sim();
  for (const [op, req] of [["getBlockTransactions", { block: 1 }], ["getBlockTransactions", { blockHash: chain.blockByNumber(9).hash }], ["getBlockTransactions", { block: 0 }],
    ...[0, 1, 2, 3].flatMap((i) => [["getTransaction", { hash: tx(1, i).hash }], ["getReceipt", { hash: tx(1, i).hash }]])]) {
    const [a, b] = [await adapter[op](req), await s[op](req)];
    check(`${op} ${JSON.stringify(req).slice(0, 24)}: HTTPS and simulator agree`, a.ok && b.ok && JSON.stringify(a.value) === JSON.stringify(b.value) && a.block.hash === b.block.hash, { a, b });
  }
  const empty = await adapter.getBlockTransactions({ block: 0 });
  check("a block without transactions is an empty list", empty.ok && empty.value.length === 0, empty);
  const made = await adapter.getReceipt({ hash: tx(1, 3).hash }), pay = await adapter.getTransaction({ hash: tx(2, 2).hash });
  check("a contract creation has no recipient and names the contract", made.ok && made.value.to === null && made.value.contractAddress === AT, made);
  check("amounts are decimal strings; the node's own record stays apart and unchanged", pay.value.value === "3" && pay.value.raw.value === "0x3" && pay.value.nonce === 1 && pay.value.raw.nonce === "0x1", pay);
  const upper = await adapter.getReceipt({ hash: "0x" + tx(2).hash.slice(2).toUpperCase() });
  check("a hash in capitals finds the same receipt", upper.ok && upper.value.transactionHash === tx(2).hash, upper);
}

// ---- answers that must not be believed ------------------------------------------------
{
  const other = tx(3).hash, h = (c) => "0x" + c.repeat(64);
  const on = (method, change, opts, more) => https(opts, { ...more, mutate: (m, r, p) => (m === method && r ? change(r, p) ?? r : r) }).adapter;
  const R = "eth_getTransactionReceipt", X = "eth_getTransactionByHash", want = tx(2).hash;
  const rc = (change, more) => on(R, change, {}, more).getReceipt({ hash: want });
  const tr = (change, more) => on(X, change, {}, more).getTransaction({ hash: want });
  for (const [name, r, code, detail] of [
    ["receipt of another transaction", await rc((r) => { r.transactionHash = other; }), "malformed", "foreign_transaction"],
    ["another transaction", await tr((r) => { r.hash = other; }), "malformed", "foreign_transaction"],
    ["receipt without its event", await rc((r) => { r.logs = []; }), "malformed", "logs_bloom"],
    ["receipt with an altered event topic", await rc((r) => { r.logs[0].topics[1] = h("1"); }), "malformed", "logs_bloom"],
    ["receipt with an added event", await rc((r) => { r.logs.push({ ...r.logs[0], address: A, logIndex: "0x1" }); }), "malformed", "logs_bloom"],
    ["receipt with a gap in the event numbers", await rc((r) => { r.logs.push({ ...r.logs[0], logIndex: "0x2" }); }), "malformed", "log_sequence"],
    ["receipt with the same event twice", await rc((r) => { r.logs.push(r.logs[0]); }), "malformed", "log_sequence"],
    ["receipt with no event list", await rc((r) => { r.logs = null; }), "malformed", "logs"],
    ["receipt with no filter", await rc((r) => { delete r.logsBloom; }), "malformed", "logs_bloom"],
    ["receipt with a removed event", await rc((r) => { r.logs[0].removed = true; }), "unavailable", "log_removed"],
    ["receipt with an event of another transaction", await rc((r) => { r.logs[0].transactionHash = other; }), "malformed", "foreign_log"],
    ["receipt with an event of another block", await rc((r) => { r.logs[0].blockHash = h("1"); }), "malformed", "foreign_log"],
    ["receipt whose event has another transaction index", await rc((r) => { r.logs[0].transactionIndex = "0x1"; }), "malformed", "foreign_log"],
    ["reverted receipt with events", await rc((r) => { r.status = "0x0"; }), "malformed", "logs_of_a_reverted_transaction"],
    ["receipt with no status and no state root", await rc((r) => { delete r.status; }), "malformed", "status"],
    ["receipt with an unknown status", await rc((r) => { r.status = "0x2"; }), "malformed", "status"],
    ["receipt with a fee that is no quantity", await rc((r) => { r.gasUsed = "0x"; }), "malformed", "gas_used"],
    ["receipt at another index of its block", await rc((r) => { r.transactionIndex = "0x1"; r.logs[0].transactionIndex = "0x1"; }), "malformed", "transaction_index"],
    ["transaction at another index of its block", await tr((r) => { r.transactionIndex = "0x7"; }), "malformed", "transaction_index"],
    ["transaction with an empty amount", await tr((r) => { r.value = "0x"; }), "malformed", "value"],
    ["transaction whose block was replaced", await tr((r) => { r.blockHash = h("1"); }), "unavailable", "not_canonical"],
    ["receipt whose block was replaced", await rc((r) => { r.blockHash = h("1"); r.logs[0].blockHash = h("1"); }, { readClass: "interactive" }), "unavailable", "not_canonical"],
    ["transaction that is not mined", await tr((r) => { r.blockHash = null; r.blockNumber = null; }), "unavailable", "pending"],
    ["empty answer for a receipt", await rc(() => "0x"), "malformed", "transaction"],
    ["a block whose list names a transaction twice", await on("eth_getBlockByNumber", (r) => { if (r.transactions?.[1]) r.transactions[1] = r.transactions[0]; }).getReceipt({ hash: want }), "malformed", "transactions"],
  ]) check(`${name} → ${code} (${detail}), no value`, refused(r, code, detail), r);

  for (const op of ["getTransaction", "getReceipt"]) {
    const a = https(), none = await a.adapter[op]({ hash: h("9") }), before = a.sent.length, short = await a.adapter[op]({ hash: "0x12" });
    check(`${op}: a null answer is unavailable, not an absence; a short hash is not sent`, refused(none, "unavailable", "not_found") && refused(short, "malformed", "hash") && a.sent.length === before, { none, short });
  }
  const above = await https().adapter.getReceipt({ hash: tx(39).hash }), live = await https({}, { readClass: "interactive" }).adapter.getReceipt({ hash: tx(39).hash });
  check("a receipt above the final block is refused for published data, and readable live", refused(above, "unavailable", "beyond_finalized") && live.ok, { above, live });
  // What one receipt cannot show, as chain-interface.md says. Three events with one address and the same topics.
  const three = (keep, data) => rc((r) => { const e = r.logs[0]; r.logs = [0, 1, 2].map((i) => ({ ...e, logIndex: "0x" + i.toString(16) })).filter((_, i) => keep.includes(i)); if (data) r.logs[0].data = data; });
  const [all3, noFirst, noLast, noMiddle, changed] = [await three([0, 1, 2]), await three([1, 2]), await three([0, 1]), await three([0, 2]), await three([0, 1, 2], "0x" + "0".repeat(63) + "9")];
  check("the limit is as documented: a hole is found; a missing first or last twin and changed data are not", all3.ok && noFirst.ok && noLast.ok && changed.ok && refused(noMiddle, "malformed", "log_sequence"), { noFirst, noLast, noMiddle, changed });
  const old = await rc((r) => { delete r.status; r.root = h("5"); });
  check("a receipt from before the Byzantium fork has an unknown status, not a failure", old.ok && old.value.status === null, old);
  const gone = await on("eth_getLogs", (r) => { r[0].removed = true; }).getLogs({ fromBlock: 2, toBlock: 3 });
  check("a removed event in a log read refuses the whole read", refused(gone, "unavailable", "log_removed"), gone);

  // Two events with the same address and topics: the filter cannot tell one from two. This is the known limit.
  const twin = createChain({ profile: "evm", seed: "history-1874", networkId: "eip155:1", clock: createClock(T0) });
  check("the limit is as documented: a last event that repeats an earlier one is not missed by the filter", bloomOf([{ address: A, topics: [WORD] }, { address: A, topics: [WORD] }]) === bloomOf([{ address: A, topics: [WORD] }]) && twin.genesisHash !== undefined);

  // A replaced block: what was true before is not served after.
  const c = makeChainOf(), was = c.transactions(39)[0].hash, live2 = https({}, { readClass: "interactive", chain: c });
  const first = await live2.adapter.getReceipt({ hash: was });
  c.reorg(2);
  check("after a reorganisation the old transaction is unavailable", first.ok && refused(await live2.adapter.getReceipt({ hash: was }), "unavailable", "not_found"));

  // The interface itself compares the record with the request, whatever the source did.
  const good = (await https().adapter.getReceipt({ hash: want }));
  const liar = (value, block = good.block) => defineAdapter({ id: "liar", operations: { async getReceipt() { return { value, block }; } } }).getReceipt({ hash: want });
  check("the interface refuses a record of another transaction or block from any source",
    (await liar(good.value)).ok && refused(await liar({ ...good.value, transactionHash: other }), "malformed", "record_outside_request") && refused(await liar(good.value, { number: 2, hash: h("1") }), "malformed", "record_outside_request")
    && refused(await liar({ ...good.value, raw: undefined }), "malformed"));
}

// ---- history per method ---------------------------------------------------------------
const evidence = { source: "second-source", locator: "fixture:history-1874" };
/** A vector per method at block n, with the answer taken from the simulated chain itself. */
function vectorsAt(n, only = Object.keys(COVERAGE_METHODS)) {
  const b = chain.blockByNumber(n), t = tx(n, 1), v = (method, op, request, expect) => ({ method, op, block: n, hash: b.hash, request, expect, evidence });
  const log = b.logs[1];
  return [
    v("headers", "getBlock", { block: n }, { number: n, hash: b.hash, parentHash: b.parentHash }),
    v("bodies", "getBlockTransactions", { block: n }, chain.transactions(n).map((x) => x.hash)),
    v("transactions", "getTransaction", { hash: t.hash }, { hash: t.hash, transactionIndex: 1, input: t.input }),
    v("receipts", "getReceipt", { hash: t.hash }, { transactionHash: t.hash, status: "success", logs: [{ logIndex: 1, address: log.address }] }),
    v("logs", "getLogs", { fromBlock: n, toBlock: n }, b.logs.map((l) => ({ logIndex: l.logIndex, from: l.from, to: l.to, amount: l.amount }))),
    v("state", "getBalanceAt", { address: A, block: n }, chain.nativeBalance(A, n)),
    v("calls", "callAt", { to: chain.token.address, data: "0x18160ddd", block: n }, "0x" + BigInt(chain.tokenCall("totalSupply", [], n)).toString(16).padStart(64, "0")),
  ].filter((x) => only.includes(x.method));
}
const RANGE = { from: 1, to: 36 }, EVERY = [1, 6, 11, 16, 21, 26, 31, 36], RULES = { range: RANGE, maxGap: 5, ttlMs: 1000 };
const run = (node, over = {}) => node.control.checkCoverage({ ...RULES, vectors: EVERY.flatMap((n) => vectorsAt(n)), ...over });
const spans = (m) => m.intervals.map((i) => [i.from, i.to].join("-")).join(" ");
const holesOf = (m) => m.holes.map((i) => `${i.from}-${i.to} ${i.reason}`).join("; ");
{
  const node = https(), c = await run(node);
  check("a node with the whole history is qualified for every method", Object.values(c.methods).every((m) => m.state === "qualified" && spans(m) === "1-36" && !m.holes.length), c.methods);
  check("the result names its points, their hashes and their independent evidence, and says it is a sample", c.methods.state.points.length === 8 && c.methods.state.points.every((p) => p.hash === chain.blockByNumber(p.block).hash && p.evidence.source === "second-source") && c.methods.state.intervals[0].basis === "sampled" && Object.isFrozen(c.methods.state.intervals[0]));
  await node.control.probeCapabilities({ archiveBlock: 1 });
  const row = () => node.control.capabilityRows().find((r) => r.capability === "archive");
  check("the registry row takes its first block from the checked history", row().state === "verified" && row().earliest_block === 1, row());
  now += 1000;
  check("an expired check gives no first block", row().earliest_block === null && covers(c, "state", 5, 5, now).reason === "expired");
  now -= 1000;
  const bare = https();
  await bare.control.probeCapabilities({ archiveBlock: 1 });
  check("one old balance gives no first block", bare.control.capabilities.archive === true && bare.control.capabilities.archive_probe_block === 1 && bare.control.capabilityRows().every((r) => r.earliest_block === null), bare.control.capabilityRows());
}
{
  // State is pruned below block 20, receipts and bodies are not.
  const node = https({ holes: { state: [[0, 19]], calls: [[0, 19]] } }), c = await run(node), s = c.methods.state;
  check("pruned state with available receipts: each method has its own history", ["headers", "bodies", "transactions", "receipts", "logs"].every((m) => c.methods[m].state === "qualified") && ["state", "calls"].every((m) => c.methods[m].state === "partial" && spans(c.methods[m]) === "21-36"), c.methods);
  check("the hole goes up to the first point that was answered, not to a guess", holesOf(s) === "1-20 unavailable:rpc_-32000" && floorOf(c, "state", now) === 21 && floorOf(c, "receipts", now) === 1, s);
  const held = coveredAdapter(node.adapter, { coverage: () => node.control.coverage, clock: () => now }), before = node.sent.length;
  const old = await held.getBalanceAt({ address: A, block: 20 });
  check("a read outside the history is refused and not sent", refused(old, "unavailable", "coverage:outside_coverage") && node.sent.length === before, old);
  const [ok, receipt] = [await held.getBalanceAt({ address: A, block: 23 }), await held.getReceipt({ hash: tx(5).hash })];
  check("state inside it, and a receipt from before it, are served", ok.ok && ok.value === chain.nativeBalance(A, 23) && receipt.ok && receipt.block.number === 5, { ok, receipt });
}
{
  // A provider with gaps in the middle.
  const node = https({ holes: { receipts: [[14, 18]], logs: [[14, 18]] } }), c = await run(node), held = coveredAdapter(node.adapter, { coverage: () => c, clock: () => now });
  check("a gap in the middle splits the history", spans(c.methods.receipts) === "1-11 21-36" && holesOf(c.methods.receipts) === "12-20 unavailable:not_found" && c.methods.bodies.state === "qualified", c.methods.receipts);
  const [inGap, across, left] = [await held.getReceipt({ hash: tx(12).hash }), await held.getLogs({ fromBlock: 10, toBlock: 22 }), await held.getLogs({ fromBlock: 2, toBlock: 11 })];
  check("a receipt that exists but lies in the gap is withheld, and so is a log range across it", refused(inGap, "unavailable", "coverage:outside_coverage") && refused(across, "unavailable", "coverage:outside_coverage") && left.ok && left.value.length === 20, { inGap, across, left: left.ok });
  check("the first block of a split history is that of its last part", floorOf(c, "receipts", now) === 21);
}
{
  // Empty is not unavailable: a node that answers [] for deleted logs is wrong, not incomplete.
  const silent = https({}, { mutate: (m, r, p) => (m === "eth_getLogs" && Number(p[0].fromBlock) < 10 ? [] : r) }), c = await run(silent);
  check("an empty list where events are known withdraws the method for every block", c.methods.logs.state === "mismatch" && !c.methods.logs.intervals.length && holesOf(c.methods.logs) === "1-36 mismatch" && c.methods.receipts.state === "qualified", c.methods.logs);
  check("and no log read is served", refused(await coveredAdapter(silent.adapter, { coverage: () => c, clock: () => now }).getLogs({ fromBlock: 30, toBlock: 31 }), "unavailable", "coverage:mismatch"));
  const cut = https({}, { mutate: (m, r, p) => (m === "eth_getLogs" && Number(p[0].fromBlock) === 21 ? r.slice(0, 1) : r) });
  check("a truncated log list is a mismatch", (await run(cut)).methods.logs.state === "mismatch");
  const zero = https({}, { mutate: (m, r, p) => (m === "eth_getBalance" && p[1] === "0x1" ? "0x0" : r) });
  check("a zero balance at the first block, where one is known, is a mismatch", (await run(zero)).methods.state.state === "mismatch");
  const broken = https({}, { mutate: (m, r, p) => (m === "eth_getBalance" && p[1] === "0x1" ? "0x" : r) }), b = await run(broken);
  check("a malformed answer withdraws the method too", b.methods.state.state === "mismatch" && holesOf(b.methods.state) === "1-36 malformed", b.methods.state);
  const H = "0x" + "9".repeat(64), liar = defineAdapter({ id: "node", operations: { async getBalanceAt({ block }) { return { value: chain.nativeBalance(A, block), block: { number: block, hash: block === 16 ? H : chain.blockByNumber(block).hash } }; } } });
  const moved = await checkCoverage({ ...RULES, adapter: liar, now, vectors: EVERY.flatMap((n) => vectorsAt(n, ["state"])) });
  check("the right value from a block with another hash is a mismatch", moved.methods.state.state === "mismatch" && moved.methods.state.points.find((p) => p.block === 16).result === "mismatch", moved.methods.state);
  const fork = await run(https({ divergeFrom: 30 }));
  check("a node on another branch is a mismatch for its headers", fork.methods.headers.state === "mismatch", fork.methods.headers);
  const none = await run(https({ capabilities: { receipts: false } }));
  check("a method the node does not have gives no history", none.methods.receipts.state === "none" && holesOf(none.methods.receipts) === "1-36 unsupported:rpc_-32601", none.methods.receipts);
}
{
  const at = (blocks, more) => run(https(), { vectors: blocks.flatMap((n) => vectorsAt(n, ["receipts"])), ...more });
  const sparse = await at([1, 6, 26, 31, 36]), top = await at([6, 11]), one = await at([36]), un = await at([]);
  check("points that lie too far apart are not joined", holesOf(sparse.methods.receipts) === "7-25 sample_too_sparse" && spans(sparse.methods.receipts) === "1-6 26-36", sparse.methods.receipts);
  check("what lies before the first and after the last point is not claimed", holesOf(top.methods.receipts) === "1-5 not_checked; 12-36 not_checked" && floorOf(top, "receipts", now) === null, top.methods.receipts);
  check("one point covers one block", spans(one.methods.receipts) === "36-36" && covers(one, "receipts", 35, 36, now).reason === "outside_coverage" && covers(one, "receipts", 36, 36, now).ok);
  check("no points: not checked, and nothing is served", un.methods.receipts.state === "not_checked" && covers(un, "receipts", 36, 36, now).reason === "not_checked" && covers(null, "receipts", 1, 1, now).reason === "not_checked");
  const epoch = await at(EVERY, { epochs: [14] }), both = await at([...EVERY, 13, 14], { epochs: [14] }), side = await at([...EVERY, 14], { epochs: [14] });
  check("a boundary must be checked on both sides", holesOf(epoch.methods.receipts) === "12-15 boundary_not_checked" && both.methods.receipts.state === "qualified" && holesOf(side.methods.receipts) === "12-13 boundary_not_checked", [epoch.methods.receipts.holes, side.methods.receipts.holes]);
  const mixed = { ...vectorsAt(16, ["state"])[0], op: "getCodeAt", request: { address: AT, block: 16 }, expect: { code: CODE } };
  const partly = await run(https({}, { mutate: (m, r) => (m === "eth_getCode" ? "0x" : r) }), { vectors: [...EVERY.flatMap((n) => vectorsAt(n, ["state"])), mixed] });
  check("a block passes only when all its checks pass", partly.methods.state.state === "mismatch", partly.methods.state);
}
{
  // What a vector must be.
  const v = vectorsAt(5, ["state"])[0], L = vectorsAt(5, ["logs"])[0];
  for (const [name, bad, why] of [
    ["an empty expected answer", { ...v, expect: "0" }, "empty_vector"], ["an empty list", { ...L, expect: [] }, "empty_vector"], ["zero as a word", { ...v, op: "getStorageAt", request: { address: AT, slot: SLOT, block: 5 }, expect: "0x" + "0".repeat(64) }, "empty_vector"],
    ["no code", { ...v, op: "getCodeAt", request: { address: AT, block: 5 }, expect: { none: true } }, "empty_vector"],
    ["evidence from the endpoint itself", { ...v, evidence: { source: "node", locator: "x" } }, "evidence_not_independent"], ["no evidence", { ...v, evidence: undefined }, "no_evidence"], ["no block hash", { ...v, hash: "" }, "no_block_hash"],
    ["an operation of another method", { ...v, op: "getLogs" }, "method"], ["a block outside the range", { ...v, block: 40 }, "outside_range"], ["a request for another block", { ...v, request: { ...v.request, block: 6 } }, "request_block"],
    ["a log request over more blocks", { ...L, request: { fromBlock: 4, toBlock: 5 } }, "request_block"], ["an invalid request", { ...v, request: { block: 5 } }, "request"],
  ]) {
    const node = https(), e = await run(node, { vectors: [bad] }).catch((x) => x);
    check(`a check with ${name} does not start`, e instanceof TypeError && e.message.endsWith(": " + why) && node.sent.length === 0, String(e));
  }
  for (const [name, over] of [["sample distance", { maxGap: undefined }], ["lifetime", { ttlMs: undefined }], ["range", { range: { from: 9, to: 2 } }]]) check(`a check without a valid ${name} does not start`, (await run(https(), over).catch((x) => x)) instanceof TypeError);
  const node = https();
  await run(node);
  await run(node, { maxGap: undefined }).catch(() => {});
  check("a check that could not finish leaves no earlier one in force", node.control.coverage === null);
  let broken = false;
  const later = https({}, { mutate: (m, r) => (broken && m === "eth_blockNumber" ? "0x" : broken && m === "eth_getBlockByNumber" ? {} : r) });
  await later.control.probeCapabilities({ archiveBlock: 1 }); await run(later);
  const had = later.control.coverage !== null; broken = true;
  const failed = await later.control.probeCapabilities({ archiveBlock: 1 }).catch((x) => x);
  check("a capability check that failed withdraws the checked history", had && failed instanceof Error && later.control.coverage === null, { had, failed: String(failed) });
  const down = https({ errorRate: 1 }), d = await run(down);
  check("a node that is down gives no history", Object.values(d.methods).every((m) => m.state === "none"), d.methods);
}

// ---- who may use it -------------------------------------------------------------------
{
  check("no router can serve the new reads: the registry does not know their capabilities yet", ["getBlockTransactions", "getTransaction", "getReceipt"].every((op) => OPERATIONS[op] && !CAPABILITIES.includes(capabilityFor(op, {}))));
  const node = https({ holes: { state: [[0, 19]] } }), c = await run(node);
  const ask = (capabilities, coverage, at = now) => probe(node.adapter, { chain: { expected_network_id: expected.networkId, expected_genesis_hash: expected.genesisHash }, capabilities, coverage, now: at }).then((r) => r.capabilities);
  const archive = (earliest_block) => [{ capability: "archive", earliest_block }], logs = [{ capability: "logs", earliest_block: 1, max_log_range: 10 }];
  const [bare, whole, floor, foreign, expired] = [await ask(archive(25), null), await ask(archive(1), c), await ask(archive(21), c), await ask(archive(21), { ...c, endpoint_id: "other" }), await ask(archive(21), c, now + 1000)];
  check("enrollment: one old balance does not verify an archive", bare.archive.code === "coverage:not_checked" && !bare.archive.ok, bare);
  check("enrollment: an archive is verified from the block its history reaches, and not before", floor.archive.ok && !whole.archive.ok, { whole, floor });
  check("enrollment: another endpoint's check, or an expired one, does not count", foreign.archive.code === "coverage:not_checked" && expired.archive.code === "coverage:expired", { foreign, expired });
  // The chain goes on: a check holds for the blocks that became final since, until it expires.
  const grown = makeChainOf(), g = https({}, { chain: grown }), gc = await run(g), first = [{ capability: "archive", earliest_block: 1 }, { capability: "logs", earliest_block: 1, max_log_range: 10 }];
  const enrol = (coverage) => probe(g.adapter, { chain: { expected_network_id: expected.networkId, expected_genesis_hash: expected.genesisHash }, capabilities: first, coverage, now }).then((r) => r.capabilities);
  const then = await enrol(gc); grown.finalize(37); const next = await enrol(gc); grown.advance(20); grown.finalize(55); const far = await enrol(gc);
  check("enrollment: a check still counts after the next final block, and after many", [then, next, far].every((r) => r.archive.ok && r.logs.ok), { then, next, far });
  const was = await run(g), edge = await g.control.checkCoverage({ ...RULES, range: { from: 1, to: 50 }, vectors: [...EVERY, 40].flatMap((n) => vectorsAt(n, ["state"])), maxGap: 5 });
  const stale = await enrol(was), headless = await enrol({ ...gc, finalized: null }), atGap = await enrol({ ...gc, finalized: 41 }), past = await enrol({ ...gc, finalized: 42 });
  check("enrollment: a check whose range ended long before the final block of then says nothing about now", stale.archive.code === "coverage:range_end_not_recent" && stale.logs.code === "coverage:range_end_not_recent" && headless.archive.code === "coverage:range_end_not_recent" && gc.finalized === 36 && atGap.archive.ok && !past.archive.ok, { stale, headless, atGap, past });
  check("enrollment: nor one that did not reach the end of its range", (await enrol(edge)).archive.code === "coverage:outside_coverage");
  const B2 = await coveredAdapter(node.adapter, { coverage: () => ({ ...c, endpoint_id: "other" }), clock: () => now }).getBalanceAt({ address: A, block: 30 });
  check("an adapter is not served on another endpoint's check", refused(B2, "unavailable", "coverage:not_checked"), B2);
  const [l0, l1, l2] = [await ask(logs, null), await ask(logs, c), await ask([{ capability: "logs", max_log_range: 10 }], null)];
  check("enrollment: logs with a first block need the same check; logs without one do not claim a history", l0.logs.code === "coverage:not_checked" && l1.logs.ok && l2.logs.ok, { l0, l1, l2 });

  const reader = createStrictReader({ adapter: coveredAdapter(node.adapter, { coverage: () => c, clock: () => now }), network: "ethereum", sleep: async () => {} });
  const [got, out] = [await reader.read("getReceipt", { hash: tx(2).hash }), await reader.read("getBalanceAt", { address: A, block: 3 })];
  check("the strict reader serves a receipt, and calls a hole incomplete history without trying again", got.ok && out.failure_class === "incomplete_history" && out.attempts === 1 && classifyFailure({ code: "unavailable", detail: "not_found" }) === "incomplete_history", { got: got.ok, out });
}

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exitCode = results.every(Boolean) ? 0 : 1;
