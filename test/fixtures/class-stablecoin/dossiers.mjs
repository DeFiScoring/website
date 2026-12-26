/* Synthetic stablecoin dossiers for test/class-stablecoin.mjs (#189).
 * Every value is invented; no dossier describes a real asset or issuer.
 * Each fixture names the #186 fixture kind it counts toward and its expected outcome.
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";

export const AS_OF = "2026-11-30T00:00:00.000Z";
const H = 3600 * 1000;
export const hoursBefore = (h) => new Date(Date.parse(AS_OF) - h * H).toISOString();

/** Fixture-only parameters. Published values are null (docs/models/classes/stablecoin/params.draft.json). */
const peg = { window_seconds: 7 * 86400, tolerance: 0.005, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 6 * 3600,
  full_severity_deviation: 0.05, full_severity_seconds: 72 * 3600 };
export const FIXTURE_PARAMS = {
  groups: {
    fiat_backed: { peg, reserve: { confidence_age_days: 45, abstain_age_days: 120, type_severity: { audit: 10, attestation: 20, self_reported: 70 } },
      redemption: { access_severity: { anyone: 5, verified_holders: 15, institutions_only: 35 } }, freeze: { capability_severity: 25, used_severity: 45 },
      confidence: { high_min_venues: 3 } },
    crypto_collateralized: { peg, collateral: { threshold: 1.5, at_threshold_severity: 60, breach_severity: 90 },
      redemption: { access_severity: { anyone: 5, verified_holders: 15, institutions_only: 35 } }, freeze: { capability_severity: 25, used_severity: 45 },
      oracle: { severity_per_dependency: 15 }, confidence: { high_min_venues: 3 } },
    algorithmic: { peg, redemption: { access_severity: { anyone: 20, verified_holders: 30, institutions_only: 50 } }, freeze: { capability_severity: 25, used_severity: 45 },
      oracle: { severity_per_dependency: 20 }, confidence: { high_min_venues: 3 } },
  },
};
export const DECIDE_PARAMS = (group, required) => ({
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required, optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: required.length, min_coverage: 0.5, min_sources: 2, max_input_age_days: 7, min_history_days: 30, effective_from: "2026-01-01" },
});
export const HYBRID_RULES = { "hybrid-rule-1": "crypto_collateralized" };

/** Hourly prices for 7 days on the given venues. `dev(h)` = deviation at h hours before AS_OF. */
export function series(venues, dev = () => 0, { quote = "USD", ref = 1, step = 1, lastHour = 0 } = {}) {
  const out = [];
  for (let h = 7 * 24; h >= lastHour; h -= step) for (const v of venues) out.push({ t: hoursBefore(h), venue: v, price: Number((ref * (1 - dev(h, v))).toFixed(8)), quote });
  return out;
}
const fact = (x) => ({ source: "synthetic_issuer_filing", as_of: hoursBefore(48), ...x });
const L = (reserve_model, extra = {}) => ({ reserve_model, reference_currency: "USD", reference_value: 1, ...extra });
const V3 = ["venue_a", "venue_b", "venue_c"];

