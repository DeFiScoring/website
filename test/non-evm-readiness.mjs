// Non-EVM readiness of the runtime modules (#211 acceptance, while its
// decision record #187 is open). Not a second conformance suite: session 13's
// #312 runs the #205 kit on the UTXO simulator. This checks the *runtime*
// around an adapter on a UTXO-profile chain with no finalized tag:
//   registry (#204) → routing revision (#258) → router → confirmation-depth
//   checkpoint (#208) → health (#209) → input trace, reconstruction and
//   comparison at the checkpoint (#258/#388),
// and that none of those modules branches on the chain family. Offline.
import fs from "node:fs";
import * as iface from "../worker/lib/chain/interface.js";
import { D1, KV } from "./d1.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { loadRegistry } from "../worker/lib/provider-registry.js";
import { propose, approve, apply, loadActive, createPolicyRouter } from "../worker/lib/chain/routing-policy.js";
import { validatePolicy, targetPointer } from "../worker/lib/chain/finality.js";
import { createCheckpointer, headerDataset } from "../worker/lib/chain/checkpoint.js";
import { createHealthRecorder, probeEndpoint } from "../worker/lib/chain/health.js";
import { traceInput, reconstruct, compareAtCheckpoint, valueDigest } from "../worker/lib/chain/input-trace.js";
import worker from "../worker/index.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// ---- 1. static: no family branch in the runtime modules -------------------------------
export const RUNTIME_MODULES = ["interface.js", "router.js", "routing-policy.js", "finality.js", "checkpoint.js", "health.js", "input-trace.js", "ha-controller.js", "control-plane.js"]
  .map((f) => "worker/lib/chain/" + f);
