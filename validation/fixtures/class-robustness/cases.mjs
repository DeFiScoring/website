// Robustness cases for the class drafts: stablecoin (#379), RWA (#383) and
// common dimensions (#395), and (#621 follow-up) native crypto (#187),
// protocol token (#188), NFT collection (#192) and derivative positions
// (#191). Each builder takes the module under test (and, for the last four,
// the library's own fixture module), so this file imports none of them. The
// suite loads whichever modules exist.
//
// Every dossier, venue, price, holder and parameter in the first three sets is
// invented for this harness; the last four reuse test/fixtures/class-*/ (see
// the note above nativeCases). None describes a real asset, issuer or venue. The parameters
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

// ── shared helpers for the fixture-backed class libraries ────────────────────
// The four case sets below (#187 native, #188 protocol token, #192 NFT, #191
// derivative) build every input from the libraries' own synthetic fixtures in
// test/fixtures/class-*/. Where a relation needs a variant (a reordered list, a
// redelivered record, a record dated after the evaluation time, a common
// rescale, a graded stress), the variant is a transform of a fixture dossier
// and is marked "synthetic" in a comment. No new market observation is added.

const DAYMS = 24 * H;
const plus = (iso, days) => new Date(Date.parse(iso) + days * DAYMS).toISOString();
const fixtureOf = (list, id) => { const f = list.find((x) => x.id === id); if (!f) throw new Error(`fixture ${id} missing`); return structuredClone(f.dossier ?? f.position); };
const dimsOf = (o) => (o.dimensions || []).map((d) => [d.key, d.state, d.severity ?? null, d.as_of ?? null]);
/** Substance of a class evaluation: state, reason, dimension states/severities/dates, confidence. */
const subst = (o) => ({ state: o.subject_state, reason: o.reason ?? null, dims: dimsOf(o), confidence: o.confidence_level ?? null });
/** Order-free deep copy: arrays sorted by their canonical spelling, so listing order never counts but a doubled entry does. */
function orderFree(x) {
  if (Array.isArray(x)) return x.map(orderFree).sort((a, b) => (enc2(a) < enc2(b) ? -1 : enc2(a) > enc2(b) ? 1 : 0));
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => [k, orderFree(v)]));
  return x;
}
const enc2 = (x) => JSON.stringify(x);
/** Substance plus every published factor detail, compared order-free. */
const detail = (o) => ({ ...subst(o), factors: orderFree(o.factors || {}), notes: [...(o.notes || [])].sort() });
const dimSev = (key) => (o) => o.dimensions.find((d) => d.key === key)?.severity ?? -1;
/** Later clock, no new data: count of dimensions that are no longer usable must never fall. */
const unusable = (o) => (o.subject_state !== "assessable" ? 99 : o.dimensions.filter((d) => d.state === "stale" || d.state === "insufficient").length);

// ── native crypto (#187) ─────────────────────────────────────────────────────

