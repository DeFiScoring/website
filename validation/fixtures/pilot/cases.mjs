// Pilot-shaped validation cases (#580). SYNTHETIC: every case is built from
// existing offline fixtures, whose values are invented and describe no real
// asset, issuer, venue, transaction or protocol.
//
// The owner's pilot case list (and the 189-record register) lives in an
// external spreadsheet that is not in the repository. Until it is exported
// (#580 slice B), these cases stand in for it, one or more per topic the
// issue names. Each states its source, as-of time, applicability (the class
// model that applies, or not applicable with the reason) and its required
// inputs. A required input that no existing fixture provides is `unknown`
// with a reason: it is never zero and never imputed.
//
// The count of cases is stated in docs/validation/pilot-cases.md and checked
// against this file by test/validation-pilot-cases.mjs.
import { FIXTURES as SC, AS_OF as SC_AS_OF, hoursBefore } from "../../../test/fixtures/class-stablecoin/dossiers.mjs";
import { FIXTURES as RWA, AS_OF as RWA_AS_OF, complete } from "../../../test/fixtures/class-rwa/dossiers.mjs";

export const PILOT_LIST_STATUS = "external pilot list not in the repository; these are pilot-shaped synthetic cases (#580 slice A)";
export const CASES_VERSION = "pilot-cases/0.1.0";

const H = 3600e3;
const SC_SRC = "test/fixtures/class-stablecoin/dossiers.mjs";
const RWA_SRC = "test/fixtures/class-rwa/dossiers.mjs";
const sc = (id) => structuredClone(SC.find((f) => f.id === id).dossier);
const rwa = (id) => structuredClone(RWA.find((f) => f.id === id).dossier);
const at = (offsetH) => new Date(Date.parse(SC_AS_OF) + offsetH * H).toISOString();
const avail = (name, source) => ({ name, status: "available", source });
const unknown = (name, reason) => ({ name, status: "unknown", reason });
const STABLE = { status: "applicable", class: "stablecoin", model: "worker/lib/class-stablecoin.js evaluateStablecoin (fixture parameters)" };
const RWA_APP = { status: "applicable", class: "rwa", model: "worker/lib/class-rwa.js evaluateRwa (fixture parameters)" };
const fiatInputs = (fx) => [avail("venue_prices", `${SC_SRC}#${fx}.prices`), avail("reserve_attestations", `${SC_SRC}#${fx}.attestations`),
  avail("redemption_terms", `${SC_SRC}#${fx}.redemption`)];
const rwaInputs = (fx) => ["legal_claim", "issuer_custodian", "nav_valuation", "reserve_attestation", "settlement", "gates_recourse"]
  .map((f) => avail(`evidence.${f}`, `${RWA_SRC}#${fx}`)).concat([avail("entities.issuer", `${RWA_SRC}#${fx}.entities`)]);

/** fiat_ok prices as pit-archive/1 observations: one source per venue, ingested five minutes after observation. */
function archiveFromFixture(subject_id, fx) {
  return sc(fx).prices.map((p) => ({ kind: "observation", subject_id, source: p.venue, dataset: "price", observed_at: p.t,
    ingested_at: new Date(Date.parse(p.t) + 5 * 60e3).toISOString(), value: p.price, status: "observed", unit: p.quote }));
}
const withoutPrices = (d) => { const x = { ...d }; delete x.prices; return x; };

