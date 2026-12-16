// #215 stage 2: one bring-your-own-node journey through the actual #205,
// #208, #209 and #258 code, on injected local fixtures (#206 simulator).
//
//   1  wrong genesis rejected            registry (#204), probe (#209), checkpointer (#208)
//   2  correct chain verified            probe (#209), registry update (#204)
//   3  same finalized checkpoint         finality + checkpointer (#208), per-chain method
//   4  canary                            routing revision propose/approve/apply (#258)
//   5  disconnect → fallback             router (#258), checkpointer failover (#208), health (#209)
//   6  failback                          checkpointer healthy-round gate (#208)
//   7  exact source tracing              input trace + reconstruct (#258/#388), sourceTrace (#209)
//   S  synthetic never publishable       draft policy, simulator in production, beyond checkpoint
//
// Every gate is entered in a ledger with the module and function that decided
// it, and adapter spies record which endpoints each gate actually contacted.
// A gate whose module is absent is reported "not_run", never as passed.
// `NODE_JOURNEY_OUT=<path>` writes the ledger as JSON.
//
// Offline: no network (fetch is refused), no wall clock in the fixture, no
// real node, credential or locator.
import fs from "node:fs";
import crypto from "node:crypto";
import * as iface from "../worker/lib/chain/interface.js";
import { D1 } from "./d1.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { journeyFixture, HOLDER, PAYEE, FINALIZED_AT, UTXO_DEPTH } from "./sim/scenarios/node-journey.mjs";
import { loadRegistry, updateEndpoint, routability } from "../worker/lib/provider-registry.js";
import { propose, approve, apply, loadActive, resolveEffective, createPolicyRouter } from "../worker/lib/chain/routing-policy.js";
import { validatePolicy, publishable, targetPointer } from "../worker/lib/chain/finality.js";
import { createCheckpointer, headerDataset, canonicalRows } from "../worker/lib/chain/checkpoint.js";
import { createHealthRecorder, probeEndpoint, instrument, sourceTrace, freshness } from "../worker/lib/chain/health.js";
import { traceInput, reconstruct, valueDigest } from "../worker/lib/chain/input-trace.js";

const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network refused in node-journey"); };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (k, v) => typeof v === "bigint" ? v.toString() : v)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code || e.message; } }

// ---- gate ledger and adapter spies -----------------------------------------------------
const ledger = [];
let step = "setup";
function gate(name, module, fn, verdict, detail = {}) {
  ledger.push({ step, gate: name, module, function: fn, ran: true, verdict, ...detail });
  return verdict;
}
const calls = [];
function spy(id, adapter) {
  const out = {};
  for (const op of Object.keys(iface.OPERATIONS)) {
    if (typeof adapter[op] !== "function") continue;
    out[op] = async (req, ctx) => { calls.push({ step, endpoint: id, op }); return adapter[op](req, ctx); };
  }
  out.id = adapter.id; out.supports = adapter.supports;
  return out;
}
const contacted = (s, id) => calls.some((c) => c.step === s && c.endpoint === id);

