// Operator-console payloads for the node screens (#209, #214, #244), built by
// running session 08's actual modules over the #206 journey fixture:
//
//   registry + routability (#204)  · health recorder, adminHealthView, freshness (#209)
//   finality + checkpointer (#208) · routing revision, resolveEffective, router (#258)
//   input trace, ownerAdapterGaps (#388) · permissions (#292) and enrollment
//   transitions (#359) when those modules are present on the base
//
// A payload is what a screen would be given; rendering stays with the console
// owners. Every value is synthetic. Nothing here contacts a network, reads a
// credential or carries a locator.
import fs from "node:fs";
import * as iface from "../../worker/lib/chain/interface.js";
import { D1 } from "../d1.mjs";
import { createSimulator205Adapter } from "./adapter-205.mjs";
import { journeyFixture, PAYEE, FINALIZED_AT } from "./scenarios/node-journey.mjs";
import { loadRegistry, updateEndpoint, routability } from "../../worker/lib/provider-registry.js";
import { propose, approve, apply, loadActive, resolveEffective, createPolicyRouter } from "../../worker/lib/chain/routing-policy.js";
import { validatePolicy } from "../../worker/lib/chain/finality.js";
import { createCheckpointer, headerDataset } from "../../worker/lib/chain/checkpoint.js";
import { createHealthRecorder, probeEndpoint, adminHealthView, freshness, HEALTH_STATES } from "../../worker/lib/chain/health.js";
import { traceInput, ownerAdapterGaps } from "../../worker/lib/chain/input-trace.js";

const exists = (rel) => fs.existsSync(new URL(rel, import.meta.url));
export const optional = {
  permissions: exists("../../worker/lib/permissions.js") ? await import("../../worker/lib/permissions.js") : null,
  enrollment: exists("../../worker/lib/chain/enrollment.js") ? await import("../../worker/lib/chain/enrollment.js") : null,
};

// Console actions on a node and the permission each needs. Taken from #359's
// TRANSITIONS when present; the fallback list uses the same #292 names.
const FALLBACK_ACTIONS = {
  start_verification: "registry.endpoint.update", approve_canary: "traffic.allocate", increase: "traffic.allocate",
  roll_back: "endpoint.quarantine", quarantine: "endpoint.quarantine", retire: "registry.endpoint.update",
};
export function nodeActions() {
  const t = optional.enrollment && optional.enrollment.TRANSITIONS;
  const base = t ? Object.fromEntries(Object.entries(t).filter(([, v]) => v.permission).map(([k, v]) => [k, v.permission])) : FALLBACK_ACTIONS;
  return { ...base, publish_routing_revision: "routing.publish", rotate_credential: "credentials.rotate", revoke_credential: "credentials.rotate", drain: "traffic.allocate" };
}
export const READ_PERMISSIONS = Object.freeze({ fleet: "registry.read", health: "health.read" });