export const PILOT_CASES = [
  // ── future-data exclusion ──
  { id: "pilot.sc.future_depeg_after_as_of", topic: "future_data_exclusion", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#fiat_ok, plus three venue prices dated two hours after as-of`, applicability: STABLE, required_inputs: fiatInputs("fiat_ok"),
    input: { dossier: sc("fiat_ok"), future_prices: ["venue_a", "venue_b", "venue_c"].map((venue) => ({ t: at(2), venue, price: 0.8, quote: "USD" })) },
    check: { expected: "evaluation unchanged by records dated after as-of" } },

  // ── replay after restatement ──
  { id: "pilot.sc.restated_price_after_as_of", topic: "restatement_replay", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#fiat_ok prices as pit-archive/1 observations; one venue price restated after as-of`, applicability: STABLE,
    required_inputs: [avail("venue_prices", `${SC_SRC}#fiat_ok.prices (as archive entries)`), avail("reserve_attestations", `${SC_SRC}#fiat_ok.attestations`),
      avail("redemption_terms", `${SC_SRC}#fiat_ok.redemption`)],
    input: {
      dossier: withoutPrices(sc("fiat_ok")), series: { subject_id: "pilot_sc_restate", dataset: "price", venues: ["venue_a", "venue_b", "venue_c"] },
      records: archiveFromFixture("pilot_sc_restate", "fiat_ok"),
      // Every venue's price at one hour restated, so the evaluation would move if the restatement were visible at as-of.
      restatements: ["venue_a", "venue_b", "venue_c"].map((source) => ({ kind: "observation", subject_id: "pilot_sc_restate", source, dataset: "price", observed_at: hoursBefore(3),
        ingested_at: at(1), value: 0.9, status: "observed", unit: "USD" })),
      replay_at: at(2),
    },
    check: { expected: "decision at as-of unchanged; restated value visible at the replay time" } },

  // ── duplicate on-chain logs ──
  { id: "pilot.sc.freeze_log_redelivered", topic: "duplicate_logs", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#frozen_address_event; freeze events as synthetic on-chain logs, one delivered twice`, applicability: STABLE,
    required_inputs: [...fiatInputs("frozen_address_event"), avail("freeze_logs", "this file (synthetic logs)")],
    input: {
      dossier: sc("frozen_address_event"),
      logs: [
        { chain: "synthetic-chain", tx_hash: "0x" + "ab".repeat(32), log_index: 7, block_time: hoursBefore(30), event: "address_frozen" },
        { chain: "synthetic-chain", tx_hash: "0x" + "AB".repeat(32), log_index: 7, block_time: hoursBefore(30), event: "address_frozen" }, // redelivery (hash case differs)
        { chain: "synthetic-chain", tx_hash: "0x" + "ab".repeat(32), log_index: 8, block_time: hoursBefore(30), event: "address_frozen" },
      ],
    },
    check: { expected: { unique_logs: 2, duplicates: 1 } } },

  // ── stale price at the observation time ──
  { id: "pilot.sc.stale_price_at_observation", topic: "stale_price", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#stale_prices (last price 10 h before as-of, 6 h limit)`, applicability: STABLE, required_inputs: fiatInputs("stale_prices"),
    input: { dossier: sc("stale_prices") },
    check: { expected: { dimension: "peg_stress", last_observed_at: hoursBefore(10) } } },

  // ── issuer grouping ──
  { id: "pilot.rwa.shared_issuer", topic: "issuer_grouping", data_label: "synthetic", as_of: RWA_AS_OF,
    source: `${RWA_SRC}#complete: two subjects of one issuer, one of another`, applicability: RWA_APP, required_inputs: rwaInputs("complete"),
    input: { dossiers: [complete("pilot_rwa_a"), complete("pilot_rwa_b"),
      complete("pilot_rwa_c", { entities: { issuer: "ent_issuer_2", custodians: ["ent_custodian_2"], transfer_agent: "ent_ta_2", administrator: "ent_admin_2" } })] },
    check: { expected: { subjects: 3, independent_issuers: 2, groups: [["pilot_rwa_a", "pilot_rwa_b"], ["pilot_rwa_c"]] } } },

  // ── redemption queue ──
  { id: "pilot.sc.redemption_queue", topic: "redemption_queue", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#fiat_ok with a synthetic redemption queue in this file`, applicability: STABLE,
    required_inputs: [...fiatInputs("fiat_ok"), avail("redemption_queue.liquid", "this file (synthetic)"), avail("redemption_queue.requests", "this file (synthetic)")],
    input: { dossier: { ...sc("fiat_ok"), redemption: { ...sc("fiat_ok").redemption, queue: {
      as_of: hoursBefore(1), liquid: 1_000_000, unit: "synthetic USD",
      requests: [
        { id: "q1", requested_at: hoursBefore(10), amount: 300_000, settled_at: null },          // queued at as-of
        { id: "q2", requested_at: hoursBefore(30), amount: 200_000, settled_at: hoursBefore(5) }, // settled before as-of
        { id: "q3", requested_at: hoursBefore(20), amount: 50_000, settled_at: at(3) },          // settles after as-of: still queued
        { id: "q4", requested_at: at(2), amount: 400_000, settled_at: null },                    // requested after as-of: invisible
      ] } } } },
    check: { expected: { queued: 350_000, available: 650_000, requests_after_as_of_ignored: 1 } } },

  // ── required inputs recorded as unknown (applicable, not evaluated) ──
  { id: "pilot.sc.reserve_attestation_unknown", topic: "missing_input", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#fiat_redemption_suspended without its attestation`, applicability: STABLE,
    required_inputs: [avail("venue_prices", `${SC_SRC}#fiat_redemption_suspended.prices`), unknown("reserve_attestations", "no attestation for this subject in any offline fixture"),
      avail("redemption_terms", `${SC_SRC}#fiat_redemption_suspended.redemption`)],
    input: null, check: null },
  { id: "pilot.rwa.issuer_unknown", topic: "missing_input", data_label: "synthetic", as_of: RWA_AS_OF,
    source: `${RWA_SRC}#issuer_unknown (issuer entity null; a display name is present and ignored)`, applicability: RWA_APP,
    required_inputs: [...rwaInputs("issuer_unknown").filter((r) => r.name !== "entities.issuer"), unknown("entities.issuer", "no issuer entity id in the fixture")],
    input: { dossier: rwa("issuer_unknown") }, check: null },
  { id: "pilot.sc.crypto_redemption_queue_unknown", topic: "redemption_queue", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#crypto_ratio_breach; no redemption queue exists in any offline fixture`, applicability: STABLE,
    required_inputs: [avail("venue_prices", `${SC_SRC}#crypto_ratio_breach.prices`), avail("collateral", `${SC_SRC}#crypto_ratio_breach.collateral`),
      avail("redemption_terms", `${SC_SRC}#crypto_ratio_breach.redemption`),
      unknown("redemption_queue.liquid", "not in any offline fixture"), unknown("redemption_queue.requests", "not in any offline fixture")],
    input: { dossier: sc("crypto_ratio_breach") }, check: null },

  // ── not applicable (with reason) ──
  { id: "pilot.sc.yield_wrapper", topic: "not_applicable", data_label: "synthetic", as_of: SC_AS_OF,
    source: `${SC_SRC}#yield_wrapper`, applicability: { status: "not_applicable", reason: "yield-bearing wrapper: excluded from the stablecoin model and routed to #191" },
    required_inputs: [avail("labels", `${SC_SRC}#yield_wrapper.labels`)], input: null, check: null },
  { id: "pilot.rwa.tokenized_equity", topic: "not_applicable", data_label: "synthetic", as_of: RWA_AS_OF,
    source: `${RWA_SRC}#tokenized_equity`, applicability: { status: "not_applicable", reason: "structure not yet researched: excluded by the RWA model" },
    required_inputs: [avail("labels.structure", `${RWA_SRC}#tokenized_equity.labels`)], input: null, check: null },
  { id: "pilot.protocol.tvl_missing", topic: "not_applicable", data_label: "synthetic", as_of: "2026-12-01T00:00:00.000Z",
    source: "validation/fixtures/ops-metrics/protocols-samples.mjs (upstream answer without tvl)",
    applicability: { status: "not_applicable", reason: "no class model consumes protocol TVL; GET /api/protocols is a catalog read" },
    required_inputs: [unknown("tvl_usd", "upstream answer has no tvl; worker/lib/protocols.js currently stores 0 for it (#580 item 3, proposed, not changed here)")],
    input: null, check: null },
];

/** Stated count, checked against the file and the doc. */
export const PILOT_CASE_COUNT = 12;
