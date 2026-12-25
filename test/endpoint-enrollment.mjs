// Source enrollment workflow (#214).
//
// Synthetic chain `fixture-evm` and simulated endpoints (no network, no keys
// except generated test keys): healthy; wrong genesis; missing a declared
// capability; divergent at a finalized block during shadow; becomes divergent
// during canary; lagging. Principals: infrastructure operator O (registers and
// verifies), owner P (approves, rolls back, quarantines, retires), a second
// owner Q, analyst N (no rights), auditor U. Owner decision on #214
// (2026-12-10): canary, allocation, rollback, quarantine and retire are Super
// Admin (`owner`) only; the operator keeps register, verify and start shadow. Each step must produce an audit entry with
// actor, reason, before and after, in one batch with the registry change.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1 } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { loadRegistry, candidates, versionAt } from "../worker/lib/provider-registry.js";
import { verifyAuditChain } from "../worker/lib/audit.js";
import { issueChallenge, verifyChallenge } from "../worker/lib/step-up.js";
import {
  register, startVerification, recordVerification, runShadow, approveCanary, increase, rollBack, quarantine, guard, retire,
  workflowState, history, endpointSummary, applyNodeOperation, TRANSITIONS, EnrollmentError, WORKFLOW_STATES, probe,
} from "../worker/lib/chain/enrollment.js";
import { reapplyCredentialEndsAfterRestore, resolveCredential } from "../worker/lib/chain/credentials.js";
import { createPolicyRouter } from "../worker/lib/chain/routing-policy.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code && !String(e.code).startsWith("ERR_") ? e.code : e.message; } }

const G = "0x" + "11".repeat(32), BAD_G = "0x" + "99".repeat(32), NET = "eip155:999999001";
// Step-up freshness is an owner decision (#242) with no default; a fixture value here.
const env = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles", STEP_UP_FRESHNESS_MS: "300000" };
const db = env.HEALTH_DB;
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)`, NET, G);
for (const p of ["fx-ref", "fx-healthy", "fx-badgenesis", "fx-nologs", "fx-shadowdiv", "fx-canarydiv", "fx-lag", "fx-race"]) {
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, p, p);
}
await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
           VALUES ('REF', 'fx-ref', 'fixture-evm', 1, 'serving', 10000, ?, ?, 'pass', 0, 0)`, NET, G);
