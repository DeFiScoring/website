// Fleet state fixtures for #209 (health) and #214/#244 (operator console).
//
// Derived, not hand-written: every record is computed by driving fixture-chain
// endpoints (#206) through the simulator adapter, so each fixture is a state
// the platform can actually reach. Each record keeps four dimensions apart,
// because the #214 design brief requires them to be shown separately:
//
//   transport            can the platform reach the source?          connected | degraded | disconnected | unknown
//   chain_verification   is it the right chain, current and agreeing?  verified | lagging | wrong_network | divergent | unverified
//   routing_eligibility  may the router send it this read?            eligible | ineligible | quarantined | retired
//   scoring_source       did it supply the last published input?     serving | standby | shadow | none
//
// plus the #209 metric fields (last verified block and hash, head and
// finalized lag, reorg depth, p95 latency, errors by closed code, divergence,
// fallback state). All values are synthetic and labelled `simulator`.
import { canonical } from "./chain.mjs";
import { createEndpoint } from "./endpoints.mjs";
import { createSimulatorAdapter, ERRORS } from "./adapter.mjs";
import { steady } from "./scenarios/node-acceptance.mjs";

export const DIMENSIONS = Object.freeze({
  transport: ["connected", "degraded", "disconnected", "unknown"],
  chain_verification: ["verified", "lagging", "wrong_network", "divergent", "unverified"],
  routing_eligibility: ["eligible", "ineligible", "quarantined", "retired"],
  scoring_source: ["serving", "standby", "shadow", "none"],
});
export const HEALTH = Object.freeze(["healthy", "degraded", "unhealthy", "unknown"]);

// Fixture thresholds. Real values are set after baseline measurement (#209).
export const FIXTURE_THRESHOLDS = Object.freeze({
  max_head_lag_blocks: 2, p95_latency_ms_degraded: 1500, error_rate_degraded: 0.2,
  error_rate_unhealthy: 0.5, probe_interval_s: 300, samples: 20,
});

