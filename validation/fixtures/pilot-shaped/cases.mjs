// Pilot-SHAPED cases for #580. SYNTHETIC: every case, issuer, price, reserve,
// queue and log below is invented to exercise the validation guards. This is
// not the external pilot case list or the 189-record register (still to be
// exported by their owner, #580 slice B), and no figure here is a measurement.
// Subject and issuer ids are canonical-shaped (#149) placeholders.

const sid = (prefix, n) => `${prefix}_${String(n).padStart(26, "0")}`;
export const D = "2026-11-30T00:00:00.000Z"; // decision time
export const LATER = "2026-12-10T00:00:00.000Z"; // knowledge time after the restatement
export const PRICE_BUDGET_MS = 86400000; // 1 day; fixture value, not a proposal

const NA = (reason) => ({ applicable: false, reason });
const YES = { applicable: true };
const stable = (peg = YES, red = YES, iss = YES) => ({ peg_deviation: peg, redemption_liquidity: red, issuer_concentration: iss, protocol_tvl: NA("not a protocol: no TVL") });
const protocol = { peg_deviation: NA("not a pegged asset"), redemption_liquidity: NA("no redemption mechanism"), issuer_concentration: NA("no issuer"), protocol_tvl: YES };
const priceOnly = (why) => stable(YES, NA(why), NA(why));
const IN = (...names) => Object.fromEntries(names.map((n) => [n, { dataset: n, source: "synthetic-feed" }]));

const ISSUER_1 = sid("ent", 1), ISSUER_2 = sid("ent", 2);
export const CASES = [
  { case_id: "c01", subject_id: sid("ast", 1), kind: "fiat_stablecoin", attributes: { peg_reference: 1, issuer: ISSUER_1 }, applicability: stable(), inputs: IN("price", "liquid_reserve", "redemption_queue", "supply") },
  { case_id: "c02", subject_id: sid("ast", 2), kind: "fiat_stablecoin", attributes: { peg_reference: 1, issuer: ISSUER_1 }, applicability: stable(), inputs: IN("price", "liquid_reserve", "redemption_queue", "supply") },
  { case_id: "c03", subject_id: sid("ast", 3), kind: "fiat_stablecoin", attributes: { peg_reference: 1, issuer: ISSUER_2 }, applicability: stable(), inputs: IN("price", "liquid_reserve", "redemption_queue", "supply") },
  { case_id: "c04", subject_id: sid("ast", 4), kind: "crypto_backed_stablecoin", attributes: { peg_reference: 1, issuer: null }, applicability: stable(YES, NA("no redemption against a reserve")), inputs: IN("price", "supply") },
  { case_id: "c05", subject_id: sid("ast", 5), kind: "fiat_stablecoin", attributes: { peg_reference: 1 }, applicability: priceOnly("case built for future-data exclusion only"), inputs: IN("price") },
  { case_id: "c06", subject_id: sid("ast", 6), kind: "fiat_stablecoin", attributes: { peg_reference: 1 }, applicability: priceOnly("case built for stale-price handling only"), inputs: IN("price") },
  { case_id: "c07", subject_id: sid("ast", 7), kind: "fiat_stablecoin", attributes: { peg_reference: 1 }, applicability: priceOnly("case built for restatement replay only"), inputs: IN("price") },
  { case_id: "c08", subject_id: sid("prt", 8), kind: "protocol", attributes: {}, applicability: protocol, inputs: IN("tvl") },
  { case_id: "c09", subject_id: sid("prt", 9), kind: "protocol", attributes: {}, applicability: protocol, inputs: IN("tvl") },
  { case_id: "c10", subject_id: sid("ast", 10), kind: "fiat_stablecoin", attributes: { peg_reference: 1 }, applicability: stable(YES, YES, NA("case built for a missing redemption queue only")), inputs: IN("price", "liquid_reserve", "redemption_queue") },
  { case_id: "c11", subject_id: sid("prt", 11), kind: "protocol", attributes: {}, applicability: protocol, inputs: IN("tvl") },
];