/** `fx` = test/fixtures/class-native/networks.mjs, passed in so this file imports no fixture module at load. */
export function nativeCases(m, fx) {
  const A = fx.AS_OF, P = fx.FIXTURE_PARAMS;
  const ev = (d, as_of = A) => m.evaluateNative(d, P, { as_of });
  const pow = fx.pow(), pos = fx.pos();
  const halt = fixtureOf(fx.FIXTURES, "multi_hour_halt");
  const reorg = fixtureOf(fx.FIXTURES, "deep_reorg");
  const obsL = { get: (d) => d.concentration.observations, set: (d, l) => ({ ...d, concentration: { ...d.concentration, observations: l } }) };
  const incL = { get: (d) => d.liveness.incidents, set: (d, l) => ({ ...d, liveness: { ...d.liveness, incidents: l } }) };
  const without = (d, k) => { const c = { ...d }; delete c[k]; return c; };
  // synthetic: a reading of the fixture's own concentration observation, re-dated one day after as_of, with shares that would conflict.
  const lateObs = { ...pow.concentration.observations[1], as_of: plus(A, 1), operator_shares: [0.4, 0.3, 0.1, 0.2] };
  // synthetic: the fixture's own facts, re-dated one day after as_of.
  const late = (f) => ({ ...f, as_of: plus(A, 1) });
  const haltOf = (h) => ({ ...pos, liveness: { ...pos.liveness, incidents: h ? [{ kind: "halt", start: plus(A, -30), end: new Date(Date.parse(plus(A, -30)) + h * H).toISOString() }] : [] } });
  return {
    "nat.observations.order": checkPermutationInvariance(ev, pow, { ...obsL, project: detail }),
    "nat.operator_shares.order": checkPermutationInvariance(ev, pow, {
      get: (d) => d.concentration.observations[0].operator_shares,
      set: (d, l) => ({ ...d, concentration: { ...d.concentration, observations: [{ ...d.concentration.observations[0], operator_shares: l }, ...d.concentration.observations.slice(1)] } }),
      project: detail }),
    "nat.incidents.order": checkPermutationInvariance(ev, halt, { ...incL, project: detail }),
    "nat.observations.redelivery": checkRedeliveryInvariance(ev, pow, { ...obsL, project: detail }),
    "nat.incidents.redelivery": checkRedeliveryInvariance(ev, halt, { ...incL, project: detail }),
    "nat.reorgs.redelivery": checkRedeliveryInvariance(ev, reorg, {
      get: (d) => d.consensus.reorgs, set: (d, l) => ({ ...d, consensus: { ...d.consensus, reorgs: l } }), project: subst }),
    "nat.observation.future_invisible": checkFutureInvisible(ev, pow, [{ label: "observation_after_as_of", input: obsL.set(pow, [...obsL.get(pow), lateObs]) }], { project: subst }),
    "nat.facts.future_invisible": checkRelation(ev, without(without(without(pos, "custody"), "consensus"), "liquidity"), [
      { label: "custody_after_as_of", input: { ...without(without(pos, "consensus"), "liquidity"), custody: late(pos.custody) } },
      { label: "consensus_after_as_of", input: { ...without(without(pos, "custody"), "liquidity"), consensus: late(pos.consensus) } },
      { label: "liquidity_after_as_of", input: { ...without(without(pos, "custody"), "consensus"), liquidity: late(pos.liquidity) } },
    ], { project: subst, kind: "future_record_visible" }),
    "nat.liveness.future_invisible": checkRelation(ev, without(pos, "liveness"), [
      { label: "review_after_as_of", input: { ...pos, liveness: { ...pos.liveness, reviewed_as_of: plus(A, 1) } } },
    ], { project: subst, kind: "future_record_visible" }),
    "nat.incident.future_invisible": checkFutureInvisible(ev, halt, [
      { label: "halt_after_as_of", input: incL.set(halt, [...incL.get(halt), { kind: "halt", start: plus(A, 1), end: plus(A, 3) }]) },
    ], { project: subst }),
    // Common display currency: every notional (ladder, reference size, capitalization) in one other unit. Costs are bps.
    "nat.liquidity.unit": checkScaleInvariance((x) => m.evaluateNative(x.d, x.P, { as_of: A }), { d: pos, P }, {
      scale: (x, k) => ({ d: { ...x.d, market_cap_usd: x.d.market_cap_usd * k, liquidity: { ...x.d.liquidity, steps: x.d.liquidity.steps.map((s) => ({ ...s, notional: s.notional * k })) } },
        P: { ...x.P, liquidity: { ...x.P.liquidity, reference_notional: x.P.liquidity.reference_notional * k } } }),
      project: (o) => subst(o) }),
    // Card: liveness severity rises with halt hours in the window.
    "nat.liveness.halt_monotone": checkMonotone(ev, [0, 2, 6, 12, 24, 48].map((h) => ({ label: `halt${h}h`, input: haltOf(h) })), { score: dimSev("liveness") }),
    // Card: concentration severity rises with the top-n share (synthetic: the fixture's top operator share raised step by step).
    "nat.concentration.top_monotone": checkMonotone(ev, [0.08, 0.12, 0.2, 0.3, 0.5].map((s) => ({ label: `top${s}`,
      input: obsL.set(pos, obsL.get(pos).map((o) => ({ ...o, operator_shares: [s, ...o.operator_shares.slice(1)] }))) })), { score: dimSev("concentration") }),
    "nat.clock.no_new_data": checkMonotone((days) => ev(pos, plus(A, days)), [0, 1, 2, 5, 6, 8, 30, 40, 200].map((d) => ({ label: `+${d}d`, input: d })),
      { score: unusable, kind: "freshness_recovered_without_data" }),
  };
}

