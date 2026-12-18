// #214 conformance: session 08's enrollment engine (#359,
// worker/lib/chain/enrollment.js) against session 13's operator-action
// fixtures (#375, test/fixtures/node-ops/operator-actions.json).
//
//  1. every `invalid_transitions` case is driven through the real engine from
//     a real endpoint in that state and must fail with `invalid_transition`;
//  2. the main rehearsal walk is driven step by step where #359 owns the
//     action; steps owned elsewhere name their backing suite;
//  3. permissions and state vocabularies are compared, and every difference
//     is listed in KNOWN_DIFFERENCES (asserted equal), so neither side can
//     drift silently. The differences are for the policy owners to decide.
// Offline: simulated endpoints, generated keys, the D1 shim.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1 } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import {
  register, startVerification, recordVerification, runShadow, approveCanary, increase, rollBack, quarantine, retire, guard,
  workflowState, history, TRANSITIONS, WORKFLOW_STATES,
} from "../worker/lib/chain/enrollment.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function code(fn) { try { await fn(); return null; } catch (e) { return e.code && !String(e.code).startsWith("ERR_") ? e.code : e.message; } }
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const actions = JSON.parse(fs.readFileSync(new URL("./fixtures/node-ops/operator-actions.json", import.meta.url), "utf8"));

// ---- harness (same shape as test/endpoint-enrollment.mjs) ------------------------------
const G = "0x" + "11".repeat(32), NET = "eip155:999999001";
const env = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test", AUTHZ_MODE: "roles" };
const db = env.HEALTH_DB;
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)`, NET, G);
await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-ref','fx-ref','https_rpc','designated_owner',0,0)`);
await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
           VALUES ('REF', 'fx-ref', 'fixture-evm', 1, 'serving', 10000, ?, ?, 'pass', 0, 0)`, NET, G);
await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('REF', 'state_at_block', 'verified')`);

const hashOf = (n) => "0x" + n.toString(16).padStart(64, "0");
const balance = (address, block) => String((BigInt("0x" + address.slice(2, 10)) + BigInt(block)) % 1000003n);
function sim({ genesis = G } = {}) {
  const ok = (value, block, finality = "at_block") => ({ ok: true, value, block, finality });
  return {
    async identifyNetwork() { return ok({ networkId: NET, genesisHash: genesis }); },
    async getHead({ tag }) { const n = tag === "finalized" ? 990 : 1000; return ok({ number: n, hash: hashOf(n) }, { number: n, hash: hashOf(n) }, tag); },
    async getBalanceAt({ address, block }) { return ok(balance(address, block), { number: block, hash: hashOf(block) }); },
    async getLogs() { return ok([]); },
  };
}
const samples = Array.from({ length: 25 }, (_, i) => ({ block: 900 + i, address: "0x" + (i + 1).toString(16).padStart(40, "a") }));
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
void eip191Digest;
const A = (role) => ({ role_id: role, status: "active", expires_at: null, scope_json: null });
const who = (n, id, ...roles) => ({ n, user: { id, primary_wallet: addrFor(n) }, principal: { id, is_admin: 0, assignments: roles.map(A) }, mode: "roles" });
const O = who(0xe1, "u_operator", "infra_operator");
// Owner decision on #214 (2026-12-10): canary, allocation, rollback, quarantine and retire are
// Super Admin (`owner`) only; the infrastructure operator O keeps register, verify and start shadow.
// The invalid-transition cells use a principal who holds the permission, so the refusal they
// prove is the state machine's, never a role denial.
const P = who(0xe2, "u_approver", "owner");

let seq = 0;
const spec = (id, prov) => ({ id, providerId: prov, chainId: "fixture-evm", capabilities: [{ capability: "state_at_block" }, { capability: "latest_block" }, { capability: "finalized_block" }], locatorRef: "bind:fixture_" + id.toLowerCase() });
const stateOf = async (id) => workflowState(await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first());

