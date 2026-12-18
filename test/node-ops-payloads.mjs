// Operator acceptance for the node screens (#209, #214, #244), on payloads
// built by session 08's actual modules over the #206 journey fixture.
//
//   node test/node-ops-payloads.mjs                         run the acceptance checks
//   node test/node-ops-payloads.mjs --print fleet [--role infra_operator] [--width 390] [--variant steady]
//   node test/node-ops-payloads.mjs --print node [--endpoint OWN] [--role auditor] [--width 390]
//   node test/node-ops-payloads.mjs --print routing|maintenance|score [--variant no_spare|outage|stale]
//   NODE_OPS_PAYLOADS_OUT=<dir>                              write every payload as JSON
//
// The design role map vs #292 comparison is strict: the 14 owner-decided
// changes (#214, 2026-12-10 and 2026-12-13) are applied, so any PEND fails.
//
// Checks: readable health (every produced code has words), four separate
// dimensions, no-spare and stale/withhold effects, role differences (#292,
// when present), the provider-chain choice the router actually made, 390px is
// read-only, simulator sources are labelled, no locator or credential in any
// payload. Offline.
import fs from "node:fs";
import path from "node:path";
import {
  buildWorld, fleetPayload, nodeDetailPayload, roleMapComparison, designVerdict, designMap, principalFor, routingPayload, maintenancePayload, scoreImpactPayload, readable, allowed, nodeActions, optional, HEALTH_STATES,
} from "./sim/ops-payloads.mjs";

const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network refused"); };

const arg = (name, dflt = null) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
if (process.argv.includes("--print")) {
  const screen = arg("--print"), role = arg("--role", "infra_operator"), width = arg("--width", "desktop"), variant = arg("--variant", "steady");
  const w = await buildWorld(variant);
  const out = screen === "fleet" ? fleetPayload(w, { role, width })
    : screen === "node" ? nodeDetailPayload(w, arg("--endpoint", "OWN"), { role, width })
    : screen === "routing" ? await routingPayload(w, { role })
    : screen === "maintenance" ? maintenancePayload(w, arg("--endpoint", "INC"), { role })
    : screen === "score" ? await scoreImpactPayload(w) : { error: "unknown screen" };
  console.log(JSON.stringify({ variant, ...out }, null, 2));
  globalThis.fetch = realFetch;
  process.exit(out.error ? 1 : 0);
}

const results = [];
const notApplicable = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function na(name, why) { notApplicable.push(name); console.log("N/A   " + name + " — " + why); }

const worlds = {};
for (const v of ["steady", "no_spare", "outage", "stale"]) worlds[v] = await buildWorld(v);
const payloads = {};

// ---- fleet: readable health and separate dimensions ---------------------------------------
const fleet = fleetPayload(worlds.steady);
payloads["fleet.steady.infra_operator.desktop"] = fleet;
const byId = Object.fromEntries(fleet.rows.map((r) => [r.endpoint_id, r]));
check("fleet: one row per registry endpoint of the chain, health from #209 evaluate()", fleet.rows.length === 5 && fleet.rows.every((r) => HEALTH_STATES.includes(r.health)), fleet.rows.map((r) => r.health));
const allCodes = Object.values(worlds).flatMap((w) => fleetPayload(w).rows.flatMap((r) => [...r.health_codes]));
const unworded = [...new Set(allCodes)].filter((c) => !readable(c));
check("readable health: every code the real modules produced in four incidents has operator words", unworded.length === 0, unworded);
const unwordedElig = Object.values(worlds).flatMap((w) => fleetPayload(w).rows.flatMap((r) => r.eligibility_text.filter((t) => t === null).map(() => r.endpoint_id)));
check("readable eligibility: every routability reason has operator words", unwordedElig.length === 0, unwordedElig);
check("four dimensions are separate fields on every row", fleet.rows.every((r) => ["transport", "chain_verification", "routing_eligibility", "scoring_source"].every((k) => typeof r.dimensions[k] === "string")));
check("W (wrong genesis): reachable, but chain verification says wrong_network and it is ineligible — not one merged 'red'", byId.W.dimensions.transport === "connected" && byId.W.dimensions.chain_verification === "wrong_network" && byId.W.dimensions.routing_eligibility === "ineligible", byId.W);
check("W's reasons read as words, including the wrong genesis", byId.W.eligibility_text.some((t) => /genesis/i.test(t)), byId.W.eligibility_text);
check("SIM is labelled as a simulator and is ineligible in production", byId.SIM.is_simulator && byId.SIM.dimensions.routing_eligibility === "ineligible" && byId.SIM.eligibility_text.some((t) => /simulator/i.test(t)), byId.SIM);
check("scoring source comes from the effective policy: INC and OWN serving, SB standby", byId.INC.dimensions.scoring_source === "serving" && byId.OWN.dimensions.scoring_source === "serving" && byId.SB.dimensions.scoring_source === "standby", Object.fromEntries(fleet.rows.map((r) => [r.endpoint_id, r.dimensions.scoring_source])));
check("owner class shown per row (owner node vs third party)", byId.OWN.owner_class === "designated_owner" && byId.INC.owner_class === "third_party");