// ── protocol token (#188) ────────────────────────────────────────────────────

export function protocolTokenCases(m, fx) {
  const A = fx.AS_OF, P = fx.FIXTURE_PARAMS;
  const ev = (d, as_of = A) => m.evaluateProtocolToken(d, P, { as_of });
  const healthy = fx.healthy("rob");
  const unl = fixtureOf(fx.FIXTURES, "large_unlock");
  const rem = fixtureOf(fx.FIXTURES, "remediated_incident");
  const obsL = { get: (d) => d.supply.observations, set: (d, l) => ({ ...d, supply: { ...d.supply, observations: l } }) };
  const schL = { get: (d) => d.supply.unlocks.schedule, set: (d, l) => ({ ...d, supply: { ...d.supply, unlocks: { ...d.supply.unlocks, schedule: l } } }) };
  const incL = { get: (d) => d.incidents.items, set: (d, l) => ({ ...d, incidents: { ...d.incidents, items: l } }) };
  const without = (d, k) => { const c = { ...d }; delete c[k]; return c; };
  const late = (f) => ({ ...f, as_of: plus(A, 1) });
  const unlockOf = (amount) => ({ ...unl, supply: { ...unl.supply, unlocks: { ...unl.supply.unlocks, schedule: amount ? [{ t: plus(A, 60), amount }] : [] } } });
  return {
    // Two circulating readings share one as_of in the fixture, so "latest" must not be decided by input order.
    "pt.supply_observations.order": checkPermutationInvariance(ev, unl, { ...obsL, project: detail }),
    "pt.unlock_schedule.order": checkPermutationInvariance(ev, unl, { ...schL, project: detail }),
    "pt.incidents.order": checkPermutationInvariance(ev, { ...rem, incidents: { ...rem.incidents, items: [...rem.incidents.items,
      { ...rem.incidents.items[0], date: plus(A, -400), remediated: true }] } }, { ...incL, project: detail }), // synthetic: a second, older copy re-dated
    "pt.supply_observations.redelivery": checkRedeliveryInvariance(ev, unl, { ...obsL, project: detail }),
    "pt.incidents.redelivery": checkRedeliveryInvariance(ev, rem, { ...incL, project: detail }),
    "pt.supply_observation.future_invisible": checkFutureInvisible(ev, unl, [
      { label: "observation_after_as_of", input: obsL.set(unl, [...obsL.get(unl), { ...obsL.get(unl)[0], circulating: 2_000_000, as_of: plus(A, 1) }]) },
    ], { project: subst }),
    "pt.facts.future_invisible": checkRelation(ev, without(without(without(healthy, "controls"), "treasury"), "liquidity"), [
      { label: "controls_after_as_of", input: { ...without(without(healthy, "treasury"), "liquidity"), controls: late(healthy.controls) } },
      { label: "treasury_after_as_of", input: { ...without(without(healthy, "controls"), "liquidity"), treasury: late(healthy.treasury) } },
      { label: "liquidity_after_as_of", input: { ...without(without(healthy, "controls"), "treasury"), liquidity: late(healthy.liquidity) } },
    ], { project: subst, kind: "future_record_visible" }),
    "pt.incident_review.future_invisible": checkRelation(ev, without(healthy, "incidents"), [
      { label: "review_after_as_of", input: { ...healthy, incidents: { ...healthy.incidents, reviewed_as_of: plus(A, 1) } } },
    ], { project: subst, kind: "future_record_visible" }),
    "pt.incident.future_invisible": checkFutureInvisible(ev, healthy, [
      { label: "incident_after_as_of", input: incL.set(healthy, [{ ...rem.incidents.items[0], date: plus(A, 2), remediated: false }]) },
    ], { project: subst }),
    // Common display currency: every notional and USD figure in one other unit; costs are bps, shares are ratios.
    "pt.liquidity.unit": checkScaleInvariance((x) => m.evaluateProtocolToken(x.d, x.P, { as_of: A }), { d: healthy, P }, {
      scale: (x, k) => ({ d: { ...x.d, market_cap_usd: x.d.market_cap_usd * k, treasury: { ...x.d.treasury, total_usd: x.d.treasury.total_usd * k },
        liquidity: { ...x.d.liquidity, steps: x.d.liquidity.steps.map((s) => ({ ...s, notional: s.notional * k })) } },
      P: { ...x.P, liquidity: { ...x.P.liquidity, reference_notional: x.P.liquidity.reference_notional * k } } }),
      project: subst }),
    // Supply in other units: circulating and every unlock amount rescaled together; the unlock share is a ratio.
    "pt.supply.unit": checkScaleInvariance(ev, unl, {
      scale: (d, k) => ({ ...d, supply: { ...d.supply, observations: d.supply.observations.map((o) => ({ ...o, circulating: o.circulating * k, total: o.total * k })),
        unlocks: { ...d.supply.unlocks, schedule: d.supply.unlocks.schedule.map((u) => ({ ...u, amount: u.amount * k })) } } }),
      project: (o) => ({ ...subst(o), share: o.factors.supply_unlocks.unlock_share_in_horizon }), rel: 1e-9 }),
    // Card: supply severity rises with the unlock share in the horizon (synthetic: the fixture's tranche resized).
    "pt.unlock.share_monotone": checkMonotone(ev, [0, 20_000, 50_000, 100_000, 200_000, 400_000].map((a) => ({ label: `unlock${a}`, input: unlockOf(a) })), { score: dimSev("supply_unlocks") }),
    "pt.treasury.own_token_monotone": checkMonotone(ev, [0, 0.2, 0.5, 0.9, 1].map((s) => ({ label: `own${s}`, input: { ...healthy, treasury: { ...healthy.treasury, own_token_share: s } } })), { score: dimSev("treasury") }),
    "pt.clock.no_new_data": checkMonotone((days) => ev(healthy, plus(A, days)), [0, 5, 6, 30, 80, 81, 200].map((d) => ({ label: `+${d}d`, input: d })),
      { score: unusable, kind: "freshness_recovered_without_data" }),
  };
}