/** Nearest-rank p95 of a list of numbers. */
export function p95(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

/**
 * The endpoints the fixtures cover. Each is one view of the same chain with
 * one behaviour, plus its enrollment and scoring role.
 */
export const FLEET = Object.freeze([
  { id: "sim-local-a", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "serving", opts: {} },
  { id: "sim-cloud-b", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "standby", opts: { lag: 1 } },
  { id: "sim-cloud-lag", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "standby", opts: { lag: 6 } },
  { id: "sim-local-a2", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "standby", opts: {}, same_host_as: "sim-local-a" },
  { id: "sim-shadow", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "shadow", enrollment: "shadow", opts: {} },
  { id: "sim-slow", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "standby", opts: { latencyMs: (op, d) => 800 + Math.floor(d * 2000) } },
  { id: "sim-flaky", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "standby", opts: { errorRate: 0.6, errorKind: "rate_limited" } },
  { id: "sim-down", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "standby", opts: { connected: false } },
  { id: "sim-dropped", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "standby", opts: {}, disconnectAfterVerify: true },
  { id: "sim-wrong", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "none", enrollment: "verifying", opts: { wrongNetwork: true } },
  { id: "sim-divergent", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "none", enrollment: "quarantined", opts: { divergeFrom: 5 } },
  { id: "sim-retired", site: "site-1", location: "on_prem", connection: "outbound_connector", role: "none", enrollment: "retired", opts: {} },
  { id: "sim-unprobed", site: "site-2", location: "external_cloud", connection: "scoped_https", role: "none", enrollment: "registered", opts: {}, probe: false },
]);

/** Probe one endpoint the way #209's periodic probe would, on the fixture chain. */
async function probe(chain, spec, reference) {
  const ep = createEndpoint(chain, { id: spec.id, ...spec.opts });
  const ad = createSimulatorAdapter(ep, { expected: { networkId: chain.networkId, genesisHash: chain.genesisHash }, timeoutMs: 2500 });
  const latencies = [], errors = Object.fromEntries(ERRORS.map((e) => [e, 0]));
  let head = null, finalized = null, ok = 0;
  for (let i = 0; i < FIXTURE_THRESHOLDS.samples; i++) {
    const before = ep.stats.virtualMs;
    const r = await ad.head();
    latencies.push(ep.stats.virtualMs - before);
    if (r.ok) { ok++; head = r.value.latest; finalized = r.value.finalized; } else errors[r.error]++;
  }
  const errorRate = 1 - ok / FIXTURE_THRESHOLDS.samples;
  // Transport health counts only transport-class failures: a source that
  // answers for the wrong network is reachable, its problem is the chain.
  const transportErrorRate = ["unavailable", "timeout", "rate_limited", "malformed"].reduce((n, k) => n + errors[k], 0) / FIXTURE_THRESHOLDS.samples;
  let divergence = { count: 0, latest: null };
  if (finalized) {
    const mine = await ad.block({ number: finalized.number });
    const ref = await reference.block({ number: finalized.number });
    if (mine.ok && ref.ok && mine.value.hash !== ref.value.hash) divergence = { count: 1, latest: { block: finalized.number } };
  }
  const id = await ad.identifyNetwork();
  return { ep, head, finalized, errorRate, transportErrorRate, errors, latencies, divergence, identity: id };
}

/** Compute the four dimensions and the #209 fields for one endpoint. */
export async function fleetRecord(chain, spec, reference, nowS) {
  const base = {
    id: spec.id, is_simulator: true, site: spec.site, location: spec.location, connection: spec.connection,
    failure_domain: spec.same_host_as ? `host:${spec.same_host_as}` : `host:${spec.id}`,
    enrollment_state: spec.enrollment ?? (spec.role === "serving" || spec.role === "standby" ? "serving" : "registered"),
  };
  if (spec.probe === false) {
    return { ...base, transport: "unknown", chain_verification: "unverified", routing_eligibility: "ineligible",
      eligibility_reasons: ["verification_not_passed"], scoring_source: "none", health: "unknown",
      metrics: { observed_at: null, last_verified: null, head_lag_blocks: null, finalized_lag_blocks: null,
        reorg_depth: { latest: null, max: null }, p95_latency_ms: null, errors: null, error_rate: null, divergence: null },
      fallback_state: "not_in_rotation" };
  }
  const p = await probe(chain, spec, reference);
  // verified first, then the connector dropped: chain evidence stays, transport does not
  if (spec.disconnectAfterVerify) p.ep.disconnect();
  const chainHead = chain.head.number, chainFin = chain.finalizedNumber;
  const transport = p.ep.state() === "disconnected" ? "disconnected"
    : p.transportErrorRate >= FIXTURE_THRESHOLDS.error_rate_degraded || p95(p.latencies) >= FIXTURE_THRESHOLDS.p95_latency_ms_degraded ? "degraded" : "connected";
  const headLag = p.head ? chainHead - p.head.number : null;
  const finLag = p.finalized ? chainFin - p.finalized.number : null;
  let verification;
  if (!p.identity.ok && p.identity.error === "wrong_network") verification = "wrong_network";
  else if (!p.head) verification = "unverified";
  else if (p.divergence.count) verification = "divergent";
  else if (headLag > FIXTURE_THRESHOLDS.max_head_lag_blocks) verification = "lagging";
  else verification = "verified";
  const reasons = [];
  if (base.enrollment_state === "retired") reasons.push("retired");
  if (base.enrollment_state === "quarantined") reasons.push("quarantined");
  if (!["serving", "canary"].includes(base.enrollment_state)) reasons.push("state_" + base.enrollment_state);
  if (transport === "disconnected") reasons.push("transport_disconnected");
  if (verification !== "verified") reasons.push("chain_" + verification);
  const health = transport === "disconnected" || ["wrong_network", "divergent"].includes(verification) || p.transportErrorRate >= FIXTURE_THRESHOLDS.error_rate_unhealthy ? "unhealthy"
    : transport === "degraded" || verification === "lagging" ? "degraded" : "healthy";
  if (health === "unhealthy") reasons.push("health_unhealthy");
  const eligibility = base.enrollment_state === "retired" ? "retired" : base.enrollment_state === "quarantined" ? "quarantined" : reasons.length ? "ineligible" : "eligible";
  const scoring = spec.role === "serving" && eligibility === "eligible" ? "serving" : spec.role === "shadow" ? "shadow" : spec.role === "standby" && eligibility === "eligible" ? "standby" : "none";
  return {
    ...base, transport, chain_verification: verification, routing_eligibility: eligibility,
    eligibility_reasons: [...new Set(reasons)], scoring_source: scoring, health,
    metrics: {
      observed_at: nowS,
      last_verified: p.finalized ? { number: p.finalized.number, hash: p.finalized.hash } : null,
      head_lag_blocks: headLag, finalized_lag_blocks: finLag,
      reorg_depth: { latest: 0, max: 0 },
      p95_latency_ms: p95(p.latencies), latency_samples: p.latencies.length,
      errors: p.errors, error_rate: Number(p.errorRate.toFixed(2)), divergence: p.divergence,
    },
    fallback_state: scoring === "serving" ? "serving" : scoring === "standby" ? "standby" : base.enrollment_state === "quarantined" ? "quarantined" : "not_in_rotation",
  };
}

/** Build the whole fleet fixture, including the actual source of one published score input. */
export async function buildFleet() {
  const { chain, finalized } = steady("fleet");
  const ref = createSimulatorAdapter(createEndpoint(chain, { id: "reference" }), { expected: { networkId: chain.networkId, genesisHash: chain.genesisHash } });
  const nowS = chain.clock.now();
  const records = [];
  for (const spec of FLEET) records.push(await fleetRecord(chain, spec, ref, nowS));
  // The actual source of a published score input: the serving endpoint at the
  // finalized checkpoint, with the routing reason (#258 traces this end to end).
  const serving = records.find((r) => r.scoring_source === "serving");
  const sAd = createSimulatorAdapter(createEndpoint(chain, { id: serving.id }), { expected: { networkId: chain.networkId, genesisHash: chain.genesisHash } });
  const input = await sAd.stateRead({ kind: "call", to: chain.token.address, fn: "totalSupply", args: [], at: { number: finalized } });
  return {
    schema: "node-fleet-fixture/1",
    generated_by: "test/sim/fleet-fixtures.mjs (fixture chain seed 'fleet'); regenerate with: node test/node-ops-fixtures.mjs --write",
    is_simulator: true,
    chain: { network_id: chain.networkId, head: chain.head.number, finalized, finality_policy: "native_finalized_tag" },
    thresholds: FIXTURE_THRESHOLDS,
    endpoints: records,
    score_input_trace: {
      dataset: "token_supply", asset: "fixture-token", checkpoint: { number: input.block.number, hash: input.block.hash },
      value: input.value, actual_source: { endpoint_id: input.endpoint_id, attempt_id: input.attempt_id },
      routing: { reason: "primary", fallback_used: false }, finality: input.finality,
    },
  };
}

export const fleetJson = async () => JSON.stringify(JSON.parse(canonical(await buildFleet())), null, 2) + "\n";
