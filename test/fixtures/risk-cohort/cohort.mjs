/* Synthetic first-risk-snapshot cohort for test/risk-cohort.mjs (#183). Every value is invented.
 * `SELECTION` has the shape of #169's selectCohort() output ({ selected, members }); the real
 * cohort comes from #169 once approved. Feature values are what the #182 collectors would store.
 */
export const AS_OF = "2026-12-01T12:00:00.000Z";
export const AS_OF_2 = "2026-12-02T12:00:00.000Z";
export const FRESH = "2026-12-01T11:00:00.000Z";
export const FRESH_2 = "2026-12-02T11:00:00.000Z";
export const OLD = "2026-11-11T11:00:00.000Z";

const healthy = {
  "pt.circulating_supply": "1000000", "pt.circulating_sources": "2", "pt.circulating_spread": "0.005",
  "pt.unlock_share_in_horizon": "0", "pt.mint_authority": "0",
  "pt.controls_immutable": "0", "pt.controls_eoa_upgrade": "0", "pt.controls_min_delay_seconds": "172800",
  "pt.treasury_own_share": "0.2",
  "pt.incident_review_age_days": "10", "pt.incidents_in_lookback": "0", "pt.incidents_unremediated": "0",
  "pt.liq_ref_cost_bps": "20", "pt.liq_ref_insufficient_depth": "0", "pt.liq_pol_share": "0.1", "pt.liq_venue_coverage": "3",
};
const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
const LIQ = ["pt.liq_ref_cost_bps", "pt.liq_ref_insufficient_depth", "pt.liq_pol_share", "pt.liq_venue_coverage"];

/** Members: class, the outcome #183 expects, and stored features (key → [value, computed_at]). */
export const MEMBERS = [
  { subject_id: "tok_full", class: "protocol_token", expect: "rated", features: (t) => Object.fromEntries(Object.entries(healthy).map(([k, v]) => [k, [v, t]])) },
  { subject_id: "tok_missing", class: "protocol_token", expect: "withheld:required_dimension_insufficient", missing: "treasury",
    features: (t) => Object.fromEntries(Object.entries(without(healthy, "pt.treasury_own_share")).map(([k, v]) => [k, [v, t]])) },
  { subject_id: "tok_stale", class: "protocol_token", expect: "withheld:input_stale",
    features: (t) => Object.fromEntries(Object.entries(healthy).map(([k, v]) => [k, [v, LIQ.includes(k) ? OLD : t]])) },
  { subject_id: "tok_dropped", class: "protocol_token", expect: "rated", dropped_in_second: true,
    features: (t) => Object.fromEntries(Object.entries({ ...healthy, "pt.treasury_own_share": "0.5" }).map(([k, v]) => [k, [v, t]])) },
  { subject_id: "nat_full", class: "native_crypto", expect: "withheld:class_model_not_ready", features: () => ({}) },
  { subject_id: "stb_1", class: "stablecoin", expect: "withheld:class_model_not_ready", features: () => ({}) },
  { subject_id: "wrp_1", class: "derivative_position", expect: "withheld:class_model_not_ready", features: () => ({}) },
];

/** #169-shaped selection: the cohort membership this run consumes. */
export const SELECTION = (dropDropped = false) => {
  const ids = MEMBERS.filter((m) => !(dropDropped && m.dropped_in_second)).map((m) => m.subject_id);
  return { version: "synthetic", size: ids.length, selected: ids,
    members: ids.map((subject_id) => ({ subject_type: "asset", subject_id, decision: "eligible" })) };
};