export const FIXTURES = [
  { id: "fiat_ok", kind: "positive", note: "fiat-backed, recent attestation, tight peg",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005), attestations: [{ date: hoursBefore(20 * 24), type: "attestation", source: "synthetic_attestor" }],
      redemption: fact({ access: "verified_holders", suspensions: [] }), freeze: fact({ capability: true, events: [] }) },
    expect: { decision: "rated", group: "fiat_backed", confidence: "High confidence" } },
  { id: "fiat_attestation_aged", kind: "stale_input", note: "latest attestation beyond the abstention age",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005), attestations: [{ date: hoursBefore(150 * 24), type: "attestation", source: "synthetic_attestor" }],
      redemption: fact({ access: "verified_holders", suspensions: [] }) },
    expect: { decision: "not_rated", reason: "input_stale" } },
  { id: "fiat_attestation_ageing", kind: "positive", note: "attestation past the confidence age, before abstention: rated, confidence lowered",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005), attestations: [{ date: hoursBefore(60 * 24), type: "attestation", source: "synthetic_attestor" }],
      redemption: fact({ access: "verified_holders", suspensions: [] }) },
    expect: { decision: "rated", confidence: "Medium confidence" } },
  { id: "fiat_redemption_suspended", kind: "positive", note: "redemption suspended in window: rated, redemption at maximum severity",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }],
      redemption: fact({ access: "anyone", suspensions: [{ start: hoursBefore(72), end: hoursBefore(24) }] }) },
    expect: { decision: "rated", dimension: { key: "redemption", severity: 100 }, band: "severe" } },
  { id: "crypto_ratio_breach", kind: "positive", note: "collateral ratio falls through the threshold",
    dossier: { labels: L("onchain_crypto"), prices: series(V3, () => 0.001),
      collateral: Array.from({ length: 8 }, (_, i) => ({ t: hoursBefore(24 * (7 - i)), ratio: 1.9 - i * 0.07, source: "synthetic_node_rpc" })),
      redemption: fact({ access: "anyone", suspensions: [] }), oracle: fact({ dependencies: ["oracle_x"] }) },
    expect: { decision: "rated", dimension: { key: "collateral", severity: 90 } } },
  { id: "algo_sustained_deviation", kind: "positive", note: "algorithmic, 30 h beyond tolerance then recovered; times exact",
    dossier: { labels: L("endogenous"), prices: series(V3, (h) => (h <= 100 && h > 70 ? 0.03 : 0.001)), redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "rated", peg: { state: "deviating", seconds_beyond_tolerance: 30 * 3600, recovery_seconds: 30 * 3600, max_deviation: 0.03 } } },
  { id: "algo_depegged", kind: "positive", note: "algorithmic, deviation from 12 h before as-of, not recovered",
    dossier: { labels: L("endogenous"), prices: series(V3, (h) => (h <= 12 ? 0.08 : 0.001)), redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "rated", peg: { state: "depegged_in_window", seconds_beyond_tolerance: 12 * 3600, recovery_seconds: null }, band: "severe" } },
  { id: "eur_reference_quoted_in_usd", kind: "mislabelled_class", note: "EUR-referenced token priced in USD by mistake: the registry reference wins and the USD series is refused",
    dossier: { labels: L("offchain_fiat", { reference_currency: "EUR", reference_value: 1 }), prices: series(V3, () => 0, { quote: "USD", ref: 1.08 }),
      attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }], redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", peg: { state: "reference_mismatch" } } },
  { id: "single_venue", kind: "missing_required_input", note: "one venue only: peg insufficient",
    dossier: { labels: L("offchain_fiat"), prices: series(["venue_a"], () => 0.0005), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }],
      redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", peg: { state: "insufficient_venues" } } },
  { id: "venues_disagree", kind: "conflicting_sources", note: "venues more than 2% apart at every point",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, (h, v) => (v === "venue_c" ? 0.04 : 0)), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }],
      redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "not_rated", reason: "sources_in_conflict", peg: { state: "conflicting" } } },
  { id: "frozen_address_event", kind: "positive", note: "freeze used in window: recorded with source and as-of",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }],
      redemption: fact({ access: "anyone", suspensions: [] }), freeze: fact({ capability: true, events: [{ t: hoursBefore(30), kind: "address_frozen" }] }) },
    expect: { decision: "rated", dimension: { key: "freeze_controls", severity: 45 } } },
  { id: "hybrid_without_rule", kind: "excluded_structure", note: "hybrid design with no published assignment rule",
    dossier: { labels: L("hybrid", { hybrid_rule_id: "unpublished" }), prices: series(V3, () => 0) },
    expect: { subject_state: "group_unassigned" } },
  { id: "hybrid_with_rule", kind: "positive", note: "hybrid assigned by a published rule",
    dossier: { labels: L("hybrid", { hybrid_rule_id: "hybrid-rule-1" }), prices: series(V3, () => 0.001),
      collateral: [{ t: hoursBefore(24), ratio: 2.2, source: "synthetic_node_rpc" }], redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "rated", group: "crypto_collateralized" } },
  { id: "yield_wrapper", kind: "excluded_structure", note: "yield-bearing wrapper: routed to #191, excluded here",
    dossier: { labels: L("offchain_fiat"), excluded_structure: "yield_bearing_wrapper" }, expect: { subject_state: "excluded" } },
  { id: "lookalike_symbol", kind: "adversarial_lookalike", note: "copies a known symbol, identity not verified in the registry",
    dossier: { labels: L("offchain_fiat"), identity_verified: false, prices: series(V3, () => 0) }, expect: { subject_state: "excluded" } },
  { id: "stale_prices", kind: "stale_input", note: "last price 10 h before as-of with a 6 h limit",
    dossier: { labels: L("offchain_fiat"), prices: series(V3, () => 0.0005, { lastHour: 10 }), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }],
      redemption: fact({ access: "anyone", suspensions: [] }) },
    expect: { decision: "not_rated", reason: "input_stale", peg: { state: "stale" } } },
];

