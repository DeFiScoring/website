// Robustness cases for the class drafts: stablecoin (#379), RWA (#383) and
// common dimensions (#395). Each builder takes the module under test, so
// this file imports none of them. The suite loads whichever modules exist.
//
// Every dossier, venue, price, holder and parameter below is invented for
// this harness. None describes a real asset, issuer or venue. The parameters
// are fixture-only, so that the drafts' code paths run; published values
// stay null until measurement (#247/#254). Session 05 owns the models; this
// file only observes them.
import {
  checkRelation, checkPermutationInvariance, checkRedeliveryInvariance,
  checkFutureInvisible, checkScaleInvariance, checkMonotone,
} from "../../lib/class-robustness.js";
import { toChecksumAddress } from "../../../worker/lib/ids.js";

export const AS_OF = "2026-11-30T00:00:00.000Z";
const H = 3600e3, D = 24 * H;
const at = (offsetMs) => new Date(Date.parse(AS_OF) + offsetMs).toISOString();
const clone = (x) => structuredClone(x);

// ── stablecoin (#379) ────────────────────────────────────────────────────────

const PEG = { window_seconds: 7 * 86400, tolerance: 0.005, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 6 * 3600,
  full_severity_deviation: 0.05, full_severity_seconds: 72 * 3600 };
const RED = { access_severity: { anyone: 5, verified_holders: 15, institutions_only: 35 } };
const FRZ = { capability_severity: 25, used_severity: 45 };
export const SC_PARAMS = { groups: {
  fiat_backed: { peg: PEG, reserve: { confidence_age_days: 45, abstain_age_days: 120, type_severity: { audit: 10, attestation: 20, self_reported: 70 } },
    redemption: RED, freeze: FRZ, confidence: { high_min_venues: 3 } },
  crypto_collateralized: { peg: PEG, collateral: { threshold: 1.5, at_threshold_severity: 60, breach_severity: 90 },
    redemption: RED, freeze: FRZ, oracle: { severity_per_dependency: 15 }, confidence: { high_min_venues: 3 } },
} };

/** Three venues that disagree slightly, so the cross-venue median is sensitive to weighting. */
function venuePrices({ ref = 1, shock = 0, hours = 72 } = {}) {
  const off = { rv_a: -0.0012, rv_b: 0.0002, rv_c: 0.0031 };
  const out = [];
  for (let h = hours; h >= 0; h--) {
    for (const [venue, o] of Object.entries(off)) {
      const dev = o + (h >= 30 && h < 36 ? shock : 0);
      out.push({ t: at(-h * H), venue, price: Number((ref * (1 + dev)).toFixed(10)), quote: "USD" });
    }
  }
  return out;
}
const fact = (x, when = -48 * H) => ({ source: "fixture_filing", as_of: at(when), ...x });

export function stablecoinDossiers() {
  return {
    fiat: { labels: { reserve_model: "offchain_fiat", reference_currency: "USD", reference_value: 1 }, prices: venuePrices({ shock: -0.004 }),
      attestations: [{ date: at(-20 * D), type: "attestation", source: "fixture_attestor" }],
      redemption: fact({ access: "verified_holders" }), freeze: fact({ capability: true, events: [] }) },
    crypto: { labels: { reserve_model: "onchain_crypto", reference_currency: "USD", reference_value: 1 }, prices: venuePrices(),
      collateral: [0, 1, 2, 3, 4, 5].map((i) => ({ t: at(-(i + 1) * 12 * H), ratio: [1.9, 1.7, 1.62, 1.8, 2.1, 1.75][i], source: `fixture_vault_${i}` })),
      redemption: fact({ access: "anyone" }), oracle: fact({ dependencies: ["fixture_oracle"] }) },
  };
}

