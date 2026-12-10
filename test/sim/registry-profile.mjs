// Simulator registry profile (#206 scope item 5).
//
// Rows in the shape of the #204 contract (docs/data-contracts/provider-registry.md,
// migration 0017 on PR #270, owned by session 08). Every simulator provider
// has kind `simulator`, no credential and a `bind:SIM_*` locator, so it can
// never be routable under the production profile. This file only *produces*
// rows for tests; it does not write to any database and does not define the
// registry.
export const SIM_PROVIDER_ID = "prov_simulator";

const capRows = (endpointId, caps, state, now) => {
  const rows = [];
  for (const c of ["latest_block", "finalized_block", "state_at_block", "archive", "logs"]) {
    if (!caps[c]) { rows.push({ endpoint_id: endpointId, capability: c, state: "not_offered", earliest_block: null, max_log_range: null, verified_at: null }); continue; }
    rows.push({
      endpoint_id: endpointId, capability: c, state,
      earliest_block: c === "archive" ? (caps.earliest_block ?? 0) : null,
      max_log_range: c === "logs" ? (caps.max_log_range ?? null) : null,
      verified_at: state === "verified" ? now : null,
    });
  }
  for (const c of ["index_token_discovery", "index_transfer_history", "index_first_tx"]) {
    rows.push({ endpoint_id: endpointId, capability: c, state: "not_offered", earliest_block: null, max_log_range: null, verified_at: null });
  }
  return rows;
};

/**
 * simulatorRegistry({ chainId, chain, endpoints, enrollment })
 *   endpoints   Map or array of simulated endpoints (endpoints.mjs)
 *   enrollment  per-endpoint overrides { [id]: { enrollment_state, traffic_bps, priority, verified } }
 * Observed identity is taken from what each endpoint reports, so a
 * wrong-network view carries its wrong genesis into the row.
 */
export function simulatorRegistry({ chainId = "sim", chain, endpoints, enrollment = {} }) {
  const now = chain.clock.now() * 1000;
  const list = endpoints instanceof Map ? [...endpoints.values()] : endpoints;
  const chains = [{
    id: chainId, family: chain.family, expected_network_id: chain.networkId,
    expected_genesis_hash: chain.genesisHash, native_unit: chain.family === "evm" ? "SIM" : "SIMU",
    finality_policy_ref: null, status: "active", version: 1, created_at: now, updated_at: now,
  }];
  const providers = [{
    id: SIM_PROVIDER_ID, name: "Fixture-chain simulator", kind: "simulator", owner_class: "third_party",
    licence_id: null, credential_ref: null, status: "active", version: 1, created_at: now, updated_at: now,
  }];
  const eps = [], capabilities = [];
  list.forEach((ep, i) => {
    const o = enrollment[ep.id] || {};
    const id = ep.identity().value; // identity reads never fail on a connected view
    eps.push({
      id: ep.id, provider_id: SIM_PROVIDER_ID, chain_id: chainId,
      locator_ref: "bind:SIM_" + ep.id.replace(/[^A-Za-z0-9_.:-]/g, "_").toUpperCase(),
      rate_requests: null, rate_interval_s: null, rate_burst: null, rate_concurrency: null,
      client_version: "fixture-sim/1", region: null, cost_class: "free", unit_cost_micros: 0,
      priority: o.priority ?? (i + 1) * 10, max_head_lag_blocks: null,
      enrollment_state: o.enrollment_state ?? "serving", traffic_bps: o.traffic_bps ?? 10000,
      observed_network_id: id.networkId, observed_genesis_hash: id.genesisHash,
      last_verified_at: now, last_verification: o.verified === false ? "fail" : "pass",
      version: 1, created_at: now, updated_at: now,
    });
    capabilities.push(...capRows(ep.id, ep.capabilities, o.verified === false ? "declared" : "verified", now));
  });
  return { chains, providers, endpoints: eps, capabilities };
}
