/* Synthetic network dossiers for the #187 slice. No real network, pool, client or venue:
 * ids and every number are invented for the test.
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";
import { FACTOR_GROUPS } from "../../../worker/lib/class-native.js";

export const AS_OF = "2026-12-01T00:00:00.000Z";
const T = Date.parse(AS_OF);
const DAY = 86400000;
const HOUR = 3600000;
export const daysFrom = (d) => new Date(T + d * DAY).toISOString();
export const REQUIRED = [...FACTOR_GROUPS];

/** Thresholds for the fixtures only. The draft params document leaves every one null. */
export const FIXTURE_PARAMS = {
  window: { days: 90 },
  consensus: { full_severity_finality_seconds: 7200, deep_reorg_blocks: 6, reorg_severity: 70, finality_failure_severity: 85, max_age_days: 30 },
  concentration: { top_n: 3, full_severity_top_share: 0.67, client_share_limit: 0.66, client_severity: 70, max_source_disagreement: 0.1, max_age_days: 7 },
  liveness: { full_severity_halt_hours: 24, degraded_weight: 0.25, none_recorded_severity: 5, review_max_age_days: 7 },
  custody: { freeze_severity: 90, admin_severity: 80, none_observed_severity: 0, max_age_days: 180 },
  liquidity: { reference_notional: 1000000, full_severity_bps: 200, venue_share_limit: 0.5, venue_severity: 60, full_severity_drawdown: 0.9, max_age_days: 2 },
};

export const DECIDE_PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P180D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: REQUIRED, optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: 5, min_coverage: 0.5, min_sources: 2, max_input_age_days: 30, min_history_days: 30, effective_from: "2026-01-01" },
};

const src = (x, d = -1, source = "synthetic_source") => ({ source, as_of: daysFrom(d), ...x });
const ladder = (costs) => [10000, 100000, 1000000, 10000000].map((n, i) => (costs[i] === null ? { notional: n, state: "insufficient_depth" } : { notional: n, state: "assessed", best_cost_bps: costs[i], venues_quoting: 6 }));

/** Proof-of-stake, distributed validators, diverse clients, no halt in the window. */
export function pos(id = "ast_native_pos", over = {}) {
  return {
    subject_id: id, network: { id: `net_${id}`, mechanism: "pos", public_data: true }, labels: { form: "native" }, market_cap_usd: 5e10,
    consensus: src({ finality: "deterministic", time_to_finality_seconds: 900, reorgs: [], finality_failures: [] }, -5),
    concentration: {
      observations: [src({ basis: "stake", operator_shares: [0.08, 0.07, 0.06, ...Array(79).fill(0.01)] }, -1, "synthetic_explorer_a"),
        src({ basis: "stake", operator_shares: [0.09, 0.06, 0.06, ...Array(79).fill(0.01)] }, -1, "synthetic_explorer_b")],
      clients: src({ shares: [{ client: "client_a", share: 0.4 }, { client: "client_b", share: 0.35 }, { client: "client_c", share: 0.25 }] }),
    },
    liveness: { source: "synthetic_status_review", reviewed_as_of: daysFrom(-2), incidents: [] },
    custody: src({ protocol_freeze: false, admin_capability: false }, -30),
    liquidity: src({ state: "assessed", steps: ladder([2, 4, 10, 45]), top_venue_share: 0.3, max_drawdown: 0.35 }),
    ...over,
  };
}
/** Proof-of-work with stated pool shares. */
export function pow(id = "ast_native_pow", over = {}) {
  return pos(id, {
    network: { id: `net_${id}`, mechanism: "pow", public_data: true },
    consensus: src({ finality: "probabilistic", time_to_finality_seconds: 3600, reorgs: [{ date: daysFrom(-20), depth_blocks: 1 }], finality_failures: [] }, -5),
    concentration: {
      observations: [src({ basis: "hash", operator_shares: [0.16, 0.12, 0.1, ...Array(62).fill(0.01)] }, -1, "synthetic_pool_tracker_a"),
        src({ basis: "hash", operator_shares: [0.15, 0.13, 0.1, ...Array(62).fill(0.01)] }, -1, "synthetic_pool_tracker_b")],
      clients: src({ shares: [{ client: "client_x", share: 0.6 }, { client: "client_y", share: 0.4 }] }),
    },
    ...over,
  });
}

