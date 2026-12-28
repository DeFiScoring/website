/* Synthetic collection dossiers for the #192 slice. No real collection, marketplace or holder:
 * ids, venues and every number are invented for the test.
 */
import { REFERENCE_BANDS } from "../../../worker/lib/asset-bands.js";
import { DIMENSIONS } from "../../../worker/lib/class-nft.js";

export const AS_OF = "2026-12-01T00:00:00.000Z";
const T = Date.parse(AS_OF);
const DAY = 86400000;
export const daysFrom = (d) => new Date(T + d * DAY).toISOString();

/** Thresholds for the fixtures only. The draft params document leaves every one null. */
export const FIXTURE_PARAMS = {
  window: { days: 30 }, activity: { min_trades: 10 },
  wash: { lower_confidence_gap: 0.1, withhold_gap: 0.5, zero_fee_min_price: 1, circle_max_sales: 5, reward_venues: ["venue_rewards"] },
  sales: { healthy_supply_share: 0.05, no_sales_severity: 80, max_days_since_sale: 14, stale_sale_severity: 60, max_source_disagreement: 0.2, max_age_days: 3 },
  concentration: { full_severity_top_share: 0.5, max_age_days: 7 },
  bids: { quantities: [1, 5, 20], reference_quantity: 5, full_severity_discount: 0.5, no_bids_severity: 80, max_age_days: 2 },
  metadata: { storage_severity: { onchain: 0, content_addressed: 10, mutable_host: 40 }, controlled_mutable_severity: 75, eoa_upgrade_severity: 85, max_age_days: 30 },
  floor: { max_age_days: 2 },
};

export const DECIDE_PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P90D", severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: [...DIMENSIONS], optional: [] }, aggregation: { method: "worst_of" },
  onboarding: { min_required_assessed: 4, min_coverage: 0.5, min_sources: 2, max_input_age_days: 30, min_history_days: 30, effective_from: "2026-01-01" },
};

const src = (x, d = -1) => ({ source: "synthetic_source", as_of: daysFrom(d), ...x });
/** 60 executed sales of distinct tokens at 2.0, one every half day, fee charged. Raw volume 120. */
const steadyTrades = () => Array.from({ length: 60 }, (_, i) => ({ t: new Date(T - (i + 1) * DAY / 2).toISOString(), token_id: 100 + i, price: 2, buyer: `0xb${i}`, seller: `0xs${i}`, venue: "venue_a", fee: 0.05 }));
/** 1,050 items: 50 in marketplace escrow (excluded), one holder of 20, 490 holders of 2. */
const broadHolders = () => [{ holder: "0xescrow", count: 50, kind: "escrow" }, { holder: "0xh0", count: 20, kind: "eoa" },
  ...Array.from({ length: 490 }, (_, i) => ({ holder: `0xh${i + 1}`, count: 2, kind: "eoa" }))];

export function healthy(id = "col_healthy", over = {}) {
  return {
    collection_id: id, supply: 1000,
    identity: { canonical: true, chain: "ethereum", contract: "0xc0", standard: "erc721", source: "synthetic_registry", as_of: daysFrom(-10), verified_by: [{ source: "marketplace_x", verified: true }] },
    labels: {},
    sales: src({ trades: steadyTrades(), lifetime_trades: 500 }),
    holders: src({ balances: broadHolders() }),
    bids: src({ method: "order_book_snapshot", levels: [{ price: 1.9, quantity: 10 }, { price: 1.8, quantity: 20 }] }),
    metadata: src({ storage: "onchain", controller: "none", upgradeable: false }),
    floor_observations: [src({ floor: 2.1 }, 0)],
    ...over,
  };
}

/** Two addresses passing token 7 back and forth 20 times at 50: raw volume 1,120, filtered 120 exactly. */
const pingPong = Array.from({ length: 20 }, (_, i) => ({ t: new Date(T - (i + 1) * DAY).toISOString(), token_id: 7, price: 50, buyer: i % 2 ? "0xA" : "0xB", seller: i % 2 ? "0xB" : "0xA", venue: "venue_a", fee: 0.05 }));
/** One of each other filter at 5: raw 135, filtered 120, gap 1/9 (> 0.1, < 0.5). */
const minorWash = [
  { t: daysFrom(-2), token_id: 901, price: 5, buyer: "0xself", seller: "0xself", venue: "venue_a", fee: 0.05 },
  { t: daysFrom(-3), token_id: 902, price: 5, buyer: "0xr1", seller: "0xr2", venue: "venue_rewards", fee: 0.05 },
  { t: daysFrom(-4), token_id: 903, price: 5, buyer: "0xz1", seller: "0xz2", venue: "venue_a", fee: 0 },
];
export const WASH_HAND = { raw_volume: 1120, filtered_volume: 120, circular_flagged: 20 };

