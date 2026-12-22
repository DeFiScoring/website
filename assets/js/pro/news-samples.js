// assets/js/pro/news-samples.js
// ----------------------------------------------------------------------------
// Synthetic evidence for #853–#855. Every document, figure and publisher here
// is invented. The stablecoin replay is shaped like the March 2023 USDC
// de-peg, which the issue names as a research reference; the values are
// synthetic, not historical data, and no outlet is named.
// ----------------------------------------------------------------------------

import { fieldDecision } from "./source-licence.js";

export const NEWS_AT = "2026-12-10T12:00:00Z";
export const NEWS_NOTICE = "Synthetic documents only — no news feed, no remote browsing and no real publisher.";

const reviewed = { by: "reviewer_1", at: "2026-12-01T09:00:00Z" };
const base = { reviewed, retention_days: 90, revision_at: "2026-12-01T09:00:00Z" };

/** #853 register. Rights are per use; anything not listed is denied. */
export const SOURCES = [
  { ...base, source_id: "src_chain", kind: "onchain_event", retrieval_policy: "onchain_index", evidence_ref: "ev_chain_index",
    rights: { internal_display: { audiences: ["owner", "team"], territories: ["*"] }, derived_summary: { audiences: ["owner", "team"], territories: ["*"] }, model_ingestion: { audiences: ["owner"], territories: ["*"] }, redistribution: { audiences: ["owner", "recipient"], territories: ["*"] } } },
  { ...base, source_id: "src_issuer", kind: "issuer_notice", retrieval_policy: "reviewed_snapshot", evidence_ref: "ev_issuer_notice",
    rights: { internal_display: { audiences: ["owner", "team"], territories: ["*"] }, derived_summary: { audiences: ["owner"], territories: ["*"] } } },
  { ...base, source_id: "src_wire", kind: "licensed_reporting", retrieval_policy: "manual_upload", evidence_ref: "ev_wire_doc", licence_id: "lic_wire_synthetic",
    rights: { internal_display: { audiences: ["owner"], territories: ["EU", "US"], until: "2026-12-31T00:00:00Z" }, derived_summary: { audiences: ["owner"], territories: ["EU", "US"], until: "2026-12-31T00:00:00Z" } } },
  { ...base, source_id: "src_reg", kind: "regulator_release", retrieval_policy: "reviewed_snapshot", evidence_ref: "ev_reg_release",
    rights: { internal_display: { audiences: ["owner"], territories: ["*"], until: "2026-11-30T00:00:00Z" } } },
  { ...base, source_id: "src_observation", kind: "internal_evidence", retrieval_policy: "reviewed_snapshot", evidence_ref: "ev_market_observation",
    rights: { internal_display: { audiences: ["owner"], territories: ["*"] } } },
];

/** A licence register in the shape of docs/data-contracts/source-licences.json, for the synthetic wire. */
export const LICENCES = {
  schema: "source-licences/1",
  licences: [{ licence_id: "lic_wire_synthetic", source: "synthetic_wire", upstreams: ["synthetic_wire"], state: "active", redistribution: "display_only", attribution: "Synthetic Wire", decision_ref: "fixture-only", effective: "2026-01-01", expires: "2027-01-01" }],
};
export const fixtureLicenceCheck = (id, channel, at) => fieldDecision(LICENCES, id, channel, Date.parse(at));