await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('REF', 'state_at_block', 'verified')`);

// ---- simulated endpoints ------------------------------------------------------------
const balance = (address, block) => String((BigInt("0x" + address.slice(2, 10)) + BigInt(block)) % 1000003n);
const hashOf = (n) => "0x" + n.toString(16).padStart(64, "0");
function sim({ genesis = G, network = NET, head = 1000, finalized = 990, divergeFrom = null, logs = true, fail = null } = {}) {
  const ok = (value, block, finality = "at_block") => ({ ok: true, value, block, finality });
  const s = {
    divergeFrom,
    async identifyNetwork() { return ok({ networkId: network, genesisHash: genesis }); },
    async getHead({ tag }) { const n = tag === "finalized" ? s.finalized : s.head; return ok({ number: n, hash: hashOf(n) }, { number: n, hash: hashOf(n) }, tag); },
    async getBalanceAt({ address, block }) {
      if (fail) return { ok: false, error: { code: fail } };
      const v = s.divergeFrom != null && block >= s.divergeFrom ? String(BigInt(balance(address, block)) + 1n) : balance(address, block);
      return ok(v, { number: block, hash: hashOf(block) });
    },
    head, finalized,
  };
  if (logs) s.getLogs = async () => ok([]);
  return s;
}
const reference = sim();
const samples = (k = 25) => Array.from({ length: k }, (_, i) => ({ block: 900 + i, address: "0x" + (i + 1).toString(16).padStart(40, "a") }));

// ---- principals ---------------------------------------------------------------------
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const A = (role) => ({ role_id: role, status: "active", expires_at: null, scope_json: null });
const who = (n, id, ...roles) => ({ n, user: { id, primary_wallet: addrFor(n) }, principal: { id, is_admin: 0, assignments: roles.map(A) }, mode: "roles" });
const O = who(0xe1, "u_operator", "infra_operator");
const P = who(0xe2, "u_approver", "owner");
const Q = who(0xe5, "u_owner_b", "owner");
// The registrant O, later also granted owner: same principal id, now holding traffic.allocate.
const O_OWNER = who(0xe1, "u_operator", "infra_operator", "owner");
const N = who(0xe3, "u_analyst", "analyst");
const U = who(0xe4, "u_auditor", "auditor");
async function stepUp(p, action, endpointId, payload) {
  const c = await issueChallenge(env, { principal: p.user, action, resource: { endpoint_id: endpointId }, payload });
  return (await verifyChallenge(env, { principal: p.user, challengeId: c.challengeId, signature: sign(c.statement, p.n) })).grantId;
}
const spec = (id, prov, caps = [{ capability: "state_at_block" }, { capability: "latest_block" }, { capability: "finalized_block" }]) =>
  ({ id, providerId: prov, chainId: "fixture-evm", capabilities: caps, locatorRef: "bind:fixture_" + id.toLowerCase() });
const state = async (id) => workflowState(await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first());
const bps = async (id) => (await db.prepare("SELECT traffic_bps FROM provider_endpoints WHERE id = ?").bind(id).first()).traffic_bps;
const audits = async (id) => (await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'node.transition' AND target_id = ? ORDER BY chain_seq").bind(id).all()).results;
const routableFor = async (id, cap = "state_at_block") => (candidates(await loadRegistry(db), "fixture-evm", [cap], {}, {})).some((e) => e.id === id);

// ---- healthy endpoint: the full path --------------------------------------------------
const H = "HEALTHY";
let r = await register(env, O, spec(H, "fx-healthy"), { reason: "new owner-operated node" });
check("register: state registered, nothing routed", r.state === "registered" && (await bps(H)) === 0 && !(await routableFor(H)));
check("register: capabilities declared only", (await db.prepare("SELECT COUNT(*) n FROM provider_endpoint_capabilities WHERE endpoint_id = ? AND state = 'declared'").bind(H).first()).n === 3);
check("register twice for the same provider+chain refused", (await code(() => register(env, O, spec("H2", "fx-healthy"), { reason: "dup" }))) === "already_registered");
check("invalid transition registered → canary refused", (await code(() => approveCanary(env, P, H, { reason: "skip ahead" }))) === "invalid_transition");
check("register without a reason refused", (await code(() => register(env, O, spec("H3", "fx-race"), {}))) === "reason_required");

r = await startVerification(env, O, H, { reason: "begin checks" });
check("start verification → verifying", r.state === "verifying");
r = await recordVerification(env, O, H, sim(), { reason: "probe run" });
check("verification passes → shadow, traffic 0", r.passed && r.state === "shadow" && (await bps(H)) === 0, r.results);
check("verification recorded identity and head", (await db.prepare("SELECT * FROM endpoint_verifications WHERE id = ?").bind(r.verificationId).first()).observed_genesis === G);
check("declared capabilities verified", (await db.prepare("SELECT COUNT(*) n FROM provider_endpoint_capabilities WHERE endpoint_id = ? AND state = 'verified'").bind(H).first()).n === 3);
check("shadow endpoint is not routable", !(await routableFor(H)));

const rep = await runShadow(env, O, H, { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples() });
check("shadow report passes on 25 matching finalized samples", rep.passed && rep.samples === 25 && rep.mismatches === 0, rep);
check("shadow results are never served (still traffic 0)", (await bps(H)) === 0);

// ---- response lineage: a shadow endpoint is never the served endpoint ------------------
// traffic_bps == 0 is the allocation; this checks the answer itself. The routed result
// names the endpoint that produced it (routing.servedEndpointId). A revision that wrongly
// lists the shadow endpoint as a primary must still never serve from it: the router
// re-checks routability against the live registry for every read.
{
  const KEYS = 500;
  const calls = { [H]: 0, REF: 0 };
  const counted = (id, inner) => ({ async getBalanceAt(req) { calls[id]++; return inner.getBalanceAt(req); } });
  let refFails = false;
  const refAdapter = { async getBalanceAt(req) { calls.REF++; return refFails ? { ok: false, error: { code: "unavailable", detail: "fixture_down" } } : reference.getBalanceAt(req); } };
  const adapters = { REF: refAdapter, [H]: counted(H, sim()) };
  const liveReg = await loadRegistry(db);
  const ver = (id) => liveReg.endpoints.find((e) => e.id === id).version;
  const revision = {
    id: "rev-lineage", env: "test", chain_id: "fixture-evm", capability: "state_at_block", workload: "default", content_hash: "fixture",
    content: { allocations: [
      { endpoint_id: "REF", endpoint_version: ver("REF"), traffic_bps: 9000, failure_domain: "a" },
      { endpoint_id: H, endpoint_version: ver(H), traffic_bps: 1000, failure_domain: "b" },
    ] },
  };
  const t0 = Date.now();
  const routeAll = async (registry) => {
    const router = createPolicyRouter({ registry, adapters, revision, revocation: { asOf: t0 }, now: () => t0, profile: "test" });
    const out = [];
    for (let k = 0; k < KEYS; k++) out.push(await router.read("getBalanceAt", { address: "0x" + "ab".repeat(20), block: 950 }, { routingKey: "user-" + k }));
    return out;
  };
  let res = await routeAll(liveReg);
  const servedBy = (rs, id) => rs.filter((x) => x.routing && x.routing.servedEndpointId === id).length;
  check(`lineage: ${KEYS} routed reads, none served by the shadow endpoint`, servedBy(res, H) === 0 && servedBy(res, "REF") === KEYS,
    { shadow: servedBy(res, H), ref: servedBy(res, "REF") });
  check("lineage: every served answer is a primary from REF; the shadow endpoint is never servedAs anything",
    res.every((x) => x.ok && x.routing.servedAs === "primary" && x.routing.trace.endpointId === "REF"));
  const ex = res[0].routing.excluded.find((e) => e.endpoint_id === H);
  check("lineage: the router excludes the shadow endpoint by its state (state_shadow, no_traffic_allocation)",
    ex && ex.reasons.includes("state_shadow") && ex.reasons.includes("no_traffic_allocation"), res[0].routing.excluded);
  check("lineage: the shadow adapter was never called to answer a user read", calls[H] === 0, calls);
  refFails = true;
  res = await routeAll(liveReg);
  check("lineage: with the reference down, reads fail rather than fall back to the shadow endpoint",
    res.every((x) => !x.ok && x.routing.servedEndpointId === null) && calls[H] === 0, { shadowCalls: calls[H], first: res[0].routing });
  refFails = false;
  // Mutation: the same revision against a registry where the endpoint were routable
  // serves it for some keys, so the assertions above are not vacuous.
  const mutated = { ...liveReg, endpoints: liveReg.endpoints.map((e) => (e.id === H ? { ...e, enrollment_state: "canary", traffic_bps: 1000 } : e)) };
  res = await routeAll(mutated);
  check("lineage mutation: were the endpoint routable, the same reads would be served by it", servedBy(res, H) > 0 && calls[H] > 0, { served: servedBy(res, H) });
  check("lineage: the live registry row is still shadow at 0 bps after routing", (await state(H)) === "shadow" && (await bps(H)) === 0);
}

check("the infrastructure operator cannot approve canary (owner decision #214: Super Admin only)", (await code(() => approveCanary(env, O, H, { reason: "role" }))) === "forbidden");
check("registrant cannot approve their own endpoint, even once granted owner (traffic.allocate)",
  (await code(() => approveCanary(env, O_OWNER, H, { reason: "self" }))) === "approver_is_registrant" && (await state(H)) === "shadow");
check("analyst cannot approve", (await code(() => approveCanary(env, N, H, { reason: "x" }))) === "forbidden");
r = await approveCanary(env, P, H, { reason: "shadow report clean" });
check("approver grants canary at the first rung (100 bps)", r.state === "canary" && (await bps(H)) === 100);
const canaryTransition = (await history(db, H)).find(row => row.kind === "approve_canary");
const atCanary = await versionAt(db, "endpoint", H, canaryTransition.created_at);
check("the active registry configuration agrees with the canary transition",
  atCanary?.version === canaryTransition.endpoint_version && JSON.parse(atCanary.snapshot_json).traffic_bps === 100, atCanary);
check("canary endpoint is routable for its verified capability", await routableFor(H));
r = await increase(env, P, H, { reason: "canary healthy" });
check("increase 1 → serving 1000 bps", r.state === "serving" && (await bps(H)) === 1000);
check("an increase on an old shadow report is refused and changes nothing",
  (await code(() => increase(env, P, H, { reason: "later", now: Date.now() + 1e12 }))) === "shadow_report_stale" && (await bps(H)) === 1000);
r = await increase(env, P, H, { reason: "still healthy" });
check("increase 2 → serving 5000 bps", (await bps(H)) === 5000);
check("the infrastructure operator cannot roll back (owner only)", (await code(() => rollBack(env, O, H, { reason: "role" }))) === "forbidden");
r = await rollBack(env, P, H, { reason: "latency regression" });
check("roll back → previous rung (1000)", r.state === "serving" && (await bps(H)) === 1000);
const otherChains = async () => JSON.stringify([
  (await db.prepare("SELECT * FROM provider_endpoints WHERE chain_id <> 'fixture-evm' ORDER BY id").all()).results,
  (await db.prepare("SELECT c.* FROM provider_endpoint_capabilities c JOIN provider_endpoints e ON e.id = c.endpoint_id WHERE e.chain_id <> 'fixture-evm' ORDER BY c.endpoint_id, c.capability").all()).results]);
const othersBefore = await otherChains();
check("the infrastructure operator cannot quarantine (owner only)", (await code(() => quarantine(env, O, H, { reason: "role" }))) === "forbidden");
r = await quarantine(env, P, H, { reason: "operator investigation" });
check("#244 (S08-N48): quarantining one endpoint leaves every other chain's endpoints and capabilities byte-identical",
  othersBefore === await otherChains() && JSON.parse(othersBefore)[0].length > 0, JSON.parse(othersBefore)[0].length);
check("quarantine → no traffic, not routable", r.state === "quarantined" && (await bps(H)) === 0 && !(await routableFor(H)));
check("quarantined cannot be increased", (await code(() => increase(env, P, H, { reason: "x" }))) === "invalid_transition");
r = await startVerification(env, O, H, { reason: "re-verify after fix" });
check("quarantined may return to verifying", r.state === "verifying");
check("the infrastructure operator cannot retire (registry.endpoint.retire is owner only)", (await code(() => retire(env, O, H, { reason: "role" }))) === "forbidden");
r = await retire(env, P, H, { reason: "decommissioned" });
const retired = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(H).first();
check("retire → retired, locator reference cleared, history kept", r.state === "retired" && retired.locator_ref === null && (await history(db, H)).length === 10, (await history(db, H)).length);
check("retired is final", (await code(() => startVerification(env, O, H, { reason: "x" }))) === "invalid_transition");
// S08-N18: a retired source keeps its history and registry row but never returns to candidate selection.
{
  const reg = await loadRegistry(db);
  check("S08-N18: retired endpoint stays in the registry and history but is not a candidate",
    reg.endpoints.some((e) => e.id === H && e.enrollment_state === "retired") && (await history(db, H)).length === 10 && !(await routableFor(H)));
}

const hist = await history(db, H);
const aud = await audits(H);
check("every step has an audit entry with actor, reason, before and after", aud.length === hist.length &&
  aud.every((a) => a.actor_id && a.reason && a.after_json && (a.before_json || JSON.parse(a.after_json).kind === "register")), { aud: aud.length, hist: hist.length });
check("transition kinds in order", hist.map((h) => h.kind).join() ===
  "register,start_verification,verification_passed,approve_canary,increase,increase,roll_back,quarantine,start_verification,retire" ||
  hist.map((h) => h.kind).join() === "register,start_verification,verification_passed,approve_canary,increase,increase,roll_back,quarantine,start_verification,retire", hist.map((h) => h.kind));
// S08-23: a rollback and a quarantine leave distinct visible and audit effects.
{
  const byKind = (k) => { const i = hist.findIndex((h) => h.kind === k); return { b: JSON.parse(aud[i].before_json), a: JSON.parse(aud[i].after_json) }; };
  const rb = byKind("roll_back"), q = byKind("quarantine");
  check("rollback vs quarantine: the rollback audit row records serving 5000 → 1000 bps (still routable)",
    rb.a.kind === "roll_back" && rb.b.from_bps === 5000 && rb.a.to_state === "serving" && rb.a.to_bps === 1000, rb);
  check("rollback vs quarantine: the quarantine audit row records serving → quarantined at 0 bps", q.a.kind === "quarantine" && q.a.to_state === "quarantined" && q.a.to_bps === 0, q);
  check("rollback vs quarantine: distinct kinds and consecutive versions, never the same audit effect", rb.a.kind !== q.a.kind && q.b.version === rb.a.version && q.a.version === rb.a.version + 1);
}
check("approver recorded separately from registrant", hist.find((h) => h.kind === "approve_canary").actor_id === P.user.id && hist[0].actor_id === O.user.id);
check("canary approval links the shadow report", hist.find((h) => h.kind === "approve_canary").evidence_ref === "shadow:" + rep.id);
check("verification step links its evidence", /^verification:/.test(hist.find((h) => h.kind === "verification_passed").evidence_ref || ""));
check("each transition is a registry version with attribution", (await db.prepare("SELECT COUNT(*) n FROM provider_registry_versions WHERE entity_type='endpoint' AND entity_id = ?").bind(H).first()).n === hist.length);
// Several transitions can share one millisecond. The transition's version
// identifies the exact approval snapshot after subsequent writes.
const recordedCanary = await db.prepare(
  "SELECT snapshot_json FROM provider_registry_versions WHERE entity_type = 'endpoint' AND entity_id = ? AND version = ?"
).bind(H, canaryTransition.endpoint_version).first();
check("the canary approval still identifies its exact configuration after subsequent transitions",
  !!recordedCanary && JSON.parse(recordedCanary.snapshot_json).traffic_bps === 100, recordedCanary);
check("transition history is append-only", /enrollment_history_append_only/.test(await code(() => run("UPDATE endpoint_transitions SET reason = 'x' WHERE endpoint_id = ?", H)) || ""));
check("history line count matches", hist.length === 10, hist.length);

// ---- fixtures from the issue -------------------------------------------------------------
await register(env, O, spec("BADG", "fx-badgenesis"), { reason: "fixture" });
await startVerification(env, O, "BADG", { reason: "fixture" });
r = await recordVerification(env, O, "BADG", sim({ genesis: BAD_G }), { reason: "probe" });
check("wrong genesis → verification_failed, capabilities failed, operator event", !r.passed && r.state === "verification_failed" &&
  r.results.identity.problems.includes("wrong_genesis") &&
  (await db.prepare("SELECT COUNT(*) n FROM provider_endpoint_capabilities WHERE endpoint_id='BADG' AND state='verified'").first()).n === 0 &&
  (await db.prepare("SELECT COUNT(*) n FROM endpoint_events WHERE endpoint_id='BADG' AND kind='verification_failed'").first()).n === 1, r.results.identity);
check("verification_failed cannot reach canary", (await code(() => approveCanary(env, P, "BADG", { reason: "x" }))) === "invalid_transition");
{
  const refused = await code(() => run("UPDATE provider_endpoints SET enrollment_state='canary', traffic_bps=100 WHERE id='BADG'"));
  check("database refuses traffic to the wrong-genesis endpoint even if the workflow is bypassed",
    /endpoint_identity_unverified|not_routable|enrollment_shadow_required/.test(refused || ""), refused);
}
r = await startVerification(env, O, "BADG", { reason: "retry with fixed node" });
check("verification_failed may retry", r.state === "verifying");
check("S08-N33: a wrong-genesis source retrying verification is still not a candidate and carries no traffic",
  !(await routableFor("BADG")) && (await bps("BADG")) === 0);
check("S08-N33: a second wrong-genesis probe fails again; only new passing verification can change that",
  (await recordVerification(env, O, "BADG", sim({ genesis: "0x" + "77".repeat(32) }), { reason: "probe again" })).state === "verification_failed" && !(await routableFor("BADG")));
r = await startVerification(env, O, "BADG", { reason: "retry after genesis fix" });

await register(env, O, spec("NOLOGS", "fx-nologs", [{ capability: "state_at_block" }, { capability: "logs", max_log_range: 100 }]), { reason: "fixture" });
await startVerification(env, O, "NOLOGS", { reason: "fixture" });
r = await recordVerification(env, O, "NOLOGS", sim({ logs: false }), { reason: "probe" });
const capRows = Object.fromEntries((await db.prepare("SELECT capability, state FROM provider_endpoint_capabilities WHERE endpoint_id='NOLOGS'").all()).results.map((x) => [x.capability, x.state]));
check("missing declared capability: logs failed_verification, state verified, endpoint to shadow", r.passed && capRows.logs === "failed_verification" && capRows.state_at_block === "verified", capRows);
await runShadow(env, O, "NOLOGS", { candidate: sim({ logs: false }), reference, referenceEndpointId: "REF", samples: samples() });
await approveCanary(env, P, "NOLOGS", { reason: "fixture" });
check("…never routable for the capability it failed", (await routableFor("NOLOGS", "state_at_block")) && !(await routableFor("NOLOGS", "logs")));

await register(env, O, spec("SDIV", "fx-shadowdiv"), { reason: "fixture" });
await startVerification(env, O, "SDIV", { reason: "fixture" });
await recordVerification(env, O, "SDIV", sim(), { reason: "probe" });
const sdiv = await runShadow(env, O, "SDIV", { candidate: sim({ divergeFrom: 910 }), reference, referenceEndpointId: "REF", samples: samples() });
check("divergence at a finalized block during shadow → report fails", !sdiv.passed && sdiv.mismatches > 0 && sdiv.reasons.includes("finalized_mismatch"), sdiv);
check("…canary refused on a failed report", (await code(() => approveCanary(env, P, "SDIV", { reason: "x" }))) === "shadow_report_failed");
check("…shadow endpoint stays in shadow (no guard needed, never served)", (await state("SDIV")) === "shadow");

await register(env, O, spec("CDIV", "fx-canarydiv"), { reason: "fixture" });
await startVerification(env, O, "CDIV", { reason: "fixture" });
await recordVerification(env, O, "CDIV", sim(), { reason: "probe" });
await runShadow(env, O, "CDIV", { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples() });
await approveCanary(env, P, "CDIV", { reason: "clean shadow" });
const cdiv = await runShadow(env, O, "CDIV", { candidate: sim({ divergeFrom: 905 }), reference, referenceEndpointId: "REF", samples: samples() });
const cdivHist = await history(db, "CDIV");
check("becomes divergent during canary → automatic quarantine, no human action", cdiv.guard && (await state("CDIV")) === "quarantined" && (await bps("CDIV")) === 0 &&
  cdivHist.at(-1).kind === "guard_quarantine" && cdivHist.at(-1).actor_id === "system:guard", cdivHist.at(-1));
check("…operator event left for the guard action", (await db.prepare("SELECT signal FROM endpoint_events WHERE endpoint_id='CDIV' AND kind='guard_quarantine'").first()).signal === "finalized_divergence");
check("…guard transition is audited and links the shadow evidence", (await audits("CDIV")).at(-1).actor_id === "system:guard" && /^shadow:/.test(cdivHist.at(-1).evidence_ref));

await register(env, O, spec("LAG", "fx-lag"), { reason: "fixture" });
await startVerification(env, O, "LAG", { reason: "fixture" });
await recordVerification(env, O, "LAG", sim(), { reason: "probe" });
const lag = await runShadow(env, O, "LAG", { candidate: sim({ head: 950, finalized: 940 }), reference, referenceEndpointId: "REF", samples: samples() });
check("lagging endpoint fails shadow on lag", !lag.passed && lag.reasons.includes("lag") && lag.lag === 50, lag);
const few = await runShadow(env, O, "LAG", { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples(5) });
check("too few samples fails shadow", !few.passed && few.reasons.includes("too_few_samples"));
const ok2 = await runShadow(env, O, "LAG", { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples() });
check("a passing report older than the allowed age does not authorize canary",
  ok2.passed && (await code(() => approveCanary(env, P, "LAG", { reason: "x", now: Date.now() + 2 * 86400000 }))) === "shadow_report_stale");

// ---- guard signals on a live endpoint ------------------------------------------------------
r = await guard(env, "NOLOGS", "wrong_network", { health: "fixture-1" });
check("wrong-network signal quarantines a live endpoint", r.state === "quarantined" && (await bps("NOLOGS")) === 0);
r = await guard(env, "NOLOGS", "unhealthy", {});
check("guard is idempotent on a quarantined endpoint", r.unchanged === true);
check("unknown guard signal refused", (await code(() => guard(env, "NOLOGS", "bored", {}))) === "unknown_signal");

// ---- permissions, ladder top, concurrency --------------------------------------------------
check("auditor cannot register", (await code(() => register(env, U, spec("UX", "fx-race"), { reason: "x" }))) === "forbidden");
check("analyst cannot quarantine", (await code(() => quarantine(env, N, "SDIV", { reason: "x" }))) === "forbidden");
check("unknown operation refused", (await code(() => applyNodeOperation(env, O, "SDIV", "teleport", {}))) === "unknown_operation");

await register(env, O, spec("RACE", "fx-race"), { reason: "fixture" });
await startVerification(env, O, "RACE", { reason: "fixture" });
await recordVerification(env, O, "RACE", sim(), { reason: "probe" });
await runShadow(env, O, "RACE", { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples() });
await approveCanary(env, P, "RACE", { reason: "fixture" });
const raceAuditBefore = (await audits("RACE")).length;
const both = await Promise.allSettled([increase(env, P, "RACE", { reason: "a" }), increase(env, P, "RACE", { reason: "b" })]);
check("two concurrent increases: exactly one applies, the other is a version conflict",
  both.filter((x) => x.status === "fulfilled").length === 1 && both.find((x) => x.status === "rejected").reason.code === "version_conflict" && (await bps("RACE")) === 1000,
  both.map((x) => x.reason && x.reason.code));
check("…and the losing attempt left no transition or audit row", (await audits("RACE")).length === raceAuditBefore + 1 && (await history(db, "RACE")).length === raceAuditBefore + 1);
await increase(env, P, "RACE", { reason: "x" }); await increase(env, P, "RACE", { reason: "x" });
check("top of the ladder refused", (await bps("RACE")) === 10000 && (await code(() => increase(env, P, "RACE", { reason: "x" }))) === "at_top_of_ladder");
r = await rollBack(env, P, "RACE", { toZero: true, reason: "emergency" });
check("roll back to zero → shadow", r.state === "shadow" && (await bps("RACE")) === 0);

// Registry writes outside the workflow get the same protection (#204).
{
  const { updateEndpoint } = await import("../worker/lib/provider-registry.js");
  const cur = await db.prepare("SELECT version FROM provider_endpoints WHERE id = 'SDIV'").first();
  const t = Date.now();
  const two = await Promise.allSettled([
    updateEndpoint(db, { id: "SDIV", baseVersion: cur.version, patch: { priority: 7 }, actor: { id: "op" }, reason: "a", now: t }),
    updateEndpoint(db, { id: "SDIV", baseVersion: cur.version, patch: { priority: 8 }, actor: { id: "op" }, reason: "b", now: t }),
  ]);
  const open = (await db.prepare("SELECT COUNT(*) n FROM provider_registry_versions WHERE entity_type='endpoint' AND entity_id='SDIV' AND valid_to IS NULL").first()).n;
  check("registry: two same-millisecond updates → one applies, one version_conflict, one open history row",
    two.filter((x) => x.status === "fulfilled").length === 1 && two.find((x) => x.status === "rejected").reason.code === "version_conflict" && open === 1,
    [two.map((x) => x.reason && x.reason.code), open]);
}

// ---- #244 failover rehearsal finding: failback after a quarantine is two-person ----------
// An endpoint with no registrant on record (seeded before enrollment existed) is
// quarantined; whoever restarts verification proposes the failback and cannot
// also approve it. Before this rule the same operator could do both.
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-seeded', 'fx-seeded', 'https_rpc', 'designated_owner', 0, 0)`);
await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
           VALUES ('SEEDED', 'fx-seeded', 'fixture-evm', 5, 'quarantined', 0, ?, ?, 'pass', 0, 0)`, NET, G);
for (const c of ["state_at_block", "latest_block", "finalized_block"]) await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('SEEDED', ?, 'verified')`, c);
await startVerification(env, P, "SEEDED", { reason: "reconnected; re-verify before failback" });
await recordVerification(env, P, "SEEDED", sim());
await runShadow(env, P, "SEEDED", { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples() });
check("#244: whoever restarted verification after a quarantine cannot approve the failback (no registrant on record)",
  (await code(() => approveCanary(env, P, "SEEDED", { reason: "self failback" }))) === "approver_started_verification" && (await state("SEEDED")) === "shadow");