class TxD1 extends D1 {
  async batch(stmts) {
    this.db.exec("BEGIN");
    try { const out = []; for (const s of stmts) { const r = this.db.prepare(s.sql).run(...s.binds); out.push({ success: true, meta: { changes: Number(r.changes) } }); } this.db.exec("COMMIT"); return out; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

// ---- fixture, adapters, registry ------------------------------------------------------------
const fx = journeyFixture();
const { evm, utxo, endpoints: E, expected } = fx;
const honest = (id, exp) => spy(id, createSimulator205Adapter(iface, E[id], { expected: exp }));
const A = {
  INC: honest("INC", expected.evm), OWN: honest("OWN", expected.evm), SB: honest("SB", expected.evm),
  U1: honest("U1", expected.utxo), U2: honest("U2", expected.utxo),
  // A misconfigured adapter that trusts the node's own identity: only the real
  // gates downstream can catch the wrong genesis.
  W: spy("W", createSimulator205Adapter(iface, E.W, { expected: expected.wrongSelf })),
  // The same node behind a correctly configured adapter (fixture-side check).
  W_honest: spy("W", createSimulator205Adapter(iface, E.W, { expected: expected.evm })),
};

const db = new TxD1("./migrations");
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('jx-evm','evm',?,?,'FIX',0,0)`, evm.networkId, evm.genesisHash);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('owner-node','owner node','connector','designated_owner',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('owner-node-2','second owner machine','connector','designated_owner',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-a','cloud a','https_rpc','third_party',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-b','cloud b','https_rpc','third_party',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('sim','fixture simulator','simulator','designated_owner',0,0)`);
const row = (id, prov, state, bps, net, g, verification, region) => run(
  `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
   VALUES (?, ?, 'jx-evm', 10, ?, ?, ?, ?, ?, ?, 0, 0)`, id, prov, state, bps, net, g, verification, region);
await row("INC", "cloud-a", "serving", 10000, evm.networkId, evm.genesisHash, "pass", "cloud-1");
await row("SB", "cloud-b", "serving", 10000, evm.networkId, evm.genesisHash, "pass", "cloud-2");
await row("OWN", "owner-node", "registered", 0, null, null, null, "home-1");
await row("W", "owner-node-2", "registered", 0, null, null, null, "home-1");
await row("SIM", "sim", "serving", 10000, evm.networkId, evm.genesisHash, "pass", "lab");
for (const e of ["INC", "SB", "OWN", "W", "SIM"]) await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, e);
let registry = await loadRegistry(db);
const reload = async () => { registry = await loadRegistry(db); };
const regRow = (id) => registry.endpoints.find((e) => e.id === id);
const routable = (id, opts = {}) => routability({
  chain: registry.chains.find((c) => c.id === "jx-evm"), endpoint: regRow(id),
  provider: registry.providers.find((p) => p.id === regRow(id).provider_id),
  capabilities: registry.capabilities.filter((c) => c.endpoint_id === id),
}, ["state_at_block"], {}, { profile: "production", ...opts });
let T = 5_000_000;
const actor = (id) => ({ id });
const upd = async (id, patch, reason) => { await updateEndpoint(db, { id, baseVersion: regRow(id).version, patch, actor: actor("op:infra"), reason, now: ++T }); await reload(); };

const policyEvm = validatePolicy({ chain_id: "jx-evm", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture: finalized tag of the fixture chain", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const policyUtxo = validatePolicy({ chain_id: "jx-utxo", method: "confirmation_depth", depth: UTXO_DEPTH, max_reorg_depth: 6, source_ref: "fixture: confirmation depth of the fixture chain", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const recorder = createHealthRecorder({ clock: () => T, probeIntervalMs: 60_000 });

// ================================================================================================
step = "1-wrong-genesis";
// #204: the registry row records what the node reported; identity is compared with the chain.
const vW = await probeEndpoint(recorder, A.W, { chainId: "jx-evm", expected: expected.evm, at: T });
gate("health probe identity", "worker/lib/chain/health.js", "probeEndpoint", vW.ok ? "accepted" : "rejected:" + vW.reason);
check("1a #209 probe rejects the wrong-genesis node even behind a misconfigured adapter", !vW.ok && vW.reason === "wrong_network" && contacted(step, "W"), vW);
await upd("W", { observed_network_id: E.W.chain.networkId, observed_genesis_hash: E.W.chain.genesisHash, last_verification: "fail" }, "probe: wrong genesis");
const rW = routable("W");
gate("registry routability", "worker/lib/provider-registry.js", "routability", rW.ok ? "routable" : "excluded:" + rW.reasons.join("+"));
check("1b #204 registry: same network id, different genesis → excluded with wrong_genesis", !rW.ok && rW.reasons.includes("wrong_genesis") && !rW.reasons.includes("wrong_network"), rW);
const cpW = createCheckpointer({ chainId: "jx-evm", policy: policyEvm, expected: expected.evm, sources: [{ id: "W", adapter: A.W }], dataset: headerDataset });
const sW = await cpW.round();
gate("checkpointer anchor", "worker/lib/chain/checkpoint.js", "createCheckpointer.round/anchor", sW.status === "halted" ? "halted:" + sW.halt_reason : "advanced");
check("1c #208 checkpointer: anchoring on the wrong genesis halts with genesis_mismatch and stores nothing", sW.status === "halted" && sW.halt_reason === "genesis_mismatch" && cpW.store.observations.size === 0 && !sW.checkpoint, sW);
const wHonest = await A.W_honest.identifyNetwork({});
gate("simulator adapter identity (fixture-side)", "test/sim/adapter-205.mjs", "simOperations.run", wHonest.ok ? "accepted" : "rejected:" + wHonest.error.code, { fixture_only: true });
check("1d fixture adapter configured with the chain's identity also refuses (wrong_network)", !wHonest.ok && wHonest.error.code === "wrong_network");
// Optional #359 enrollment probe: only when the module is present on this base.
let enrollment = null;
if (fs.existsSync(new URL("../worker/lib/chain/enrollment.js", import.meta.url))) enrollment = await import("../worker/lib/chain/enrollment.js");
if (enrollment) {
  const chainRow = registry.chains.find((c) => c.id === "jx-evm");
  const pr = await enrollment.probe(A.W, { chain: chainRow, capabilities: [{ capability: "state_at_block" }] });
  gate("enrollment probe identity", "worker/lib/chain/enrollment.js", "probe", pr.identity.ok ? "accepted" : "rejected:" + pr.identity.problems.join("+"));
  check("1e #359 enrollment probe: wrong_genesis", !pr.identity.ok && pr.identity.problems.includes("wrong_genesis"), pr.identity);
} else {
  ledger.push({ step, gate: "enrollment probe identity", module: "worker/lib/chain/enrollment.js", function: "probe", ran: false, verdict: "not_run", reason: "module absent on this base (#359)" });
}

// ================================================================================================
step = "2-verify";
const vOWN = await probeEndpoint(recorder, A.OWN, { chainId: "jx-evm", expected: expected.evm, at: T });
gate("health probe identity", "worker/lib/chain/health.js", "probeEndpoint", vOWN.ok ? "accepted" : "rejected:" + vOWN.reason);
check("2a #209 probe verifies the candidate: identity matches, latest and finalized heads read", vOWN.ok && vOWN.finalized.number === FINALIZED_AT && vOWN.latest.number === evm.head.number, vOWN);
await upd("OWN", { observed_network_id: evm.networkId, observed_genesis_hash: evm.genesisHash, last_verification: "pass", enrollment_state: "shadow" }, "verified; shadow");
const rShadow = routable("OWN");
gate("registry routability", "worker/lib/provider-registry.js", "routability", rShadow.ok ? "routable" : "excluded:" + rShadow.reasons.join("+"));
check("2b verified but in shadow: still not routable (state_shadow, no allocation)", !rShadow.ok && rShadow.reasons.includes("state_shadow"), rShadow);
if (enrollment) {
  const pr = await enrollment.probe(A.OWN, { chain: registry.chains.find((c) => c.id === "jx-evm"), capabilities: [{ capability: "state_at_block" }, { capability: "finalized_block" }] });
  gate("enrollment probe identity", "worker/lib/chain/enrollment.js", "probe", pr.identity.ok ? "accepted" : "rejected");
  check("2c #359 enrollment probe passes identity and both capabilities", pr.identity.ok && pr.capabilities.state_at_block.ok && pr.capabilities.finalized_block.ok, pr);
}

// ================================================================================================
step = "3-same-checkpoint";
const follow = async (id, sources, policy, chainId, exp, rounds = 4) => {
  const cp = createCheckpointer({ chainId, policy, expected: exp, sources, dataset: headerDataset, healthyRounds: 3 });
  for (let i = 0; i < rounds; i++) await cp.round();
  return cp;
};
const cpINC = await follow("INC", [{ id: "INC", adapter: A.INC }], policyEvm, "jx-evm", expected.evm);
const cpOWN0 = await follow("OWN", [{ id: "OWN", adapter: A.OWN }], policyEvm, "jx-evm", expected.evm);
const a = cpINC.status().checkpoint, b = cpOWN0.status().checkpoint;
gate("finalized checkpoint (incumbent)", "worker/lib/chain/checkpoint.js", "round", `checkpoint ${a.number}`);
gate("finalized checkpoint (candidate)", "worker/lib/chain/checkpoint.js", "round", `checkpoint ${b.number}`);
check("3a candidate and incumbent reach the same finalized checkpoint (number and hash)", a.number === FINALIZED_AT && a.number === b.number && a.hash === b.hash && a.hash === evm.blockByNumber(FINALIZED_AT).hash, { a, b });
check("3b canonical rows are byte-identical up to the checkpoint", canonicalRows(cpINC.store).join("\n") === canonicalRows(cpOWN0.store).join("\n") && canonicalRows(cpINC.store).length === FINALIZED_AT);
check("3c published follower never reads past the finalized pointer (latest is ahead)", evm.head.number > FINALIZED_AT && b.number === FINALIZED_AT);
// Chain-specific finality: tag on EVM, depth on UTXO; the EVM method on UTXO fails closed.
const tpEvm = await targetPointer(A.OWN, policyEvm, "published");
const tpUtxo = await targetPointer(A.U1, policyUtxo, "published");
const tpWrongMethod = await targetPointer(A.U1, { ...policyEvm, chain_id: "jx-utxo" }, "published");
gate("finality pointer (EVM, finalized_tag)", "worker/lib/chain/finality.js", "targetPointer", tpEvm.ok ? `${tpEvm.method}@${tpEvm.number}` : "error");
gate("finality pointer (UTXO, confirmation_depth)", "worker/lib/chain/finality.js", "targetPointer", tpUtxo.ok ? `${tpUtxo.method}@${tpUtxo.number}` : "error");
gate("finality pointer (UTXO with a tag policy)", "worker/lib/chain/finality.js", "targetPointer", tpWrongMethod.ok ? "accepted" : "refused:" + tpWrongMethod.error.code);
check("3d EVM: finalized_tag pointer = the chain's finalized tag", tpEvm.ok && tpEvm.method === "finalized_tag" && tpEvm.number === FINALIZED_AT);
check("3e UTXO: confirmation_depth pointer = head − depth, hash of that block", tpUtxo.ok && tpUtxo.method === "confirmation_depth" && tpUtxo.number === utxo.head.number - UTXO_DEPTH && tpUtxo.hash === utxo.blockByNumber(tpUtxo.number).hash, tpUtxo);
check("3f UTXO source without a native tag: a finalized_tag policy fails closed (unsupported), not latest", !tpWrongMethod.ok && tpWrongMethod.error.code === "unsupported", tpWrongMethod);
const cpU = await follow("U", [{ id: "U1", adapter: A.U1 }, { id: "U2", adapter: A.U2 }], policyUtxo, "jx-utxo", expected.utxo);
check("3g UTXO checkpointer follows to head − depth on both sources' agreement", cpU.status().checkpoint.number === utxo.head.number - UTXO_DEPTH, cpU.status());

// ================================================================================================
step = "4-canary";
await upd("OWN", { enrollment_state: "canary", traffic_bps: 500 }, "canary 5%");
const rCanary = routable("OWN");
gate("registry routability", "worker/lib/provider-registry.js", "routability", rCanary.ok ? "routable" : "excluded:" + rCanary.reasons.join("+"));
check("4a canary state with an allocation: routable", rCanary.ok, rCanary);
const scope = { env: "staging", chainId: "jx-evm", capability: "state_at_block", workload: "scoring" };
const alloc = (id, bps, rank = null) => ({ endpoint_id: id, endpoint_version: regRow(id).version, traffic_bps: bps, standby_rank: rank, failure_domain: fx.domains[id] });
const content = { allocations: [alloc("INC", 9500), alloc("OWN", 500), alloc("SB", 0, 1)] };
const p = await propose(db, registry, { scope, content, actor: actor("op:alice"), reason: "owner node canary 5%", idempotencyKey: "journey-canary-0001", now: ++T });
const selfApprove = await code(() => approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: actor("op:alice"), now: ++T }));
gate("revision approval (proposer ≠ approver)", "worker/lib/chain/routing-policy.js", "approve", selfApprove ? "refused:" + selfApprove : "accepted");
check("4b the proposer cannot approve their own canary", !!selfApprove, selfApprove);
await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: actor("op:bob"), evidence: "same checkpoint " + b.hash, now: ++T });
await apply(db, registry, { revisionId: p.revision.id, expectedActiveId: null, actor: actor("op:bob"), reason: "start canary", now: ++T });
const active = (await loadActive(db, scope)).revision;
gate("revision apply", "worker/lib/chain/routing-policy.js", "apply", active && active.status);
const router = (extra = {}) => createPolicyRouter({ registry, adapters: A, revision: active, revocation: { asOf: T }, now: () => T, ...extra });
const cpBlock = FINALIZED_AT;
const req = { address: PAYEE, block: cpBlock };
const truth = evm.nativeBalance(PAYEE, cpBlock);
const served = {}; const vals = new Set(); const keysOWN = [];
for (let k = 0; k < 400; k++) {
  const r = await router().read("getBalanceAt", req, { routingKey: "wallet:" + k });
  served[r.routing.servedEndpointId] = (served[r.routing.servedEndpointId] || 0) + 1; vals.add(String(r.value));
  if (r.routing.servedEndpointId === "OWN") keysOWN.push("wallet:" + k);
}
gate("policy router (canary)", "worker/lib/chain/routing-policy.js", "createPolicyRouter.read", JSON.stringify(served));
check("4c canary share: OWN serves a small share (>0, <15%), INC the rest, standby unused", served.OWN > 0 && served.OWN < 60 && served.INC + served.OWN === 400 && !served.SB && !contacted(step, "SB"), served);
check("4d every canary answer equals the chain's own value at the checkpoint", vals.size === 1 && [...vals][0] === String(truth), [...vals]);
check("4e wrong-genesis W is not in the revision and never contacted", !contacted(step, "W"));

