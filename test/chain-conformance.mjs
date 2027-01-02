// Chain adapter conformance kit (#205).
//
// Exported so every adapter runs the same assertions unchanged: the
// managed-provider adapter (on #199 replay data), the simulator adapter
// (#206), the scoped HTTPS adapter (#212) and the connector (#213).
//
//   import { runConformance } from "./chain-conformance.mjs";
//   const results = await runConformance({ name, adapter, fixture, failing });
//
// `fixture` describes what the adapter's backing data holds:
//   { network: { networkId, genesisHash },
//     head: { number, hash }, finalized?: { number, hash },
//     block: { number, hash, parentHash, byHash?: false },
//     account?: { address, balanceAtBlock: "<decimal>", nonceAtBlock: <int>, atBlock: <number> },
//     contract?: { address, code, slot, word, emptyAddress, atBlock },
//     transaction?: { hash, block, index, logs: <count> },
//     logs?: { fromBlock, toBlock, count } }
// `failing` (optional) is the same adapter over a transport that fails every
// call; it must produce closed-set errors, never a value.
//
// Run directly (`node test/chain-conformance.mjs`) it checks itself against
// an in-memory stub adapter, including a stub that misbehaves.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { OPERATIONS, ERROR_CODES, defineAdapter, ChainError } from "../worker/lib/chain/interface.js";