r = await approveCanary(env, Q, "SEEDED", { reason: "second person approves failback" });
check("#244: a second owner approves the failback", r.state === "canary" && (await history(db, "SEEDED")).at(-1).actor_id === Q.user.id);

// ---- step-up on approvals (rule 2) ------------------------------------------------------
env.STEP_UP_ENFORCE = "routing";
check("with routing step-up enforced, canary approval needs a grant", (await code(() => approveCanary(env, P, "RACE", { reason: "x" }))) === "step_up_required");
const lastRep = await db.prepare("SELECT id FROM endpoint_shadow_reports WHERE endpoint_id = 'RACE' ORDER BY created_at DESC, rowid DESC LIMIT 1").first();
const g1 = await stepUp(P, "traffic.allocate", "RACE", { kind: "approve_canary", to_bps: 100, report: lastRep.id });
r = await approveCanary(env, P, "RACE", { reason: "with step-up", stepUpGrant: g1 });
check("…and succeeds with a grant bound to this approval", r.state === "canary");
check("the grant is recorded in the audit row", JSON.parse((await audits("RACE")).at(-1).step_up_json).method_class === "wallet_signature");
check("a grant for a different allocation is refused", (await code(async () => increase(env, P, "RACE", { reason: "x", stepUpGrant: await stepUp(P, "traffic.allocate", "RACE", { kind: "increase", from_bps: 100, to_bps: 5000 }) }))) === "step_up_required");
// Owner decision on #214 (2026-12-10): every Super Admin node action, rollback, quarantine
// and retire included, is behind step-up ("Step-up: each one").
check("with routing step-up enforced, roll back needs a grant and changes nothing without one",
  (await code(() => rollBack(env, P, "RACE", { reason: "x" }))) === "step_up_required" && (await state("RACE")) === "canary" && (await bps("RACE")) === 100);