const ob = (n, prefix, dataset, value, observed_at, ingested_at, extra = {}) => ({
  kind: "observation", subject_id: sid(prefix, n), source: "synthetic-feed", dataset, observed_at, effective_date: observed_at.slice(0, 10),
  unit: dataset === "price" ? "usd" : "usd", value, status: value === 0 ? "observed_zero" : "observed", storage_class: "full", ingested_at, ...extra,
});
const T0 = "2026-11-29T23:00:00.000Z", I0 = "2026-11-29T23:05:00.000Z";
export const OBSERVATIONS = [
  // prices (c05: only after D; c06: 10 days old; c07: restated after D)
  ob(1, "ast", "price", 0.998, T0, I0), ob(2, "ast", "price", 1.001, T0, I0), ob(3, "ast", "price", 0.995, T0, I0), ob(4, "ast", "price", 1.0, T0, I0),
  ob(5, "ast", "price", 0.99, "2026-11-30T06:00:00.000Z", "2026-11-30T06:05:00.000Z"),
  ob(6, "ast", "price", 0.98, "2026-11-20T00:00:00.000Z", "2026-11-20T00:05:00.000Z"),
  ob(7, "ast", "price", 0.97, T0, I0), ob(7, "ast", "price", 0.99, T0, "2026-12-05T00:00:00.000Z"),
  ob(10, "ast", "price", 0.999, T0, I0),
  // redemption: reserve and queued redemptions at the same time
  ob(1, "ast", "liquid_reserve", 100e6, T0, I0), ob(1, "ast", "redemption_queue", 20e6, T0, I0),
  ob(2, "ast", "liquid_reserve", 50e6, T0, I0), ob(2, "ast", "redemption_queue", 0, T0, I0),
  ob(3, "ast", "liquid_reserve", 10e6, T0, I0), ob(3, "ast", "redemption_queue", 12e6, T0, I0),
  ob(10, "ast", "liquid_reserve", 30e6, T0, I0), // c10: queue never observed
  // supply for issuer grouping
  ob(1, "ast", "supply", 600e6, T0, I0), ob(2, "ast", "supply", 200e6, T0, I0), ob(3, "ast", "supply", 200e6, T0, I0), ob(4, "ast", "supply", 100e6, T0, I0),
  // protocol TVL: c08 upstream field absent (recorded as unavailable, not 0); c09 an observed zero; c11 a value
  ob(8, "prt", "tvl", null, T0, I0, { status: "unavailable", reason: "upstream_field_absent" }),
  ob(9, "prt", "tvl", 0, T0, I0), ob(11, "prt", "tvl", 5e6, T0, I0),
  // a redelivery of c01's price (same content, later ingestion) collapses
  ob(1, "ast", "price", 0.998, T0, "2026-11-29T23:30:00.000Z"),
];

const tx = (n) => "0x" + "ab".repeat(31) + String(n).padStart(2, "0");
// On-chain log deliveries: a duplicate delivery of one log, and one log whose content differs between deliveries.
export const LOGS = [
  { chain: "eip155:1", tx_hash: tx(1), log_index: 0, block: 100, topic: "Transfer", amount: "1000", delivered_at: "2026-11-29T10:00:00.000Z" },
  { chain: "eip155:1", tx_hash: tx(1), log_index: 1, block: 100, topic: "Transfer", amount: "250", delivered_at: "2026-11-29T10:00:00.000Z" },
  { chain: "eip155:1", tx_hash: "0x" + tx(1).slice(2).toUpperCase(), log_index: 0, block: 100, topic: "Transfer", amount: "1000", delivered_at: "2026-11-29T10:02:00.000Z" },
  { chain: "eip155:1", tx_hash: tx(2), log_index: 0, block: 101, topic: "Transfer", amount: "7", delivered_at: "2026-11-29T10:01:00.000Z" },
  { chain: "eip155:1", tx_hash: tx(2), log_index: 0, block: 102, topic: "Transfer", amount: "7", delivered_at: "2026-11-29T10:03:00.000Z" },
  { chain: "eip155:10", tx_hash: tx(1), log_index: 0, block: 5, topic: "Transfer", amount: "1000", delivered_at: "2026-11-29T10:00:00.000Z" },
];

export const FIXTURE = {
  format: "pilot-cases/1",
  label: "synthetic",
  source: "validation/fixtures/pilot-shaped/cases.mjs (invented for #580; not the external pilot list)",
  as_of: D,
  count: CASES.length,
  cases: CASES,
  observations: OBSERVATIONS,
};