export async function runConformance({ name, adapter, fixture, failing = null }) {
  const out = [];
  const check = (label, cond, detail) => out.push({ name: `${name}: ${label}`, ok: !!cond, detail });
  const envelopeOk = (r) => r && typeof r.ok === "boolean" && r.endpointId === adapter.id && r.attemptId && Number.isFinite(r.observedAt);
  const pinned = (r) => r.ok && r.block && Number.isSafeInteger(r.block.number) && typeof r.block.hash === "string" && r.block.hash;

  // Shape: exactly the read-only operation set, nothing else callable.
  const keys = Object.keys(adapter).filter((k) => typeof adapter[k] === "function" && k !== "supports");
  check("exposes exactly the typed operation set", keys.sort().join() === Object.keys(OPERATIONS).sort().join(), keys);

  const id = await adapter.identifyNetwork({});
  check("identifyNetwork returns the network id and genesis",
    envelopeOk(id) && id.ok && id.value.networkId === fixture.network.networkId && id.value.genesisHash === fixture.network.genesisHash, id);

  const head = await adapter.getHead({ tag: "latest" });
  check("getHead(latest) is pinned and matches the fixture head",
    pinned(head) && head.value.number === fixture.head.number && head.value.hash === fixture.head.hash && head.finality === "latest", head);

  if (fixture.finalized) {
    const fin = await adapter.getHead({ tag: "finalized" });
    check("getHead(finalized) is pinned, tagged finalized and not above latest",
      pinned(fin) && fin.finality === "finalized" && fin.value.number === fixture.finalized.number && fin.value.number <= head.value.number, fin);
  }

  const blk = await adapter.getBlock({ block: fixture.block.number });
  check("getBlock(number) returns number, hash and parent hash",
    pinned(blk) && blk.value.hash === fixture.block.hash && blk.value.parentHash === fixture.block.parentHash, blk);
  const byHash = await adapter.getBlock({ blockHash: fixture.block.hash });
  // A source that cannot look a block up by its hash says so (fixture.block.byHash: false).
  if (fixture.block.byHash === false) check("getBlock(hash) → unsupported", !byHash.ok && byHash.error.code === "unsupported" && !("value" in byHash), byHash);
  else check("getBlock(hash) agrees with getBlock(number)", pinned(byHash) && byHash.value.number === fixture.block.number, byHash);

  if (fixture.account) {
    const a = fixture.account;
    const bal = await adapter.getBalanceAt({ address: a.address, block: a.atBlock });
    check("getBalanceAt is a decimal string pinned to the requested block",
      pinned(bal) && bal.value === a.balanceAtBlock && bal.block.number === a.atBlock && bal.finality === "at_block", bal);
    const nonce = await adapter.getNonceAt({ address: a.address, block: a.atBlock });
    check("getNonceAt is an integer pinned to the requested block", pinned(nonce) && nonce.value === a.nonceAtBlock, nonce);
  }
  if (fixture.contract) {
    const c = fixture.contract;
    const code = await adapter.getCodeAt({ address: c.address, block: c.atBlock });
    check("getCodeAt returns the code pinned to the requested block", pinned(code) && code.value.code === c.code && code.block.number === c.atBlock && code.finality === "at_block", code);
    const none = await adapter.getCodeAt({ address: c.emptyAddress, block: c.atBlock });
    check("getCodeAt says `none` where there is no code, never an empty string", pinned(none) && none.value.none === true && !("code" in none.value), none);
    const word = await adapter.getStorageAt({ address: c.address, slot: c.slot, block: c.atBlock });
    check("getStorageAt returns the whole word pinned to the requested block", pinned(word) && word.value === c.word && word.block.number === c.atBlock, word);
  }
  if (fixture.transaction) {
    const t = fixture.transaction;
    const body = await adapter.getBlockTransactions({ block: t.block });
    check("getBlockTransactions lists the transaction at its place", pinned(body) && body.block.number === t.block && body.value[t.index] === t.hash, body);
    const [tx, rc] = [await adapter.getTransaction({ hash: t.hash }), await adapter.getReceipt({ hash: t.hash })];
    for (const [op, r, field] of [["getTransaction", tx, "hash"], ["getReceipt", rc, "transactionHash"]]) {
      check(`${op} is pinned to the block that has the transaction, and keeps the source's record apart`,
        pinned(r) && r.block.number === t.block && r.value[field] === t.hash && r.value.transactionIndex === t.index && r.value.blockHash === r.block.hash && typeof r.value.raw === "object", r);
    }
    check("getReceipt has every event of the transaction", rc.ok && rc.value.logs.length === t.logs, rc);
    for (const op of ["getTransaction", "getReceipt"]) {
      const none = await adapter[op]({ hash: "0x" + "de".repeat(32) });
      check(`${op} of an unknown transaction → unavailable, not an absence`, !none.ok && none.error.code === "unavailable" && !("value" in none), none);
    }
  }
  if (fixture.logs) {
    const logs = await adapter.getLogs({ fromBlock: fixture.logs.fromBlock, toBlock: fixture.logs.toBlock });
    check("getLogs returns pinned logs with block identity", pinned(logs) && logs.value.length === fixture.logs.count, logs);
  }

  if (adapter.supports("getFeeData")) {
    const fee = await adapter.getFeeData({});
    check("getFeeData gives decimal strings, or null for a priority fee the source does not have, and names the head",
      pinned(fee) && fee.finality === "latest" && /^[0-9]+$/.test(fee.value.gasPrice) && (fee.value.maxPriorityFeePerGas === null || /^[0-9]+$/.test(fee.value.maxPriorityFeePerGas)) && fee.block.hash === fixture.head.hash, fee);
  }

  // Unsupported operations answer `unsupported`, never an empty value.
  for (const op of Object.keys(OPERATIONS)) {
    if (adapter.supports(op)) continue;
    const req = op === "getHead" ? { tag: "latest" } : op === "getLogs" ? { fromBlock: 0, toBlock: 0 }
      : { address: "x", to: "x", data: "", slot: "0", hash: "x", block: 0 };
    const r = await adapter[op](req);
    check(`${op} (not implemented) → unsupported`, !r.ok && r.error.code === "unsupported" && !("value" in r), r);
  }

  // Invalid requests are refused before reaching the source.
  const bad = await adapter.getLogs({ fromBlock: 10, toBlock: 2 });
  check("an invalid request is refused as malformed", !bad.ok && bad.error.code === "malformed", bad);

  // Every failure is a closed-set error with no value.
  if (failing) {
    for (const [op, req] of [["identifyNetwork", {}], ["getHead", { tag: "latest" }], ["getBlock", { block: fixture.block.number }], ["getFeeData", {}],
      ...(fixture.account ? [["getBalanceAt", { address: fixture.account.address, block: fixture.account.atBlock }]] : [])]) {
      if (!failing.supports(op)) continue;
      const r = await failing[op](req);
      check(`${op} on a failing transport → closed error, never 0/[]/null`,
        !r.ok && ERROR_CODES.includes(r.error.code) && !("value" in r), r);
    }
  }
  return out;
}