/** Items with their six times; unknown stays unknown. */
export const ITEMS = [
  { item_id: "it_peg_chain", source_id: "src_chain", title: "On-chain redemptions paused for 6 hours", derived_summary: "Redemptions resumed six hours after the pause began.", occurrence_at: "2026-03-11T02:00:00Z", published_at: null, first_observed_at: "2026-03-11T02:05:00Z", effective_at: "2026-03-11T02:00:00Z", corrected_at: null, knowledge_cutoff: "2026-12-10T12:00:00Z" },
  { item_id: "it_issuer", source_id: "src_issuer", title: "Issuer: reserves exposure at a failed bank", derived_summary: "The issuer reported reserve exposure to one bank.", occurrence_at: "2026-03-10T00:00:00Z", published_at: "2026-03-11T03:00:00Z", first_observed_at: "2026-03-11T03:20:00Z", effective_at: null, corrected_at: "2026-03-13T09:00:00Z", knowledge_cutoff: "2026-12-10T12:00:00Z" },
  { item_id: "it_wire", source_id: "src_wire", title: "Wire: stablecoin trades below peg", derived_summary: "The report describes trades below the redemption target.", occurrence_at: "2026-03-11T01:00:00Z", published_at: "2026-03-11T04:00:00Z", first_observed_at: "2026-03-11T04:10:00Z", effective_at: null, corrected_at: null, knowledge_cutoff: "2026-12-10T12:00:00Z" },
  { item_id: "it_issuer_copy", source_id: "src_wire", title: "Wire repeats the issuer’s reserve notice", occurrence_at: null, published_at: "2026-03-11T04:30:00Z", first_observed_at: "2026-03-11T04:40:00Z", effective_at: null, corrected_at: null, knowledge_cutoff: NEWS_AT },
  { item_id: "it_reg", source_id: "src_reg", title: "Regulator statement on bank failure", occurrence_at: null, published_at: "2026-03-12T18:00:00Z", first_observed_at: "2026-03-12T18:30:00Z", effective_at: null, corrected_at: null, knowledge_cutoff: "2026-12-10T12:00:00Z" },
  { item_id: "it_market_observation", source_id: "src_observation", title: "Independent market observation", occurrence_at: "2026-03-11T02:55:00Z", published_at: null, first_observed_at: "2026-03-11T03:00:00Z", effective_at: null, corrected_at: null, knowledge_cutoff: NEWS_AT },
];

/** #854 replay: five copies of one disclosure, two voices repeating one data origin, measurements that must not be merged. */
const claim = (o) => ({ subject: "SYNUSD", measure: "price_usd", unit: "USD", window: "point_in_time", family: "market", venue: null, at: "2026-03-11T03:00:00Z", ...o });
export const USD_REPLAY = [
  ...[1, 2, 3, 4, 5].map((n) => ({ report_id: `r_disc_${n}`, publisher: `syndicate_${n}`, origin_ref: "orig_issuer_disclosure", data_origin: "issuer", lineage: "copy", first_observed_at: `2026-03-11T03:2${n}:00Z`,
    claim: claim({ measure: "reserves_at_failed_bank_usd", value: "3300000000", unit: "USD", family: "issuer_claim" }) })),
  { report_id: "r_voice_a", publisher: "analyst_a", origin_ref: "orig_voice_a", data_origin: "venue_x_trades", lineage: "independent", first_observed_at: "2026-03-11T04:00:00Z", claim: claim({ value: "0.87", window: "instant_low", venue: "venue_x" }) },
  { report_id: "r_voice_b", publisher: "analyst_b", origin_ref: "orig_voice_b", data_origin: "venue_x_trades", lineage: "independent", first_observed_at: "2026-03-11T04:30:00Z", claim: claim({ value: "0.87", window: "instant_low", venue: "venue_x" }) },
  { report_id: "r_hourly", publisher: "data_desk", origin_ref: "orig_hourly", data_origin: "venue_x_ohlc", lineage: "independent", first_observed_at: "2026-03-11T05:00:00Z", claim: claim({ value: "0.91", window: "hourly_open", venue: "venue_x" }) },
  { report_id: "r_oracle", publisher: "contract_oracle", origin_ref: "orig_oracle", data_origin: "oracle_feed", lineage: "independent", first_observed_at: "2026-03-11T05:00:00Z", claim: claim({ value: "1.00", family: "oracle" }) },
  { report_id: "r_settle", publisher: "issuer_redemptions", origin_ref: "orig_settle", data_origin: "redemption_ledger", lineage: "independent", first_observed_at: "2026-03-13T10:00:00Z", claim: claim({ value: "1.00", family: "settlement", at: "2026-03-13T09:00:00Z" }) },
  { report_id: "r_blog", publisher: "unknown_blog", origin_ref: null, lineage: "unknown", first_observed_at: "2026-03-11T06:00:00Z", claim: claim({ value: "0.80", window: "instant_low" }) },
  { report_id: "r_hourly_fix", publisher: "data_desk", origin_ref: "orig_hourly", data_origin: "venue_x_ohlc", lineage: "independent", kind: "correction", supersedes: "r_hourly", first_observed_at: "2026-03-12T08:00:00Z", claim: claim({ value: "0.92", window: "hourly_open", venue: "venue_x" }) },
];

