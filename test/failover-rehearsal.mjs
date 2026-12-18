// #244 failover rehearsal, offline, on simulated nodes (#206 simulator).
//
// Acceptance (#244): "with the active fixture node disconnected mid-run, the
// console shows the fallback state and the stale marker, reads move to the
// managed-provider adapter with source lineage preserved, and failback is a
// reasoned, audited action; the dated rehearsal result is linked from the
// history section."
//
//   R1  baseline              owner node OWN serves its canary keys (policy router, #258)
//   R2  disconnect mid-run    OWN disconnects halfway through a batch; its keys move to the
//                             managed provider INC with the same value; every fallback read is
//                             traced to INC with OWN as the intended source (#388 input trace)
//   R3  console               #209 health → withHealth → renderFleet/renderNodeDetail show
//                             "failed over from/to" and the disconnection; renderScoreSource
//                             shows the stale marker and the backup-source note
//   R4  guard                 sustained unhealthy → automatic quarantine (#359 guard): system
//                             actor, audited, evidence health:<rehearsal id>; OWN no longer tried
//   R5  no silent failback    OWN reconnects; nothing routes to it while quarantined
//   R6  failback              re-verification and canary approval, each with a reason, step-up,
//                             approver ≠ operator, audited; unreasoned or unauthorised refused
//   R7  history               transition history (#359) rendered by the console names the
//                             rehearsal id; the audit chain verifies; no locator or secret
//
// Steps that need #359 (worker/lib/chain/enrollment.js) are entered in the
// ledger as "not_run" on a base without it, never as passed. The dated record
// is produced on a merge of #438 and #359 (docs/rehearsals/).
// FAILOVER_REHEARSAL_OUT=<path> writes the ledger as JSON.
//
// Offline: fetch is refused; simulated nodes and generated test keys only.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import * as iface from "../worker/lib/chain/interface.js";
import { D1 } from "./d1.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { journeyFixture, PAYEE, HOLDER, FINALIZED_AT } from "./sim/scenarios/node-journey.mjs";
import { loadRegistry } from "../worker/lib/provider-registry.js";
import { propose, approve, apply, loadActive, createPolicyRouter, resolveEffective } from "../worker/lib/chain/routing-policy.js";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createCheckpointer, headerDataset } from "../worker/lib/chain/checkpoint.js";
import { createHealthRecorder, probeEndpoint, adminHealthView, freshness } from "../worker/lib/chain/health.js";
import { traceInput } from "../worker/lib/chain/input-trace.js";
import { fromEnrollmentList, fromEnrollmentDetail, withHealth, renderFleet, renderNodeDetail, renderScoreSource, renderHistory } from "../assets/js/admin-nodes-view.js";

export const REHEARSAL_ID = "FO-REH-2026-12-13";

const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network refused in failover-rehearsal"); };

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail, (k, v) => typeof v === "bigint" ? v.toString() : v)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code && !String(e.code).startsWith("ERR_") ? e.code : e.message; } }
const ledger = [];
let step = "setup";
const gate = (name, module, fn, verdict, extra = {}) => { ledger.push({ step, gate: name, module, function: fn, ran: true, verdict, ...extra }); return verdict; };
const notRun = (name, module, fn, reason) => ledger.push({ step, gate: name, module, function: fn, ran: false, verdict: "not_run", reason });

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

// #359 modules (enrollment, step-up, audit chain) load only where present.
let enrollment = null, stepUpLib = null, auditLib = null, authLib = null;
if (fs.existsSync(new URL("../worker/lib/chain/enrollment.js", import.meta.url))) {
  enrollment = await import("../worker/lib/chain/enrollment.js");
  stepUpLib = await import("../worker/lib/step-up.js");
  auditLib = await import("../worker/lib/audit.js");
  authLib = await import("../worker/lib/auth.js");
}

