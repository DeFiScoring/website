// Synthetic health rows for the stored-health suites (#209). `sample` is a
// healthy admin-view row with a value in each of the seven metric groups.
export const HASH = "0x" + "ab".repeat(32), REF_HASH = "0x" + "cd".repeat(32);
export function sample(id, now, { health = "healthy", reasons = [], ...metrics } = {}) {
  return {
    endpoint_id: id, provider_id: "fx-sim", chain_id: "ethereum", enrollment_state: "registered", health, reasons,
    metrics: {
      endpoint_id: id, chain_id: "ethereum", last_verified: { number: 1200, hash: HASH, at: now }, head_lag_blocks: 0, finalized_lag_blocks: 1,
      reorg_depth: { latest: 2, max: 3 }, latency: { head: { p95_ms: 41, samples: 20 }, state: { p95_ms: 87.5, samples: 40 } },
      errors: { total: 3, by_code: { timeout: 2, unavailable: 1 }, rate: 0.05, requests: 60 },
      divergence: { count: 1, latest: { block: 1100, endpoint_hash: HASH, reference_hash: REF_HASH, reference_endpoint: "ep_fx_base", at: now - 5000 } },
      fallback: { state: "serving", last_switch_at: now - 60_000 }, probed_at: now, probe_ok: true, probe_error: null, ...metrics,
    },
  };
}