// ================================================================================================
step = "5-disconnect-fallback";
const recA = Object.fromEntries(["INC", "OWN"].map((id) => [id, instrument(A[id], recorder, { chainId: "jx-evm", clock: () => T })]));
const cpJ = createCheckpointer({ chainId: "jx-evm", policy: policyEvm, expected: expected.evm, sources: [{ id: "OWN", adapter: recA.OWN }, { id: "INC", adapter: recA.INC }], dataset: headerDataset, healthyRounds: 3 });
for (let i = 0; i < 3; i++) await cpJ.round();
check("5a follower preferring the owner node is at the checkpoint, served by OWN", cpJ.status().serving === "OWN" && cpJ.status().checkpoint.number === FINALIZED_AT);
E.OWN.disconnect();
evm.pay(HOLDER, PAYEE, 777n).advance(4); evm.finalize(FINALIZED_AT + 3);
let s5 = await cpJ.round();
const switchedInRound = s5.serving === "INC";
s5 = await cpJ.round();
gate("checkpointer failover", "worker/lib/chain/checkpoint.js", "round/failover", `${s5.status} serving=${s5.serving}`);
check("5b checkpointer fails over to INC in the round OWN fails, then advances on verified continuity", switchedInRound && s5.serving === "INC" && s5.status === "failed_over" && s5.checkpoint.number === FINALIZED_AT + 3, s5);
const fbk = await router().read("getBalanceAt", req, { routingKey: keysOWN[0] });
gate("policy router (fallback)", "worker/lib/chain/routing-policy.js", "createPolicyRouter.read", `${fbk.routing.servedEndpointId}/${fbk.routing.servedAs}/${fbk.routing.fallbackReason}`);
check("5c a key routed to OWN falls back to the other primary with reason 'unavailable', same value", fbk.ok && fbk.routing.servedEndpointId === "INC" && fbk.routing.fallbackReason === "unavailable" && String(fbk.value) === String(truth) && fbk.routing.attempts[0].endpointId === "OWN", fbk.routing);
const vDown = await probeEndpoint(recorder, A.OWN, { chainId: "jx-evm", expected: expected.evm, at: T });
recorder.fromCheckpoint("jx-evm", cpJ.status(), cpJ.store.events, T);
const hOWN = recorder.evaluate("OWN", {}, T), hINC = (await probeEndpoint(recorder, A.INC, { chainId: "jx-evm", expected: expected.evm, at: T }), recorder.evaluate("INC", {}, T));
gate("health evaluation", "worker/lib/chain/health.js", "evaluate", `OWN=${hOWN.state} INC=${hINC.state}`);
check("5d #209 health: OWN unhealthy (probe failed: unavailable), fallback state failed_over_from; INC healthy, failed_over_to",
  !vDown.ok && hOWN.state === "unhealthy" && hOWN.metrics.fallback.state === "failed_over_from" && hINC.state === "healthy" && hINC.metrics.fallback.state === "failed_over_to", { hOWN: hOWN.reasons, f: hOWN.metrics.fallback, hINC: hINC.state });
