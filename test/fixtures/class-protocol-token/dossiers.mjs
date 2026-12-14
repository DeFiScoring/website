/* Synthetic protocol-token dossiers for test/class-protocol-token.mjs (#188).
 * Every value is invented; no dossier describes a real token, protocol or incident.
 * Liquidity and control inputs use the output shapes of #177 (liquidityAtLadder, governanceFacets).
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";

export const AS_OF = "2026-12-01T00:00:00.000Z";
export const daysFrom = (n) => new Date(Date.parse(AS_OF) + n * 86400000).toISOString();

/** Fixture-only parameters. Published values are null (docs/models/classes/protocol-token/params.draft.json). */
export const FIXTURE_PARAMS = {
  horizon: { days: 180 },
  supply: { full_severity_unlock_share: 0.25, observed_none_severity: 5, max_source_disagreement: 0.02, mint_severity: { none: 5, capped: 15, uncapped: 70 } },
  controls: { eoa_upgrade_severity: 90, below_timelock_severity: 70, timelocked_severity: 20, timelock_min_seconds: 86400, immutable_severity: 5 },
  treasury: { own_token_scale: 100 },
  incidents: { unremediated_severity: 90, remediated_severity: 40, lookback_days: 730, review_max_age_days: 90, none_recorded_severity: 10 },
  liquidity: { reference_notional: 100000, full_severity_bps: 500, pol_share_limit: 0.5, pol_severity: 60, high_min_venues: 3 },
};
export const REQUIRED = ["supply_unlocks", "governance_controls", "treasury", "exploit_history", "realizable_liquidity"];
export const DECIDE_PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P180D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: REQUIRED, optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: 5, min_coverage: 0.5, min_sources: 2, max_input_age_days: 7, min_history_days: 30, effective_from: "2026-01-01" },
};

const src = (x, days = -2) => ({ source: "synthetic_source", as_of: daysFrom(days), ...x });
const ladder = (costs, { coverage = 3, pol = 0.1 } = {}) => src({
  state: "assessed", venue_coverage: coverage, protocol_owned_share: pol,
  steps: [10000, 100000, 1000000].map((n, i) => (costs[i] === null ? { notional: n, state: "insufficient_depth" } : { notional: n, state: "assessed", best_cost_bps: costs[i], venues_quoting: coverage })),
}, -1);

/** A healthy token. `over` replaces top-level fields. */
export function healthy(id, over = {}) {
  return {
    subject_id: `tok_${id}`, protocol_id: `proto_${id}`, labels: { class: "protocol_token", design: "standard" }, supply_verifiable: true,
    supply: {
      observations: [src({ circulating: 1_000_000, total: 1_000_000 }), { ...src({ circulating: 1_005_000, total: 1_000_000 }), source: "synthetic_source_b" }],
      unlocks: src({ state: "none_verified", schedule: [] }), mint: src({ authority: "none" }),
    },
    controls: src({ state: "assessed", facets: ["upgrade"], min_change_delay_seconds: 172800, eoa_controlled_facets: [] }),
    treasury: src({ disclosed: true, own_token_share: 0.2, total_usd: 5e7 }),
    incidents: { source: "synthetic_review", reviewed_as_of: daysFrom(-10), items: [] },
    liquidity: ladder([5, 20, 80]),
    market_cap_usd: 2e8,
    ...over,
  };
}