const H = healthy();
export const FIXTURES = [
  // positive
  { id: "healthy", kind: "positive", note: "broad ownership, steady sales, deep bids, on-chain metadata", dossier: H,
    expect: { subject_state: "assessable", decision: "rated", band: "low", confidence: "High confidence" } },
  { id: "minor_wash", kind: "positive", note: "one trade per other filter: filtered exactly, confidence lowered, still rated",
    dossier: healthy("col_minor", { sales: src({ trades: [...steadyTrades(), ...minorWash], lifetime_trades: 500 }) }),
    expect: { subject_state: "assessable", decision: "rated", confidence: "Medium confidence", filtered_volume: 120, raw_volume: 135 } },
  { id: "erc1155", kind: "positive", note: "a semi-fungible collection is still a collection", dossier: healthy("col_1155", { identity: { ...H.identity, standard: "erc1155" } }),
    expect: { subject_state: "assessable", decision: "rated", band: "low" } },

  // missing_required_input
  { id: "metadata_unknown", kind: "missing_required_input", note: "no metadata or control observation", dossier: healthy("col_nometa", { metadata: undefined }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "metadata_mutability", state: "insufficient" } } },
  { id: "bids_unavailable", kind: "missing_required_input", note: "no bid observation: the ask floor is not used instead", dossier: healthy("col_nobidobs", { bids: undefined }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "bid_depth", state: "insufficient" } } },

  // stale_input
  { id: "holders_stale", kind: "stale_input", note: "holder distribution older than its maximum age", dossier: healthy("col_oldholders", { holders: src({ balances: broadHolders() }, -10) }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "input_stale", factor: { key: "ownership_concentration", state: "stale" } } },

  // conflicting_sources
  { id: "sales_sources_disagree", kind: "conflicting_sources", note: "a second source counts half the trades", dossier: healthy("col_conflict", { sales: src({ trades: steadyTrades(), lifetime_trades: 500, cross_check: src({ trade_count: 30 }) }) }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "sources_in_conflict", factor: { key: "sales_activity", state: "conflicting" } } },

  // excluded_structure
  { id: "soulbound", kind: "excluded_structure", note: "non-transferable tokens", dossier: healthy("col_sbt", { labels: { soulbound: true } }),
    expect: { subject_state: "excluded", reason: "non_transferable", reason_code: "subject_excluded" } },
  { id: "inactive", kind: "excluded_structure", note: "below the lifetime activity minimum", dossier: healthy("col_inactive", { sales: src({ trades: steadyTrades().slice(0, 3), lifetime_trades: 3 }) }),
    expect: { subject_state: "excluded", reason: "inactive_below_minimum", reason_code: "subject_excluded" } },

  // mislabelled_class
  { id: "lp_position_nft", kind: "mislabelled_class", note: "a liquidity-position NFT is a financial receipt (#191)", dossier: healthy("col_lp", { labels: { position_nft: true } }),
    expect: { subject_state: "excluded", reason: "routed_to_derivative_model", reason_code: "subject_model_mismatch" } },
  { id: "fungible_token", kind: "mislabelled_class", note: "a fungible token routed here", dossier: healthy("col_ft", { identity: { ...H.identity, standard: "erc20" } }),
    expect: { subject_state: "excluded", reason: "not_a_collection", reason_code: "subject_model_mismatch" } },

  // adversarial_lookalike
  { id: "spam_lookalike", kind: "adversarial_lookalike", note: "shares a name with a known collection; identity by canonical id", dossier: healthy("col_fake", { identity: { ...H.identity, lookalike_of: "col_healthy", name: "Same Name" } }),
    expect: { subject_state: "excluded", reason: "spam_or_lookalike", reason_code: "subject_excluded" } },
  { id: "verified_but_unresolved", kind: "adversarial_lookalike", note: "a marketplace 'verified' flag is not identity", dossier: healthy("col_v", { identity: { ...H.identity, canonical: false } }),
    expect: { subject_state: "excluded", reason: "identity_unresolved", reason_code: "subject_excluded" } },

  // behaviour (issue fixtures)
  { id: "wash_pair", kind: "behaviour", note: "two addresses trading back and forth dominate volume", dossier: healthy("col_wash", { sales: src({ trades: [...steadyTrades(), ...pingPong], lifetime_trades: 500 }) }),
    expect: { subject_state: "assessable", decision: "not_rated", reason: "required_dimension_insufficient", factor: { key: "sales_activity", state: "wash_sensitive" }, filtered_volume: 120, raw_volume: 1120 } },
  { id: "ask_only", kind: "behaviour", note: "high ask floor, no bids, no sales in window: never favourable",
    dossier: healthy("col_ask", { sales: src({ trades: [], lifetime_trades: 400 }), bids: src({ method: "order_book_snapshot", levels: [] }), floor_observations: [src({ floor: 100 }, 0)] }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe", factor: { key: "bid_depth", state: "observed_none" } } },
  { id: "stale_floor", kind: "behaviour", note: "stale ask floor is labelled stale and changes nothing", dossier: healthy("col_stalefloor", { floor_observations: [src({ floor: 2.1 }, -5)] }),
    expect: { subject_state: "assessable", decision: "rated", band: "low", floor: { state: "stale" } } },
  { id: "one_holder", kind: "behaviour", note: "one holder with most of supply",
    dossier: healthy("col_whale", { holders: src({ balances: [{ holder: "0xw", count: 700, kind: "eoa" }, ...Array.from({ length: 150 }, (_, i) => ({ holder: `0xh${i}`, count: 2, kind: "eoa" }))] }) }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe" } },
  { id: "mutable_metadata", kind: "behaviour", note: "mutable metadata on a host an EOA controls", dossier: healthy("col_mutable", { metadata: src({ storage: "mutable_host", controller: "eoa", upgradeable: false }) }),
    expect: { subject_state: "assessable", decision: "rated", band: "high" } },
  { id: "zero_floor_with_sales", kind: "behaviour", note: "a provider floor of 0 beside executed sales is unavailable, not zero",
    dossier: healthy("col_zero", { floor_observations: [{ source: "provider_b", as_of: daysFrom(0), floor: 0 }, src({ floor: 2.1 }, 0)] }),
    expect: { subject_state: "assessable", decision: "rated", band: "low", floor: { state: "unavailable", reason: "zero_floor_with_executed_sales" } } },
  { id: "thin_bids", kind: "behaviour", note: "bids cannot absorb the reference quantity", dossier: healthy("col_thin", { bids: src({ method: "order_book_snapshot", levels: [{ price: 1.9, quantity: 3 }] }) }),
    expect: { subject_state: "assessable", decision: "rated", band: "severe" } },
];
