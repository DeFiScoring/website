// Code and storage reads at a block, and what they say about a contract (#1721,
// #505, #506): the HTTPS adapter over the fixture chain, checked
// against the simulator's own answers, then wrong and missing answers.
// Synthetic data only, and no connection is made.
import { sha3_256, keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as iface from "../worker/lib/chain/interface.js";
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { EIP1967_SLOTS, addressInWord, codeHash, deploymentFields, readContractState } from "../worker/lib/chain/contract-state.js";
import { FIELD_SPECS, PROXY_PATTERNS, deploymentState, validateDeployment } from "../worker/lib/deployment-evidence.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";
import { runConformance } from "./chain-conformance.mjs";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1200)}`); };

const at = (b) => "0x" + b.repeat(20), PROXY = at("a1"), IMPL = at("b2"), NEXT = at("b3"), ADMIN = at("c3"), BEACON = at("d4"), VIA = at("a2"), PLAIN = at("e5"), EMPTY = at("f6");
const word = (a) => "0x" + "0".repeat(24) + a.slice(2), ZERO = "0x" + "0".repeat(64);
const CODE = { proxy: "0x60016001", impl: "0x6002600255", next: "0x6003", plain: "0x6004" };
const keccak = (hex) => bytesToHex(keccak_256(hexToBytes(hex.slice(2))));

/* ---------- constants, against the values in the standard ---------- */
check("the three slots are the ones EIP-1967 publishes", JSON.stringify(EIP1967_SLOTS) === JSON.stringify({
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
}), EIP1967_SLOTS);
check("the hash is keccak-256, not SHA3-256", codeHash({ code: "0x00" }).value === "bc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a" && codeHash({ code: "0x00" }).value !== bytesToHex(sha3_256(new Uint8Array(1))));

/* ---------- a chain with an upgrade in the middle ---------- */
const chain = createChain({ profile: "evm", seed: "contract-state" });
for (const [a, c] of [[PROXY, CODE.proxy], [VIA, CODE.proxy], [IMPL, CODE.impl], [NEXT, CODE.next], [PLAIN, CODE.plain], [BEACON, CODE.plain]]) chain.deploy(a, c);
chain.store(PROXY, EIP1967_SLOTS.implementation, word(IMPL)).store(PROXY, EIP1967_SLOTS.admin, word(ADMIN)).store(VIA, EIP1967_SLOTS.beacon, word(BEACON));
chain.advance(3);
chain.store(PROXY, EIP1967_SLOTS.implementation, word(NEXT)); chain.advance(1);   // block 4: the upgrade
chain.advance(6); chain.finalize(8);
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const ref = (n) => ({ number: n, hash: chain.blockByNumber(n).hash });

/** The HTTPS adapter over the shim. `edit(request, response)` replaces an answer; `seen` lists the methods. */
function rig({ readClass = "published", edit, endpoint = {}, id = "own-a" } = {}) {
  const ep = createEndpoint(chain, { id, ...endpoint }), seen = [];
  const one = (q) => { seen.push(q.method); const r = handleRpc(ep, q); return edit?.(q, r) || r; };
  // The fixture token is the only contract the simulator can call, so a beacon answers here.
  const beacon = (q) => (q.method === "eth_call" && q.params[0].to === BEACON ? { jsonrpc: "2.0", id: q.id, result: word(IMPL) } : one(q));
  const { adapter } = createHttpsRpcAdapter({ endpointId: id, expected, readClass, clock: () => 1_700_000_000_000, transport: { async send(b) { return Array.isArray(b) ? b.map(beacon) : beacon(b); } } });
  return { ep, seen, adapter, read: (op, req) => adapter[op](req) };
}
const state = (r, address, n = 8, over = {}) => readContractState({ read: r.read, chainId: chain.networkId, address, block: ref(n), finality: "finalized", ...over });

/* ---------- the shared kit, for the adapter and the simulator ---------- */
const kitFixture = {
  network: expected, head: ref(chain.head.number), finalized: ref(8), block: { ...ref(5), parentHash: ref(4).hash },
  contract: { address: PROXY, code: CODE.proxy, slot: EIP1967_SLOTS.implementation, word: word(IMPL), emptyAddress: EMPTY, atBlock: 3 },
};
for (const [name, adapter] of [["https-rpc", rig({ readClass: "interactive" }).adapter], ["simulator", createSimulator205Adapter(iface, createEndpoint(chain, { id: "sim" }), { expected })]]) {
  for (const r of await runConformance({ name, adapter, fixture: kitFixture })) check("#205 kit — " + r.name, r.ok, r.detail);
}

/* ---------- the two reads ---------- */
{
  const r = rig(), bad = [];
  const slot = { address: PROXY, slot: EIP1967_SLOTS.implementation };
  const [before, after, byHash] = [await r.read("getStorageAt", { ...slot, block: 3 }), await r.read("getStorageAt", { ...slot, block: 4 }), await r.read("getStorageAt", { ...slot, blockHash: ref(3).hash })];
  check("the same slot gives the old value before an upgrade and the new one after", before.value === word(IMPL) && after.value === word(NEXT) && byHash.value === before.value && byHash.block.number === 3, { before, after, byHash });
  const empty = await r.read("getStorageAt", { address: PLAIN, slot: EIP1967_SLOTS.admin, block: 5 });
  check("an empty slot is an answer: a whole word of zeros", empty.ok && empty.value === ZERO, empty);
  for (const n of [9, 99]) bad.push(await r.read("getCodeAt", { address: PROXY, block: n }), await r.read("getStorageAt", { ...slot, block: n }));
  check("a published reader refuses both above the finalized block", bad.every((x) => !x.ok && ["beyond_finalized", "beyond_head"].includes(x.error.detail)), bad);
  const sent = r.seen.length, asked = [await r.read("getStorageAt", { address: PROXY, slot: "0x1", block: 3 }), await r.read("getStorageAt", { address: PROXY, block: 3 }), await r.read("getCodeAt", { address: "0x1", block: 3 }), await r.read("getCodeAt", { address: PROXY })];
  check("a slot, address or block that is not one is refused before anything is sent", asked.every((x) => !x.ok && x.error.code === "malformed") && r.seen.length === sent, { asked, seen: r.seen.slice(sent) });
}
for (const [method, op, wrong] of [["eth_getCode", "getCodeAt", [null, "", "0x0", "0xzz", 5, {}]], ["eth_getStorageAt", "getStorageAt", [null, "", "0x", "0x0", ZERO + "00", 0, ZERO.slice(0, -1) + "g"]]]) {
  const got = [];
  for (const result of wrong) got.push(await rig({ edit: (q) => q.method === method && { jsonrpc: "2.0", id: q.id, result } }).read(op, { address: PROXY, slot: EIP1967_SLOTS.admin, block: 3 }));
  check(`${op}: an answer of another form is malformed, never "nothing there"`, got.every((x) => !x.ok && x.error.code === "malformed" && !("value" in x)), got);
}
{
  const pruned = rig({ endpoint: { earliestBlock: 6 } }), wrong = rig({ endpoint: { wrongNetwork: true } });
  const got = [await pruned.read("getCodeAt", { address: PROXY, block: 3 }), await wrong.read("getCodeAt", { address: PROXY, block: 3 }), await wrong.read("getStorageAt", { address: PROXY, slot: ZERO, block: 3 })];
  check("a pruned node and a node of another network give no code and no word", got.map((x) => x.error?.code).join() === "unavailable,wrong_network,wrong_network" && !wrong.seen.includes("eth_getCode") && !wrong.seen.includes("eth_getStorageAt"), got);
  // A reorg while the node answers.
  const live = createChain({ profile: "evm", seed: "contract-state-reorg" });
  live.deploy(PROXY, CODE.proxy); live.advance(5);
  const ep = createEndpoint(live, { id: "r" });
  const { adapter } = createHttpsRpcAdapter({ endpointId: "r", readClass: "interactive", expected: { networkId: live.networkId, genesisHash: live.genesisHash },
    transport: { async send(b) { const one = (q) => { const r = handleRpc(ep, q); if (q.method === "eth_getCode") live.reorg(2); return r; }; return Array.isArray(b) ? b.map(one) : one(b); } } });
  const moved = await adapter.getCodeAt({ address: PROXY, block: 5 });
  check("a block replaced while the code is read makes the read fail", !moved.ok && moved.error.detail === "reorged_during_read", moved);
}

/* ---------- what a contract is ---------- */
{
  const s = await state(rig(), PROXY, 3), f = s.facts;
  check("a proxy: implementation, admin and both code hashes, with chain, block, finality and source",
    s.read_status === "complete" && s.chain_id === chain.networkId && s.block.hash === ref(3).hash && s.block.number === 3 && s.finality === "finalized"
      && f.implementation.value === IMPL && f.admin.value === ADMIN && f.beacon.state === "none" && f.code_hash.value === keccak(CODE.proxy) && f.implementation_code_hash.value === keccak(CODE.impl)
      && ["code_hash", "implementation", "admin", "beacon", "implementation_code_hash"].every((k) => f[k].source === "own-a" && f[k].observed_at === 1_700_000_000_000), s);
  const later = await state(rig(), PROXY, 8);
  check("after the upgrade the implementation and its hash are the new ones", later.facts.implementation.value === NEXT && later.facts.implementation_code_hash.value === keccak(CODE.next), later.facts);
  const via = await state(rig(), VIA);
  check("a beacon proxy: the implementation is the one its beacon names", via.facts.beacon.value === BEACON && via.facts.beacon_implementation.value === IMPL && via.facts.implementation_code_hash.value === keccak(CODE.impl), via.facts);
  const [plain, none] = [await state(rig(), PLAIN), await state(rig(), EMPTY)];
  check("no proxy slots and no code are answers, not failures", plain.read_status === "complete" && plain.facts.implementation.state === "none" && none.read_status === "complete" && none.facts.code_hash.state === "none" && !("value" in none.facts.code_hash), { plain, none });

  // Into the deployment record of #506.
  const fields = [s, via, plain, none].map(deploymentFields);
  check("the deployment fields: a pattern only where a slot shows one, and never \"not a proxy\"", fields.map((x) => x.proxy_pattern).join() === "eip1967,beacon,unknown,unknown" && fields.every((x) => PROXY_PATTERNS.includes(x.proxy_pattern))
    && fields[0].implementation_address === IMPL && fields[1].implementation_address === IMPL && fields[2].implementation_address === "unknown", fields);
  check("…and they are fields of the record", fields.every((x) => Object.keys(x).every((k) => k in FIELD_SPECS.ProtocolDeployment)));
  const problems = fields.map((x) => validateDeployment({ chain_id: chain.networkId, address: PROXY, role_label: "pool", ...x }).problems ?? validateDeployment({ chain_id: chain.networkId, address: PROXY, role_label: "pool", ...x }));
  check("…whose rules accept the three values", problems.every((p) => !JSON.stringify(p).match(/proxy_pattern|implementation_address|implementation_code_hash/)), problems);
  check("…and an unread implementation leaves the deployment unresolved", deploymentState(fields[0]) === "resolved" && deploymentState(fields[2]) === "proxy-unresolved");
}

/* ---------- missing and wrong answers ---------- */
{
  const refuse = (method, params = () => true) => (q) => q.method === method && params(q) && { jsonrpc: "2.0", id: q.id, error: { code: -32000 } };
  const s = await state(rig({ edit: refuse("eth_getStorageAt", (q) => q.params[1] === EIP1967_SLOTS.implementation) }), PROXY);
  check("a slot that was not read is unknown with its reason, and what rests on it too", s.read_status === "partial" && s.facts.implementation.state === "unknown" && s.facts.implementation.reason === "unavailable"
    && s.facts.implementation_code_hash.reason === "depends_on_unknown" && !("value" in s.facts.implementation) && s.facts.admin.value === ADMIN, s);
  check("…so the deployment record says unknown", Object.values(deploymentFields(s)).every((v) => v === "unknown"));
  const b = await state(rig({ edit: refuse("eth_getStorageAt", (q) => q.params[1] === EIP1967_SLOTS.beacon) }), PLAIN);
  check("an unread beacon does not become \"no implementation\"", b.facts.implementation.state === "none" && b.facts.implementation_code_hash.state === "unknown" && b.read_status === "partial", b);
  const dead = await state(rig({ endpoint: { connected: false } }), PROXY);
  check("a node that is down: every fact is unknown and the read failed", dead.read_status === "failed" && Object.values(dead.facts).every((f) => f.state === "unknown" && f.reason && !("value" in f)), dead);
  const thrown = await state({ read: async () => { throw new Error("secret text"); } }, PROXY);
  check("a reader that throws: the same, and its text goes nowhere", thrown.read_status === "failed" && !JSON.stringify(thrown).includes("secret"), thrown);
  const odd = await state(rig({ edit: (q) => q.method === "eth_getStorageAt" && { jsonrpc: "2.0", id: q.id, result: "0x" + "11".repeat(32) } }), PROXY);
  check("a slot that holds something else than an address names no implementation", odd.facts.implementation.reason === "not_an_address" && odd.facts.admin.reason === "not_an_address" && deploymentFields(odd).implementation_address === "unknown", odd.facts);
}
{
  // The number is right and the block is another one.
  const fork = await state(rig({ endpoint: { divergeFrom: 2 } }), PROXY);
  check("an endpoint on another fork: no fact is taken from its block", fork.read_status === "failed" && Object.values(fork.facts).filter((f) => f.reason === "block_replaced").length === 4, fork);
  const good = rig(), mixed = await state({ read: async (op, q) => { const r = await good.read(op, q); return op === "getCodeAt" ? { ...r, block: ref(7) } : r; } }, PROXY);
  check("one answer from another block is left out and the rest stays", mixed.read_status === "partial" && mixed.facts.code_hash.reason === "block_replaced" && mixed.facts.implementation.value === NEXT, mixed);
  const unbound = await state({ read: async (op, q) => ({ ...(await good.read(op, q)), block: null }) }, PROXY);
  check("an answer that names no block is not used", unbound.read_status === "failed", unbound);
  const refused = [];
  for (const over of [{ block: { number: 8 } }, { block: { number: "8", hash: ref(8).hash } }, { block: null }, { finality: "" }, { chainId: "" }, { address: "0x12" }, { read: null }]) refused.push(await state(good, PROXY, 8, over).then(() => null, (e) => e instanceof TypeError));
  check("without a block number and hash, a chain, an address or a finality nothing is read", refused.every((x) => x === true), refused);
}
{
  const good = rig(), shifted = await state({ read: async (op, q) => { const r = await good.read(op, q); return { ...r, block: { number: 7, hash: ref(8).hash } }; } }, PROXY);
  check("a right hash under another number is another block too", shifted.read_status === "failed", shifted);
  const known = { state: "value", value: "x" }, unknown = { state: "unknown", reason: "unavailable" };
  const fields = [{ code_hash: unknown, implementation: known }, { code_hash: { state: "none" }, implementation: known }, { code_hash: known, implementation: unknown, beacon: known, beacon_implementation: known }]
    .map((f) => deploymentFields({ facts: { beacon: { state: "none" }, implementation_code_hash: known, ...f } }));
  check("no pattern is stated for an address whose code or implementation slot is unknown, or that has no code", fields.every((f) => Object.values(f).every((v) => v === "unknown")), fields);
  const loose = iface.defineAdapter({ id: "loose", operations: Object.fromEntries([["getCodeAt", ""], ["getStorageAt", ""]].map(([op, value]) => [op, async () => ({ value: op === "getCodeAt" ? { code: value } : value, block: ref(3) })])) });
  const got = [await loose.getCodeAt({ address: PROXY, block: 3 }), await loose.getStorageAt({ address: PROXY, slot: ZERO, block: 3 })];
  check("the interface itself refuses an empty text from any adapter", got.every((x) => !x.ok && x.error.code === "malformed"), got);
}
check("the decoders give unknown for what they do not know", [addressInWord(undefined), addressInWord("0x"), codeHash(undefined), codeHash({ code: "0x" }), codeHash({ code: "0x1" })].every((x) => x.state === "unknown" && x.reason === "malformed") && addressInWord(ZERO).state === "none");

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed`);
if (passed !== results.length) process.exitCode = 1;