// ---- fixture: owner node OWN (canary), managed provider INC, standby SB ---------------------
const fx = journeyFixture();
const { evm, endpoints: E, expected } = fx;
const A = {
  INC: spy("INC", createSimulator205Adapter(iface, E.INC, { expected: expected.evm })),
  OWN: spy("OWN", createSimulator205Adapter(iface, E.OWN, { expected: expected.evm })),
  SB: spy("SB", createSimulator205Adapter(iface, E.SB, { expected: expected.evm })),
};
// Step-up freshness is an owner decision (#242) with no default; a fixture value here.
const env = { HEALTH_DB: new TxD1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000" };
const db = env.HEALTH_DB;
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('jx-evm','evm',?,?,'FIX',0,0)`, evm.networkId, evm.genesisHash);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('owner-node','owner node','connector','designated_owner',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-a','managed provider a','https_rpc','third_party',0,0)`);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('cloud-b','managed provider b','https_rpc','third_party',0,0)`);
const row = (id, prov, state, bps) => run(
  `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, locator_ref, created_at, updated_at)
   VALUES (?, ?, 'jx-evm', 10, ?, ?, ?, ?, 'pass', ?, 0, 0)`, id, prov, state, bps, evm.networkId, evm.genesisHash, "bind:REHEARSAL_LOCATOR_" + id);
await row("INC", "cloud-a", "serving", 10000);
await row("SB", "cloud-b", "serving", 10000);
await row("OWN", "owner-node", "canary", 100);
for (const e of ["INC", "SB", "OWN"]) {
  for (const c of ["state_at_block", "latest_block", "finalized_block"]) await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, ?, 'verified')`, e, c);
}
let registry = await loadRegistry(db);
const reload = async () => { registry = await loadRegistry(db); };
let T = 7_000_000;
const actor = (id) => ({ id });

// Routing revision: OWN carries a canary share, INC the rest, SB is the standby (#258).
const scope = { env: "staging", chainId: "jx-evm", capability: "state_at_block", workload: "scoring" };
const ver = (id) => registry.endpoints.find((e) => e.id === id).version;
const alloc = (id, bps, rank = null) => ({ endpoint_id: id, endpoint_version: ver(id), traffic_bps: bps, standby_rank: rank, failure_domain: fx.domains[id] });
const pr = await propose(db, registry, { scope, content: { allocations: [alloc("INC", 9500), alloc("OWN", 500), alloc("SB", 0, 1)] }, actor: actor("op:operator"), reason: "rehearsal routing: owner node canary 5%", idempotencyKey: "rehearsal-canary-0001", now: ++T });
await approve(db, { revisionId: pr.revision.id, contentHash: pr.revision.content_hash, actor: actor("op:approver"), evidence: REHEARSAL_ID, now: ++T });
await apply(db, registry, { revisionId: pr.revision.id, expectedActiveId: null, actor: actor("op:approver"), reason: "rehearsal routing", now: ++T });
const active = (await loadActive(db, scope)).revision;
const router = () => createPolicyRouter({ registry, adapters: A, revision: active, revocation: { asOf: T }, now: () => T });