// ---- outage and stale: unknown/withheld, never zero ------------------------------------------
const fOut = fleetPayload(worlds.outage);
payloads["fleet.outage.infra_operator.desktop"] = fOut;
check("outage: disconnected sources read 'Probe failed: unreachable', health unhealthy", ["INC", "OWN", "SB"].every((id) => { const r = fOut.rows.find((x) => x.endpoint_id === id); return r.health === "unhealthy" && r.dimensions.transport === "disconnected" && r.health_text.some((t) => /unreachable/i.test(t)); }), fOut.rows.map((r) => [r.endpoint_id, r.health_text]));
const sOut = await scoreImpactPayload(worlds.outage);
payloads["score.outage"] = sOut;
check("outage: the published input is withheld with a reason — value null, never 0", sOut.status === "withheld" && sOut.value === null && sOut.reason === "unavailable" && /never as zero/.test(sOut.text), sOut);
const sStale = await scoreImpactPayload(worlds.stale);
payloads["score.stale"] = sStale;
check("stale: the input is shown stale with its age (beyond the budget), wording says stale", sStale.status === "stale" && sStale.age_seconds > 3600 && /Stale/.test(sStale.text), sStale);
const sSteady = await scoreImpactPayload(worlds.steady);
payloads["score.steady"] = sSteady;
check("steady: current, traced to endpoint, version, block, checkpoint and revision", sSteady.status === "current" && sSteady.source.endpoint_id && sSteady.source.block.hash === sSteady.source.checkpoint.hash && sSteady.source.revision_id, sSteady);
const later = fleetPayload(worlds.steady, { at: worlds.steady.nowMs() + 120_000 });
payloads["fleet.steady.probe_expired"] = later;
check("an expired probe is never 'healthy': every row unknown, worded 'Unknown: no recent probe'", later.rows.every((r) => r.health === "unknown" && r.health_text.includes("Unknown: no recent probe")), later.rows.map((r) => [r.endpoint_id, r.health]));

// ---- no spare ---------------------------------------------------------------------------------
const mSteady = maintenancePayload(worlds.steady, "INC");
const mNone = maintenancePayload(worlds.no_spare, "INC");
payloads["maintenance.steady.INC"] = mSteady; payloads["maintenance.no_spare.INC"] = mNone;
check("steady: draining INC has an independent spare (another failure domain)", !mSteady.no_spare && mSteady.drain !== "blocked_without_force" && mSteady.spares.some((s) => s.independent), mSteady);
check("no spare: with OWN and SB quarantined, draining INC is blocked without force and says why", mNone.no_spare && mNone.coverage_loss && mNone.drain === "blocked_without_force" && /No independent spare/.test(mNone.text), mNone);
const rNone = await routingPayload(worlds.no_spare);
payloads["routing.no_spare"] = rNone;
check("no spare: routing shows one primary, no standby, and the excluded sources with words", rNone.primaries.length === 1 && rNone.standbys.length === 0 && rNone.excluded.length === 2 && rNone.excluded.every((x) => x.text.every(Boolean)), rNone);