const fr = freshness({ block: { number: s5.checkpoint.number }, blockTime: evm.blockByNumber(s5.checkpoint.number).timestamp, now: evm.clock.now() * 1000, budgetSeconds: 3600, servedBy: "INC", preferred: "OWN" });
check("5e response envelope says it was served from a backup while the usual source is unavailable", fr.status === "current" && /backup/.test(fr.fallback_note || ""), fr);

// ================================================================================================
step = "6-failback";
E.OWN.reconnect();
let rounds = 0, back = null;
for (; rounds < 8; rounds++) { const s = await cpJ.round(); if (s.serving === "OWN") { back = s; break; } }
const fbEvent = cpJ.store.events.find((e) => e.type === "failback");
gate("checkpointer failback", "worker/lib/chain/checkpoint.js", "round (healthy-round gate)", back ? `after ${rounds + 1} rounds` : "not_failed_back");
check("6a failback to OWN only after 3 consecutive eligible rounds, at a checkpoint OWN's hash matches", back && rounds + 1 >= 3 && fbEvent && fbEvent.to === "OWN" && fbEvent.at.hash === evm.blockByNumber(fbEvent.at.number).hash, { rounds, fbEvent });
// The same gate refuses a candidate that comes back on a divergent history.
const eDiv = E.OWN;
const cpDiv = createCheckpointer({ chainId: "jx-evm", policy: policyEvm, expected: expected.evm, sources: [{ id: "OWN", adapter: A.OWN }, { id: "INC", adapter: A.INC }], dataset: headerDataset, healthyRounds: 3 });
for (let i = 0; i < 3; i++) await cpDiv.round();
eDiv.disconnect();
await cpDiv.round();
eDiv.reconnect(); eDiv.configure({ divergeFrom: 3 });
for (let i = 0; i < 6; i++) await cpDiv.round();
const sDiv = cpDiv.status();
gate("checkpointer failback refusal (divergent candidate)", "worker/lib/chain/checkpoint.js", "round → eligible(0)", JSON.stringify(sDiv.refused));
check("6b a candidate that returns on a divergent history is refused (checkpoint_hash_mismatch), never failed back to", sDiv.serving === "INC" && sDiv.refused.OWN === "checkpoint_hash_mismatch" && !cpDiv.store.events.some((e) => e.type === "failback"), sDiv);
eDiv.configure({ divergeFrom: null });