export function stablecoinCases(m) {
  const ev = (d) => m.evaluateStablecoin(d, SC_PARAMS, { as_of: AS_OF });
  const substance = (o) => ({ state: o.subject_state, dims: o.dimensions.map((d) => [d.key, d.state, d.severity ?? null]), confidence: o.confidence_level });
  const withAsOf = (o) => ({ ...substance(o), as_of: o.dimensions.map((d) => [d.key, d.as_of ?? null]) });
  const { fiat, crypto } = stablecoinDossiers();
  const prices = { get: (d) => d.prices, set: (d, l) => ({ ...d, prices: l }) };
  const peg = (d, extra = {}) => m.pegFeatures(d.prices, { reference_currency: "USD", reference_value: d.labels.reference_value, tolerance: PEG.tolerance,
    window: { start: at(-7 * D), end: AS_OF }, min_venues: 2, max_venue_spread: PEG.max_venue_spread, max_age_seconds: PEG.max_age_seconds, as_of: AS_OF, ...extra });
  const pegOut = (o) => ({ state: o.state, max_deviation: o.max_deviation, beyond: o.seconds_beyond_tolerance });
  const noRed = { ...fiat }; delete noRed.redemption;
  const noFrz = { ...fiat }; delete noFrz.freeze;
  return {
    "sc.prices.order": checkPermutationInvariance(ev, fiat, { ...prices, project: substance }),
    "sc.prices.redelivery": checkRedeliveryInvariance(ev, { ...fiat, prices: fiat.prices.slice(-9) }, { ...prices, project: substance }),
    "sc.prices.future_invisible": checkFutureInvisible(ev, fiat, [
      { label: "depeg_after_as_of", input: { ...fiat, prices: [...fiat.prices, ...["rv_a", "rv_b", "rv_c"].map((venue) => ({ t: at(2 * H), venue, price: 0.8, quote: "USD" }))] } },
    ], { project: substance }),
    "sc.peg.unit": checkScaleInvariance((d) => peg(d), fiat, {
      scale: (d, k) => ({ ...d, labels: { ...d.labels, reference_value: k }, prices: d.prices.map((p) => ({ ...p, price: p.price * k })) }),
      project: pegOut, rel: 1e-8 }),
    "sc.peg.shock_monotone": checkMonotone(ev, [0, -0.003, -0.006, -0.012, -0.03, -0.08].map((s) => ({ label: `shock${s}`, input: { ...fiat, prices: venuePrices({ shock: s }) } })),
      { score: (o) => o.dimensions.find((d) => d.key === "peg_stress").severity ?? -1 }),
    "sc.peg.clock_stale": checkMonotone((h) => peg(fiat, { as_of: at(h * H), window: { start: at(h * H - 7 * D), end: at(h * H) } }),
      [0, 3, 6, 7, 12, 48].map((h) => ({ label: `+${h}h`, input: h })), { score: (o) => (o.state === "stale" ? 1 : 0), kind: "freshness_recovered_without_data" }),
    "sc.reserve.future_invisible": checkFutureInvisible(ev, fiat, [
      { label: "audit_after_as_of", input: { ...fiat, attestations: [...fiat.attestations, { date: at(5 * D), type: "audit", source: "fixture_auditor" }] } },
    ], { project: substance }),
    "sc.redemption.future_invisible": checkRelation(ev, noRed, [
      { label: "fact_dated_after_as_of", input: { ...noRed, redemption: fact({ access: "anyone" }, 2 * D) } },
    ], { project: substance, kind: "future_record_visible" }),
    "sc.freeze.future_invisible": checkRelation(ev, noFrz, [
      { label: "fact_dated_after_as_of", input: { ...noFrz, freeze: fact({ capability: false, events: [] }, 2 * D) } },
    ], { project: substance, kind: "future_record_visible" }),
    "sc.collateral.order": checkPermutationInvariance(ev, crypto, { get: (d) => d.collateral, set: (d, l) => ({ ...d, collateral: l }), project: withAsOf }),
  };
}

// ── RWA (#383) ───────────────────────────────────────────────────────────────

export const RWA_PARAMS = {
  nav: { confidence_age_days: 10, abstain_age_days: 40 }, attestation: { confidence_age_days: 45, lapse_days: 100, type_severity: { audit: 10, attestation: 20 } },
  review: { expiry_grace_days: 14 }, window: { days: 90 }, settlement: { severity_per_day: 5, restricted_severity: 15 },
  gates: { right_severity: 30, used_severity: 70, no_recourse_severity: 60 }, issuer_custodian: { independent_severity: 10, same_entity_severity: 40 },
  nav_valuation: { published_report_severity: 10, onchain_feed_severity: 25 }, legal_claim: { position_severity: { senior_secured: 5, unsecured: 40 } },
};