// ---- actual provider-chain choice ----------------------------------------------------------
const rt = await routingPayload(worlds.steady);
payloads["routing.steady"] = rt;
check("routing: the actual choice is the router's served endpoint with its provider and owner class", rt.actual_choice.endpoint_id && ["INC", "OWN"].includes(rt.actual_choice.endpoint_id) && rt.actual_choice.provider_id && rt.actual_choice.block.number === 24, rt.actual_choice);
check("routing: owner-node coverage per chain — jx-evm has an owner node, jx-two is third-party only (gap worded)", rt.owner_node_coverage.find((g) => g.chain_id === "jx-evm").gap === false && rt.owner_node_coverage.find((g) => g.chain_id === "jx-two").gap === true && /third-party/.test(rt.owner_node_coverage.find((g) => g.chain_id === "jx-two").text), rt.owner_node_coverage);
const rOut = await routingPayload(worlds.outage);
check("routing in an outage: no choice, withheld with words", rOut.actual_choice.withheld && rOut.actual_choice.text === "Unreachable", rOut.actual_choice);

// ---- roles (#292) ---------------------------------------------------------------------------
check("Fleet is read-only for every role (owner decision 2026-12-09): no action on any row", ["infra_operator", "owner", "auditor"].every((role) => fleetPayload(worlds.steady, { role }).rows.every((r) => r.actions.length === 0)) && fleet.read_only);
// Owner decision 2026-12-10: the #214 design map is authoritative (Super Admin = #292 owner).
// The screen side needs only the design map, so these run on every base.
const roles = ["infra_operator", "owner", "auditor", "analyst", "support", "model_publisher"];
const detail = Object.fromEntries(roles.map((role) => [role, nodeDetailPayload(worlds.steady, "OWN", { role })]));
for (const [role, p] of Object.entries(detail)) payloads[`node.steady.OWN.${role}.desktop`] = p;
const acts = (role) => (detail[role].actions || []).map((a) => a.action).sort();
const expected = (role) => Object.keys(nodeActions()).filter((a) => designVerdict(role, a) !== "no").sort();
check("design map is authoritative: node detail offers each role exactly the design's actions (owner, infra_operator, auditor)",
  ["owner", "infra_operator", "auditor"].every((r) => JSON.stringify(acts(r)) === JSON.stringify(expected(r))), Object.fromEntries(["owner", "infra_operator", "auditor"].map((r) => [r, acts(r)])));
check("Super Admin: every node action, each behind step-up", acts("owner").length === Object.keys(nodeActions()).length && detail.owner.actions.every((a) => a.step_up), detail.owner.actions);
check("infra_operator: register and verify only (step-up); no canary, allocation, drain, rollback, quarantine, rotate or retire",
  acts("infra_operator").length > 0 && acts("infra_operator").every((a) => /^(start_verification|verification_passed|verification_failed)$/.test(a)) && detail.infra_operator.actions.every((a) => a.step_up), acts("infra_operator"));
check("routing publish and drain are Super Admin only, behind step-up (owner decision 2026-12-13)",
  ["publish_routing_revision", "drain"].every((a) => detail.owner.actions.some((x) => x.action === a && x.step_up) && !acts("infra_operator").includes(a) && !acts("auditor").includes(a)), { owner: acts("owner"), infra_operator: acts("infra_operator") });
