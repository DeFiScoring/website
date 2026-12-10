/* Synthetic RWA dossiers for test/class-rwa.mjs (#190).
 * Every value is invented; no dossier describes a real asset, issuer, custodian or attestor.
 * Entity ids follow the #110 shape (ent_…) but name no real entity.
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";

export const AS_OF = "2026-11-30T00:00:00.000Z";
export const daysBefore = (n) => new Date(Date.parse(AS_OF) - n * 86400000).toISOString();

/** Fixture-only parameters. Published values are null (docs/models/classes/rwa/params.draft.json). */
export const FIXTURE_PARAMS = {
  window: { days: 30 },
  nav: { confidence_age_days: 3, abstain_age_days: 10 },
  attestation: { confidence_age_days: 45, lapse_days: 120, type_severity: { audit: 10, attestation: 20, self_reported: 70 } },
  review: { expiry_grace_days: 30 },
  legal_claim: { position_severity: { senior_secured: 10, senior_unsecured: 30, subordinated: 60, equity_like: 75 } },
  issuer_custodian: { independent_severity: 10, same_entity_severity: 65 },
  nav_valuation: { published_report_severity: 15, onchain_feed_severity: 10 },
  settlement: { severity_per_day: 5, restricted_severity: 10 },
  gates: { right_severity: 30, used_severity: 85, no_recourse_severity: 90 },
};
const REQ = ["legal_claim", "issuer_custodian", "nav_valuation", "reserve_attestation", "settlement", "gates_recourse"];
export const DECIDE_PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: REQ, optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: 6, min_coverage: 0.5, min_sources: 2, max_input_age_days: 7, min_history_days: 30, effective_from: "2026-01-01" },
};

const R2 = ["reviewer_a", "reviewer_b"];
const item = (subject_id, factor, id, finding, { age = 20, source_class = "issuer_filing", ...rest } = {}) => ({
  id, subject_id, factor, document_ref: `synthetic-doc/${subject_id}/${id}`, document_date: daysBefore(age), source_class, reviewers: ["reviewer_a"], finding, ...rest,
});
/** A complete, recent dossier. `over` replaces top-level fields; `ev` edits the evidence list. */
export function complete(subject_id, over = {}, ev = (x) => x) {
  const evidence = [
    item(subject_id, "legal_claim", "e_legal", { instrument: "fund_share", position: "senior_unsecured", governing_law_recorded: true }, { material: true, reviewers: R2 }),
    item(subject_id, "issuer_custodian", "e_roles", { roles_recorded: ["issuer", "custodian", "transfer_agent", "administrator"] }),
    item(subject_id, "nav_valuation", "e_nav", { nav_source: "published_report", frequency_days: 1, valuation_at: daysBefore(1) }, { age: 1 }),
    item(subject_id, "reserve_attestation", "e_att", { type: "attestation", attestor: "ent_attestor_1", scope: "holdings" }, { age: 20, source_class: "attestation" }),
    item(subject_id, "settlement", "e_settle", { settlement_days: 2, restricted: false, cut_off: "daily" }),
    item(subject_id, "gates_recourse", "e_gates", { gate_right: false, recourse: "claim_on_fund_assets", minimum: "recorded" }),
  ];
  return {
    subject_id, labels: { class: "rwa", structure: "fund_share" }, offering_documents_accessible: true,
    entities: { issuer: "ent_issuer_1", custodians: ["ent_custodian_1"], transfer_agent: "ent_ta_1", administrator: "ent_admin_1" },
    evidence: ev(evidence), gate_events: [],
    review: { reviewed_at: daysBefore(10), next_review_at: daysBefore(-80), reviewers: R2 },
    size: { distributed: 1_000_000, represented: 1_200_000, nav_total: 1_150_000 },
    ...over,
  };
}
const swap = (factor, fn) => (list) => list.map((e) => (e.factor === factor ? fn(e) : e));
const drop = (factor) => (list) => list.filter((e) => e.factor !== factor);