const policy = validatePolicy({ chain_id: "jx-evm", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture: finalized tag", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const recorder = createHealthRecorder({ clock: () => T, probeIntervalMs: 60_000 });
const cp = createCheckpointer({ chainId: "jx-evm", policy, expected: expected.evm, sources: [{ id: "OWN", adapter: A.OWN }, { id: "INC", adapter: A.INC }], dataset: headerDataset, healthyRounds: 3 });
for (let i = 0; i < 3; i++) await cp.round();
for (const id of ["OWN", "INC"]) await probeEndpoint(recorder, A[id], { chainId: "jx-evm", expected: expected.evm, at: T });
const req = { address: PAYEE, block: FINALIZED_AT };
const truth = String(evm.nativeBalance(PAYEE, FINALIZED_AT));

// ================================================================================================
step = "R1-baseline";
const keysOWN = [];
for (let k = 0; k < 400; k++) {
  const r = await router().read("getBalanceAt", req, { routingKey: "wallet:" + k });
  if (r.routing.servedEndpointId === "OWN") keysOWN.push("wallet:" + k);
}
gate("policy router (baseline)", "worker/lib/chain/routing-policy.js", "createPolicyRouter.read", `OWN keys=${keysOWN.length}`);
check("R1 the owner node serves its canary keys as primary before the outage", keysOWN.length > 0 && cp.status().serving === "OWN", { n: keysOWN.length, serving: cp.status().serving });

// ================================================================================================
step = "R2-disconnect-mid-run";
const batch = [];
for (let i = 0; i < keysOWN.length * 2; i++) {
  if (i === keysOWN.length) E.OWN.disconnect();                       // mid-run
  const key = keysOWN[i % keysOWN.length];
  const r = await router().read("getBalanceAt", req, { routingKey: key });
  batch.push({ i, served: r.routing.servedEndpointId, as: r.routing.servedAs, reason: r.routing.fallbackReason || null, value: String(r.value), r });
}
const before = batch.slice(0, keysOWN.length), after = batch.slice(keysOWN.length);
gate("policy router (outage)", "worker/lib/chain/routing-policy.js", "createPolicyRouter.read", `before: ${[...new Set(before.map((b) => b.served))]} after: ${[...new Set(after.map((b) => b.served))]}`);
check("R2a before the disconnect every key is served by OWN", before.every((b) => b.served === "OWN" && b.value === truth), before.slice(0, 2).map(({ r, ...x }) => x));
check("R2b after the disconnect every key moves to the managed provider INC, reason 'unavailable', same value", after.every((b) => b.served === "INC" && b.reason === "unavailable" && b.value === truth), after.slice(0, 2).map(({ r, ...x }) => x));
check("R2c no read failed and none was served from the standby during the switch", batch.every((b) => b.r.ok) && !contacted(step, "SB"));
const tr = traceInput({ inputId: "score:payee:native_balance", chainId: "jx-evm", routed: after[0].r, checkpoint: cp.status().checkpoint, registry });
gate("input trace", "worker/lib/chain/input-trace.js", "traceInput", `${tr.endpoint_id}/${tr.provider_id} intended ${tr.intended_endpoint_id}/${tr.intended_provider_id}`);
check("R2d lineage: the fallback read is traced to INC (managed provider cloud-a), intended OWN (owner-node), with both attempts",
  tr.endpoint_id === "INC" && tr.provider_id === "cloud-a" && tr.intended_endpoint_id === "OWN" && tr.intended_provider_id === "owner-node" && tr.fallback_reason === "unavailable" &&
  tr.attempts.map((a) => a.endpoint_id + ":" + a.ok).join() === "OWN:false,INC:true" && tr.revision_id === active.id, tr);
evm.pay(HOLDER, PAYEE, 777n).advance(4); evm.finalize(FINALIZED_AT + 3);
let s2 = await cp.round(); s2 = await cp.round();
gate("checkpointer failover", "worker/lib/chain/checkpoint.js", "round/failover", `${s2.status} serving=${s2.serving}`);
check("R2e the finalized follower fails over to INC and keeps advancing", s2.serving === "INC" && s2.status === "failed_over" && s2.checkpoint.number === FINALIZED_AT + 3, s2);

// ================================================================================================
step = "R3-console";
T += 30_000;
const down = await probeEndpoint(recorder, A.OWN, { chainId: "jx-evm", expected: expected.evm, at: T });
await probeEndpoint(recorder, A.INC, { chainId: "jx-evm", expected: expected.evm, at: T });
recorder.fromCheckpoint("jx-evm", cp.status(), cp.store.events, T);
const healthRows = adminHealthView(recorder, registry.endpoints.filter((e) => e.chain_id === "jx-evm"), () => ({}), T);
const hBy = Object.fromEntries(healthRows.map((h) => [h.endpoint_id, h]));
gate("health view", "worker/lib/chain/health.js", "adminHealthView", `OWN=${hBy.OWN.health}/${hBy.OWN.metrics.fallback.state} INC=${hBy.INC.health}/${hBy.INC.metrics.fallback.state}`);
check("R3a #209 health: OWN unhealthy, failed over from; INC healthy, failed over to", !down.ok && hBy.OWN.health === "unhealthy" && hBy.OWN.metrics.fallback.state === "failed_over_from" && hBy.INC.health === "healthy" && hBy.INC.metrics.fallback.state === "failed_over_to", { OWN: hBy.OWN.reasons, INC: hBy.INC.reasons });
const summaries = enrollment ? await Promise.all(["INC", "OWN", "SB"].map((id) => enrollment.endpointSummary(db, id))) : null;
const listJson = { endpoints: summaries || registry.endpoints.filter((e) => e.chain_id === "jx-evm").map((e) => ({ id: e.id, provider_id: e.provider_id, owner_class: registry.providers.find((p) => p.id === e.provider_id).owner_class, state: e.enrollment_state, traffic_bps: e.traffic_bps, last_verification: e.last_verification })) };
const fleetHtml = renderFleet(withHealth(fromEnrollmentList(listJson, { role: "infra_operator" }), healthRows));
const rowHtml = (id) => (fleetHtml.match(new RegExp(`<tr data-endpoint="${id}">[\\s\\S]*?</tr>`)) || [""])[0];
gate("console fleet", "assets/js/admin-nodes-view.js", "withHealth + renderFleet", /failed over from/.test(rowHtml("OWN")) ? "fallback shown" : "fallback missing");
check("R3b console fleet: OWN row shows 'failed over from', disconnected, and the failed probe in words; INC shows 'failed over to'",
  /failed over from<\/td><\/tr>$/.test(rowHtml("OWN")) && /disconnected/.test(rowHtml("OWN")) && /Last health probe failed/.test(rowHtml("OWN")) && /failed over to<\/td><\/tr>$/.test(rowHtml("INC")), { OWN: rowHtml("OWN"), INC: rowHtml("INC") });
check("R3c console: no locator reference or secret appears", !/REHEARSAL_LOCATOR|bind:/.test(fleetHtml));
// Stale marker: the published input last refreshed from OWN; before the fallback read refreshes it,
// its age exceeds the budget. The refreshed value then reads current with the backup-source note.
const lastOwn = { number: FINALIZED_AT };
const budget = 600;
const nowSec = evm.blockByNumber(FINALIZED_AT).timestamp + budget + 120;
const fStale = freshness({ block: lastOwn, blockTime: evm.blockByNumber(FINALIZED_AT).timestamp, now: nowSec * 1000, budgetSeconds: budget, servedBy: "OWN", preferred: "OWN" });
const fBack = freshness({ block: { number: s2.checkpoint.number }, blockTime: evm.blockByNumber(s2.checkpoint.number).timestamp, now: evm.blockByNumber(s2.checkpoint.number).timestamp * 1000 + 30_000, budgetSeconds: budget, servedBy: "INC", preferred: "OWN" });
const staleHtml = renderScoreSource({ status: "stale", value: truth, text: "Last value from the owner node", freshness: fStale, trace: null });
const backHtml = renderScoreSource({ status: "current", value: truth, text: "Served by the managed provider", source: { endpoint_id: "INC", provider_id: "cloud-a" }, freshness: fBack, trace: tr });
gate("console score source", "assets/js/admin-nodes-view.js", "renderScoreSource", `${fStale.status} → ${fBack.status}`);
check("R3d console shows the stale marker on the value last refreshed from OWN", fStale.status === "stale" && /Freshness: stale · Block 24/.test(staleHtml), { fStale, staleHtml });
check("R3e after the fallback read the value is current, says a backup source served it, and the snapshot names intended and actual sources",
  fBack.status === "current" && /backup data source/.test(backHtml) && /INC[^<]*\(intended OWN; fell back: unavailable\)/.test(backHtml) && /cloud-a \(intended owner-node\)/.test(backHtml), backHtml);

// ================================================================================================
step = "R4-guard";
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(authLib.eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const who = (n, id, ...roles) => ({ n, user: { id, primary_wallet: addrFor(n) }, principal: { id, is_admin: 0, assignments: roles.map((r) => ({ role_id: r, status: "active", expires_at: null, scope_json: null })) }, mode: "roles" });
// Owner decision on #214 (2026-12-10): canary approval is Super Admin (`owner`) only. The failback
// is re-verified by one owner (O) and approved by a second, distinct owner (P), so R6e still proves
// the separation of duties (approver_started_verification) and not a role denial. I is an
// infrastructure operator, who may re-verify but is refused the approval by role (R6e2).
const O = who(0xf1, "u_rehearsal_operator", "owner");
const P = who(0xf2, "u_rehearsal_approver", "owner");
const I = who(0xf5, "u_rehearsal_infra", "infra_operator");
const N = who(0xf3, "u_rehearsal_analyst", "analyst");
const U = who(0xf4, "u_rehearsal_auditor", "auditor");
async function stepUp(p, action, endpointId, payload) {
  const c = await stepUpLib.issueChallenge(env, { principal: p.user, action, resource: { endpoint_id: endpointId }, payload });
  return (await stepUpLib.verifyChallenge(env, { principal: p.user, challengeId: c.challengeId, signature: sign(c.statement, p.n) })).grantId;
}
const triedOWN = async () => { const r = await router().read("getBalanceAt", req, { routingKey: keysOWN[0] }); return { r, tried: r.routing.attempts.some((a) => a.endpointId === "OWN") }; };
let guardRes = null;
if (enrollment) {
  guardRes = await enrollment.guard(env, "OWN", "unhealthy", { health: REHEARSAL_ID });
  await reload();
  const effOWN = resolveEffective({ revision: active, registry, revocation: { asOf: T }, now: T }).excluded.find((x) => x.endpoint_id === "OWN");
  gate("automatic guard", "worker/lib/chain/enrollment.js", "guard", guardRes.state || "quarantined");
  check("R4a sustained unhealthy → automatic quarantine by system:guard, allocation 0, evidence names the rehearsal", (await enrollment.workflowState(registry.endpoints.find((e) => e.id === "OWN"))) === "quarantined" && registry.endpoints.find((e) => e.id === "OWN").traffic_bps === 0 && effOWN && effOWN.reasons.includes("state_quarantined"), { guardRes, effOWN });
  const { r, tried } = await triedOWN();
  check("R4b after quarantine OWN is not even attempted: its keys are served by INC directly", !tried && r.routing.servedEndpointId === "INC" && String(r.value) === truth, r.routing);
} else {
  notRun("automatic guard", "worker/lib/chain/enrollment.js", "guard", "module absent on this base (#359)");
}

// ================================================================================================
step = "R5-no-silent-failback";
E.OWN.reconnect();
T += 60_000;
const upAgain = await probeEndpoint(recorder, A.OWN, { chainId: "jx-evm", expected: expected.evm, at: T });
if (enrollment) {
  const { r, tried } = await triedOWN();
  gate("policy router (reconnected, quarantined)", "worker/lib/chain/routing-policy.js", "createPolicyRouter.read", tried ? "OWN attempted" : "OWN not attempted");
  check("R5 OWN reconnects and probes healthy, yet no read routes to it while quarantined (no silent failback)", upAgain.ok && !tried && r.routing.servedEndpointId === "INC", { upAgain: upAgain.ok, routing: r.routing });
} else {
  notRun("no silent failback", "worker/lib/chain/enrollment.js", "workflowState", "module absent on this base (#359)");
}

// ================================================================================================
step = "R6-failback";
let failback = null;
if (enrollment) {
  const why = (s) => `${REHEARSAL_ID}: ${s}`;
  check("R6a failback without a reason is refused", (await code(() => enrollment.startVerification(env, O, "OWN", {}))) === "reason_required");
  check("R6b an analyst cannot start failback", ["forbidden", "permission_denied", "not_permitted"].includes(await code(() => enrollment.startVerification(env, N, "OWN", { reason: why("analyst attempt") }))));
  check("R6c an auditor cannot start failback", ["forbidden", "permission_denied", "not_permitted"].includes(await code(() => enrollment.startVerification(env, U, "OWN", { reason: why("auditor attempt") }))));
  const g1 = await stepUp(O, "registry.endpoint.update", "OWN", { kind: "start_verification" });
  await enrollment.startVerification(env, O, "OWN", { reason: why("owner node reconnected; re-verify before failback"), stepUpGrant: g1 });
  const g2 = await stepUp(O, "registry.endpoint.update", "OWN", { kind: "record_verification" });
  const v = await enrollment.recordVerification(env, O, "OWN", A.OWN, { reason: why("identity and capabilities after reconnect"), stepUpGrant: g2 });
  const samples = Array.from({ length: 22 }, (_, i) => ({ block: 1 + i, address: i % 2 ? HOLDER : PAYEE }));
  const sh = await enrollment.runShadow(env, O, "OWN", { candidate: A.OWN, reference: A.INC, referenceEndpointId: "INC", samples });
  check("R6d re-verification and a shadow comparison against INC pass after reconnect", v.state === "shadow" && sh.passed && sh.mismatches === 0, { v, sh });
  check("R6e2 an infrastructure operator cannot approve the failback (owner only)", (await code(async () => {
    const g = await stepUp(I, "traffic.allocate", "OWN", { kind: "approve_canary", to_bps: 100, report: sh.id });
    return enrollment.approveCanary(env, I, "OWN", { reason: why("operator approval"), stepUpGrant: g });
  })) === "forbidden" && (await enrollment.workflowState(await db.prepare("SELECT * FROM provider_endpoints WHERE id = 'OWN'").first())) === "shadow");
  check("R6e the owner who re-verified cannot approve the failback, though the role allows it", (await code(async () => {
    const g = await stepUp(O, "traffic.allocate", "OWN", { kind: "approve_canary", to_bps: 100, report: sh.id });
    return enrollment.approveCanary(env, O, "OWN", { reason: why("self-approval"), stepUpGrant: g });
  })) === "approver_started_verification" && (await enrollment.workflowState(await db.prepare("SELECT * FROM provider_endpoints WHERE id = 'OWN'").first())) === "shadow");
  const g3 = await stepUp(P, "traffic.allocate", "OWN", { kind: "approve_canary", to_bps: 100, report: sh.id });
  failback = await enrollment.approveCanary(env, P, "OWN", { reason: why("failback to the owner node after a passing shadow"), stepUpGrant: g3 });
  await reload();
  const { r, tried } = await triedOWN();
  gate("audited failback", "worker/lib/chain/enrollment.js", "startVerification/recordVerification/runShadow/approveCanary", `${failback.state} → served by ${r.routing.servedEndpointId}`);
  check("R6f after the approved failback OWN serves its keys again as primary, same value", tried && r.routing.servedEndpointId === "OWN" && r.routing.servedAs === "primary" && String(r.value) === truth, r.routing);
} else {
  notRun("audited failback", "worker/lib/chain/enrollment.js", "approveCanary", "module absent on this base (#359)");
}

// ================================================================================================
step = "R7-history";
if (enrollment) {
  const hist = await enrollment.history(db, "OWN");
  const kinds = hist.map((h) => h.kind).join(",");
  const audit = (await db.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  const nodeAudit = audit.filter((a) => a.action === "node.transition" && a.target_id === "OWN");
  const chainOk = await auditLib.verifyAuditChain(audit);
  gate("history + audit", "worker/lib/chain/enrollment.js / worker/lib/audit.js", "history / verifyAuditChain", `${kinds} · chain ${chainOk.ok ? "ok" : "broken"}`);
  check("R7a history records the guard quarantine and each failback step in order", kinds === "guard_quarantine,start_verification,verification_passed,approve_canary", kinds);
  check("R7b the guard row is by system:guard with evidence health:" + REHEARSAL_ID + "; each failback row has a human actor and a reason naming the rehearsal",
    hist[0].actor_id === "system:guard" && hist[0].evidence_ref === "health:" + REHEARSAL_ID &&
    hist.slice(1).every((h) => h.actor_id.startsWith("u_rehearsal_") && h.reason.startsWith(REHEARSAL_ID)) && hist[3].actor_id === P.user.id && hist[3].evidence_ref.startsWith("shadow:"), hist);
  check("R7c one audit row per transition and the audit chain verifies", nodeAudit.length === hist.length && chainOk.ok, { n: nodeAudit.length, chainOk });
  const detail = fromEnrollmentDetail({ endpoint: await enrollment.endpointSummary(db, "OWN") }, { role: "auditor" });
  const detailHtml = renderNodeDetail(withHealth(detail, adminHealthView(recorder, registry.endpoints.filter((e) => e.id === "OWN"), () => ({}), T)), { history: hist });
  check("R7d the console history section shows the rehearsal id as the guard's evidence, and the auditor sees no actions",
    /data-screen="history"/.test(detailHtml) && detailHtml.includes("health:" + REHEARSAL_ID) && detailHtml.includes(REHEARSAL_ID + ": failback to the owner node") && !/data-actions|<button/.test(detailHtml), detailHtml);
  const dump = JSON.stringify({ hist, audit });
  check("R7e no locator reference or secret is in history or audit", !/REHEARSAL_LOCATOR/.test(dump));
} else {
  notRun("history + audit", "worker/lib/chain/enrollment.js", "history", "module absent on this base (#359)");
}

check("offline: no network request was made", fetched === 0, fetched);
globalThis.fetch = realFetch;

const out = process.env.FAILOVER_REHEARSAL_OUT;
if (out) fs.writeFileSync(out, JSON.stringify({ rehearsal_id: REHEARSAL_ID, enrollment_present: !!enrollment, results, ledger }, null, 2) + "\n");
const failed = results.filter((r) => !r.ok).length;
const skipped = ledger.filter((l) => !l.ran).length;
console.log(`\n${results.length - failed}/${results.length} passed${skipped ? `, ${skipped} step(s) not run (#359 absent)` : ""}`);
process.exit(failed ? 1 : 0);