// ── NFT collection (#192) ────────────────────────────────────────────────────

export function nftCases(m, fx) {
  const A = fx.AS_OF, P = fx.FIXTURE_PARAMS;
  const ev = (d, as_of = A) => m.evaluateNftCollection(d, P, { as_of });
  const healthy = fx.healthy("col_rob");
  const minor = fixtureOf(fx.FIXTURES, "minor_wash");
  const wash = fixtureOf(fx.FIXTURES, "wash_pair");
  const whale = fixtureOf(fx.FIXTURES, "one_holder");
  const tradeL = { get: (d) => d.sales.trades, set: (d, l) => ({ ...d, sales: { ...d.sales, trades: l } }) };
  const holderL = { get: (d) => d.holders.balances, set: (d, l) => ({ ...d, holders: { ...d.holders, balances: l } }) };
  const bidL = { get: (d) => d.bids.levels, set: (d, l) => ({ ...d, bids: { ...d.bids, levels: l } }) };
  const without = (d, k) => { const c = { ...d }; delete c[k]; return c; };
  const late = (f) => ({ ...f, as_of: plus(A, 1) });
  // synthetic: the fixture's bid levels with order ids, so a redelivered level is recognisable as the same order.
  const withIds = bidL.set(healthy, bidL.get(healthy).map((l, i) => ({ ...l, order_id: `fixture_order_${i}` })));
  // Sales and holder summaries (raw and filtered) without the provenance counters that legitimately report a removed duplicate.
  const sales = (o) => { const f = o.factors.sales_activity || {}; const s = (x) => x && { trades: x.trades, volume: x.volume, median_price: x.median_price, tokens_traded: x.tokens_traded };
    return { ...subst(o), raw: s(f.raw), filtered: s(f.filtered), flagged: f.flagged ?? null, holders: o.factors.ownership_concentration ?? null, bids: o.factors.bid_depth?.depth ?? null }; };
  // synthetic: the fixture whale resized while the other holders (2 items each) take up the rest of supply, so coverage stays complete
  // and only the top share moves (a whale grown against a fixed partial view would also shrink the unseen-supply bound).
  const whaleOf = (n) => ({ ...whale, holders: { ...whale.holders, balances: [{ holder: "0xw", count: n, kind: "eoa" },
    ...Array.from({ length: (whale.supply - n) / 2 }, (_, i) => ({ holder: `0xh${i}`, count: 2, kind: "eoa" }))] } });
  return {
    "nft.trades.order": checkPermutationInvariance(ev, minor, { ...tradeL, project: sales }),
    "nft.wash_trades.order": checkPermutationInvariance(ev, wash, { ...tradeL, project: sales }),
    "nft.holders.order": checkPermutationInvariance(ev, whale, { ...holderL, project: sales }),
    "nft.bids.order": checkPermutationInvariance(ev, healthy, { ...bidL, project: sales }),
    "nft.trades.redelivery": checkRedeliveryInvariance(ev, { ...minor, sales: { ...minor.sales, trades: minor.sales.trades.slice(-8) } }, { ...tradeL, project: sales }),
    "nft.holders.redelivery": checkRedeliveryInvariance(ev, whale, { get: (d) => d.holders.balances.slice(0, 3), set: (d, l) => holderL.set(d, [...l, ...d.holders.balances.slice(3)]), project: sales }),
    "nft.bids.redelivery": checkRedeliveryInvariance(ev, withIds, { ...bidL, project: sales }),
    "nft.sale.future_invisible": checkFutureInvisible(ev, healthy, [
      { label: "sale_after_as_of", input: tradeL.set(healthy, [...tradeL.get(healthy), { ...tradeL.get(healthy)[0], t: plus(A, 1), token_id: 999, price: 0.01 }]) },
    ], { project: subst }),
    "nft.facts.future_invisible": checkRelation(ev, without(without(without(healthy, "holders"), "bids"), "metadata"), [
      { label: "holders_after_as_of", input: { ...without(without(healthy, "bids"), "metadata"), holders: late(healthy.holders) } },
      { label: "bids_after_as_of", input: { ...without(without(healthy, "holders"), "metadata"), bids: late(healthy.bids) } },
      { label: "metadata_after_as_of", input: { ...without(without(healthy, "holders"), "bids"), metadata: late(healthy.metadata) } },
    ], { project: subst, kind: "future_record_visible" }),
    "nft.sales_dataset.future_invisible": checkRelation(ev, without(healthy, "sales"), [
      { label: "sales_dataset_after_as_of", input: { ...healthy, sales: late(healthy.sales) } },
    ], { project: subst, kind: "future_record_visible" }),
    "nft.floor.future_invisible": checkFutureInvisible(ev, healthy, [
      { label: "floor_after_as_of", input: { ...healthy, floor_observations: [...healthy.floor_observations, { ...healthy.floor_observations[0], source: "provider_late", as_of: plus(A, 1), floor: 50 }] } },
    ], { project: (o) => ({ ...subst(o), floors: o.display.floors.filter((f) => f.state === "assessed").map((f) => f.floor) }) }),
    // Common display currency: every price, fee, bid, floor and the zero-fee price limit in one other unit.
    "nft.prices.unit": checkScaleInvariance((x) => m.evaluateNftCollection(x.d, x.P, { as_of: A }), { d: minor, P }, {
      scale: (x, k) => ({ d: { ...x.d, sales: { ...x.d.sales, trades: x.d.sales.trades.map((t) => ({ ...t, price: t.price * k, fee: t.fee * k })) },
        bids: { ...x.d.bids, levels: x.d.bids.levels.map((l) => ({ ...l, price: l.price * k })) }, floor_observations: x.d.floor_observations.map((f) => ({ ...f, floor: f.floor * k })) },
      P: { ...x.P, wash: { ...x.P.wash, zero_fee_min_price: x.P.wash.zero_fee_min_price * k } } }),
      project: (o) => ({ ...subst(o), gap: o.factors.sales_activity.gap, discount: o.factors.bid_depth.discount_to_filtered_median ?? null }), rel: 1e-9 }),
    // Card: ownership severity rises with the top holder's share.
    "nft.holders.top_monotone": checkMonotone(ev, [100, 200, 300, 500, 700, 900].map((n) => ({ label: `whale${n}`, input: whaleOf(n) })), { score: dimSev("ownership_concentration") }),
    // Card: bid-depth severity rises as executable bids thin out (synthetic: the fixture levels removed one at a time).
    "nft.bids.thinning_monotone": checkMonotone(ev, [2, 1, 0].map((n) => ({ label: `levels${n}`, input: bidL.set(healthy, bidL.get(healthy).slice(0, n)) })), { score: dimSev("bid_depth") }),
    "nft.clock.no_new_data": checkMonotone((days) => ev(healthy, plus(A, days)), [0, 1, 2, 3, 6, 10, 30, 60].map((d) => ({ label: `+${d}d`, input: d })),
      { score: unusable, kind: "freshness_recovered_without_data" }),
  };
}