export function rwaDossier() {
  const S = "fixture-rwa-1";
  const e = (id, factor, daysAgo, finding = {}, extra = {}) => ({ id, subject_id: S, factor, document_ref: `fixture-doc-${id}`, document_date: at(-daysAgo * D),
    source_class: "issuer_filing", finding, reviewers: ["r1", "r2"], ...extra });
  return {
    subject_id: S, labels: { class: "rwa", structure: STRUCTURE }, offering_documents_accessible: true,
    entities: { issuer: "entity:fixture-issuer", custodians: ["entity:fixture-custodian"] },
    review: { reviewed_at: at(-30 * D), next_review_at: at(30 * D), reviewers: ["r1"] },
    evidence: [
      e("lc1", "legal_claim", 50, { position: "senior_secured" }), e("lc2", "legal_claim", 50, { position: "unsecured" }),
      e("ic1", "issuer_custodian", 60), e("nav1", "nav_valuation", 5, { nav_source: "published_report" }),
      e("nav2", "nav_valuation", 5, { nav_source: "onchain_feed" }), e("ra1", "reserve_attestation", 20, { type: "attestation" }),
      e("st1", "settlement", 70, { settlement_days: 2 }), e("gr1", "gates_recourse", 70, { gate_right: true, recourse: "pro_rata" }),
    ],
    gate_events: [], size: { distributed: 1, represented: 1, nav_total: 1 },
  };
}
let STRUCTURE = null;

export function rwaCases(m) {
  STRUCTURE = m.STRUCTURES.covered[0];
  const ev = (d, as_of = AS_OF) => m.evaluateRwa(d, RWA_PARAMS, { as_of });
  const substance = (o) => ({ state: o.subject_state, dims: o.dimensions.map((d) => [d.key, d.state, d.severity ?? null]), confidence: o.confidence_level });
  const full = (o) => ({ ...substance(o), ids: o.dimensions.map((d) => d.evidence_ids), display_ids: o.display?.evidence_ids ?? null });
  const base = rwaDossier();
  const evidence = { get: (d) => d.evidence, set: (d, l) => ({ ...d, evidence: l }) };
  const noReview = { ...base, review: {} };
  const rank = (o) => (o.subject_state !== "assessable" ? 3 : ["High confidence", "Medium confidence", "Low confidence"].indexOf(o.confidence_level));
  return {
    "rwa.evidence.order": checkPermutationInvariance(ev, base, { ...evidence, project: substance }),
    "rwa.evidence.redelivery": checkRedeliveryInvariance(ev, base, { ...evidence, project: full }),
    "rwa.evidence.future_invisible": checkFutureInvisible(ev, base, [
      { label: "counterevidence_after_as_of", input: { ...base, evidence: [...base.evidence, { ...base.evidence[2], id: "late", document_date: at(3 * D), contradicts: "ic1" }] } },
    ], { project: substance }),
    "rwa.gates.future_invisible": checkFutureInvisible(ev, base, [{ label: "gate_after_as_of", input: { ...base, gate_events: [{ t: at(1 * D) }] } }], { project: substance }),
    "rwa.review.future_invisible": checkRelation(ev, noReview, [
      { label: "review_recorded_after_as_of", input: { ...noReview, review: { reviewed_at: at(5 * D), next_review_at: at(95 * D), reviewers: ["r1"] } } },
    ], { project: substance, kind: "future_record_visible" }),
    "rwa.clock.no_new_evidence": checkMonotone((days) => ev(base, at(days * D)), [0, 6, 20, 35, 44, 60, 120].map((d) => ({ label: `+${d}d`, input: d })),
      { score: rank, kind: "confidence_recovered_without_evidence" }),
  };
}

// ── common dimensions (#395) ─────────────────────────────────────────────────