const P0 = pos();
export const FIXTURES = [
  // positive
  { id: "pos_distributed", kind: "positive", note: "PoS, distributed validators, no halt in window", dossier: P0,
    expect: { subject_state: "assessable", decision: "rated", band: "moderate", confidence: "Medium confidence", factor: { key: "liveness", state: "observed_none" } } },
  { id: "pow_pools", kind: "positive", note: "PoW with stated pool shares", dossier: pow(),
    expect: { subject_state: "assessable", decision: "rated", band: "elevated", factor: { key: "concentration", state: "later_first_party" } } },
  { id: "first_party_data", kind: "positive", note: "first-party concentration and liveness data keep full confidence",
    dossier: pos("ast_native_fp", { concentration: { ...P0.concentration, observations: P0.concentration.observations.map((o) => ({ ...o, first_party: true })), clients: { ...P0.concentration.clients, first_party: true } }, liveness: { ...P0.liveness, first_party: true } }),
    expect: { subject_state: "assessable", decision: "rated", confidence: "High confidence", factor: { key: "concentration", state: "assessed" } } },

  // missing_required_input
  { id: "concentration_unavailable", kind: "missing_required_input", note: "concentration data unavailable → insufficient, overall withheld", dossier: pos("ast_native_noconc", { concentration: { observations: [], clients: P0.concentration.clients } }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "concentration", state: "insufficient" } } },
  { id: "custody_not_observed", kind: "missing_required_input", note: "freeze capability not observed is never assumed absent", dossier: pos("ast_native_nocust", { custody: src({ protocol_freeze: null, admin_capability: false }) }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "custody", state: "insufficient" } } },

  // stale_input
  { id: "liveness_review_stale", kind: "stale_input", note: "liveness review older than its maximum age", dossier: pos("ast_native_oldlive", { liveness: { ...P0.liveness, reviewed_as_of: daysFrom(-20) } }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "input_stale", factor: { key: "liveness", state: "stale" } } },

  // conflicting_sources
  { id: "validator_share_disagree", kind: "conflicting_sources", note: "two sources disagree on top-3 share",
    dossier: pos("ast_native_conf", { concentration: { ...P0.concentration, observations: [P0.concentration.observations[0], src({ basis: "stake", operator_shares: [0.3, 0.2, 0.1, 0.4] }, -1, "synthetic_explorer_b")] } }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "sources_in_conflict", factor: { key: "concentration", state: "conflicting" } } },

  // excluded_structure
  { id: "l2_gas", kind: "excluded_structure", note: "L2 gas token: security derives from another network", dossier: pos("ast_l2gas", { labels: { form: "l2_gas" } }),
    expect: { subject_state: "excluded", reason: "security_derived_from_other_network", reason_code: "subject_excluded" } },
  { id: "no_public_data", kind: "excluded_structure", note: "network without sufficient public data", dossier: pos("ast_dark", { network: { id: "net_dark", mechanism: "pos", public_data: false } }),
    expect: { subject_state: "excluded", reason: "insufficient_public_data", reason_code: "subject_excluded" } },
  { id: "mechanism_outside_model", kind: "excluded_structure", note: "consensus mechanism without a finality rule here is not scored as PoS or PoW", dossier: pos("ast_dag", { network: { id: "net_dag", mechanism: "dag", public_data: true } }),
    expect: { subject_state: "excluded", reason: "consensus_mechanism_outside_model", reason_code: "subject_excluded" } },

  // mislabelled_class
  { id: "wrapped_as_native", kind: "mislabelled_class", note: "a wrapped representation submitted as native", dossier: pos("ast_wrapped", { labels: { form: "wrapped" } }),
    expect: { subject_state: "excluded", reason: "routed_to_derivative_model", reason_code: "subject_model_mismatch" } },

  // adversarial_lookalike
  { id: "erc20_clone", kind: "adversarial_lookalike", note: "a token contract claiming to be a native asset", dossier: pos("ast_clone", { identity: { contract_address: "0xclone" } }),
    expect: { subject_state: "excluded", reason: "token_claiming_native", reason_code: "subject_excluded" } },

  // behaviour (issue fixtures)
  { id: "multi_hour_halt", kind: "behaviour", note: "a recorded multi-hour halt in the window",
    dossier: pos("ast_native_halt", { liveness: { ...P0.liveness, incidents: [{ kind: "halt", start: daysFrom(-30), end: new Date(Date.parse(daysFrom(-30)) + 18 * HOUR).toISOString() }, { kind: "degraded", start: daysFrom(-10), end: new Date(Date.parse(daysFrom(-10)) + 8 * HOUR).toISOString() }] } }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe", hours: { halt_hours: 18, degraded_hours: 8 } } },
  { id: "client_dominant", kind: "behaviour", note: "one client above the share threshold", dossier: pos("ast_native_client", { concentration: { ...P0.concentration, clients: src({ shares: [{ client: "client_a", share: 0.8 }, { client: "client_b", share: 0.2 }] }) } }),
    expect: { subject_state: "assessable", decision: "rated", band: "high" } },
  { id: "deep_reorg", kind: "behaviour", note: "a reorganization deeper than the limit in the window",
    dossier: pow("ast_native_reorg", { consensus: src({ finality: "probabilistic", time_to_finality_seconds: 3600, reorgs: [{ date: daysFrom(-15), depth_blocks: 7 }], finality_failures: [] }, -5) }),
    expect: { subject_state: "assessable", decision: "rated", band: "high" } },
  { id: "admin_freeze", kind: "behaviour", note: "a protocol-level freeze capability observed", dossier: pos("ast_native_freeze", { custody: src({ protocol_freeze: true, admin_capability: true }, -30) }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe" } },
  { id: "deep_cap_thin_book", kind: "behaviour", note: "large capitalization with thin depth: cap is never read",
    dossier: pos("ast_native_thin", { market_cap_usd: 9e11, liquidity: src({ state: "assessed", steps: ladder([20, 90, null, null]), top_venue_share: 0.3, max_drawdown: 0.35 }) }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe" } },
];