export const FIXTURES = [
  { id: "complete_recent", kind: "positive", note: "complete, recent documents for every factor",
    dossier: complete("rwa_ok"), expect: { decision: "rated", confidence: "High confidence", band: "moderate" } },
  { id: "nav_ageing", kind: "positive", note: "NAV past the confidence limit, inside the abstention limit: rated, confidence lowered",
    dossier: complete("rwa_nav_ageing", {}, swap("nav_valuation", (e) => ({ ...e, document_date: daysBefore(5), finding: { ...e.finding, frequency_days: 7, valuation_at: daysBefore(5) } }))),
    expect: { decision: "rated", confidence: "Medium confidence", nav_age_days: 5 } },
  { id: "gate_used", kind: "positive", note: "redemption gate invoked in window: flagged, gates dimension at used severity",
    dossier: complete("rwa_gated", { gate_events: [{ t: daysBefore(12), kind: "redemption_gate" }] }),
    expect: { decision: "rated", dimension: { key: "gates_recourse", severity: 85 }, band: "severe", note: "gate_used_in_window" } },
  { id: "same_entity", kind: "positive", note: "custodian and issuer are the same entity: independence flag",
    dossier: complete("rwa_same", { entities: { issuer: "ent_issuer_2", custodians: ["ent_issuer_2"] } }),
    expect: { decision: "rated", dimension: { key: "issuer_custodian", severity: 65 }, note: "independence_flag:issuer_is_custodian" } },
  { id: "review_expired_grace", kind: "positive", note: "review 10 days past next-review date (grace 30): rated, confidence lowered",
    dossier: complete("rwa_review_grace", { review: { reviewed_at: daysBefore(100), next_review_at: daysBefore(10), reviewers: R2 } }),
    expect: { decision: "rated", confidence: "Medium confidence" } },
  { id: "counter_resolved", kind: "positive", note: "counterevidence resolved by two reviewers: rated, confidence lowered",
    dossier: complete("rwa_counter_ok", {}, (l) => [...l, item("rwa_counter_ok", "reserve_attestation", "e_counter", { claim: "composition differs" },
      { contradicts: "e_att", age: 5, source_class: "curated_research", resolution: { outcome: "superseded", reviewers: R2 } })]),
    expect: { decision: "rated", confidence: "Medium confidence", factor: { key: "reserve_attestation", state: "evidenced_with_counterevidence" } } },

  { id: "issuer_unknown", kind: "missing_required_input", note: "no issuer entity (a well-known-sounding name is present and ignored)",
    dossier: complete("rwa_unknown", { entities: { issuer: null, issuer_name: "Large Famous Asset Manager", custodians: [] } }),
    expect: { subject_state: "unassigned", reason: "issuer_unidentified" } },
  { id: "undocumented_settlement", kind: "missing_required_input", note: "settlement factor has no evidence item",
    dossier: complete("rwa_undoc", {}, drop("settlement")), expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "settlement", state: "undocumented" } } },
  { id: "material_single_reviewer", kind: "missing_required_input", note: "material legal finding with one reviewer: review pending",
    dossier: complete("rwa_one_reviewer", {}, swap("legal_claim", (e) => ({ ...e, reviewers: ["reviewer_a"] }))), expect: { subject_state: "review_pending" } },
  { id: "nav_stale", kind: "stale_input", note: "NAV older than the abstention limit",
    dossier: complete("rwa_nav_stale", {}, swap("nav_valuation", (e) => ({ ...e, document_date: daysBefore(15), finding: { ...e.finding, valuation_at: daysBefore(15) } }))),
    expect: { decision: "not_rated", reason: "input_stale", factor: { key: "nav_valuation", state: "stale" }, nav_age_days: 15 } },
  { id: "attestation_lapsed", kind: "stale_input", note: "latest attestation past the lapse limit",
    dossier: complete("rwa_att_lapsed", {}, swap("reserve_attestation", (e) => ({ ...e, document_date: daysBefore(150) }))),
    expect: { decision: "not_rated", reason: "input_stale", factor: { key: "reserve_attestation", state: "stale" } } },
  { id: "review_expired", kind: "stale_input", note: "review 45 days past next-review date (grace 30): withheld",
    dossier: complete("rwa_review_expired", { review: { reviewed_at: daysBefore(140), next_review_at: daysBefore(45), reviewers: R2 } }),
    expect: { subject_state: "review_expired" } },
  { id: "reserve_contradicted", kind: "conflicting_sources", note: "unresolved document contradicting reserve composition",
    dossier: complete("rwa_contra", {}, (l) => [...l, item("rwa_contra", "reserve_attestation", "e_contra", { claim: "composition differs" }, { contradicts: "e_att", age: 5, source_class: "curated_research" })]),
    expect: { decision: "not_rated", reason: "sources_in_conflict", factor: { key: "reserve_attestation", state: "evidenced_with_counterevidence" } } },
  { id: "tokenized_equity", kind: "excluded_structure", note: "structure not yet researched", dossier: complete("rwa_equity", { labels: { class: "rwa", structure: "tokenized_equity" } }),
    expect: { subject_state: "excluded", reason: "structure_not_researched" } },
  { id: "no_offering_documents", kind: "excluded_structure", note: "offering documents not accessible", dossier: complete("rwa_nodocs", { offering_documents_accessible: false }),
    expect: { subject_state: "excluded", reason: "no_offering_documents" } },
  { id: "stablecoin_labelled_rwa", kind: "mislabelled_class", note: "a stablecoin filed under RWA is routed to #189",
    dossier: complete("rwa_stable", { labels: { class: "stablecoin", structure: "stablecoin" } }), expect: { subject_state: "excluded", reason: "routed_to_stablecoin_model" } },
  { id: "borrowed_evidence", kind: "adversarial_lookalike", note: "lookalike token reuses another subject's documents: they are not evidence for it",
    dossier: complete("rwa_lookalike", {}, (l) => l.map((e) => (e.factor === "reserve_attestation" || e.factor === "legal_claim" ? { ...e, subject_id: "rwa_ok" } : e))),
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "reserve_attestation", state: "undocumented" } } },
  { id: "large_no_redemption", kind: "positive", note: "very large size, no recourse and a gate right: size does not help",
    dossier: complete("rwa_large", { size: { distributed: 9e11, represented: 9e11, nav_total: 9e11 } },
      swap("gates_recourse", (e) => ({ ...e, finding: { gate_right: true, recourse: "none" } }))),
    expect: { decision: "rated", dimension: { key: "gates_recourse", severity: 90 }, band: "severe" } },
  { id: "future_dated", kind: "stale_input", note: "an evidence item dated after as-of is not usable; NAV left undocumented",
    dossier: complete("rwa_future", {}, swap("nav_valuation", (e) => ({ ...e, document_date: daysBefore(-2) }))),
    expect: { decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "nav_valuation", state: "undocumented" } } },
];