export function commonCases(m) {
  const ladder = [1e3, 1e4, 1e5, 1e6];
  const bids = [{ price: 0.999, size: 2e4 }, { price: 0.997, size: 1e5 }, { price: 0.99, size: 5e5 }, { price: 0.95, size: 2e6 }];
  const book = { bids, mid: 1 };
  const ob = (x) => m.exitCostOrderBook(x.book, x.ladder);
  const cp = (x) => m.exitCostConstantProduct(x.pool, x.ladder);
  const costs = (o) => o.steps.map((s) => [s.state, s.cost_bps ?? null]);
  const balances = [["0xAa01", 500], ["0xbb02", 300], ["0xcc03", 120], ["0xdd04", 50], ["0xee05", 30]].map(([address, amount]) => ({ address, amount }));
  const evm = [["aa", 500], ["bb", 300], ["cc", 120], ["dd", 50], ["ee", 30]].map(([c, amount]) => ({ address: "0x" + c.repeat(20), amount }));
  const obs = [{ value: 1.001, source: "src_a", as_of: at(-1 * H) }, { value: 0.999, source: "src_b", as_of: at(-2 * H) }];
  const oq = (l) => m.observationQuality(l, { as_of: AS_OF, max_age_seconds: 6 * 3600, max_spread: 0.01, min_sources: 2 });
  const prices = [100, 104, 98, 97, 110, 90, 95];
  const venues = [m.exitCostOrderBook(book, ladder), m.exitCostConstantProduct({ reserve_base: 3e6, reserve_quote: 3e6, fee: 0.003 }, ladder),
    m.exitCostOrderBook({ bids: bids.slice(0, 2), mid: 1 }, ladder)];
  return {
    "cd.orderbook.bid_order": checkPermutationInvariance(ob, { book, ladder }, { get: (x) => x.book.bids, set: (x, l) => ({ ...x, book: { ...x.book, bids: l } }), project: costs }),
    "cd.orderbook.unit": checkScaleInvariance(ob, { book, ladder }, {
      scale: (x, k) => ({ book: { mid: x.book.mid * k, bids: x.book.bids.map((b) => ({ ...b, price: b.price * k })) }, ladder: x.ladder.map((n) => n * k) }),
      project: costs, rel: 1e-6 }),
    "cd.orderbook.ladder_monotone": checkMonotone((n) => m.exitCostOrderBook(book, [n, n * 2, n * 3]).steps[0], ladder.slice(0, 3).map((n) => ({ label: `${n}`, input: n })),
      { score: (s) => s.cost_bps ?? Infinity }),
    "cd.pool.unit": checkScaleInvariance(cp, { pool: { reserve_base: 1e6, reserve_quote: 2e6, fee: 0.003 }, ladder }, {
      scale: (x, k) => ({ pool: { ...x.pool, reserve_quote: x.pool.reserve_quote * k }, ladder: x.ladder.map((n) => n * k) }), project: costs, rel: 1e-6 }),
    "cd.liquidity.venue_order": checkPermutationInvariance((l) => m.liquidityAtLadder(l, ladder), venues, { get: (l) => l, set: (_, l) => l }),
    "cd.volatility.unit": checkScaleInvariance((p) => m.realizedVolatility(p, { periods_per_year: 365 }), prices, {
      scale: (p, k) => p.map((x) => x * k), project: (o) => o.realized_volatility, rel: 1e-9 }),
    "cd.drawdown.unit": checkScaleInvariance(m.maxDrawdown, prices, { scale: (p, k) => p.map((x) => x * k), project: (o) => o.max_drawdown, rel: 1e-12 }),
    "cd.topn.order": checkPermutationInvariance((b) => m.topNShare(b, { n: 2 }), balances, { get: (b) => b, set: (_, l) => l }),
    // Address policy (docs/data-contracts/identifiers.md): eip155 holders are case-folded and
    // checksum-verified, so writing a holder in EIP-55 case must change nothing.
    "cd.topn.address_case": checkRelation((b) => m.topNShare(b, { n: 2, chain_namespace: "eip155", checksum: toChecksumAddress }), evm, [
      { label: "holder_respelled_eip55", input: evm.map((h, i) => (i === 0 ? { ...h, address: toChecksumAddress(h.address) } : h)) },
      { label: "holder_redelivered_in_other_case", input: [...evm, { ...evm[0], address: "0x" + evm[0].address.slice(2).toUpperCase() }] },
    ], { project: (o) => ({ state: o.state, share: o.share ?? null, holders: o.holders ?? null }), kind: "address_case_splits_holder" }),
    "cd.governance.order": checkPermutationInvariance((c) => m.governanceFacets({ controls: c }), [
      { facet: "upgrade", holder_type: "multisig", delay_seconds: 86400 }, { facet: "pause", holder_type: "eoa", delay_seconds: 0 },
      { facet: "mint", holder_type: "governance", delay_seconds: 172800 }], { get: (c) => c, set: (_, l) => l }),
    "cd.observation.order": checkPermutationInvariance(oq, obs, { get: (l) => l, set: (_, l) => l }),
    "cd.observation.future_invisible": checkFutureInvisible(oq, obs, [
      { label: "observation_after_as_of", input: [...obs, { value: 1.2, source: "src_c", as_of: at(3 * H) }] },
    ]),
  };
}