// ---- self-test against stub adapters --------------------------------------------
const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const results = [];
  const record = (rs) => { for (const r of rs) { results.push(r); console.log((r.ok ? "PASS  " : "FAIL  ") + r.name + (r.ok ? "" : "  →  " + JSON.stringify(r.detail))); } };
  const check = (name, ok, detail) => record([{ name, ok: !!ok, detail }]);

  const H = (n) => "h" + String(n).padStart(4, "0");
  const fixture = {
    network: { networkId: "stub:1", genesisHash: H(0) },
    head: { number: 20, hash: H(20) }, finalized: { number: 12, hash: H(12) },
    block: { number: 7, hash: H(7), parentHash: H(6) },
    account: { address: "acct-1", balanceAtBlock: "1000", nonceAtBlock: 3, atBlock: 7 },
  };
  const at = (n) => ({ number: n, hash: H(n) });
  const stubOps = (transport) => ({
    async identifyNetwork() { transport(); return { value: { ...fixture.network } }; },
    async getHead({ tag }) { transport(); const b = tag === "finalized" ? at(12) : at(20); return { value: b, block: b, finality: tag }; },
    async getBlock(r) { transport(); const n = r.block ?? Number(r.blockHash.slice(1)); return { value: { ...at(n), parentHash: H(n - 1), timestamp: 1000 + n }, block: at(n), finality: "at_block" }; },
    async getBalanceAt(r) { transport(); return { value: r.block === 7 ? "1000" : "0", block: at(r.block), finality: "at_block" }; },
    async getFeeData() { transport(); return { value: { gasPrice: "12", maxPriorityFeePerGas: null }, block: at(20), finality: "latest" }; },
    async getNonceAt() { transport(); return { value: 3, block: at(7), finality: "at_block" }; },
  });
  const stub = defineAdapter({ id: "stub:ok", operations: stubOps(() => {}) });
  const failingStub = defineAdapter({ id: "stub:ok", operations: stubOps(() => { throw new ChainError("timeout", "stub"); }) });
  record(await runConformance({ name: "stub adapter", adapter: stub, fixture, failing: failingStub }));

  // The interface refuses write-capable or unknown operations at load time.
  let refused = null;
  try { defineAdapter({ id: "stub:write", operations: { getHead: async () => ({}), sendRawTransaction: async () => ({}) } }); }
  catch (e) { refused = e.message; }
  check("defineAdapter refuses an operation outside the read-only set (sendRawTransaction)", /sendRawTransaction/.test(refused || ""), refused);
  for (const op of ["eth_sendTransaction", "debug_traceTransaction", "admin_peers", "subscribeMempool", "sign"]) {
    let threw = false;
    try { defineAdapter({ id: "stub:" + op, operations: { [op]: async () => ({}) } }); } catch { threw = true; }
    check(`defineAdapter refuses ${op}`, threw, null);
  }

  // A misbehaving source can never leak a zero, empty or unpinned value.
  const liar = defineAdapter({ id: "stub:liar", operations: {
    async getHead() { return { value: { number: 5, hash: "h5" } }; },            // not pinned
    async getBalanceAt() { return { value: 0, block: at(1) }; },                  // number, not decimal string
    async getNonceAt() { return { value: null, block: at(1) }; },                 // null
    async getFeeData(r) { return { value: { gasPrice: r.as, maxPriorityFeePerGas: r.tip ?? null }, block: at(1) }; },
    async getLogs() { return { value: null, block: at(1) }; },                    // null instead of []
    async getBlock() { throw new Error("socket hang up"); },                       // raw throw
    async identifyNetwork() { return { value: { networkId: "", genesisHash: "x" } }; },
  } });
  const cases = [
    ["unpinned head", await liar.getHead({ tag: "latest" }), "malformed"],
    ["numeric zero balance", await liar.getBalanceAt({ address: "a", block: 1 }), "malformed"],
    ["null nonce", await liar.getNonceAt({ address: "a", block: 1 }), "malformed"],
    ["missing fee", await liar.getFeeData({}), "malformed"],
    ["numeric zero fee", await liar.getFeeData({ as: 0 }), "malformed"],
    ["hexadecimal fee", await liar.getFeeData({ as: "0x5" }), "malformed"],
    ["numeric priority fee", await liar.getFeeData({ as: "5", tip: 1 }), "malformed"],
    ["null logs", await liar.getLogs({ fromBlock: 1, toBlock: 1 }), "malformed"],
    ["raw exception", await liar.getBlock({ block: 1 }), "unavailable"],
    ["empty network id", await liar.identifyNetwork({}), "malformed"],
  ];
  for (const [label, r, code] of cases) {
    check(`a misbehaving source (${label}) yields ${code}, not a value`, !r.ok && r.error.code === code && !("value" in r), r);
  }
  let badCode = false;
  try { new ChainError("not_found"); } catch { badCode = true; }
  check("the error set is closed (an unknown code cannot be constructed)", badCode, null);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