/** The base dossier each group needs to be rateable, for the per-group negative variants. */
const BASE = {
  fiat_backed: () => ({ labels: L("offchain_fiat"), attestations: [{ date: hoursBefore(10 * 24), type: "audit", source: "synthetic_auditor" }], redemption: fact({ access: "anyone", suspensions: [] }) }),
  crypto_collateralized: () => ({ labels: L("onchain_crypto"), collateral: [{ t: hoursBefore(24), ratio: 2.2, source: "synthetic_node_rpc" }], redemption: fact({ access: "anyone", suspensions: [] }) }),
  algorithmic: () => ({ labels: L("endogenous"), redemption: fact({ access: "anyone", suspensions: [] }) }),
};
/** The six #186 negative kinds for one peer group, so each group's gate artifact stands alone. */
export function negativesFor(group) {
  const b = BASE[group];
  return [
    { id: `${group}:single_venue`, kind: "missing_required_input", dossier: { ...b(), prices: series(["venue_a"], () => 0.001) }, expect: { decision: "not_rated", reason: "required_dimension_insufficient" } },
    { id: `${group}:stale_prices`, kind: "stale_input", dossier: { ...b(), prices: series(V3, () => 0.001, { lastHour: 10 }) }, expect: { decision: "not_rated", reason: "input_stale" } },
    { id: `${group}:venues_disagree`, kind: "conflicting_sources", dossier: { ...b(), prices: series(V3, (h, v) => (v === "venue_c" ? 0.04 : 0)) }, expect: { decision: "not_rated", reason: "sources_in_conflict" } },
    { id: `${group}:yield_wrapper`, kind: "excluded_structure", dossier: { ...b(), excluded_structure: "yield_bearing_wrapper" }, expect: { subject_state: "excluded" } },
    { id: `${group}:wrong_quote`, kind: "mislabelled_class", dossier: { ...b(), labels: { ...b().labels, reference_currency: "EUR" }, prices: series(V3, () => 0) }, expect: { decision: "not_rated", reason: "required_dimension_insufficient", peg: { state: "reference_mismatch" } } },
    { id: `${group}:lookalike`, kind: "adversarial_lookalike", dossier: { ...b(), identity_verified: false, prices: series(V3, () => 0) }, expect: { subject_state: "excluded" } },
  ];
}
export const GROUP_OF_FIXTURE = (f) => f.id.includes(":") ? f.id.split(":")[0] : f.expect.group || ({ fiat: "fiat_backed", crypto: "crypto_collateralized", algo: "algorithmic", hybrid: "crypto_collateralized" })[f.id.split("_")[0]] || "fiat_backed";