check("auditor: node detail is readable, no action, and says it can inspect but not change", !detail.auditor.denied && acts("auditor").length === 0 && /inspect but not change/.test(detail.auditor.note), detail.auditor);
check("roles the frame does not list take no node action (analyst, model_publisher)", acts("analyst").length === 0 && acts("model_publisher").length === 0, { analyst: acts("analyst"), model_publisher: acts("model_publisher") });
{
  const m2 = maintenancePayload(worlds.steady, "INC", { role: "auditor" });
  const m3 = maintenancePayload(worlds.steady, "INC", { role: "infra_operator" });
  check("maintenance: drain is Super Admin only, behind step-up (auditor and infra_operator: not permitted)", m2.drain === "not_permitted" && m3.drain === "not_permitted" && mSteady.drain_step_up, { m2: m2.drain, m3: m3.drain });
}
let pendingCount = 0;
if (optional.permissions) {
  check("support: no endpoint data at all", detail.support.denied && !("dimensions" in detail.support), detail.support);
  check("every offered action names a real #292 permission and what #292 answers today", Object.values(detail).every((p) => (p.actions || []).every((a) => optional.permissions.PERMISSIONS[a.permission] && typeof a.server_allows === "boolean")));
  const customer = optional.permissions.authorizeRoles({ id: "customer", assignments: [] }, "registry.read", {}, { now: 1 }).allow;
  check("a customer account (no role) is denied the registry read — the console shows Not found", customer === false);
  const cmp = roleMapComparison();
  payloads["design-role-map-vs-292"] = cmp;
  check("design role map compared with #292 for every (action, role) pair", cmp.ran && cmp.rows.length === designMap.actions.length * 3, cmp.rows.length);
  check("#292 has no disagreement with the design beyond the owner-decided pending changes", cmp.new_drift.length === 0, cmp.new_drift);
  for (const d of cmp.pending) console.log(`PEND  #292 to change (owner decision): ${d.role} for "${d.action}" (${d.permission}) — design ${d.design}, #292 ${d.code}`);
  for (const k of cmp.resolved) console.log(`DONE  pending #292 change now matches the design: ${k}`);
  // Strict by default since the 14 owner-decided changes landed in permissions.js (S09):
  // any pair still pending is a regression.
  check("strict: #292 matches the design map exactly (all 14 owner-decided changes applied)", cmp.pending.length === 0 && cmp.resolved.length === 14, { pending: cmp.pending.length, resolved: cmp.resolved.length });
  check("retire has its own permission, separate from register, and the infrastructure operator holds register but not retire",
    optional.permissions.RETIRE_PERMISSION === "registry.endpoint.retire" && optional.permissions.PERMISSIONS[optional.permissions.RETIRE_PERMISSION]
      && optional.permissions.RETIRE_PERMISSION !== "registry.endpoint.update"
      && allowed("infra_operator", "registry.endpoint.update") && !allowed("infra_operator", optional.permissions.RETIRE_PERMISSION)
      && allowed("owner", optional.permissions.RETIRE_PERMISSION),
    { retire: optional.permissions.RETIRE_PERMISSION });
  pendingCount = cmp.pending.length;
} else {
  na("support/customer denial and server_allows (#292)", "worker/lib/permissions.js absent on this base");
  na("design role map vs #292", "worker/lib/permissions.js absent on this base");
}
if (optional.enrollment) check("node actions come from #359's TRANSITIONS", Object.keys(nodeActions()).includes("approve_canary") && Object.keys(nodeActions()).includes("guard_quarantine") === false);
else na("node actions from #359 TRANSITIONS", "worker/lib/chain/enrollment.js absent; the fallback list with the same #292 names is used");

// ---- 390px ---------------------------------------------------------------------------------------
const mobile = fleetPayload(worlds.steady, { width: "390" });
payloads["fleet.steady.infra_operator.390"] = mobile;
const mobileDetail = nodeDetailPayload(worlds.steady, "OWN", { width: "390" });
payloads["node.steady.OWN.infra_operator.390"] = mobileDetail;
check("390px: node detail is read-only triage — no action, even for the infrastructure operator", mobileDetail.actions.length === 0 && mobile.rows.every((r) => r.actions.length === 0), mobileDetail.actions);
check("390px: every row still has the four dimensions, health words and fallback state", mobile.rows.every((r) => Object.keys(r.dimensions).length === 4 && Array.isArray(r.health_text) && "fallback_state" in r));
check("a source never verified shows 'Unknown' for its last verified block, not 0", byId.W.last_verified_block === null && /^Unknown/.test(byId.W.last_verified_text) && fleet.rows.filter((r) => r.last_verified_block != null).every((r) => r.last_verified_block > 0), byId.W);

// ---- hygiene ----------------------------------------------------------------------------------------
const text = JSON.stringify(payloads);
check("no URL, locator, credential or hostname in any payload", !/https?:|bind:|cred:|\.example\b|token=/.test(text));
check("no network request was attempted", fetched === 0, fetched);
if (process.env.NODE_OPS_PAYLOADS_OUT) {
  fs.mkdirSync(process.env.NODE_OPS_PAYLOADS_OUT, { recursive: true });
  for (const [k, v] of Object.entries(payloads)) fs.writeFileSync(path.join(process.env.NODE_OPS_PAYLOADS_OUT, k + ".json"), JSON.stringify(v, null, 2) + "\n");
}
globalThis.fetch = realFetch;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nnode-ops-payloads: ${results.length - failed}/${results.length} passed${notApplicable.length ? `, ${notApplicable.length} not applicable yet` : ""}${pendingCount ? `, ${pendingCount} #292 changes pending (owner decisions 2026-12-10 and 2026-12-13)` : ""}`);
process.exit(failed ? 1 : 0);