// ================================================================================================
step = "7-trace";
const blocksBy = (id) => [...cpJ.store.blocks.values()].filter((x) => x.endpoint_id === id).map((x) => x.number);
const pre = sourceTrace(cpJ.store, 10), during = sourceTrace(cpJ.store, FINALIZED_AT + 2);
gate("source trace", "worker/lib/chain/health.js", "sourceTrace", `${pre && pre.endpoint_id}@10 ${during && during.endpoint_id}@${FINALIZED_AT + 2}`);
check("7a lineage: blocks before the outage were supplied by OWN, blocks during it by INC, each canonical at the checkpoint",
  pre.endpoint_id === "OWN" && during.endpoint_id === "INC" && pre.canonical_at_checkpoint && during.canonical_at_checkpoint && blocksBy("INC").length >= 3, { pre, during, inc: blocksBy("INC") });
const cpNow = cpJ.status().checkpoint;
const routedOwn = await router().read("getBalanceAt", { address: PAYEE, block: cpNow.number }, { routingKey: keysOWN[0] });
const recOwn = traceInput({ inputId: "score:payee:native_balance", chainId: "jx-evm", routed: routedOwn, checkpoint: cpNow });
const re = await reconstruct(recOwn, A);
gate("input trace + reconstruct", "worker/lib/chain/input-trace.js", "traceInput/reconstruct", re.reproduced ? "reproduced" : "not_reproduced:" + re.reasons.join("+"));
check("7b the input is traced to revision, content hash, OWN and its registry version, block and checkpoint", recOwn.endpoint_id === "OWN" && recOwn.revision_id === active.id && recOwn.content_hash === active.content_hash && recOwn.endpoint_version === regRow("OWN").version && recOwn.block.hash === cpNow.hash, recOwn);
check("7c reconstructed from OWN at the same block; digest equals the chain's own value", re.reproduced && recOwn.value_digest === valueDigest(evm.nativeBalance(PAYEE, cpNow.number)), re);
E.OWN.disconnect();
const routedFb = await router().read("getBalanceAt", { address: PAYEE, block: cpNow.number }, { routingKey: keysOWN[0] });
const recFb = traceInput({ inputId: "score:payee:native_balance", chainId: "jx-evm", routed: routedFb, checkpoint: cpNow });
check("7d during an outage the same input is traced to INC with the fallback reason and both attempts; same digest", recFb.endpoint_id === "INC" && recFb.fallback_reason === "unavailable" && recFb.attempts.map((x) => x.endpoint_id + ":" + x.ok).join() === "OWN:false,INC:true" && recFb.value_digest === recOwn.value_digest, recFb);
check("7e reconstructing the fallback record contacts INC, the endpoint that actually served it", (await reconstruct(recFb, A)).reproduced);
E.OWN.reconnect();