// ── derivative, LST, LP and bridged positions (#191) ─────────────────────────

/** Exact decimal string times a positive scale given as a decimal string, via the module's own rationals. */
function scaleDecimal(m, s, k) {
  const a = m.parseDecimal(s), b = m.parseDecimal(k);
  return m.ratString({ n: a.n * b.n, d: a.d * b.d });
}

export function derivativeCases(m, fx) {
  const A = fx.AS_OF, P = fx.FIXTURE_PARAMS;
  const LIMITS = { max_depth: P.traversal.max_depth, max_steps: P.traversal.max_steps };
  const evAt = (p, edges = fx.EDGES, as_of = A, ratings = fx.RATINGS) => m.evaluatePosition(p, { edges, ratings, P, as_of });
  const pos = (id) => fixtureOf(fx.FIXTURES, id);
  const ids = ["lst_native", "wrapped_lst_two_hop", "receipt_savings", "reverse_edge", "bridged_canonical", "loop", "over_depth", "edge_disputed"];
  const all = (edges) => ids.map((id) => evAt(pos(id), edges));
  const lst = pos("lst_native"), sustained = pos("lst_sustained_discount"), bridged = pos("bridged_canonical"), loop = pos("recursive_lending_loop");
  const seriesL = { get: (p) => p.factors.depeg.series, set: (p, l) => ({ ...p, factors: { ...p.factors, depeg: { ...p.factors.depeg, series: l } } }) };
  const late = (f) => ({ ...f, as_of: plus(A, 1) });
  const withoutFactor = (p, k) => { const f = { ...p.factors }; delete f[k]; return { ...p, factors: f }; };
  const index = (edges) => m.lookthroughIndex(edges, A);
  const pdetail = (o) => ({ ...detail(o), weights: orderFree(o.weights || []), edges: o.edges ?? null });
  const exposure = (o) => ({ state: o.state, exposure: o.exposure, unresolved: o.unresolved.map((u) => u.subject_id) });
  const cohort = (o) => ({ canonical: o.canonical, claims: o.claims, divergent: o.divergent.map((d) => d.subject_id), unresolved: o.unresolved.map((u) => [u.subject_id, u.state]) });
  const ratios = (o) => ({ divergent: o.divergent.map((d) => d.subject_id),
    ratio: Object.fromEntries(Object.entries(o.claims).map(([id, c]) => [id, o.canonical[id] ? Number(c) / Number(o.canonical[id]) : null])) });
  const depegOf = (v) => ({ ...lst, factors: { ...lst.factors, depeg: { ...lst.factors.depeg, series: lst.factors.depeg.series.map((p) => ({ ...p, discount: v })) } } });
  const queueOf = (days) => ({ ...lst, factors: { ...lst.factors, counterparty: { ...lst.factors.counterparty, queue_days: days } } });
  return {
    "der.edges.order": checkPermutationInvariance(all, fx.EDGES, { get: (e) => e, set: (_, l) => l, project: (evs) => evs.map(pdetail) }),
    "der.edges.redelivery": checkRedeliveryInvariance(all, fx.EDGES, { get: (e) => e, set: (_, l) => l, project: (evs) => evs.map(pdetail) }),
    "der.depeg_series.order": checkPermutationInvariance((p) => evAt(p), sustained, { ...seriesL, project: pdetail }),
    "der.depeg_series.redelivery": checkRedeliveryInvariance((p) => evAt(p), { ...sustained, factors: { ...sustained.factors, depeg: { ...sustained.factors.depeg, series: sustained.factors.depeg.series.slice(10, 20) } } },
      { ...seriesL, project: pdetail }),
    "der.portfolio.order": checkPermutationInvariance((h) => m.attributeExposure(h, index(fx.EDGES), LIMITS), fx.PORTFOLIO, { get: (h) => h, set: (_, l) => l, project: exposure }),
    "der.portfolio.redelivery": checkRedeliveryInvariance((h) => m.attributeExposure(h, index(fx.EDGES), LIMITS), fx.PORTFOLIO, { get: (h) => h, set: (_, l) => l, project: exposure }),
    "der.cohort.order": checkPermutationInvariance((s) => m.cohortSupply(s, index(fx.EDGES), LIMITS), fx.COHORT, { get: (s) => s, set: (_, l) => l, project: cohort }),
    "der.cohort.redelivery": checkRedeliveryInvariance((s) => m.cohortSupply(s, index(fx.EDGES), LIMITS), fx.COHORT, { get: (s) => s, set: (_, l) => l, project: cohort }),
    "der.depeg_point.future_invisible": checkFutureInvisible((p) => evAt(p), lst, [
      { label: "discount_after_as_of", input: seriesL.set(lst, [...seriesL.get(lst), { t: plus(A, 1), discount: 0.5 }]) },
    ], { project: subst }),
    "der.facts.future_invisible": checkRelation((p) => evAt(p), withoutFactor(withoutFactor(lst, "counterparty"), "slashing"), [
      { label: "counterparty_after_as_of", input: withoutFactor({ ...lst, factors: { ...lst.factors, counterparty: late(lst.factors.counterparty) } }, "slashing") },
      { label: "slashing_after_as_of", input: withoutFactor({ ...lst, factors: { ...lst.factors, slashing: late(lst.factors.slashing) } }, "counterparty") },
    ], { project: subst, kind: "future_record_visible" }),
    "der.bridge_incident.future_invisible": checkFutureInvisible((p) => evAt(p), bridged, [
      { label: "incident_after_as_of", input: { ...bridged, factors: { ...bridged.factors, bridge: { ...bridged.factors.bridge,
        incidents: [{ ...fx.F.bridgeIncident.incidents[0], date: plus(A, 2) }] } } } },
    ], { project: subst }),
    // synthetic: a second edge out of ast_steth, valid since the fixture's valid_from, whose rate was first observed after as_of.
    "der.edge.future_invisible": checkFutureInvisible((edges) => evAt(lst, edges), fx.EDGES, [
      { label: "edge_observed_after_as_of", input: [...fx.EDGES, { ...fx.EDGES[0], id: "rel_late", to_id: "ast_usdc", observed_at: Date.parse(plus(A, 1)) }] },
      { label: "edge_valid_after_as_of", input: [...fx.EDGES, { ...fx.EDGES[0], id: "rel_future", to_id: "ast_usdc", valid_from: Date.parse(plus(A, 1)) }] },
    ], { project: pdetail }),
    // Common unit: every supply rescaled together; claims ÷ supply and the #111 divergence set are unit-free.
    "der.cohort.unit": checkScaleInvariance((s) => m.cohortSupply(s, index(fx.EDGES), LIMITS), fx.COHORT, {
      scale: (s, k) => s.map((r) => ({ ...r, supply: scaleDecimal(m, r.supply, String(k)) })), project: ratios, rel: 1e-12 }),
    "der.cohort_divergent.unit": checkScaleInvariance((s) => m.cohortSupply(s, index(fx.EDGES), LIMITS), fx.COHORT_DIVERGENT, {
      scale: (s, k) => s.map((r) => ({ ...r, supply: scaleDecimal(m, r.supply, String(k)) })), project: ratios, rel: 1e-12 }),
    // Card: the depeg dimension never improves as the discount deepens; leverage never improves as LTV rises.
    "der.depeg.discount_monotone": checkMonotone((p) => evAt(p), [0, 0.004, 0.01, 0.02, 0.05, 0.1, 0.2].map((v) => ({ label: `disc${v}`, input: depegOf(v) })), { score: dimSev("depeg") }),
    "der.counterparty.queue_monotone": checkMonotone((p) => evAt(p), [0, 1, 5, 10, 20].map((d) => ({ label: `queue${d}d`, input: queueOf(d) })), { score: dimSev("counterparty") }),
    "der.leverage.ltv_monotone": checkMonotone((p) => evAt(p), [0, 0.25, 0.5, 0.75, 0.9].map((ltv) => ({ label: `ltv${ltv}`,
      input: { ...loop, factors: { ...loop.factors, leverage: { ...loop.factors.leverage, ltv } } } })), { score: dimSev("leverage") }),
    "der.clock.no_new_data": checkMonotone((days) => evAt(lst, fx.EDGES, plus(A, days)), [0, 3, 6, 7, 20, 27, 28, 29, 40].map((d) => ({ label: `+${d}d`, input: d })),
      { score: unusable, kind: "freshness_recovered_without_data" }),
  };
}
