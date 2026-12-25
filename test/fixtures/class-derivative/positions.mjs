/* Synthetic fixtures for the #191 look-through slice. Not real subjects, edges or ratings:
 * ids are readable placeholders and every number is invented for the test.
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";
import { DIMENSIONS } from "../../../worker/lib/class-derivative.js";

export const AS_OF = "2026-12-01T00:00:00.000Z";
const T = Date.parse(AS_OF);
const DAY = 86400000;
export const daysFrom = (d) => new Date(T + d * DAY).toISOString();

/** Thresholds for the fixtures only. The draft params document leaves every one null. */
export const FIXTURE_PARAMS = {
  traversal: { max_depth: 4, max_steps: 50, max_edge_age_days: 30 },
  counterparty: { instant_severity: 10, queue_severity_per_day: 5, no_redemption_severity: 90, eoa_upgrade_severity: 85 },
  leverage: { full_severity_leverage: 5 },
  slashing: { concentration_limit: 0.33, concentration_severity: 70, history_severity: 60, base_severity: 15 },
  depeg: { threshold: 0.01, full_severity_discount: 0.1, full_severity_days: 30, max_age_days: 7 },
  bridge: { incident_lookback_days: 365, unremediated_severity: 95, remediated_severity: 55, min_signers: 5, few_signers_severity: 80,
    security_model_severity: { native: 10, light_client: 25, optimistic: 40, multisig: 60 } },
};

export const DECIDE_PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P90D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: [...DIMENSIONS], optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: 2, min_coverage: 0.5, min_sources: 2, max_input_age_days: 30, min_history_days: 30, effective_from: "2026-01-01" },
};

// ── registry-shaped edges (#110 registry_relationships columns) ─────────────
let seq = 0;
const edge = (kind, from_id, to_id, ratio, over = {}) => ({
  id: `rel_${++seq}`, kind, from_id, to_id, ratio, state: "current", valid_from: T - 200 * DAY, valid_to: null,
  source_ref: "synthetic_register", observed_at: T - 2 * DAY, ...over,
});
export const EDGES = [
  edge("receipt_of", "ast_steth", "ast_eth", "1"),
  edge("wraps", "ast_wsteth", "ast_steth", "1.15"),
  edge("receipt_of", "ast_susdc", "ast_usdc", "1.05"),
  edge("bridged_from", "ast_weth_l2", "ast_eth", "1"),
  edge("wraps", "ast_loop_a", "ast_loop_b", "1"),
  edge("wraps", "ast_loop_b", "ast_loop_a", "1"),
  edge("wraps", "ast_d1", "ast_d2", "1"), edge("wraps", "ast_d2", "ast_d3", "1"), edge("wraps", "ast_d3", "ast_d4", "1"),
  edge("wraps", "ast_d4", "ast_d5", "1"), edge("wraps", "ast_d5", "ast_eth", "1"),
  edge("receipt_of", "ast_noratio", "ast_eth", null),
  edge("wraps", "ast_disputed", "ast_eth", "1", { state: "disputed" }),
  edge("wraps", "ast_oldrate", "ast_eth", "1", { observed_at: T - 60 * DAY }),
  edge("receipt_of", "ast_wu", "ast_held", "1"),
  edge("receipt_of", "ast_cf", "ast_conflicted", "1"),
  // closed before as_of: ignored
  edge("wraps", "ast_steth", "ast_old", "1", { state: "closed", valid_to: T - 100 * DAY }),
  // underlying_of is the reverse edge: 2 vault shares per underlying → 0.5 underlying per share
  edge("underlying_of", "ast_usdc", "ast_half", "2"),
];

// ── underlying ratings from one snapshot ────────────────────────────────────
const dim = (key, severity, d = -1, state = "assessed") => ({ key, state, ...(state === "assessed" ? { severity } : {}), as_of: daysFrom(d) });
export const RATINGS = {
  snapshot_id: "snap_synthetic_1",
  items: {
    ast_eth: { state: "rated", confidence_level: "High confidence", dimensions: [dim("liquidity", 30), dim("governance", 10)] },
    ast_usdc: { state: "rated", confidence_level: "High confidence", dimensions: [dim("reserves", 45), dim("liquidity", 20)] },
    ast_held: { state: "withheld", reason: "input_stale", dimensions: [] },
    ast_conflicted: { state: "rated", confidence_level: "High confidence", dimensions: [dim("liquidity", 20), dim("reserves", null, -1, "conflicting")] },
  },
};