class TxD1 extends D1 {
  async batch(stmts) {
    this.db.exec("BEGIN");
    try { const out = []; for (const s of stmts) { const r = this.db.prepare(s.sql).run(...s.binds); out.push({ success: true, meta: { changes: Number(r.changes) } }); } this.db.exec("COMMIT"); return out; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

/**
 * Build the world once: a registry, an applied revision, a checkpointer, a
 * health recorder fed by real probes. Returns the state the payload
 * functions read. `variant` selects an incident:
 *   "steady"   INC primary, OWN canary, SB standby
 *   "no_spare" SB quarantined: one source left for the chain
 *   "outage"   every eligible source disconnected (reads are withheld)
 *   "stale"    the clock is past the chain's freshness budget
 */
export async function buildWorld(variant = "steady") {
  const fx = journeyFixture();
  const { evm, endpoints: E, expected } = fx;
  const A = Object.fromEntries(["INC", "OWN", "SB"].map((id) => [id, createSimulator205Adapter(iface, E[id], { expected: expected.evm })]));
  A.W = createSimulator205Adapter(iface, E.W, { expected: expected.wrongSelf });
  A.SIM = createSimulator205Adapter(iface, E.INC, { expected: expected.evm });   // a simulator-kind registry entry

  const db = new TxD1("./migrations");
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('jx-evm','evm',?,?,'FIX',0,0)`, evm.networkId, evm.genesisHash);
  await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('jx-two','evm','eip155:999999102',?,'FIX',0,0)`, "0x" + "33".repeat(32));
  for (const [id, kind, cls] of [["owner-node", "connector", "designated_owner"], ["owner-node-2", "connector", "designated_owner"], ["cloud-a", "https_rpc", "third_party"], ["cloud-b", "https_rpc", "third_party"], ["sim", "simulator", "designated_owner"]]) {
    await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?,?,?,?,0,0)`, id, id, kind, cls);
  }
  const row = (id, prov, chain, state, bps, net, g, ver, region) => run(
    `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, region, created_at, updated_at)
     VALUES (?, ?, ?, 10, ?, ?, ?, ?, ?, ?, 0, 0)`, id, prov, chain, state, bps, net, g, ver, region);
  await row("INC", "cloud-a", "jx-evm", "serving", 9500, evm.networkId, evm.genesisHash, "pass", "cloud-1");
  await row("OWN", "owner-node", "jx-evm", "canary", 500, evm.networkId, evm.genesisHash, "pass", "home-1");
  await row("SB", "cloud-b", "jx-evm", "serving", 10000, evm.networkId, evm.genesisHash, "pass", "cloud-2");
  await row("W", "owner-node-2", "jx-evm", "registered", 0, E.W.chain.networkId, E.W.chain.genesisHash, "fail", "home-1");
  await row("SIM", "sim", "jx-evm", "serving", 10000, evm.networkId, evm.genesisHash, "pass", "lab");
  await row("T2", "cloud-a", "jx-two", "serving", 10000, "eip155:999999102", "0x" + "33".repeat(32), "pass", "cloud-1");
  for (const e of ["INC", "OWN", "SB", "W", "SIM", "T2"]) await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, 'state_at_block', 'verified')`, e);
  let registry = await loadRegistry(db);
  const regRow = (id) => registry.endpoints.find((e) => e.id === id);
  let T = 9_000_000;
  const scope = { env: "production", chainId: "jx-evm", capability: "state_at_block", workload: "scoring" };
  const alloc = (id, bps, rank = null) => ({ endpoint_id: id, endpoint_version: regRow(id).version, traffic_bps: bps, standby_rank: rank, failure_domain: fx.domains[id] });
  const p = await propose(db, registry, { scope, content: { allocations: [alloc("INC", 9500), alloc("OWN", 500), alloc("SB", 0, 1)] }, actor: { id: "op:alice" }, reason: "fixture policy", idempotencyKey: "ops-payload-0001", now: ++T });
  await approve(db, { revisionId: p.revision.id, contentHash: p.revision.content_hash, actor: { id: "op:bob" }, now: ++T });
  await apply(db, registry, { revisionId: p.revision.id, expectedActiveId: null, actor: { id: "op:bob" }, reason: "fixture", now: ++T });
  const active = (await loadActive(db, scope)).revision;

  if (variant === "no_spare") {
    await updateEndpoint(db, { id: "SB", baseVersion: regRow("SB").version, patch: { enrollment_state: "quarantined", traffic_bps: 0 }, actor: { id: "op:infra" }, reason: "fixture incident", now: ++T });
    await updateEndpoint(db, { id: "OWN", baseVersion: regRow("OWN").version, patch: { enrollment_state: "quarantined", traffic_bps: 0 }, actor: { id: "op:infra" }, reason: "fixture incident", now: ++T });
    registry = await loadRegistry(db);
  }

