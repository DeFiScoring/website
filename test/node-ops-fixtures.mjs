// Node operations fixtures for #209 (health) and #214/#244 (console).
//
//   node test/node-ops-fixtures.mjs           check fixtures are current and consistent
//   node test/node-ops-fixtures.mjs --write   regenerate test/fixtures/node-ops/fleet.json
//
// Cross-checks against the #204 registry states (PR #270) and the #239/#240
// permission matrix (PR #292) when those modules are on the base; otherwise
// those checks are reported as not applicable yet.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fleetJson, DIMENSIONS, HEALTH, p95 } from "./sim/fleet-fixtures.mjs";
import { steady } from "./sim/scenarios/node-acceptance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fleetPath = path.join(here, "fixtures/node-ops/fleet.json");
const actionsPath = path.join(here, "fixtures/node-ops/operator-actions.json");

if (process.argv.includes("--write")) {
  fs.writeFileSync(fleetPath, await fleetJson());
  console.log("wrote " + path.relative(root, fleetPath));
  process.exit(0);
}

const results = [], notYet = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const na = (name, why) => { notYet.push(name); console.log(`N/A   ${name}  (not applicable yet: ${why})`); };
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// ---- fleet fixture --------------------------------------------------------------
const fresh = await fleetJson();
const committed = fs.existsSync(fleetPath) ? fs.readFileSync(fleetPath, "utf8") : "";
check("fleet.json is current: regenerating it gives the committed bytes (run with --write after changes)", fresh === committed, null);
check("fleet generation is deterministic", fresh === await fleetJson(), null);
const fleet = JSON.parse(fresh);
const E = fleet.endpoints;
const by = Object.fromEntries(E.map((e) => [e.id, e]));

check("every record is labelled simulator data", fleet.is_simulator === true && E.every((e) => e.is_simulator === true), null);
for (const [dim, vocab] of Object.entries(DIMENSIONS)) {
  check(`${dim}: every value is in the vocabulary`, E.every((e) => vocab.includes(e[dim])), E.map((e) => e[dim]));
  check(`${dim}: every value of the vocabulary is covered by a fixture`, vocab.every((v) => E.some((e) => e[dim] === v)), vocab.filter((v) => !E.some((e) => e[dim] === v)));
}
check("health: every value is in the #209 vocabulary and all four are covered", E.every((e) => HEALTH.includes(e.health)) && HEALTH.every((h) => E.some((e) => e.health === h)), E.map((e) => e.health));

// The design brief: show reachability, synchronization, eligibility and score use separately.
const indep = [
  ["reachable but on a divergent chain", (e) => e.transport === "connected" && e.chain_verification === "divergent"],
  ["reachable but on the wrong network", (e) => e.transport === "connected" && e.chain_verification === "wrong_network"],
  ["verified, then transport lost", (e) => e.transport === "disconnected" && e.chain_verification === "verified"],
  ["transport degraded yet still eligible", (e) => e.transport === "degraded" && e.routing_eligibility === "eligible"],
  ["verified and healthy but ineligible by enrollment (shadow)", (e) => e.chain_verification === "verified" && e.health === "healthy" && e.routing_eligibility === "ineligible"],
  ["eligible but not the scoring source (standby)", (e) => e.routing_eligibility === "eligible" && e.scoring_source === "standby"],
  ["shadow: compared, never a scoring source", (e) => e.scoring_source === "shadow" && e.routing_eligibility !== "eligible"],
];
for (const [label, pred] of indep) check(`independent dimensions: a fixture is ${label}`, E.some(pred), null);

check("exactly one endpoint is the scoring source", E.filter((e) => e.scoring_source === "serving").length === 1, E.filter((e) => e.scoring_source === "serving").map((e) => e.id));
check("the scoring source is connected, verified and eligible", E.filter((e) => e.scoring_source === "serving").every((e) => e.transport === "connected" && e.chain_verification === "verified" && e.routing_eligibility === "eligible"), null);
check("wrong-network, divergent, lagging or disconnected sources are never eligible",
  E.filter((e) => ["wrong_network", "divergent", "lagging"].includes(e.chain_verification) || e.transport === "disconnected").every((e) => e.routing_eligibility !== "eligible"), null);
check("ineligible records name their reasons", E.filter((e) => e.routing_eligibility !== "eligible").every((e) => e.eligibility_reasons.length > 0), null);
check("an unprobed endpoint is unknown, never healthy, with null metrics (not zero)",
  by["sim-unprobed"].health === "unknown" && by["sim-unprobed"].metrics.p95_latency_ms === null && by["sim-unprobed"].metrics.error_rate === null, by["sim-unprobed"]);