// ================================================================================================
step = "S-synthetic";
const draft = validatePolicy({ ...policyEvm, status: "draft", approved_by: null, approved_at: null });
const cpDraft = createCheckpointer({ chainId: "jx-evm", policy: draft, expected: expected.evm, sources: [{ id: "INC", adapter: A.INC }], dataset: headerDataset });
const sDraft = await cpDraft.round();
gate("publishable policy", "worker/lib/chain/finality.js", "publishable", publishable(draft).ok ? "publishable" : "unavailable:" + publishable(draft).reason);
check("Sa a draft finality policy publishes nothing: checkpointer halts policy_not_approved, zero observations, no source contacted", sDraft.halt_reason === "policy_not_approved" && cpDraft.store.observations.size === 0 && !calls.some((c) => c.step === step), sDraft);
const rSimProd = routable("SIM"), rSimStaging = routable("SIM", { profile: "staging" });
gate("registry routability (simulator)", "worker/lib/provider-registry.js", "routability", `production=${rSimProd.ok ? "routable" : rSimProd.reasons.join("+")} staging=${rSimStaging.ok ? "routable" : "excluded"}`);
check("Sb a simulator-kind endpoint is excluded in production (simulator_in_production) but allowed in staging", !rSimProd.ok && rSimProd.reasons.includes("simulator_in_production") && rSimStaging.ok, { rSimProd, rSimStaging });
const simRev = { ...active, content: { allocations: [{ endpoint_id: "SIM", endpoint_version: regRow("SIM").version, traffic_bps: 10000, standby_rank: null, failure_domain: "lab" }] } };
const eff = resolveEffective({ revision: simRev, registry, revocation: { asOf: T }, now: T, profile: "production" });
check("Sc a revision naming only the simulator resolves to no eligible endpoint in production", eff.status === "no_eligible_endpoint" && eff.excluded[0].reasons.includes("simulator_in_production"), eff);
const ahead = await router().read("getBalanceAt", { address: PAYEE, block: evm.head.number }, { routingKey: "wallet:0" });
const beyond = await code(() => traceInput({ inputId: "x", chainId: "jx-evm", routed: ahead, checkpoint: cpNow }));
gate("published read at/below checkpoint", "worker/lib/chain/input-trace.js", "traceInput", beyond ? "refused:" + beyond : "accepted");
check("Sd a published input read above the verified checkpoint is refused", beyond === "beyond_verified_checkpoint");
const fUnavail = freshness({ block: { number: 1 }, blockTime: 1, now: 2, budgetSeconds: null });
check("Se no freshness budget → 'unavailable', never 'current'", fUnavail.status === "unavailable");

