// Recorded-shape fixtures for #247 metric definitions. SYNTHETIC: request
// timings, usage and unit prices are invented so expected values can be
// computed by hand. The unit prices are NOT any provider's price list;
// real measurement reads prices from the billing export or current published
// pricing at measurement time.
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function protocolRequests() {
  const serve = [60, 120, 180, 240, 300, 360, 420, 480, 540, 6000];
  const states = ["fresh", "fresh", "fresh", "fresh", "fresh", "fresh", "fresh", "fresh", "stale", null];
  const statuses = [200, 200, 200, 200, 200, 200, 200, 200, 200, 503];
  const out = serve.map((s, i) => ({
    request_id: `req_p${i}`, endpoint: "/api/protocol-score", class: "protocol", dataset: "tvl",
    served_at: iso(T0 + i * 60000), observed_at: iso(T0 + i * 60000 - s * 1000), ingested_at: iso(T0 + i * 60000 - s * 1000 + 30000),
    http_status: statuses[i], data_state: states[i],
  }));
  out.push({ request_id: "req_p_gap", endpoint: "/api/protocol-score", class: "protocol", dataset: "tvl", served_at: iso(T0), observed_at: null, ingested_at: null, http_status: null, data_state: null });
  return out;
}
function walletRequests() {
  return [10, 20, 30, 40].map((s, i) => ({
    request_id: `req_w${i}`, endpoint: "/api/wallet-score", class: "wallet", dataset: "balances",
    served_at: iso(T0 + i * 1000), observed_at: iso(T0 + i * 1000 - s * 1000), ingested_at: iso(T0 + i * 1000 - s * 1000 + 5000),
    http_status: 200, data_state: ["fresh", "partial", "partial", "fresh"][i],
  }));
}
export const REQUESTS = Object.freeze([...protocolRequests(), ...walletRequests()]);

export const RUN = Object.freeze({
  scored_subjects: 250,
  usage: { requests: "1250000", cpu_ms: "5000000", queue_ops: "2500", d1_rows_read: "4000000", d1_rows_written: "50000", kv_reads: "100000", external_data_calls: "250" },
});
export const PRICES = Object.freeze({
  source: "fixture:synthetic-unit-prices (not a provider price list)",
  captured_at: "2026-12-01",
  unit_prices: {
    requests: { price_usd: "0.25", per: "1000000" },
    cpu_ms: { price_usd: "0.03", per: "1000000" },
    queue_ops: { price_usd: "0.5", per: "1000000" },
    d1_rows_read: { price_usd: "0.002", per: "1000000" },
    d1_rows_written: { price_usd: "2", per: "1000000" },
    kv_reads: { price_usd: "0.6", per: "1000000" },
    external_data_calls: { price_usd: "0.01", per: "1" },
  },
});

export const PROTOCOL = Object.freeze({
  written_at: "2026-11-01T00:00:00.000Z",
  tasks: ["find_rating_and_top_driver", "compare_two_peers", "reconstruct_dated_score"],
  participant_profile: "synthetic: analyst familiar with DeFi lending",
  sample_size: 5,
  success_criteria: "correct answer recorded by the moderator",
});
const s = (task, seconds, success, n) => ({ task, seconds, success, started_at: `2026-11-1${n}T10:00:00.000Z` });
export const SESSIONS = Object.freeze([
  s("find_rating_and_top_driver", 40, true, 0), s("find_rating_and_top_driver", 60, true, 1), s("find_rating_and_top_driver", 80, true, 2),
  s("find_rating_and_top_driver", 100, true, 3), s("find_rating_and_top_driver", 300, false, 4),
  s("compare_two_peers", 30, true, 5), s("compare_two_peers", 45, true, 6), s("compare_two_peers", 90, true, 7),
]);