r = await rollBack(env, P, "RACE", { reason: "with step-up", stepUpGrant: await stepUp(P, "endpoint.quarantine", "RACE", { kind: "roll_back", from_bps: 100, to_bps: 0 }) });
check("…and succeeds with a grant bound to this roll back", r.state === "shadow" && (await bps("RACE")) === 0);
check("with routing step-up enforced, manual quarantine needs a grant and changes nothing without one",
  (await code(() => quarantine(env, P, "RACE", { reason: "x" }))) === "step_up_required" && (await state("RACE")) === "shadow");
check("a roll back grant does not serve a quarantine",
  (await code(async () => quarantine(env, P, "RACE", { reason: "x", stepUpGrant: await stepUp(P, "endpoint.quarantine", "RACE", { kind: "roll_back", from_bps: 0, to_bps: 0 }) }))) === "step_up_required");
r = await quarantine(env, P, "RACE", { reason: "with step-up", stepUpGrant: await stepUp(P, "endpoint.quarantine", "RACE", { kind: "quarantine" }) });
check("…and succeeds with a grant bound to this quarantine", r.state === "quarantined");
r = await guard(env, "NOLOGS", "unhealthy", { health: "fixture" });
check("the automatic guard quarantines with no step-up even when enforced (system:guard is not a principal)", r.state === "quarantined" && (await bps("NOLOGS")) === 0);
check("with routing step-up enforced, retire needs a grant", (await code(() => retire(env, P, "RACE", { reason: "x" }))) === "step_up_required" && (await state("RACE")) === "quarantined");
check("a registry.endpoint.update grant does not serve a retire (retire has its own permission)",
  (await code(async () => retire(env, P, "RACE", { reason: "x", stepUpGrant: await stepUp(P, "registry.endpoint.update", "RACE", { kind: "retire" }) }))) === "step_up_required");