// ---- observation (not counted): does a published trace check the block hash? --------------
// A registry row that wrongly claims the chain's genesis plus an adapter that
// trusts the node's own identity lets the router serve W. traceInput compares
// the block *number* with the checkpoint; whether it also compares the *hash*
// with the verified canonical block is recorded here for #258/#388, not asserted.
step = "O-observation";
{
  const lying = { ...regRow("W"), enrollment_state: "serving", traffic_bps: 10000, last_verification: "pass", observed_genesis_hash: evm.genesisHash, observed_network_id: evm.networkId };
  const reg2 = { ...registry, endpoints: registry.endpoints.map((e) => (e.id === "W" ? lying : e)) };
  const revW = { ...active, content: { allocations: [{ endpoint_id: "W", endpoint_version: lying.version, traffic_bps: 10000, standby_rank: null, failure_domain: "home-1" }] } };
  const rw = await createPolicyRouter({ registry: reg2, adapters: A, revision: revW, revocation: { asOf: T }, now: () => T }).read("getBalanceAt", { address: PAYEE, block: 10 }, { routingKey: "obs" });
  let verdict;
  try { traceInput({ inputId: "obs", chainId: "jx-evm", routed: rw, checkpoint: cpNow }); verdict = "accepted_noncanonical_block"; }
  catch (e) { verdict = "refused:" + e.code; }
  const canonicalHash = rw.ok && rw.block && rw.block.hash === evm.blockByNumber(10).hash;
  ledger.push({ step, gate: "published trace: block hash on the verified chain", module: "worker/lib/chain/input-trace.js", function: "traceInput", ran: true, verdict, observation: true, router_served: rw.ok ? rw.routing.servedEndpointId : null, served_block_canonical: !!canonicalHash });
  console.log(`OBS   router with a mis-recorded registry row and a self-trusting adapter served ${rw.ok ? rw.routing.servedEndpointId : "nothing"} (canonical block: ${!!canonicalHash}); traceInput: ${verdict}`);
}