// ── factor observations ─────────────────────────────────────────────────────
const src = (x, d = -1) => ({ source: "synthetic_source", as_of: daysFrom(d), ...x });
const flat = (n, v = 0.002) => Array.from({ length: n }, (_, i) => ({ t: daysFrom(-n + i), discount: v }));
const operators = (shares) => shares.map((s, i) => ({ id: `op_${i}`, stake: s }));
export const F = {
  instant: src({ redemption: "instant", eoa_upgrade: false }),
  queue5: src({ redemption: "queue", queue_days: 5, eoa_upgrade: false }),
  depegOk: src({ series: flat(30, 0.004) }),
  depegStale: src({ series: flat(30, 0.004) }, -20),
  // sustained discount: 12 days above 1% peaking at 6% (exact on this grid)
  depegSustained: src({ series: [
    ...Array.from({ length: 5 }, (_, i) => ({ t: daysFrom(-30 + i), discount: 0.002 })),
    ...Array.from({ length: 13 }, (_, i) => ({ t: daysFrom(-25 + i), discount: i === 6 ? 0.06 : 0.02 })),
    ...Array.from({ length: 11 }, (_, i) => ({ t: daysFrom(-12 + i), discount: 0.003 })),
  ] }),
  slashOk: src({ operators: operators([20, 20, 20, 20, 20]), history: [], insurance_covers: false }),
  slashConcentrated: src({ operators: operators([50, 25, 25]), history: [], insurance_covers: false }),
  noLeverage: src({ stated_leverage: 1 }),
  loop: src({ recursive: true, ltv: 0.75, loops: 3 }),
  bridgeOk: src({ security_model: "light_client", canonical: true, incidents: [], incidents_reviewed_as_of: daysFrom(-3) }),
  bridgeIncident: src({ security_model: "light_client", canonical: false, incidents: [{ date: daysFrom(-40), source: "synthetic_incident_db", remediated: false }], incidents_reviewed_as_of: daysFrom(-3) }),
};

/** Pool state for a two-leg concentrated-liquidity position (decimals 0 so the legs are hand-checkable). */
export const POOL = { liquidity: 900, sqrtPrice: 45, sqrtLower: 40, sqrtUpper: 50, decimals0: 0, decimals1: 0, token0_subject: "ast_eth", token1_subject: "ast_usdc" };
/** Hand-computed legs: L·(1/√P − 1/√Pu) = 900·(1/45 − 1/50) = 2 and L·(√P − √Pl) = 900·5 = 4500. */
export const POOL_LEGS_HAND = { ast_eth: 2, ast_usdc: 4500 };
export const LP_TOLERANCE = 1e-12; // relative, stated in the card

const pos = (subject_id, position_type, factors, over = {}) => ({ subject_id, position_type, factors, ...over });

/**
 * kind ∈ positive | the six #186 negative kinds | behaviour (issue-specific, not a gate tally).
 * expect: subject_state, reason, reason_code, decision ('rated' | 'not_rated' with reason), band, confidence, factor states.
 */