r = await retire(env, P, "RACE", { reason: "with step-up", stepUpGrant: await stepUp(P, "registry.endpoint.retire", "RACE", { kind: "retire" }) });
check("…and succeeds with a grant for registry.endpoint.retire", r.state === "retired");
delete env.STEP_UP_ENFORCE;

// ---- #214: every invalid transition in the state table is refused with a typed error ------
{
  // One endpoint seeded in each workflow state; every operator action whose `from` excludes
  // that state must fail with invalid_transition and leave state, allocation and version as they were.
  const seed = { registered: ["registered", null, 0], verifying: ["verifying", null, 0], verification_failed: ["verifying", "fail", 0],
    shadow: ["shadow", "pass", 0], canary: ["canary", "pass", 100], serving: ["serving", "pass", 1000], quarantined: ["quarantined", "pass", 0], retired: ["retired", "pass", 0] };
  check("matrix: the seed covers every workflow state", WORKFLOW_STATES.every((st) => seed[st]), WORKFLOW_STATES.filter((st) => !seed[st]));
  const ops = {
    start_verification: (id) => startVerification(env, O, id, { reason: "matrix" }),
    verification_passed: (id) => recordVerification(env, O, id, sim(), { reason: "matrix" }),
    approve_canary: (id) => approveCanary(env, P, id, { reason: "matrix" }),
    increase: (id) => increase(env, P, id, { reason: "matrix" }),
    roll_back: (id) => rollBack(env, P, id, { reason: "matrix" }),
    quarantine: (id) => quarantine(env, P, id, { reason: "matrix" }),
    retire: (id) => retire(env, P, id, { reason: "matrix" }),
  };
  const wrong = [];
  let pairs = 0;
  for (const st of WORKFLOW_STATES) {
    for (const [kind, op] of Object.entries(ops)) {
      if (TRANSITIONS[kind].from.includes(st)) continue;
      const id = `MX_${st}_${kind}`.toUpperCase();
      const [es, lv, b] = seed[st];
      await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, "p-" + id, "p-" + id);
      await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
                 VALUES (?, ?, 'fixture-evm', 50, ?, ?, ?, ?, ?, 0, 0)`, id, "p-" + id, es, b, NET, G, lv);
      await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, id);
      const before = await db.prepare("SELECT enrollment_state, traffic_bps, version, last_verification FROM provider_endpoints WHERE id = ?").bind(id).first();
      const c = await code(() => op(id));
      const after = await db.prepare("SELECT enrollment_state, traffic_bps, version, last_verification FROM provider_endpoints WHERE id = ?").bind(id).first();
      pairs++;
      if (c !== "invalid_transition" || JSON.stringify(before) !== JSON.stringify(after) || (await history(db, id)).length) wrong.push({ st, kind, c, before, after });
    }
  }
  check(`matrix: all ${pairs} (state × action) pairs outside the transition table are refused with invalid_transition and change nothing`,
    pairs >= 25 && wrong.length === 0, wrong.slice(0, 5));
  const gs = [];
  for (const st of WORKFLOW_STATES.filter((x) => !TRANSITIONS.guard_quarantine.from.includes(x))) {
    const r2 = await guard(env, `MX_${st}_${Object.keys(ops).find((k) => !TRANSITIONS[k].from.includes(st))}`.toUpperCase(), "unhealthy", {});
    gs.push(r2.unchanged === true && r2.state === st);
  }
  check("matrix: the automatic guard leaves every state outside its table unchanged (registered, verifying, verification_failed, quarantined, retired)",
    gs.length === 5 && gs.every(Boolean), gs);
}

// ---- #214: a guard quarantine notifies once -------------------------------------------------
{
  const n0 = (await db.prepare("SELECT COUNT(*) n FROM endpoint_events WHERE endpoint_id = 'CDIV' AND kind = 'guard_quarantine'").first()).n;
  const again = await guard(env, "CDIV", "finalized_divergence", { shadow: "repeat" });
  const shadowAgain = await code(() => runShadow(env, O, "CDIV", { candidate: sim({ divergeFrom: 905 }), reference, referenceEndpointId: "REF", samples: samples() }));
  const n1 = (await db.prepare("SELECT COUNT(*) n FROM endpoint_events WHERE endpoint_id = 'CDIV' AND kind = 'guard_quarantine'").first()).n;
  const t1 = (await history(db, "CDIV")).filter((t) => t.kind === "guard_quarantine").length;
  check("guard: one divergence incident gives exactly one operator event and one guard transition, however often the signal repeats",
    n0 === 1 && n1 === 1 && t1 === 1 && again.unchanged === true && shadowAgain === "invalid_transition", { n0, n1, t1, again, shadowAgain });
}

// ---- #214 + #210: retiring an endpoint revokes its credential references ----------------------
{
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm-2','evm','eip155:999999002',?,'FX2',0,0)`, G);
  await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
             VALUES ('OTHER2', 'fx-ref', 'fixture-evm-2', 1, 'serving', 10000, 'eip155:999999002', ?, 'pass', 0, 0)`, G);
  const cred = (ref, ep, st, secret) => run(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, activated_at)
             VALUES (?, ?, ?, 'fixture', 'fp:0123abcd', ?, 'u_operator', 1, 1, ?)`, ref, ep, secret, st, st === "active" ? 1 : null);
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-ret', 'fx-ret', 'https_rpc', 'designated_owner', 0, 0)`);
  await register(env, O, spec("RET", "fx-ret"), { reason: "fixture for retire" });
  await cred("cred:ret-active", "RET", "active", "FIXTURE_RET_A");
  await cred("cred:ret-next", "RET", "pending_verification", "FIXTURE_RET_B");
  await cred("cred:other-active", "OTHER2", "active", "FIXTURE_OTHER");
  const credState = async (ref) => (await db.prepare("SELECT state FROM chain_credentials WHERE ref = ?").bind(ref).first()).state;
  const others = async () => JSON.stringify([JSON.parse(await otherChains()),
    (await db.prepare("SELECT * FROM chain_credentials WHERE endpoint_id <> 'RET' ORDER BY ref").all()).results]);
  const othersBeforeRetire = await others();

  check("retire with live references needs credentials.rotate too: an analyst is refused and nothing changes",
    (await code(() => retire(env, N, "RET", { reason: "x" }))) === "forbidden" && (await credState("cred:ret-active")) === "active" && (await state("RET")) === "registered");
  r = await retire(env, P, "RET", { reason: "decommissioned with its credentials" });
  const ra = (await audits("RET")).at(-1);
  check("retire revokes every live credential reference of the endpoint in the same audited batch",
    r.state === "retired" && (await credState("cred:ret-active")) === "revoked" && (await credState("cred:ret-next")) === "revoked"
    && JSON.parse(ra.after_json).revoked_refs?.join() === "cred:ret-active,cred:ret-next", { state: r.state, after: ra.after_json });
  check("2a (#210): retire returns the out-of-band secret deletion for each revoked reference",
    JSON.stringify(r.secret_delete) === JSON.stringify([
      { ref: "cred:ret-active", secret_name: "FIXTURE_RET_A", action: "delete_required", shared_with: [] },
      { ref: "cred:ret-next", secret_name: "FIXTURE_RET_B", action: "delete_required", shared_with: [] },
    ]), r.secret_delete);
  const resolved = await code(() => resolveCredential(env, "RET"));
  check("…a read through the retired endpoint's reference now fails closed", resolved !== null, resolved);
  check("retire leaves every other chain's endpoints, capabilities and credential references byte-identical", othersBeforeRetire === await others());

  // A restore from a backup taken before the retire brings the references back as live; the
  // #210 restore guard re-applies the revocations from the retire's audit row.
  const trig = (await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_chain_credentials_transition'").first()).sql;
  db.db.exec("DROP TRIGGER trg_chain_credentials_transition");
  db.db.exec("UPDATE chain_credentials SET state = 'active', revoked_at = NULL WHERE ref = 'cred:ret-active'");
  db.db.exec("UPDATE chain_credentials SET state = 'pending_verification', revoked_at = NULL WHERE ref = 'cred:ret-next'");
  db.db.exec(trig);
  const g = await reapplyCredentialEndsAfterRestore(env, { now: Date.now() });
  check("restore: references revoked by retire are revoked again by the restore guard, citing the retire's audit row",
    (await credState("cred:ret-active")) === "revoked" && (await credState("cred:ret-next")) === "revoked"
    && g.lowered.filter((x) => x.ref.startsWith("cred:ret-")).every((x) => x.to === "revoked" && x.by_audit_seq === ra.chain_seq)
    && g.lowered.filter((x) => x.ref.startsWith("cred:ret-")).length === 2 && (await credState("cred:other-active")) === "active", g);
}