// ================================================================================================
step = "report";
check("no network request was attempted", fetched === 0, fetched);
{
  const rehearsal = fs.readFileSync(new URL("../docs/ops/enrollment-rehearsal.md", import.meta.url), "utf8");
  check("the enrollment rehearsal is recorded in docs/ops and names register, shadow, canary and retire",
    /register/i.test(rehearsal) && /shadow/i.test(rehearsal) && /canary/i.test(rehearsal) && /retire/i.test(rehearsal) && /simulated/i.test(rehearsal));
}
check("records and ledger hold no URL, credential or locator", !/https?:|bind:|cred:|token=/.test(JSON.stringify([ledger, recOwn, recFb])));
const notRun = ledger.filter((g) => !g.ran);
const observations = ledger.filter((g) => g.observation);
const sha = (p) => { try { return crypto.createHash("sha256").update(fs.readFileSync(new URL("../" + p, import.meta.url))).digest("hex").slice(0, 16); } catch { return null; } };
const modules = [...new Set(ledger.map((g) => g.module))].map((m) => ({ module: m, present: sha(m) !== null, sha256_16: sha(m) }));
if (process.env.NODE_JOURNEY_OUT) {
  fs.writeFileSync(process.env.NODE_JOURNEY_OUT, JSON.stringify({ kind: "fixture_integrated", modules, gates: ledger, contacted: calls.reduce((m, c) => ((m[c.step] ||= {})[c.endpoint] = ((m[c.step] || {})[c.endpoint] || 0) + 1, m), {}) }, null, 2) + "\n");
}
console.log(`\ngates run: ${ledger.filter((g) => g.ran && !g.observation).length}, observations: ${observations.length}, not run: ${notRun.length}${notRun.length ? " (" + notRun.map((g) => g.gate + ": " + g.reason).join("; ") + ")" : ""}`);
globalThis.fetch = realFetch;
const failed = results.filter((r) => !r.ok).length;
console.log(`node-journey: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
