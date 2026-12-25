// Score-input trace (#258 with #208/#209), offline.
//
// One synthetic chain (session 13's #206 simulator, via the #205 adapter), two
// endpoints: OWN (designated-owner node, primary) and TP (third-party
// standby). An approved, applied routing revision (#258) selects the source;
// a #208 checkpointer gives the verified checkpoint. A score input (a token
// balance at a finalized block) is traced to revision → endpoint → block →
// checkpoint, reconstructed from the actual endpoint, and re-traced after a
// fallback. Planned-change dependents and owner-adapter gaps are listed.
import * as iface from "../worker/lib/chain/interface.js";
import { D1 } from "./d1.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { loadRegistry } from "../worker/lib/provider-registry.js";
import { propose, approve, apply, loadActive, diffContent, createPolicyRouter } from "../worker/lib/chain/routing-policy.js";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createCheckpointer, headerDataset } from "../worker/lib/chain/checkpoint.js";
import { traceInput, reconstruct, compareAtCheckpoint, dependentsOf, ownerAdapterGaps, valueDigest, TraceError } from "../worker/lib/chain/input-trace.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }

// D1 runs a batch as one transaction; the shim on this base may not, so do it here.
class TxD1 extends D1 {
  async batch(stmts) {
    this.db.exec("BEGIN");
    try { const out = []; for (const s of stmts) { const r = this.db.prepare(s.sql).run(...s.binds); out.push({ success: true, meta: { changes: Number(r.changes) } }); } this.db.exec("COMMIT"); return out; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

// ---- chain and endpoints ---------------------------------------------------------------
const H = "0x" + "a1".repeat(20), K = "0x" + "b2".repeat(20);
const chain = createChain({ profile: "evm", seed: "input-trace" });
chain.fund(H, 100n).mint(H, 5000n).advance(1);
for (let i = 0; i < 30; i++) chain.transfer(H, K, BigInt(3 + (i % 4))).advance(1);
chain.finalize(25);
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const eOWN = createEndpoint(chain, { id: "OWN" }), eTP = createEndpoint(chain, { id: "TP" }), eOTHER = createEndpoint(chain, { id: "OTHER" });
const adapters = Object.fromEntries([["OWN", eOWN], ["TP", eTP], ["OTHER", eOTHER]].map(([id, e]) => [id, createSimulator205Adapter(iface, e, { expected })]));

// ---- registry and revision -------------------------------------------------------------
const db = new TxD1("./migrations");
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-trace','evm',?,?,'FIX',0,0)`, chain.networkId, chain.genesisHash);
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-other','evm','eip155:999999777',?,'FIX',0,0)`, "0x" + "77".repeat(32));
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('owner-node','owner node','connector','designated_owner',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-rpc','cloud rpc','https_rpc','third_party',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-rpc-2','cloud rpc 2','https_rpc','third_party',0,0)`);
const ep = (id, prov, chainId, net, g, region) => run(
  `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
   VALUES (?, ?, ?, 10, 'serving', 10000, ?, ?, 'pass', ?, 0, 0)`, id, prov, chainId, net, g, region);
await ep("OWN", "owner-node", "fx-trace", chain.networkId, chain.genesisHash, "home-1");
await ep("TP", "cloud-rpc", "fx-trace", chain.networkId, chain.genesisHash, "cloud-1");
await ep("O2A", "cloud-rpc", "fx-other", "eip155:999999777", "0x" + "77".repeat(32), "cloud-1");
await ep("O2B", "cloud-rpc-2", "fx-other", "eip155:999999777", "0x" + "77".repeat(32), "cloud-2");
for (const e of ["OWN", "TP", "O2A", "O2B"]) await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, e);
let registry = await loadRegistry(db);
const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
const S = { env: "staging", chainId: "fx-trace", capability: "state_at_block", workload: "scoring" };
const content = { allocations: [
  { endpoint_id: "OWN", endpoint_version: ver("OWN"), traffic_bps: 10000, standby_rank: null, failure_domain: "home-1" },
  { endpoint_id: "TP", endpoint_version: ver("TP"), traffic_bps: 0, standby_rank: 1, failure_domain: "cloud-1" },
] };
let T = 1_000_000;
const p = await propose(db, registry, { scope: S, content, actor: { id: "op:alice" }, reason: "owner node primary, cloud standby", idempotencyKey: "idem-trace-1", now: ++T });
await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: { id: "op:bob" }, evidence: "fixture approval", now: ++T });
await apply(db, registry, { revisionId: p.revision.id, expectedActiveId: null, actor: { id: "op:bob" }, reason: "go", now: ++T });
const active = (await loadActive(db, S)).revision;
check("setup: revision applied and active", active && active.id === p.revision.id && active.status === "active", active && active.status);

// ---- verified checkpoint (#208) --------------------------------------------------------
const policy = validatePolicy({ chain_id: "fx-trace", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture reference", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const cp = createCheckpointer({ chainId: "fx-trace", policy, expected, sources: [{ id: "OWN", adapter: adapters.OWN }, { id: "TP", adapter: adapters.TP }], dataset: headerDataset });
for (let i = 0; i < 5; i++) await cp.round();
const checkpoint = cp.status().checkpoint;
check("setup: checkpoint at the finalized pointer", checkpoint.number === 25, checkpoint);

// ---- one synthetic score input: token balance of K at the checkpoint ---------------------
const balanceCall = (block) => ({ to: chain.token.address, data: "0x70a08231" + "0".repeat(24) + K.slice(2), block });
const router = () => createPolicyRouter({ registry, adapters, revision: active, revocation: { asOf: T }, now: () => T });
const routed = await router().read("callAt", balanceCall(checkpoint.number), { routingKey: "wallet:K" });
check("router: served by the owner node as primary", routed.ok && routed.routing.servedEndpointId === "OWN" && routed.routing.fallbackReason === null, routed.routing);
const rec = traceInput({ inputId: "score:K:token_balance", chainId: "fx-trace", routed, checkpoint });
check("trace: revision id and content hash of the policy that selected the source", rec.revision_id === active.id && rec.content_hash === active.content_hash);
check("trace: endpoint and its registry version, block and verified checkpoint", rec.endpoint_id === "OWN" && rec.endpoint_version === ver("OWN") && rec.block.number === 25 && rec.block.hash === checkpoint.hash && rec.checkpoint.hash === checkpoint.hash, rec);
check("trace: value digest, not the raw value", /^sha256:[0-9a-f]{64}$/.test(rec.value_digest) && !("value" in rec));
const re = await reconstruct(rec, adapters);
check("reconstruct: the input is reproduced from the actual endpoint at its verified checkpoint", re.reproduced && re.reasons.length === 0, re);
const truth = "0x" + BigInt(chain.tokenCall("balanceOf", [K], 25)).toString(16).padStart(64, "0");
check("trace: the input digest matches the chain's own state at that block (independent of any endpoint)", rec.value_digest === valueDigest(truth), { truth });

// A different source at the same checkpoint gives the same digest (equal inputs).
const viaTP = await adapters.TP.callAt(balanceCall(25));
check("same checkpoint, other source: same block hash and value digest", viaTP.ok && viaTP.block.hash === rec.block.hash && valueDigest(viaTP.value) === rec.value_digest);

// ---- reconstruction detects drift --------------------------------------------------------
const tampered = { ...rec, value_digest: valueDigest("0xdeadbeef") };
check("reconstruct: a wrong recorded value is detected", (await reconstruct(tampered, adapters)).reasons.includes("value_differs"));
const eDIV = createEndpoint(chain, { id: "OWN", divergeFrom: 10 });
const divAdapters = { ...adapters, OWN: createSimulator205Adapter(iface, eDIV, { expected }) };
const dr = await reconstruct(rec, divAdapters);
check("reconstruct: a source that now diverges at the block is detected (hash and checkpoint)", !dr.reproduced && dr.reasons.includes("block_hash_differs") && dr.reasons.includes("checkpoint_hash_differs"), dr);
check("reconstruct: no adapter for the endpoint → not reproduced", (await reconstruct(rec, { TP: adapters.TP })).reasons[0] === "no_adapter_for_endpoint");

// ---- beyond the verified checkpoint is refused for published inputs ----------------------
const ahead = await router().read("callAt", balanceCall(28), { routingKey: "wallet:K" });
check("published input read above the verified checkpoint is refused", (await code(() => traceInput({ inputId: "x", chainId: "fx-trace", routed: ahead, checkpoint }))) === "beyond_verified_checkpoint");
check("interactive input may be above it (labelled by read class)", traceInput({ inputId: "x", chainId: "fx-trace", routed: ahead, checkpoint, readClass: "interactive" }).read_class === "interactive");
check("unserved read cannot be traced", (await code(() => traceInput({ inputId: "x", chainId: "fx-trace", routed: { ok: false, error: { code: "unavailable" } }, checkpoint }))) === "not_served");

// ---- fallback reason ----------------------------------------------------------------------
eOWN.disconnect();
const fb = await router().read("callAt", balanceCall(checkpoint.number), { routingKey: "wallet:K" });
const rec2 = traceInput({ inputId: "score:K:token_balance", chainId: "fx-trace", routed: fb, checkpoint });
{
  const named = traceInput({ inputId: "score:K:token_balance", chainId: "fx-trace", routed: fb, checkpoint, registry });
  check("S08-N17: after failover the trace names the provider that actually served (cloud-rpc) and the intended one (owner-node)",
    named.provider_id === "cloud-rpc" && named.intended_provider_id === "owner-node" && named.endpoint_id === "TP", named);
  check("S08-N17: without the registry the provider is unknown (null), never guessed", rec2.provider_id === null && rec2.intended_provider_id === null);
}
check("fallback: traced to the standby with the fallback reason and both attempts", rec2.endpoint_id === "TP" && rec2.served_as === "standby" && rec2.fallback_reason === "unavailable"
  && rec2.attempts.map((a) => a.endpoint_id + ":" + a.ok).join() === "OWN:false,TP:true", rec2);
check("fallback: same input digest at the same checkpoint as the owner node", rec2.value_digest === rec.value_digest);
check("fallback: reconstructed from the standby that actually served it", (await reconstruct(rec2, adapters)).reproduced);
eOWN.reconnect();

// ---- intended vs actual endpoint -----------------------------------------------------------
check("intended vs actual: a primary read names the same endpoint twice", rec.intended_endpoint_id === "OWN" && rec.endpoint_id === "OWN");
check("intended vs actual: a fallback names the endpoint the revision chose (OWN) and the one that served (TP)", rec2.intended_endpoint_id === "OWN" && rec2.endpoint_id === "TP" && rec2.fallback_reason === "unavailable");

// ---- comparison with other sources at the same block and checkpoint ----------------------
const eLAG = createEndpoint(chain, { id: "LAG", stalledAt: 20 });
const eOFF = createEndpoint(chain, { id: "OFF" }); eOFF.disconnect();
const shifted = { ...adapters.TP, callAt: async (q, o) => { const r = await adapters.TP.callAt(q, o); return r.ok ? { ...r, value: "0x" + (BigInt(r.value) + 1n).toString(16).padStart(64, "0") } : r; } };
const cmpAdapters = {
  ...adapters, DIV: divAdapters.OWN, SHIFT: shifted,
  LAG: createSimulator205Adapter(iface, eLAG, { expected }), OFF: createSimulator205Adapter(iface, eOFF, { expected }),
};
const cmp = await compareAtCheckpoint(rec2, cmpAdapters, ["OWN", "TP", "DIV", "SHIFT", "LAG", "OFF", "NONE"]);
const st = Object.fromEntries(cmp.results.map((x) => [x.endpoint_id, x.status]));
check("compare: the intended and the serving endpoint agree at the checkpoint", st.OWN === "agrees" && st.TP === "agrees", st);
check("compare: a divergent history is block_hash_differs; same history with another value is value_differs", st.DIV === "block_hash_differs" && st.SHIFT === "value_differs", st);
check("compare: a source whose finalized head is below the block is 'behind', never compared or counted as agreeing", st.LAG === "behind" && !cmp.agree.includes("LAG"), cmp.results.find((x) => x.endpoint_id === "LAG"));
check("compare: unreachable and unknown endpoints are unknown, not disagreement", /^unavailable:/.test(st.OFF) && st.NONE === "no_adapter" && cmp.unknown.join() === "LAG,OFF,NONE", cmp.unknown);
check("compare: summary lists agree and disagree sets", cmp.agree.join() === "OWN,TP" && cmp.disagree.join() === "DIV,SHIFT", [cmp.agree, cmp.disagree]);

// ---- failed over to a stale standby: withheld, never served from another block ----------
eOWN.disconnect(); eTP.stallAt(20);
const stale = await router().read("callAt", balanceCall(checkpoint.number), { routingKey: "wallet:K" });
check("failover to a standby behind the checkpoint: the read is not served (withheld), never answered from an older or newer block",
  !stale.ok || (stale.routing && stale.routing.trace && stale.routing.trace.block.number === checkpoint.number && stale.routing.servedEndpointId !== "TP"), stale.ok ? stale.routing : stale.error);
check("failover to a stale standby: no trace record can be made for the published input",
  (await code(() => traceInput({ inputId: "score:K:token_balance", chainId: "fx-trace", routed: stale, checkpoint }))) === "not_served");
check("failover to a stale standby: every attempt is recorded as failed",
  !stale.ok && (stale.routing?.attempts || stale.attempts || []).length >= 2 && (stale.routing?.attempts || stale.attempts).every((x) => !x.ok), stale.routing || stale);
eOWN.reconnect(); eTP.configure({ stalledAt: null });
const again = await router().read("callAt", balanceCall(checkpoint.number), { routingKey: "wallet:K" });
check("recovery: with both sources back, the input is served by the intended endpoint again with the same digest",
  again.ok && traceInput({ inputId: "k", chainId: "fx-trace", routed: again, checkpoint }).value_digest === rec.value_digest && again.routing.servedEndpointId === "OWN");

// ---- what depends on a planned change -----------------------------------------------------
const planned = { allocations: [
  { endpoint_id: "TP", endpoint_version: ver("TP"), traffic_bps: 10000, standby_rank: null, failure_domain: "cloud-1" },
  { endpoint_id: "OTHER", endpoint_version: 1, traffic_bps: 0, standby_rank: 1, failure_domain: "cloud-2" },
] };
const dep = dependentsOf([rec, rec2, { ...rec, input_id: "other-chain", chain_id: "fx-other", endpoint_id: "TP" }], diffContent(active.content, planned), { chainId: "fx-trace" });
check("planned change: inputs served by the removed endpoint are listed; standby changes listed with fields; other chains untouched",
  dep.some((d) => d.endpoint_id === "OWN" && d.change === "removed") && dep.some((d) => d.endpoint_id === "TP" && /traffic_bps/.test(d.change)) && !dep.some((d) => d.input_id === "other-chain"), dep);

// ---- reads with no owner-node adapter yet --------------------------------------------------
const gaps = ownerAdapterGaps(registry, [{ chainId: "fx-trace", capability: "state_at_block" }, { chainId: "fx-other", capability: "state_at_block" }, { chainId: "fx-trace", capability: "logs" }]);
const g = Object.fromEntries(gaps.map((x) => [x.chain_id + "/" + x.capability, x]));
check("owner-adapter gaps: fx-trace state reads have an owner node", !g["fx-trace/state_at_block"].gap && g["fx-trace/state_at_block"].owner_node_endpoints.join() === "OWN");
check("owner-adapter gaps: fx-other is served by third parties only", g["fx-other/state_at_block"].gap && g["fx-other/state_at_block"].third_party_endpoints.length === 2);
check("owner-adapter gaps: a capability nobody has verified is a gap with no endpoints", g["fx-trace/logs"].gap && g["fx-trace/logs"].third_party_endpoints.length === 0);

{
  const quarantined = { ...registry, endpoints: registry.endpoints.map((e) => (e.id === "OWN" ? { ...e, enrollment_state: "quarantined" } : e)) };
  check("owner-adapter gaps: a quarantined owner node does not fill the gap", ownerAdapterGaps(quarantined, [{ chainId: "fx-trace", capability: "state_at_block" }])[0].gap);
}

// ---- the checkpoint is a block, not a number ------------------------------------------------
{
  const at = await router().read("callAt", balanceCall(checkpoint.number), { routingKey: "wallet:K" });
  const t = (routed, cp = checkpoint) => code(() => traceInput({ inputId: "x", chainId: "fx-trace", routed, checkpoint: cp }));
  const withBlock = (block) => ({ ...at, routing: { ...at.routing, trace: { ...at.routing.trace, block } } });
  check("published input at the checkpoint's height on another fork is refused", (await t(at)) === null && (await t(at, { ...checkpoint, hash: "0x" + "ee".repeat(32) })) === "checkpoint_hash_mismatch");
  check("a read with no block hash is not pinned", (await t(withBlock({ number: checkpoint.number }))) === "unpinned_read");
}

// ---- records carry ids and digests only -----------------------------------------------------
check("records hold no URL, credential or locator", !/https?:|bind:|cred:/.test(JSON.stringify([rec, rec2, dep, gaps])));

const failed = results.filter((x) => !x.ok);
console.log(`\ninput-trace: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