/** A fresh endpoint driven through the real engine to `target`. */
async function endpointIn(target) {
  const id = "EP" + (++seq), prov = "fx-" + seq;
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, prov, prov);
  await register(env, O, spec(id, prov), { reason: "conformance" });
  if (target === "registered") return id;
  if (target === "retired_from_registered") { await retire(env, P, id, { reason: "conformance" }); return id; }
  await startVerification(env, O, id, { reason: "conformance" });
  if (target === "verifying") return id;
  await recordVerification(env, O, id, sim(), { reason: "conformance" });
  if (target === "shadow") return id;
  if (target === "quarantined") { await quarantine(env, P, id, { reason: "conformance" }); return id; }
  if (target === "retired") { await retire(env, P, id, { reason: "conformance" }); return id; }
  await runShadow(env, O, id, { candidate: sim(), reference: sim(), referenceEndpointId: "REF", samples });
  await approveCanary(env, P, id, { reason: "conformance" });
  if (target === "canary") return id;
  await increase(env, P, id, { reason: "conformance" });
  return id;   // serving
}

// #375 action id → the #359 engine call (null: owned by another module; named in OWNED_ELSEWHERE)
const CALL = {
  register: null,
  start_verification: (id) => startVerification(env, O, id, { reason: "conformance" }),
  start_shadow: (id) => recordVerification(env, O, id, sim(), { reason: "conformance" }),
  approve_canary: (id) => approveCanary(env, P, id, { reason: "conformance" }),
  increase_allocation: (id) => increase(env, P, id, { reason: "conformance" }),
  roll_back: (id) => rollBack(env, P, id, { reason: "conformance" }),
  quarantine: (id) => quarantine(env, P, id, { reason: "conformance" }),
  retire: (id) => retire(env, P, id, { reason: "conformance" }),
};
const OWNED_ELSEWHERE = {
  publish_routing_revision: "#320 routing revisions (worker/lib/chain/routing-policy.js)",
  rotate_credential: "#360 credentials (worker/lib/chain/credentials.js)",
  revoke_connector: "#360 credentials and #421 connector session revocation",
  start_drain: "#425 HA controller (startDrain)",
  cancel_drain: "#425 HA controller (cancelDrain)",
  failback: "#425 HA controller (failback)",
};
// #375 action id → #359 TRANSITIONS kind, where one exists
const KIND = { start_verification: "start_verification", start_shadow: "verification_passed", approve_canary: "approve_canary", increase_allocation: "increase", roll_back: "roll_back", quarantine: "quarantine", retire: "retire" };

// ---- 1. invalid transitions ----------------------------------------------------------
for (const t of actions.invalid_transitions) {
  const owner = OWNED_ELSEWHERE[t.action];
  if (owner) {
    check(`invalid ${t.action} from ${t.from}: owned by ${owner} (not an enrollment transition)`, true, null);
    continue;
  }
  const id = await endpointIn(t.from);
  const before = await stateOf(id);
  const got = await code(() => CALL[t.action](id));
  check(`invalid ${t.action} from ${t.from} → invalid_transition (state unchanged)`, got === t.expect && (await stateOf(id)) === before && before === t.from, { got, before });
}

// ---- 2. every #375 action is either an enrollment call or owned elsewhere ---------------
for (const a of actions.actions) {
  check(`action ${a.id} has an owner: ${CALL[a.id] ? "#359 enrollment" : a.id === "register" ? "#359 register()" : OWNED_ELSEWHERE[a.id] || "NONE"}`, a.id in CALL || OWNED_ELSEWHERE[a.id], a);
}