export const FIXTURES = [
  // positives
  { id: "lst_native", kind: "positive", note: "LST → native asset at an exact rate", position: pos("ast_steth", "lst", { counterparty: F.queue5, slashing: F.slashOk, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", band: "moderate", confidence: "High confidence", weights: { ast_eth: "1" } } },
  { id: "lp_two_leg", kind: "positive", note: "two-asset LP decomposed by the existing pool math", position: pos("ast_lp_1", "lp", { counterparty: F.instant }, { pool: POOL }),
    expect: { subject_state: "assessable", decision: "rated", band: "elevated" } },
  { id: "receipt_savings", kind: "positive", note: "savings receipt over a rated underlying", position: pos("ast_susdc", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", band: "elevated", weights: { ast_usdc: "1.05" } } },
  { id: "bridged_canonical", kind: "positive", note: "bridged representation, no incident recorded (dated)", position: pos("ast_weth_l2", "bridged", { counterparty: F.instant, depeg: F.depegOk, bridge: F.bridgeOk }),
    expect: { subject_state: "assessable", decision: "rated", band: "moderate", statement: "No bridge incident recorded as of 2026-11-28." } },
  { id: "wrapped_lst_two_hop", kind: "positive", note: "wrapper of an LST resolves through two hops; confidence lowered", position: pos("ast_wsteth", "lst", { counterparty: F.instant, slashing: F.slashOk, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", confidence: "Medium confidence", weights: { ast_eth: "1.15" } } },
  { id: "reverse_edge", kind: "positive", note: "underlying_of read in reverse: 0.5 underlying per share", position: pos("ast_half", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", weights: { ast_usdc: "0.5" } } },

  // missing_required_input
  { id: "lst_no_validator_data", kind: "missing_required_input", note: "LST without validator-set data", position: pos("ast_steth", "lst", { counterparty: F.queue5, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "slashing", state: "insufficient" } } },
  { id: "exchange_rate_missing", kind: "missing_required_input", note: "edge without a ratio is never read as 1", position: pos("ast_noratio", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "withheld", reason: "exchange_rate_missing", reason_code: "required_dimension_insufficient" } },

  // stale_input
  { id: "depeg_series_stale", kind: "stale_input", note: "discount series older than its maximum age", position: pos("ast_steth", "lst", { counterparty: F.queue5, slashing: F.slashOk, depeg: F.depegStale }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "input_stale", factor: { key: "depeg", state: "stale" } } },
  { id: "exchange_rate_stale", kind: "stale_input", note: "exchange-rate edge observed too long ago", position: pos("ast_oldrate", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "withheld", reason: "exchange_rate_stale", reason_code: "input_stale" } },

  // conflicting_sources
  { id: "edge_disputed", kind: "conflicting_sources", note: "disputed registry edge on the path", position: pos("ast_disputed", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "withheld", reason: "edge_disputed", reason_code: "sources_in_conflict" } },
  { id: "underlying_conflicting", kind: "conflicting_sources", note: "underlying with a conflicting dimension passes the conflict on", position: pos("ast_cf", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "sources_in_conflict", factor: { key: "underlying", state: "conflicting" } } },

  // excluded_structure
  { id: "perpetual", kind: "excluded_structure", note: "perpetuals are outside the model", position: pos("ast_perp", "receipt", {}, { instrument: "perpetual" }),
    expect: { subject_state: "excluded", reason: "instrument_outside_model", reason_code: "subject_excluded" } },
  { id: "wrapper_unverified", kind: "excluded_structure", note: "unverified wrapper contract", position: pos("ast_wx", "receipt", {}, { wrapper_verified: false }),
    expect: { subject_state: "excluded", reason: "wrapper_unverified", reason_code: "subject_excluded" } },

  // mislabelled_class
  { id: "base_asset_labelled_receipt", kind: "mislabelled_class", note: "a base asset routed here has no look-through edge", position: pos("ast_eth", "receipt", { counterparty: F.instant }),
    expect: { subject_state: "excluded", reason: "no_lookthrough_edge", reason_code: "subject_model_mismatch" } },
  { id: "unknown_position_type", kind: "mislabelled_class", note: "position type outside the matrix", position: pos("ast_steth", "vault", {}),
    expect: { subject_state: "excluded", reason: "position_type_unknown", reason_code: "subject_model_mismatch" } },

  // adversarial_lookalike
  { id: "underlying_by_ticker", kind: "adversarial_lookalike", note: "underlying given as a ticker string, as in the in-repo list", position: pos("ast_fake", "lst", {}, { underlying: "stETH" }),
    expect: { subject_state: "excluded", reason: "underlying_by_ticker", reason_code: "subject_excluded" } },

  // behaviour (issue fixtures)
  { id: "loop", kind: "behaviour", note: "wrapper A → B → A", position: pos("ast_loop_a", "receipt", {}),
    expect: { subject_state: "unresolved_loop", reason: "cycle", edges: ["rel_5", "rel_6"] } },
  { id: "over_depth", kind: "behaviour", note: "chain deeper than the maximum", position: pos("ast_d1", "receipt", {}),
    expect: { subject_state: "unresolved_depth", reason: "max_depth_exceeded", edges: ["rel_7", "rel_8", "rel_9", "rel_10", "rel_11"] } },
  { id: "bridge_incident", kind: "behaviour", note: "bridged token with an unremediated incident", position: pos("ast_weth_l2", "bridged", { counterparty: F.instant, depeg: F.depegOk, bridge: F.bridgeIncident }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe", factor: { key: "bridge", state: "assessed" } } },
  { id: "lst_sustained_discount", kind: "behaviour", note: "LST at a sustained discount", position: pos("ast_steth", "lst", { counterparty: F.instant, slashing: F.slashOk, depeg: F.depegSustained }),
    expect: { subject_state: "assessable", decision: "rated", band: "high", depeg: { max_discount: 0.06, longest_below_days: 12 } } },
  { id: "validator_concentration", kind: "behaviour", note: "top operator above the concentration limit", position: pos("ast_steth", "lst", { counterparty: F.instant, slashing: F.slashConcentrated, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", band: "high" } },
  { id: "underlying_withheld", kind: "behaviour", note: "underlying withheld → position withheld with its reason", position: pos("ast_wu", "receipt", { counterparty: F.instant, leverage: F.noLeverage, depeg: F.depegOk }),
    expect: { subject_state: "underlying_withheld", reason: "underlying_withheld", reason_code: "input_stale" } },
  { id: "recursive_lending_loop", kind: "behaviour", note: "recursive lending at 75% LTV, 3 loops", position: pos("ast_susdc", "receipt", { counterparty: F.instant, leverage: F.loop, depeg: F.depegOk }),
    expect: { subject_state: "assessable", decision: "rated", band: "elevated", leverage: 2.734375 } },
];

// ── portfolio and cohort (hand-computed) ────────────────────────────────────
/**
 * Holdings: 10 ETH raw; 5 wstETH (read twice: raw balance and classified position, one key);
 * an LP with legs 3 ETH and 2 wstETH; 100 sUSDC; 50 USDC.
 * ETH  = 10 + 5×1.15 + 3 + 2×1.15 = 21.05
 * USDC = 100×1.05 + 50            = 155
 */
export const PORTFOLIO = [
  { observation_key: "w1:eth", subject_id: "ast_eth", amount: "10" },
  { observation_key: "w1:wsteth", subject_id: "ast_wsteth", amount: "5" },
  { observation_key: "w1:wsteth", subject_id: "ast_wsteth", amount: "5" },
  { observation_key: "w1:lp:7", type: "lp", legs: [{ subject_id: "ast_eth", amount: "3" }, { subject_id: "ast_wsteth", amount: "2" }] },
  { observation_key: "w1:susdc", subject_id: "ast_susdc", amount: "100" },
  { observation_key: "w1:usdc", subject_id: "ast_usdc", amount: "50" },
];
export const PORTFOLIO_HAND = { ast_eth: "21.05", ast_usdc: "155" };

/**
 * Cohort: ETH canonical 1000; stETH 300 and bridged ETH 200 are claims on ETH (500, within 1000);
 * wstETH 100 is a claim of 115 on stETH, already inside stETH's 300, never counted on ETH again.
 */
export const COHORT = [
  { subject_id: "ast_eth", supply: "1000" },
  { subject_id: "ast_steth", supply: "300" },
  { subject_id: "ast_wsteth", supply: "100" },
  { subject_id: "ast_weth_l2", supply: "200" },
];
export const COHORT_HAND = { canonical: { ast_eth: "1000" }, claims: { ast_eth: "500", ast_steth: "115" } };
/** A bridged supply claiming more than the canonical supply → #111 divergence. */
export const COHORT_DIVERGENT = [{ subject_id: "ast_eth", supply: "100" }, { subject_id: "ast_weth_l2", supply: "150" }];