const EVM_ONLY = [
  [/["'`]0x/, "0x string literal"],
  [/\^0x/, "0x-anchored pattern"],
  [/eip155/i, "eip155 network id"],
  [/family\s*[!=]==/, "branch on chain family"],
  [/["'`]evm["'`]/i, "'evm' literal"],
  [/\{40\}|\{64\}/, "fixed hex-length pattern"],
];
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
export function familyBranches(files, read = (f) => fs.readFileSync(f, "utf8")) {
  const out = [];
  for (const f of files) strip(read(f)).split("\n").forEach((l, i) => { for (const [re, kind] of EVM_ONLY) if (re.test(l)) out.push({ file: f, line: i + 1, kind }); });
  return out;
}
const present = RUNTIME_MODULES.filter((f) => fs.existsSync(f));
const fb = familyBranches(present);
check(`no runtime module branches on the chain family or assumes 0x encodings (${present.length} present: ${present.map((f) => f.split("/").pop()).join(", ")})`, present.length >= 7 && fb.length === 0, fb);
const planted = familyBranches(["x.js"], () => 'if (chain.family === "evm") x();\n// "0x" in a comment is fine\nconst re = /^0x[0-9a-f]{40}$/;');
check("the static check catches a planted family branch and a 0x pattern, and ignores comments", planted.map((p) => p.kind).join() === "branch on chain family,'evm' literal,0x-anchored pattern,fixed hex-length pattern", planted);

// ---- 2. a UTXO-profile chain without a finalized tag ----------------------------------------
const DEPTH = 3;
const u = createChain({ profile: "utxo", seed: "non-evm-readiness", confirmations: DEPTH });
u.fund("addr-holder", 50_000n).advance(1);
for (let i = 0; i < 12; i++) u.pay("addr-holder", "addr-payee", BigInt(100 + i)).advance(1);
const expected = { networkId: u.networkId, genesisHash: u.genesisHash };
const noTag = { capabilities: { finalized_block: false } };
const eA = createEndpoint(u, { id: "UA", ...noTag }), eB = createEndpoint(u, { id: "UB", ...noTag }), eL = createEndpoint(u, { id: "UL", ...noTag, stalledAt: 5 });
const adapters = { UA: createSimulator205Adapter(iface, eA, { expected }), UB: createSimulator205Adapter(iface, eB, { expected }), UL: createSimulator205Adapter(iface, eL, { expected }) };
check("fixture: bip122-style network id, bare-hex hashes, no finalized tag on the sources",
  u.networkId.startsWith("bip122:") && !u.head.hash.startsWith("0x") && (await adapters.UA.getHead({ tag: "finalized" })).error?.code === "unsupported");

// registry and revision
class TxD1 extends D1 {
  async batch(stmts) {
    this.db.exec("BEGIN");
    try { const out = []; for (const s of stmts) { const r = this.db.prepare(s.sql).run(...s.binds); out.push({ success: true, meta: { changes: Number(r.changes) } }); } this.db.exec("COMMIT"); return out; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}
const db = new TxD1("./migrations");
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-utxo','utxo',?,?,'FIXSAT',0,0)`, u.networkId, u.genesisHash);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('owner-node','owner node','connector','designated_owner',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('ext-data','external data','https_rpc','third_party',0,0)`);
for (const [id, prov, region] of [["UA", "owner-node", "home-1"], ["UB", "ext-data", "cloud-1"]]) {
  await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
    VALUES (?, ?, 'fx-utxo', 10, 'serving', 10000, ?, ?, 'pass', ?, 0, 0)`, id, prov, u.networkId, u.genesisHash, region);
  await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, id);
}
const registry = await loadRegistry(db);
const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
check("registry: a utxo-family chain with a bare-hex genesis loads and both endpoints are routable", registry.endpoints.filter((e) => e.chain_id === "fx-utxo").length === 2);
const S = { env: "staging", chainId: "fx-utxo", capability: "state_at_block", workload: "scoring" };
let T = 2_000_000;
const p = await propose(db, registry, { scope: S, content: { allocations: [
  { endpoint_id: "UA", endpoint_version: ver("UA"), traffic_bps: 10000, standby_rank: null, failure_domain: "home-1" },
  { endpoint_id: "UB", endpoint_version: ver("UB"), traffic_bps: 0, standby_rank: 1, failure_domain: "cloud-1" },
] }, actor: { id: "op:fixture-a" }, reason: "owner node primary, external standby", idempotencyKey: "idem-utxo-1", now: ++T });
await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: { id: "op:fixture-b" }, evidence: "fixture approval", now: ++T });
await apply(db, registry, { revisionId: p.revision.id, expectedActiveId: null, actor: { id: "op:fixture-b" }, reason: "go", now: ++T });
const active = (await loadActive(db, S)).revision;
check("routing: a revision for the utxo chain is proposed, approved by another actor and applied", active && active.status === "active");

// ---- 3. confirmation-depth checkpoint -----------------------------------------------------------
const policy = validatePolicy({ chain_id: "fx-utxo", method: "confirmation_depth", depth: DEPTH, max_reorg_depth: DEPTH, source_ref: "fixture", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const tagPolicy = validatePolicy({ chain_id: "fx-utxo", method: "finalized_tag", max_reorg_depth: DEPTH, source_ref: "fixture", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const tp = await targetPointer(adapters.UA, tagPolicy);
check("a finalized_tag policy on a source without the tag fails closed (unsupported), never falls back to latest", !tp.ok && tp.error.code === "unsupported", tp);
const cp = createCheckpointer({ chainId: "fx-utxo", policy, expected, sources: [{ id: "UA", adapter: adapters.UA }, { id: "UB", adapter: adapters.UB }], dataset: headerDataset });
for (let i = 0; i < 6; i++) await cp.round();
const checkpoint = cp.status().checkpoint;
check("checkpoint: head − depth on both sources' agreement, with a bare-hex hash", checkpoint && checkpoint.number === u.head.number - DEPTH && checkpoint.hash === u.blockByNumber(u.head.number - DEPTH).hash, cp.status());

// ---- 4. health with the policy -------------------------------------------------------------------
const rec = createHealthRecorder({ clock: () => u.clock.now() * 1000 });
for (const id of ["UA", "UB", "UL"]) await probeEndpoint(rec, adapters[id], { chainId: "fx-utxo", expected, at: u.clock.now() * 1000, policy });
check("health: finalized lag is measured on a chain without a finalized tag (0 for in-sync, positive for the stalled source)",
  rec.metrics("UA").finalized_lag_blocks === 0 && rec.metrics("UB").finalized_lag_blocks === 0 && rec.metrics("UL").finalized_lag_blocks > 0, ["UA", "UB", "UL"].map((x) => rec.metrics(x).finalized_lag_blocks));

// ---- 5. a score input traced, reconstructed and compared ---------------------------------------
const router = () => createPolicyRouter({ registry, adapters, revision: active, revocation: { asOf: T }, now: () => T });
const routed = await router().read("getBalanceAt", { address: "addr-payee", block: checkpoint.number }, { routingKey: "wallet:payee" });
check("router: the balance at the checkpoint is served by the owner node as a decimal string in base units", routed.ok && routed.routing.servedEndpointId === "UA" && /^\d+$/.test(routed.value), routed.ok ? routed.value : routed.error);
const truth = String(u.nativeBalance("addr-payee", checkpoint.number));
const record = traceInput({ inputId: "native:payee:balance", chainId: "fx-utxo", routed, checkpoint });
check("trace: the record names revision, intended and serving endpoint, the block and the checkpoint", record.revision_id === active.id && record.intended_endpoint_id === "UA" && record.endpoint_id === "UA" && record.block.number === checkpoint.number, record);
check("trace: the digest equals the chain's own unspent-output sum at that block", record.value_digest === valueDigest(truth), { truth });
check("reconstruct: the input is reproduced from the serving endpoint", (await reconstruct(record, adapters)).reproduced);
const cmp = await compareAtCheckpoint(record, adapters, ["UB", "UL"]);
check("compare at the checkpoint: the external source agrees; the stalled one is 'behind', not compared", cmp.agree.join() === "UB" && cmp.results.find((x) => x.endpoint_id === "UL").status === "behind", cmp.results);

// ---- 6. inside the finality window and unsupported reads --------------------------------------
const inside = await router().read("getBalanceAt", { address: "addr-payee", block: u.head.number - 1 }, { routingKey: "wallet:payee" });
check("a published input inside the confirmation window is refused (never published as final)", (await code(() => traceInput({ inputId: "x", chainId: "fx-utxo", routed: inside, checkpoint }))) === "beyond_verified_checkpoint");
const call = await router().read("callAt", { to: "addr-holder", data: "", block: checkpoint.number }, { routingKey: "wallet:payee" });
check("a contract call on the utxo chain is not served (unsupported), never an empty value", !call.ok && !("value" in call), call.error || call);

// ---- 7. a reorg inside the window leaves the published input intact ---------------------------
const before = record.value_digest;
u.reorg(DEPTH - 1);
for (let i = 0; i < 2; i++) await cp.round();
check("after a reorg shallower than the depth, the checkpoint block keeps its hash", cp.status().checkpoint.number >= checkpoint.number && (await adapters.UA.getBlock({ block: checkpoint.number })).value?.hash === checkpoint.hash);
check("after the reorg the published input still reproduces with the same digest", (await reconstruct(record, adapters)).reproduced && record.value_digest === before);
let deeper = null; try { u.reorg(DEPTH + 1); } catch (e) { deeper = e.code; }
check("a reorg deeper than the depth is refused by the fixture chain (finality holds)", deeper === "reorg_below_finalized", deeper);

// ---- 8. existing wallet validation unchanged -----------------------------------------------------
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: "https://defiscoring.com" };
const wr = await worker.fetch(new Request("https://defiscoring.com/onchain/addr-payee"), env, { waitUntil() {} });
check("EVM wallet routes still refuse a non-EVM address (400), so this work loosens no validation", wr.status === 400, wr.status);

check("records hold ids and digests only: no URL, credential or locator", !/https?:|bind:|cred:/.test(JSON.stringify([record, cmp])));
check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nnon-evm-readiness: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