// ---- 3. the rehearsal walk (main path) --------------------------------------------------
{
  const id = "WALK", prov = "fx-walk";
  await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, prov, prov);
  const walked = [];
  for (const step of actions.rehearsal) {
    if (step.branch) { walked.push(`${step.step}: separate endpoint (see endpoint-enrollment wrong-genesis)`); continue; }
    if (step.action === "register") await register(env, O, spec(id, prov), { reason: step.step });
    else if (step.action === "start_verification") await startVerification(env, O, id, { reason: step.step });
    else if (step.action === "start_shadow") await recordVerification(env, O, id, sim(), { reason: step.step });
    else if (step.action === "approve_canary") { await runShadow(env, O, id, { candidate: sim(), reference: sim(), referenceEndpointId: "REF", samples }); await approveCanary(env, P, id, { reason: step.step }); }
    else if (step.action === "quarantine" && /automatic/.test(step.step)) await guard(env, id, "finalized_divergence", { shadow: "rehearsal" });
    else if (step.action === "retire") await retire(env, P, id, { reason: step.step });
    else { walked.push(`${step.step}: ${step.backed_by || (step.action ? OWNED_ELSEWHERE[step.action] : "read-only (#388 input trace)")}`); continue; }
    const s = await stateOf(id);
    check(`rehearsal "${step.step}" → ${step.expect_state}`, s === step.expect_state, s);
    walked.push(`${step.step}: ${s}`);
  }
  const h = await history(db, id);
  check("rehearsal history is the audited ladder: register → verifying → shadow → canary → guard quarantine → retire", h.map((x) => x.kind).join() === "register,start_verification,verification_passed,approve_canary,guard_quarantine,retire", h.map((x) => x.kind));
  const gq = h.find((x) => x.kind === "guard_quarantine");
  check("the automatic quarantine is attributed to the system guard (no human action) and links its evidence", gq && gq.actor_id === "system:guard" && gq.evidence_ref === "shadow:rehearsal", gq);
  const aud = (await db.prepare("SELECT * FROM admin_audit_log WHERE action = 'node.transition' AND target_id = ?").bind(id).all()).results;
  check("every rehearsal transition has a durable audit row with actor, reason and after", aud.length === h.length && aud.every((a) => a.actor_id && a.reason && a.after_json), aud.length);
  check("the canary approval links its shadow report as evidence", /^shadow:/.test(h.find((x) => x.kind === "approve_canary").evidence_ref || ""), h);
  if (process.env.REHEARSAL_OUT) fs.writeFileSync(process.env.REHEARSAL_OUT, walked.join("\n") + "\n");
}

// ---- 4. vocabulary and permission differences (for the policy owners) --------------------
const KNOWN_DIFFERENCES = [
  "permission roll_back: #359 endpoint.quarantine, #375 traffic.allocate",
  "shadow entry: #359 enters shadow automatically when verification passes (verification_passed); #375 proposes a separate start_shadow action",
  "state verification_failed: explicit in #359; #375 shows it as verifying with last_verification=fail",
  "from-states start_verification: #359 also allows verification_failed",
  "from-states retire: #359 also allows verification_failed",
];
const diffs = [];
for (const a of actions.actions) {
  const kind = KIND[a.id];
  if (!kind) continue;
  const t = TRANSITIONS[kind];
  if (t.permission !== a.permission) diffs.push(`permission ${a.id}: #359 ${t.permission}, #375 ${a.permission}`);
  const extra = t.from.filter((f) => !a.from.includes(f));
  const missing = a.from.filter((f) => f && !t.from.includes(f));
  if (a.id === "start_shadow") continue;   // compared as the shadow-entry difference below
  if (extra.length) diffs.push(`from-states ${a.id}: #359 also allows ${extra.join(",")}`);
  if (missing.length) diffs.push(`from-states ${a.id}: #359 does not allow ${missing.join(",")}`);
}
if (!TRANSITIONS.start_shadow && actions.actions.some((a) => a.id === "start_shadow")) diffs.push(KNOWN_DIFFERENCES[1]);
const extraStates = WORKFLOW_STATES.filter((s) => !actions.states.includes(s));
if (extraStates.includes("verification_failed")) diffs.push(KNOWN_DIFFERENCES[2]);
const missingStates = actions.states.filter((s) => !WORKFLOW_STATES.includes(s));
check("state vocabularies: #375 has no state that #359 lacks", missingStates.length === 0, missingStates);
const sortD = (a) => [...a].sort().join("\n");
check("the permission and vocabulary differences are exactly the recorded list (none hidden, none stale)", sortD(diffs) === sortD(KNOWN_DIFFERENCES), { found: diffs, recorded: KNOWN_DIFFERENCES });
console.log("\nDifferences for the policy owners:\n  - " + diffs.join("\n  - "));

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