// ---- an adapter that gates identity itself (#212 HTTPS) refuses instead of reporting ------------
{
  const gated = (detail) => ({ async identifyNetwork() { return { ok: false, error: { code: "wrong_network", detail } }; }, async getHead() { return { ok: false, error: { code: "wrong_network", detail } }; } });
  const chainRow = { expected_network_id: NET, expected_genesis_hash: G };
  const g = await probe(gated("wrong_genesis"), { chain: chainRow, capabilities: [] });
  const n = await probe(gated("wrong_network_id"), { chain: chainRow, capabilities: [] });
  const u = await probe({ async identifyNetwork() { return { ok: false, error: { code: "timeout" } }; } }, { chain: chainRow, capabilities: [] });
  check("probe: an adapter's own wrong_network refusal is recorded as wrong_genesis / wrong_network, not identity_unavailable",
    JSON.stringify([g.identity.problems, n.identity.problems, u.identity.problems]) === JSON.stringify([["wrong_genesis"], ["wrong_network"], ["identity_unavailable"]]),
    [g.identity.problems, n.identity.problems, u.identity.problems]);
}

// ---- shadow evidence must be a real comparison, and recent -----------------------------------
{
  await run("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-evid', 'fx-evid', 'https_rpc', 'designated_owner', 0, 0)");
  const E = "EVID", shadow = (o = {}) => runShadow(env, O, E, { candidate: sim(), reference, referenceEndpointId: "REF", samples: samples(), ...o });
  await register(env, O, spec(E, "fx-evid"), { reason: "evidence cases" });
  await startVerification(env, O, E, { reason: "checks" });
  await recordVerification(env, O, E, sim(), { reason: "probe" });
  check("shadow: an endpoint cannot be its own reference", (await code(() => shadow({ referenceEndpointId: E }))) === "reference_is_candidate" && (await code(() => shadow({ candidate: reference }))) === "reference_is_candidate");
  const same = await shadow({ samples: Array.from({ length: 25 }, () => samples(1)[0]) });
  check("shadow: one question asked 25 times is one sample and does not pass", !same.passed && same.samples === 1, same);
  const bare = (s) => ({ ...s, getBalanceAt: async (q) => ({ ...(await s.getBalanceAt(q)), block: null }) });
  const noHash = await shadow({ candidate: bare(sim()) });
  check("shadow: candidate answers with no block hash are errors, not agreement", !noHash.passed && noHash.errors === 25, noHash);
  const noRef = await shadow({ reference: bare(sim()) });
  check("shadow: samples whose reference has no block hash are not counted", !noRef.passed && noRef.samples === 0, noRef);
  check("shadow: a full comparison passes", (await shadow()).passed);

  // Quarantine and re-verify: the report from before no longer supports an approval.
  await quarantine(env, P, E, { reason: "maintenance" });
  await startVerification(env, O, E, { reason: "return", now: Date.now() + 10 });
  await recordVerification(env, O, E, sim(), { reason: "probe" });
  const canary = async () => code(async () => approveCanary(env, P, E, { reason: "back", stepUpGrant: await stepUp(P, "traffic.allocate", E, { kind: "approve_canary", from_bps: 0, to_bps: 100 }) }));
  check("canary: a shadow report from before the latest verification is refused", (await canary()) === "shadow_report_predates_verification", await canary());
}

// ---- summary for the console, policy table, audit chain ------------------------------------
const sum = await endpointSummary(db, "CDIV");
check("summary shows state, allocation, last verified block and hash", sum.state === "quarantined" && sum.traffic_bps === 0 && sum.last_verified_block && sum.last_verified_block.hash === hashOf(1000), sum);
check("every transition kind names a permission or is the guard", Object.entries(TRANSITIONS).every(([k, t]) => t.permission || k === "guard_quarantine"));
const rows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
check("audit chain verifies across the whole workflow", verifyAuditChain(rows).ok, verifyAuditChain(rows).problems);

const failed = results.filter((x) => !x.ok);
console.log(`\nendpoint-enrollment: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