export const GOVERNANCE = [
  { stage: "proposed", first_observed_at: "2026-11-01T00:00:00Z" },
  { stage: "voted", first_observed_at: "2026-11-05T00:00:00Z" },
  { stage: "executed", first_observed_at: "2026-11-09T00:00:00Z" },
];

/** #855 book: a stablecoin held directly, inside a vault, and the vault shares posted as lending collateral. */
export const NEWS_BOOK = {
  node_labels: { h_wallet_synusd: "Wallet A holding", vault_synusd: "SYNUSD vault", h_lend_vault: "Lending position" },
  holdings: [
    { id: "h_wallet_synusd", label: "SYNUSD in wallet", wallet_alias: "Wallet A", value: "1000", kind: "stablecoin" },
    { id: "h_lend_vault", label: "Lending position (vault shares as collateral)", wallet_alias: "Wallet B", value: "500", kind: "lending", protocol_hf: "1.4000", hf_sensitive_subject: "SYNUSD" },
  ],
  edges: [
    { from: "SYNUSD", to: "h_wallet_synusd", valid_from: "2026-01-01T00:00:00Z" },
    { from: "SYNUSD", to: "vault_synusd", valid_from: "2026-01-01T00:00:00Z" },
    { from: "vault_synusd", to: "h_lend_vault", valid_from: "2026-01-01T00:00:00Z" },
    { from: "SYNUSD", to: "h_lend_vault", valid_from: "2026-01-01T00:00:00Z", note: "the lending market also prices the vault through SYNUSD directly" },
    { from: "SYNUSD", to: "h_old", valid_from: "2025-01-01T00:00:00Z", valid_to: "2025-12-31T00:00:00Z" },
  ],
};

export const NEWS_CLAIMS = [
  { claim_id: "cl_issuer_change", subject: "SYNUSD", kind: "issuer_change", status: "effective", admitted: true, deterministic: true, effect: { price_factor: "0.95" }, independent_evidence: 2, dissent: ["Issuer says redemptions resume at par"], observed_at: "2026-12-09T10:00:00Z", effective_at: "2026-12-09T12:00:00Z", sources: ["it_issuer", "it_issuer_copy", "it_peg_chain"], challenge: "Challenge this dated claim." },
  { claim_id: "cl_rumor", subject: "SYNUSD", kind: "rumor", status: "effective", admitted: true, deterministic: false, effect: { price_factor: "0.50" }, independent_evidence: 0, dissent: [], observed_at: "2026-12-09T11:00:00Z", sources: ["it_wire"] },
];

export const NEWS_LINEAGE = {
  it_issuer: { lineage: "independent", origin_ref: "reserve_notice", data_origin: "issuer_records", publisher: "Synthetic issuer" },
  it_issuer_copy: { lineage: "copy", origin_ref: "reserve_notice", data_origin: "issuer_records", publisher: "Synthetic Wire" },
  it_peg_chain: { lineage: "independent", origin_ref: "chain_redemptions", data_origin: "chain_receipts", publisher: "Sample chain index" },
  it_market_observation: { lineage: "independent", origin_ref: "venue_observation", data_origin: "sample_market", publisher: "Internal market sample" },
  it_wire: { lineage: "unknown", publisher: "Synthetic Wire" },
};

export const NEWS_CORRECTION = { correction_id: "corr_1", claim_id: "cl_issuer_change", at: "2026-12-10T09:00:00Z" };
export const NEWS_HISTORY = [
  { id: "Draft report (this book)", type: "draft", claim_ids: ["cl_issuer_change"] },
  { id: "Approved version 3", type: "approved_version", claim_ids: ["cl_issuer_change"] },
  { id: "Assistant summary using restricted text", type: "assistant_result", claim_ids: ["cl_issuer_change"], uses_restricted: true },
  { id: "Permitted assistant result", type: "assistant_result", claim_ids: ["cl_issuer_change"] },
];

export const STATEMENT = { value: "1.00", window: "issuer statement, daily", at: "2026-03-11T03:00:00Z", confirmed: false, text: "Reserves are sufficient; redemptions continue." };
export const OBSERVATION = { value: "0.87", window: "instantaneous low, venue X", at: "2026-03-11T02:55:00Z", confirmed: true };