check("two connectors on one host share a failure domain", by["sim-local-a2"].failure_domain === by["sim-local-a"].failure_domain && by["sim-cloud-b"].failure_domain !== by["sim-local-a"].failure_domain, null);
check("lag fields: the lagging fixture is behind by more than the threshold", by["sim-cloud-lag"].metrics.head_lag_blocks > fleet.thresholds.max_head_lag_blocks, by["sim-cloud-lag"].metrics);
check("divergence is counted on the divergent fixture only", E.filter((e) => e.metrics.divergence?.count > 0).map((e) => e.id).join() === "sim-divergent", null);
check("errors are reported per closed error code", E.filter((e) => e.metrics.errors).every((e) => Object.keys(e.metrics.errors).sort().join() === "malformed,range_too_large,rate_limited,timeout,unavailable,unsupported,wrong_network"), null);
{
  const ref = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.ceil(0.95 * s.length) - 1]; };
  const cases = [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [5], [10, 10, 10, 900], Array.from({ length: 20 }, (_, i) => (i * 37) % 101)];
  check("p95 matches a reference nearest-rank calculation", cases.every((c) => p95(c) === ref(c)), cases.map((c) => [p95(c), ref(c)]));
}
{
  const { chain } = steady("fleet");
  const t = fleet.score_input_trace;
  check("score input trace: actual source is the serving endpoint, at the canonical finalized checkpoint hash",
    t.actual_source.endpoint_id === E.find((e) => e.scoring_source === "serving").id && t.checkpoint.hash === chain.blockByNumber(t.checkpoint.number).hash && t.finality === "finalized", t);
}
check("fleet fixture has no URL, IP, hostname or credential value", !/https?:|\b\d{1,3}(\.\d{1,3}){3}\b|\.(com|net|org|io)\b|cred:|secret|apikey|bearer/i.test(fresh), null);

// ---- operator actions ---------------------------------------------------------------
const ops = JSON.parse(fs.readFileSync(actionsPath, "utf8"));
const A = Object.fromEntries(ops.actions.map((a) => [a.id, a]));
const allowedFrom = (action, state) => !!A[action] && A[action].from.includes(state);

check("every action names a source state set, a permission and requires a reason", ops.actions.every((a) => Array.isArray(a.from) && a.from.length && a.permission && a.reason === true), null);
check("every action is read-only at 390px (desktop-only mutation; read-only triage on mobile)", ops.actions.every((a) => a.mobile_390 === "read_only"), null);
check("every from-state is a registry state", ops.actions.every((a) => a.from.every((s) => s === null || ops.states.includes(s))), null);
check("retired is terminal: no action starts from it", ops.actions.every((a) => !a.from.includes("retired")), null);
check("every invalid transition in the fixture is refused by the action table", ops.invalid_transitions.every((t) => !allowedFrom(t.action, t.from)), ops.invalid_transitions.filter((t) => allowedFrom(t.action, t.from)));
check("traffic-increasing actions require step-up (allocation, canary, failback, routing publish)", ["approve_canary", "increase_allocation", "failback", "publish_routing_revision"].every((a) => A[a].step_up === true), null);
check("quarantine never waits on step-up (an emergency removal must be fast)", A.quarantine.step_up === false, null);
{
  // the rehearsal walks the enrollment path without an invalid step
  let state = null, bad = [];
  for (const s of ops.rehearsal) {
    if (s.action && s.expect_state && !s.branch) {
      if (!allowedFrom(s.action, state)) bad.push({ step: s.step, from: state });
      state = s.expect_state;
    }
    if (s.fleet_fixture && s.fleet_fixture !== "score_input_trace" && !by[s.fleet_fixture]) bad.push({ step: s.step, missing: s.fleet_fixture });
  }
  check("the rehearsal is a valid walk of the action table and every fleet fixture it names exists", bad.length === 0, bad);
}

const registryLib = fs.existsSync(path.join(root, "worker/lib/provider-registry.js")) ? await import(pathToFileURL(path.join(root, "worker/lib/provider-registry.js")).href) : null;
if (registryLib) check("states equal the #204 registry enrollment states", registryLib.ENDPOINT_STATES.join() === ops.states.join(), registryLib.ENDPOINT_STATES);
else na("states equal the #204 registry enrollment states", "worker/lib/provider-registry.js is on PR #270");

const permLib = fs.existsSync(path.join(root, "worker/lib/permissions.js")) ? await import(pathToFileURL(path.join(root, "worker/lib/permissions.js")).href) : null;
if (permLib) {
  check("every action's permission exists in #292 and is a mutating permission", ops.actions.every((a) => permLib.PERMISSIONS[a.permission]?.mutates === true), ops.actions.filter((a) => !permLib.PERMISSIONS[a.permission]).map((a) => a.permission));
  const can = (role, a) => permLib.MATRIX[role].includes(A[a].permission);
  // Owner decisions on #214 (2026-12-10, answer 1a; 2026-12-13): Super Admin (#292 `owner`) performs every
  // node action; the infrastructure operator registers, verifies and starts shadow only; retire has its own
  // permission (RETIRE_PERMISSION).
  check("#292 matrix: Super Admin (owner) may perform every node action", ops.actions.every((a) => can("owner", a.id)), ops.actions.filter((a) => !can("owner", a.id)).map((a) => a.id));
  const infra = ops.actions.filter((a) => can("infra_operator", a.id)).map((a) => a.id).sort();
  check("#292 matrix: the infrastructure operator may register, verify and start shadow only", infra.join() === "register,start_shadow,start_verification", infra);
  check("#292 matrix: retire checks its own permission, which the infrastructure operator does not hold",
    A.retire.permission === permLib.RETIRE_PERMISSION && !can("infra_operator", "retire"), A.retire.permission);
  check("#292 matrix: auditor, analyst, model publisher and support may perform none", ["auditor", "analyst", "model_publisher", "support"].every((r) => ops.actions.every((a) => !can(r, a.id))), null);
  check("#292 matrix: the auditor can read the registry (inspect without modifying routing)", permLib.MATRIX.auditor.includes("registry.read"), null);
} else na("action permissions against the #239/#240 matrix", "worker/lib/permissions.js is on PR #292");

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed` + (notYet.length ? `, ${notYet.length} not applicable yet` : ""));
process.exit(failed ? 1 : 0);