  const policy = validatePolicy({ chain_id: "jx-evm", method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture", status: "approved", approved_by: "u_fixture", approved_at: 1 });
  const cp = createCheckpointer({ chainId: "jx-evm", policy, expected: expected.evm, sources: [{ id: "INC", adapter: A.INC }, { id: "SB", adapter: A.SB }], dataset: headerDataset });
  for (let i = 0; i < 3; i++) await cp.round();
  if (variant === "outage") { E.INC.disconnect(); E.OWN.disconnect(); E.SB.disconnect(); }

  const nowMs = () => (evm.clock.now() + (variant === "stale" ? 7200 : 0)) * 1000;
  const recorder = createHealthRecorder({ clock: nowMs, probeIntervalMs: 60_000 });
  for (const id of ["INC", "OWN", "SB", "W", "SIM"]) await probeEndpoint(recorder, A[id], { chainId: "jx-evm", expected: expected.evm, at: nowMs() });
  if (variant === "no_spare") { recorder.setQuarantined("SB", true); recorder.setQuarantined("OWN", true); }
  const router = createPolicyRouter({ registry, adapters: A, revision: active, revocation: { asOf: T }, now: () => T });
  return { fx, A, db, registry, active, cp, recorder, router, nowMs, variant, T };
}

// ---- dimensions, kept separate (#214) ----------------------------------------------------
function dimensions(w, id, eff) {
  const ep = w.registry.endpoints.find((e) => e.id === id);
  const chain = w.registry.chains.find((c) => c.id === ep.chain_id);
  const m = w.recorder.metrics(id);
  const r = routability({ chain, endpoint: ep, provider: w.registry.providers.find((p) => p.id === ep.provider_id), capabilities: w.registry.capabilities.filter((c) => c.endpoint_id === id) }, ["state_at_block"], {}, { profile: "production" });
  const transport = !m || m.probe_ok == null ? "unknown" : m.probe_ok ? "connected" : m.probe_error === "wrong_network" ? "connected" : "disconnected";
  const chain_verification = r.reasons.includes("wrong_genesis") || r.reasons.includes("wrong_network") || (m && m.probe_error === "wrong_network") ? "wrong_network" : ep.last_verification === "pass" ? "verified" : "unverified";
  const routing_eligibility = ep.enrollment_state === "quarantined" ? "quarantined" : ep.enrollment_state === "retired" ? "retired" : r.ok ? "eligible" : "ineligible";
  const inEff = (list) => (eff.primaries || []).concat(eff.standbys || []).find((a) => a.endpoint_id === id && list.includes(a));
  const scoring_source = inEff(eff.primaries || []) ? "serving" : inEff(eff.standbys || []) ? "standby" : ep.enrollment_state === "shadow" ? "shadow" : "none";
  return { transport, chain_verification, routing_eligibility, scoring_source, routability_reasons: r.reasons };
}

const glossary = JSON.parse(fs.readFileSync(new URL("../fixtures/node-ops/health-glossary.json", import.meta.url), "utf8"));
export function readable(code) {
  const base = String(code).split(":")[0];
  const g = glossary.codes[code] || glossary.codes[base];
  if (!g) return null;
  const detail = String(code).includes(":") ? String(code).slice(base.length + 1) : null;
  return detail ? g.replace("{detail}", glossary.codes[detail] ? glossary.codes[detail].toLowerCase() : detail) : g;
}

// ---- roles (#292) ---------------------------------------------------------------------------
export const principalFor = (role) => ({ id: "fixture:" + role, assignments: [{ role_id: role, status: "active", expires_at: null, scope_json: null }] });
export function allowed(role, permission) {
  if (!optional.permissions) return null;
  return optional.permissions.authorizeRoles(principalFor(role), permission, {}, { now: 1 }).allow;
}

/** Fleet screen. `width` "desktop" | "390". */
export function fleetPayload(w, { role = "infra_operator", width = "desktop", at = null } = {}) {
  const canSee = canRead(role);
  if (canSee === false) return { screen: "fleet", role, width, denied: true, reason: "missing_permission:" + READ_PERMISSIONS.fleet, rows: [] };
  const eff = resolveEffective({ revision: w.active, registry: w.registry, revocation: { asOf: w.T }, now: w.T });
  const rows = adminHealthView(w.recorder, w.registry.endpoints.filter((e) => e.chain_id === "jx-evm"), () => ({ max_head_lag_blocks: 2 }), at ?? w.nowMs()).map((h) => {
    const d = dimensions(w, h.endpoint_id, eff);
    const prov = w.registry.providers.find((p) => p.id === h.provider_id);
    return {
      endpoint_id: h.endpoint_id, provider_id: h.provider_id, owner_class: prov.owner_class, is_simulator: prov.kind === "simulator",
      dimensions: { transport: d.transport, chain_verification: d.chain_verification, routing_eligibility: d.routing_eligibility, scoring_source: d.scoring_source },
      health: h.health, health_text: h.reasons.map(readable), health_codes: h.reasons,
      eligibility_text: d.routability_reasons.map(readable),
      last_verified_block: h.metrics && h.metrics.last_verified ? h.metrics.last_verified.number : null,
      last_verified_text: h.metrics && h.metrics.last_verified ? null : glossary.unknown,
      fallback_state: h.metrics ? h.metrics.fallback.state : null,
      actions: [],   // owner decision 2026-12-09: Fleet is read-only for every role
    };
  });
  return { screen: "fleet", role, width, read_only: true, design: glossary.design_refs.fleet, server_allows_read: allowed(role, READ_PERMISSIONS.fleet), effective_status: eff.status, rows };
}

// ---- design role map (#214 Readiness frame): authoritative, owner decision 2026-12-10 ----------
export const designMap = JSON.parse(fs.readFileSync(new URL("../fixtures/node-ops/design-role-map.json", import.meta.url), "utf8"));
/** The design's verdict for a role on a node action: "step_up" | "yes" | "read_only" | "no". Roles the frame does not list get "no". */
export function designVerdict(role, action) {
  const row = designMap.actions.find((a) => (a.node_actions || []).includes(action));
  return row && row.design[role] ? row.design[role] : "no";
}

/**
 * May this role open the node screens? For the roles the frame lists, the
 * design's "Read evidence" row decides (owner decision 2026-12-10); any other
 * role falls back to #292's registry.read (null without #292).
 */
export function canRead(role) {
  const row = designMap.actions.find((a) => a.permission === READ_PERMISSIONS.fleet);
  if (Object.values(designMap.roles).includes(role)) return row.design[role] !== "no";
  return allowed(role, READ_PERMISSIONS.fleet);
}

/**
 * Node detail: the same row plus the actions this role may take here (none at 390px).
 * The list follows the design map; `server_allows` is what #292 would answer today
 * (null without #292 on the base), so a screen/server mismatch is visible, not hidden.
 */
export function nodeDetailPayload(w, endpointId, { role = "infra_operator", width = "desktop" } = {}) {
  const f = fleetPayload(w, { role, width });
  if (f.denied) return { ...f, screen: "node_detail", endpoint_id: endpointId };
  const row = f.rows.find((r) => r.endpoint_id === endpointId);
  const actions = width === "390" ? [] : Object.entries(nodeActions())
    .filter(([a]) => designVerdict(role, a) !== "no")
    .map(([a, perm]) => ({ action: a, permission: perm, step_up: designVerdict(role, a) === "step_up", server_allows: allowed(role, perm) }));
  return { screen: "node_detail", role, width, design: glossary.design_refs.node, ...row, actions,
    note: actions.length === 0 && width !== "390" ? glossary.auditor_note : null };
}

/**
 * Design role map vs #292, row by row. Each disagreement is either one the
 * owner's decision already resolved (pending_292_changes: #292 is to change)
 * or new drift.
 */
export function roleMapComparison() {
  if (!optional.permissions) return { ran: false, rows: [] };
  const pending = new Set((designMap.pending_292_changes.pairs || []).map(([r, a]) => r + "|" + a));
  const rows = [];
  for (const a of designMap.actions) for (const [role, d] of Object.entries(a.design)) {
    const code = allowed(role, a.permission);
    const designAllows = d !== "no";
    const agrees = designAllows === !!code || (d === "read_only" && !!code);
    rows.push({ action: a.action, permission: a.permission, role, design: d, code: code ? "allow" : "deny", agrees,
      status: agrees ? "agrees" : pending.has(role + "|" + a.action) ? "pending_292_change" : "new_drift" });
  }
  const pendingRows = rows.filter((r) => r.status === "pending_292_change");
  const resolved = [...pending].filter((k) => !pendingRows.some((r) => r.role + "|" + r.action === k));
  return { ran: true, rows, disagreements: rows.filter((r) => !r.agrees), pending: pendingRows, new_drift: rows.filter((r) => r.status === "new_drift"), resolved };
}

/** Routing screen: the provider-chain choice that would serve now, and why the others don't. */
export async function routingPayload(w, { role = "infra_operator" } = {}) {
  if (canRead(role) === false) return { screen: "routing", role, denied: true, reason: "missing_permission:" + READ_PERMISSIONS.fleet };
  const eff = resolveEffective({ revision: w.active, registry: w.registry, revocation: { asOf: w.T }, now: w.T });
  const read = await w.router.read("getBalanceAt", { address: PAYEE, block: FINALIZED_AT }, { routingKey: "wallet:ops" });
  const provider = (id) => { const ep = w.registry.endpoints.find((e) => e.id === id); return ep ? w.registry.providers.find((p) => p.id === ep.provider_id) : null; };
  const gaps = ownerAdapterGaps(w.registry, [{ chainId: "jx-evm", capability: "state_at_block" }, { chainId: "jx-two", capability: "state_at_block" }]);
  return {
    screen: "routing", role, design: glossary.design_refs.routing,
    revision: { id: w.active.id, content_hash: w.active.content_hash }, effective_status: eff.status,
    primaries: eff.primaries.map((a) => ({ endpoint_id: a.endpoint_id, traffic_bps: a.traffic_bps, provider_id: provider(a.endpoint_id).id, owner_class: provider(a.endpoint_id).owner_class })),
    standbys: eff.standbys.map((a) => ({ endpoint_id: a.endpoint_id, rank: a.standby_rank, provider_id: provider(a.endpoint_id).id })),
    excluded: eff.excluded.map((x) => ({ endpoint_id: x.endpoint_id, reasons: x.reasons, text: x.reasons.map(readable) })),
    actual_choice: read.ok ? { endpoint_id: read.routing.servedEndpointId, provider_id: provider(read.routing.servedEndpointId).id, owner_class: provider(read.routing.servedEndpointId).owner_class, served_as: read.routing.servedAs, fallback_reason: read.routing.fallbackReason, block: read.block }
      : { endpoint_id: null, withheld: true, reason: read.error.code, text: readable(read.error.code) },
    owner_node_coverage: gaps.map((g) => ({ chain_id: g.chain_id, capability: g.capability, owner_node_endpoints: g.owner_node_endpoints, third_party_endpoints: g.third_party_endpoints, gap: g.gap, text: g.gap ? glossary.owner_gap : null })),
  };
}

/** Maintenance preview for draining one endpoint: independent spares by failure domain. */
export function maintenancePayload(w, endpointId, { role = "owner" } = {}) {
  const eff = resolveEffective({ revision: w.active, registry: w.registry, revocation: { asOf: w.T }, now: w.T });
  const all = [...eff.primaries, ...eff.standbys];
  const me = all.find((a) => a.endpoint_id === endpointId) || w.active.content.allocations.find((a) => a.endpoint_id === endpointId);
  const spares = all.filter((a) => a.endpoint_id !== endpointId).map((a) => ({ endpoint_id: a.endpoint_id, failure_domain: a.failure_domain, independent: a.failure_domain !== (me && me.failure_domain) }));
  const independent = spares.filter((s) => s.independent);
  const may = designVerdict(role, "drain") !== "no";
  return {
    screen: "maintenance", role, design: glossary.design_refs.maintenance, endpoint_id: endpointId,
    spares, no_spare: independent.length === 0, coverage_loss: independent.length === 0,
    drain: !may ? "not_permitted" : independent.length ? "allowed" : "blocked_without_force",
    drain_step_up: designVerdict(role, "drain") === "step_up", drain_server_allows: allowed(role, nodeActions().drain),
    text: independent.length ? null : glossary.no_spare,
  };
}

/** Score impact: what a published input shows when sources are stale or gone. */
export async function scoreImpactPayload(w, { budgetSeconds = 3600 } = {}) {
  const checkpoint = w.cp.status().checkpoint;
  const read = await w.router.read("getBalanceAt", { address: PAYEE, block: checkpoint.number }, { routingKey: "wallet:ops" });
  if (!read.ok) return { screen: "score_impact", design: glossary.design_refs.score, status: "withheld", value: null, reason: read.error.code, text: glossary.withheld, freshness: freshness({ block: null, blockTime: null, now: w.nowMs(), budgetSeconds }) };
  const rec = traceInput({ inputId: "score:payee:native_balance", chainId: "jx-evm", routed: read, checkpoint });
  const blockTime = w.fx.evm.blockByNumber(checkpoint.number).timestamp;
  const f = freshness({ block: checkpoint, blockTime, now: w.nowMs(), budgetSeconds, servedBy: read.routing.servedEndpointId, preferred: "INC" });
  return { screen: "score_impact", design: glossary.design_refs.score, status: f.status, age_seconds: f.age_seconds, fallback_note: f.fallback_note,
    text: f.status === "stale" ? glossary.stale : null, value_digest: rec.value_digest, source: { endpoint_id: rec.endpoint_id, endpoint_version: rec.endpoint_version, block: rec.block, checkpoint: rec.checkpoint, revision_id: rec.revision_id } };
}

export { HEALTH_STATES };