export const FIXTURES = [
  { id: "healthy", kind: "positive", note: "fully unlocked, timelocked upgrades, diversified treasury, deep liquidity",
    dossier: healthy("ok"), expect: { decision: "rated", band: "moderate", confidence: "High confidence" } },
  { id: "remediated_incident", kind: "positive", note: "incident in lookback, remediated: rated at the remediated severity",
    dossier: healthy("rem", { incidents: { source: "synthetic_review", reviewed_as_of: daysFrom(-10), items: [{ date: daysFrom(-200), loss_usd: 1e6, remediated: true, confirmed: true, source: "synthetic_report" }] } }),
    expect: { decision: "rated", factor: { key: "exploit_history", state: "assessed" }, dimension: { key: "exploit_history", severity: 40 } } },
  { id: "immutable", kind: "positive", note: "contracts verified immutable: observed-none, dated, not best score by default",
    dossier: healthy("imm", { controls: src({ state: "not_applicable", reason: "no_admin_controls" }) }),
    expect: { decision: "rated", factor: { key: "governance_controls", state: "observed_none" }, dimension: { key: "governance_controls", severity: 5 } } },
  { id: "large_unlock", kind: "positive", note: "30% of circulating unlocks inside the horizon: supply dimension at full severity",
    dossier: healthy("unl", { supply: { ...healthy("x").supply, unlocks: src({ state: "scheduled", schedule: [{ t: daysFrom(60), amount: 200_000 }, { t: daysFrom(120), amount: 100_000 }, { t: daysFrom(400), amount: 500_000 }] }) } }),
    expect: { decision: "rated", dimension: { key: "supply_unlocks", severity: 100 }, band: "severe", unlock_share: 0.3 } },
  { id: "single_key_admin", kind: "positive", note: "upgradeable with a single-key admin and no timelock",
    dossier: healthy("key", { controls: src({ state: "assessed", facets: ["upgrade", "pause"], min_change_delay_seconds: 0, eoa_controlled_facets: ["upgrade"] }) }),
    expect: { decision: "rated", dimension: { key: "governance_controls", severity: 90 }, band: "severe" } },
  { id: "treasury_own_token", kind: "positive", note: "treasury 90% in its own token",
    dossier: healthy("tre", { treasury: src({ disclosed: true, own_token_share: 0.9, total_usd: 1e8 }) }), expect: { decision: "rated", dimension: { key: "treasury", severity: 90 } } },
  { id: "exploit_unremediated", kind: "positive", note: "recorded exploit, unremediated",
    dossier: healthy("exp", { incidents: { source: "synthetic_review", reviewed_as_of: daysFrom(-10), items: [{ date: daysFrom(-30), loss_usd: 2e7, remediated: false, confirmed: true, source: "synthetic_report" }] } }),
    expect: { decision: "rated", dimension: { key: "exploit_history", severity: 90 }, band: "severe" } },
  { id: "thin_depth_high_cap", kind: "positive", note: "very large capitalization, reference size cannot be filled: liquidity severe",
    dossier: healthy("thin", { market_cap_usd: 5e10, liquidity: ladder([40, null, null]) }),
    expect: { decision: "rated", dimension: { key: "realizable_liquidity", severity: 100 }, band: "severe" } },

  { id: "unlock_unknown", kind: "missing_required_input", note: "unlock schedule unavailable: insufficient, overall withheld",
    dossier: healthy("unk", { supply: { ...healthy("x").supply, unlocks: undefined } }),
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "supply_unlocks", state: "insufficient" } } },
  { id: "treasury_undisclosed", kind: "missing_required_input", note: "treasury not disclosed: missing, not zero",
    dossier: healthy("und", { treasury: src({ disclosed: false }) }), expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "treasury", state: "insufficient" } } },
  { id: "controls_unsourced", kind: "missing_required_input", note: "control facts without source or as-of are not used",
    dossier: healthy("uns", { controls: { state: "assessed", facets: ["upgrade"], min_change_delay_seconds: 172800, eoa_controlled_facets: [] } }),
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "governance_controls", state: "insufficient" } } },
  { id: "supply_conflict", kind: "conflicting_sources", note: "two sources disagree on circulating supply by 10%: conflicting, routed to #111",
    dossier: healthy("con", { supply: { ...healthy("x").supply, observations: [src({ circulating: 1_000_000 }), { ...src({ circulating: 1_100_000 }), source: "synthetic_source_b" }] } }),
    expect: { decision: "not_rated", reason: "sources_in_conflict", factor: { key: "supply_unlocks", state: "conflicting" }, route: "#111" } },
  { id: "stale_liquidity", kind: "stale_input", note: "liquidity measured 20 days before as-of (limit 7)",
    dossier: healthy("stl", { liquidity: { ...ladder([5, 20, 80]), as_of: daysFrom(-20) } }), expect: { decision: "not_rated", reason: "input_stale" } },
  { id: "incident_review_stale", kind: "stale_input", note: "incident review older than its maximum age",
    dossier: healthy("rev", { incidents: { source: "synthetic_review", reviewed_as_of: daysFrom(-120), items: [] } }),
    expect: { decision: "not_rated", reason: "input_stale", factor: { key: "exploit_history", state: "stale" } } },
  { id: "rebasing", kind: "excluded_structure", note: "rebasing design outside the model", dossier: healthy("reb", { labels: { class: "protocol_token", design: "rebasing" } }),
    expect: { subject_state: "excluded", reason: "design_outside_model" } },
  { id: "no_protocol", kind: "excluded_structure", note: "no resolvable issuer protocol", dossier: healthy("nop", { protocol_id: null }),
    expect: { subject_state: "excluded", reason: "issuer_protocol_unresolved" } },
  { id: "wrapped_labelled_token", kind: "mislabelled_class", note: "a wrapped representation filed as a protocol token is routed to #191",
    dossier: healthy("wrp", { labels: { class: "protocol_token", design: "wrapped" } }), expect: { subject_state: "excluded", reason: "routed_to_derivative_model" } },
  { id: "lookalike", kind: "adversarial_lookalike", note: "copies a known ticker; identity not verified",
    dossier: healthy("look", { identity_verified: false }), expect: { subject_state: "excluded", reason: "identity_not_verified" } },
];
