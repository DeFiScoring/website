/* Class-specific acceptance not covered by the per-class suites (#185 reserve).
 * Peg boundaries (#189), unlock horizon (#188), legal claim and document date (#190),
 * raw versus filtered NFT sales (#192), derivative path conservation (#191).
 * Invariances: determinism, popularity signals ignored, native factor independence, LP leg isolation,
 * unsupported instruments excluded (section 8).
 * Pure functions on synthetic inputs; fixture parameters only (published drafts stay null).
 * Standalone: `node test/class-acceptance.mjs`.
 */
import fs from "node:fs";
import { ARTIFACTS as ARTIFACT_NAMES } from "../worker/lib/class-gate.js";
import { pegFeatures } from "../worker/lib/class-stablecoin.js";
import { evaluateProtocolToken } from "../worker/lib/class-protocol-token.js";
import { evaluateRwa } from "../worker/lib/class-rwa.js";
import { washFilter, salesSummary } from "../worker/lib/class-nft.js";
import { lookthroughIndex, resolve, attributeExposure, parseDecimal, ratString } from "../worker/lib/class-derivative.js";
import { CLASS_MAPPINGS, COMMON_DIMENSIONS } from "../worker/lib/common-dimensions.js";
import { DIMENSIONS as STB_DIMS } from "../worker/lib/class-stablecoin.js";
import { FACTOR_GROUPS as RWA_FACTORS } from "../worker/lib/class-rwa.js";
import { FACTOR_GROUPS as NAT_FACTORS, COMMON_KEY_OF as NAT_KEYS } from "../worker/lib/class-native.js";
import { FACTOR_GROUPS as PT_FACTORS, COMMON_KEY_OF as PT_KEYS } from "../worker/lib/class-protocol-token.js";
import { DIMENSIONS as DRV_DIMS } from "../worker/lib/class-derivative.js";
import { DIMENSIONS as NFT_DIMS, COMMON_KEY_OF as NFT_KEYS } from "../worker/lib/class-nft.js";
import { evaluateStablecoin } from "../worker/lib/class-stablecoin.js";
import { evaluateNative } from "../worker/lib/class-native.js";
import { evaluateNftCollection } from "../worker/lib/class-nft.js";
import { evaluatePosition } from "../worker/lib/class-derivative.js";
import * as FX_STB from "./fixtures/class-stablecoin/dossiers.mjs";
import * as FX_RWA from "./fixtures/class-rwa/dossiers.mjs";
import * as FX_NAT from "./fixtures/class-native/networks.mjs";
import * as FX_PT from "./fixtures/class-protocol-token/dossiers.mjs";
import * as FX_DRV from "./fixtures/class-derivative/positions.mjs";
import * as FX_NFT from "./fixtures/class-nft/collections.mjs";
import { FIXTURE_PARAMS as STB } from "./fixtures/class-stablecoin/dossiers.mjs";
import { FIXTURE_PARAMS as PT, healthy as ptHealthy, AS_OF as PT_AS_OF, daysFrom as ptDays } from "./fixtures/class-protocol-token/dossiers.mjs";
import { FIXTURE_PARAMS as RWA, complete, AS_OF as RWA_AS_OF, daysBefore } from "./fixtures/class-rwa/dossiers.mjs";
import { FIXTURE_PARAMS as NFT } from "./fixtures/class-nft/collections.mjs";
import { FIXTURE_PARAMS as DRV, EDGES, AS_OF as DRV_AS_OF } from "./fixtures/class-derivative/positions.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const H = 3600000, DAY = 86400000;

// ── 1. peg (#189) ───────────────────────────────────────────────────────────
{
  const P = STB.groups.fiat_backed.peg;
  const AS = "2026-11-30T00:00:00.000Z";
  const win = { start: new Date(Date.parse(AS) - P.window_seconds * 1000).toISOString(), end: AS };
  const at = (h) => new Date(Date.parse(AS) - h * H).toISOString();
  /** Hourly points for 48 h on two venues; `price(h, venue)`. */
  const pts = (price, { quote = "USD", venues = ["va", "vb"], hours = 48 } = {}) =>
    Array.from({ length: hours + 1 }, (_, i) => hours - i).flatMap((h) => venues.map((v) => ({ t: at(h), venue: v, price: price(h, v), quote })));
  const peg = (points, over = {}) => pegFeatures(points, { reference_currency: "USD", reference_value: 1, tolerance: P.tolerance, window: win,
    min_venues: P.min_venues, max_venue_spread: P.max_venue_spread, max_age_seconds: P.max_age_seconds, as_of: AS, ...over });

  const below = peg(pts(() => 0.995)), above = peg(pts(() => 1.005));
  check("peg: a price exactly at tolerance below the peg is within tolerance", below.state === "within_tolerance" && below.seconds_beyond_tolerance === 0, below);
  check("peg: a price exactly at tolerance above the peg is within tolerance", above.state === "within_tolerance" && above.seconds_beyond_tolerance === 0, above);
  const bJust = peg(pts(() => 0.9949)), aJust = peg(pts(() => 1.0051));
  check("peg: just past tolerance is depegged on either side, with equal time beyond",
    bJust.state === "depegged_in_window" && aJust.state === "depegged_in_window" && bJust.seconds_beyond_tolerance === aJust.seconds_beyond_tolerance, { bJust, aJust });
  check("peg: deviation is symmetric (0.99 and 1.01 give the same max deviation)", peg(pts(() => 0.99)).max_deviation === peg(pts(() => 1.01)).max_deviation);
  const ep = peg(pts((h) => (h <= 30 && h > 20 ? 0.98 : 1)));
  check("peg: a 10-hour excursion counts exactly 10 hours beyond and recovers in 10 hours",
    ep.state === "deviating" && ep.seconds_beyond_tolerance === 10 * 3600 && ep.recovery_seconds === 10 * 3600 && ep.episodes.length === 1, ep);
  const outlier = peg(pts((h, v) => (v === "vc" ? 0.9 : 1), { venues: ["va", "vb", "vc"] }), { max_venue_spread: 0.2 });
  check("peg: one venue far from the others does not move the median off the peg", outlier.state === "within_tolerance" && outlier.max_deviation === 0, outlier);
  const spread = peg(pts((h, v) => (v === "vb" ? 0.95 : 1)));
  check("peg: venues disagreeing beyond the allowed spread are conflicting, not rated", spread.state === "conflicting" && spread.max_deviation === null, spread);
  check("peg: prices quoted in another currency are a reference mismatch", peg(pts(() => 1, { quote: "EUR" })).state === "reference_mismatch");
  const oneVenue = peg(pts(() => 1, { venues: ["va"] }));
  check("peg: fewer venues than the minimum is insufficient, never within tolerance", oneVenue.state === "insufficient_venues", oneVenue);
  const old = pegFeatures(pts(() => 1).filter((p) => Date.parse(p.t) <= Date.parse(at(7))), { reference_currency: "USD", reference_value: 1, tolerance: P.tolerance, window: win,
    min_venues: P.min_venues, max_venue_spread: P.max_venue_spread, max_age_seconds: P.max_age_seconds, as_of: AS });
  check("peg: no usable point within max_age is stale, with no deviation published", old.state === "stale" && old.max_deviation === null, old);
  const outside = peg([...pts(() => 1), { t: new Date(Date.parse(win.start) - H).toISOString(), venue: "va", price: 0.5, quote: "USD" },
    { t: new Date(Date.parse(win.start) - H).toISOString(), venue: "vb", price: 0.5, quote: "USD" }]);
  check("peg: a depeg before the window start does not enter the window", outside.state === "within_tolerance", outside);
  const unset = pegFeatures(pts(() => 1), { reference_currency: "USD", tolerance: null, window: win, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 3600, as_of: AS });
  check("peg: unset tolerance computes nothing", unset.state === "parameters_unset" && unset.missing === "tolerance", unset);
}

// ── 2. unlock horizon (#188) ────────────────────────────────────────────────
{
  const share = (schedule) => {
    const d = ptHealthy("hz", { supply: { ...ptHealthy("hz").supply, unlocks: { source: "synthetic_source", as_of: ptDays(-2), state: "scheduled", schedule } } });
    const ev = evaluateProtocolToken(d, PT, { as_of: PT_AS_OF });
    return ev.factors.supply_unlocks.unlock_share_in_horizon;
  };
  const end = ptDays(PT.horizon.days);
  check("horizon: an unlock exactly at the horizon end is counted", share([{ t: end, amount: 10000 }]) === 0.01);
  check("horizon: an unlock one second past the horizon is not counted", share([{ t: new Date(Date.parse(end) + 1000).toISOString(), amount: 10000 }]) === 0);
  check("horizon: an unlock at the evaluation time (already released) is not counted", share([{ t: PT_AS_OF, amount: 10000 }]) === 0);
  check("horizon: a past unlock is not counted", share([{ t: ptDays(-1), amount: 10000 }]) === 0);
  check("horizon: in-horizon unlocks add exactly", share([{ t: ptDays(1), amount: 10000 }, { t: ptDays(90), amount: 20000 }, { t: ptDays(400), amount: 999999 }]) === 0.03);
  const later = evaluateProtocolToken(ptHealthy("hz2", { supply: { ...ptHealthy("hz2").supply, unlocks: { source: "s", as_of: ptDays(-2), state: "scheduled", schedule: [{ t: ptDays(200), amount: 250000 }] } } }),
    PT, { as_of: ptDays(30) }).factors.supply_unlocks.unlock_share_in_horizon;
  check("horizon: the window moves with the evaluation time (a day-200 unlock enters at day 30)", later === 0.25, later);
}

// ── 3. legal claim and document date (#190) ─────────────────────────────────
{
  const legal = (dossier, P = RWA) => {
    const ev = evaluateRwa(dossier, P, { as_of: RWA_AS_OF });
    return { ev, dim: ev.dimensions.find((d) => d.key === "legal_claim") };
  };
  const swapLegal = (fn) => (l) => l.map((e) => (e.factor === "legal_claim" ? fn(e) : e));
  const base = legal(complete("rwa_l0"));
  check("legal: the legal-claim dimension shows its document date and evidence id", base.dim.state === "assessed" && base.dim.evidence_date === daysBefore(20) && base.dim.evidence_ids.includes("e_legal"), base.dim);
  const future = legal(complete("rwa_l1", {}, swapLegal((e) => ({ ...e, document_date: daysBefore(-1) }))));
  check("legal: a document dated after the evaluation time is not used (insufficient, not assessed)", future.dim.state === "insufficient" && future.ev.factors.legal_claim.state === "undocumented", future.dim);
  const undated = legal(complete("rwa_l2", {}, swapLegal((e) => ({ ...e, document_date: null }))));
  check("legal: an undated document is not used", undated.dim.state === "insufficient", undated.dim);
  const badDate = legal(complete("rwa_l3", {}, swapLegal((e) => ({ ...e, document_date: "not-a-date" }))));
  check("legal: an unparseable document date is not used", badDate.dim.state === "insufficient", badDate.dim);
  const noRef = legal(complete("rwa_l4", {}, swapLegal((e) => ({ ...e, document_ref: null }))));
  check("legal: a finding with no document reference is not used", noRef.dim.state === "insufficient", noRef.dim);
  const other = legal(complete("rwa_l5", {}, swapLegal((e) => ({ ...e, subject_id: "rwa_someone_else" }))));
  check("legal: evidence filed for another subject is not used", other.dim.state === "insufficient", other.dim);
  const unknownPos = legal(complete("rwa_l6", {}, swapLegal((e) => ({ ...e, finding: { ...e.finding, position: "unclear" } }))));
  check("legal: an unrecognised claim position takes the maximum severity, never a favourable one", unknownPos.dim.severity === 100, unknownPos.dim);
  const sev = Object.fromEntries(Object.keys(RWA.legal_claim.position_severity).map((p) => [p, legal(complete(`rwa_${p}`, {}, swapLegal((e) => ({ ...e, finding: { ...e.finding, position: p } })))).dim.severity]));
  check("legal: seniority orders severity (senior secured < senior unsecured < subordinated < equity-like)",
    sev.senior_secured < sev.senior_unsecured && sev.senior_unsecured < sev.subordinated && sev.subordinated < sev.equity_like, sev);
  const two = legal(complete("rwa_l7", {}, (l) => [...l.filter((e) => e.factor !== "legal_claim"),
    { ...l.find((e) => e.factor === "legal_claim"), id: "e_old", document_date: daysBefore(200), finding: { instrument: "fund_share", position: "senior_secured" } },
    { ...l.find((e) => e.factor === "legal_claim"), id: "e_new", document_date: daysBefore(3), finding: { instrument: "fund_share", position: "subordinated" } }]));
  check("legal: the latest dated document sets the claim position, and both remain cited", two.dim.severity === RWA.legal_claim.position_severity.subordinated
    && two.dim.evidence_date === daysBefore(3) && two.dim.evidence_ids.includes("e_old") && two.dim.evidence_ids.includes("e_new"), two.dim);
  check("legal: output carries no legal-advice wording", !/legal advice|you (should|must)|eligible|suitab/i.test(JSON.stringify(base.ev)));
}

// ── 4. raw versus filtered NFT sales (#192) ─────────────────────────────────
{
  const T = Date.parse("2026-12-01T00:00:00.000Z");
  const tr = (i, o = {}) => ({ t: new Date(T - (i + 1) * H).toISOString(), token_id: 1000 + i, price: 1 + (i % 7), buyer: `0xb${i}`, seller: `0xs${i}`, venue: "venue_a", fee: 0.05, ...o });
  const trades = [
    ...Array.from({ length: 40 }, (_, i) => tr(i)),
    tr(40, { buyer: "0xq", seller: "0xq" }),                                   // self trade
    tr(41, { venue: "venue_rewards" }),                                         // reward venue
    tr(42, { fee: 0, price: 9 }),                                               // zero fee
    tr(43, { buyer: "0xq", seller: "0xq", venue: "venue_rewards", fee: 0 }),    // three filters at once
    tr(47, { token_id: 88, buyer: "0xB", seller: "0xA", price: 4 }), tr(46, { token_id: 88, buyer: "0xC", seller: "0xB", price: 4 }), // onward resale, not circular
    tr(44, { token_id: 77, buyer: "0xA", seller: "0xB", price: 30 }), tr(45, { token_id: 77, buyer: "0xB", seller: "0xA", price: 30 }), // circular pair
  ];
  const opts = { reward_venues: NFT.wash.reward_venues, zero_fee_min_price: NFT.wash.zero_fee_min_price, circle_max_sales: NFT.wash.circle_max_sales };
  const w = washFilter(trades, opts);
  const raw = salesSummary(trades, 1000), filt = salesSummary(w.kept, 1000);
  const excluded = trades.filter((_, i) => w.flags.has(i));
  check("nft: raw trades = filtered trades + excluded trades", raw.trades === filt.trades + excluded.length && excluded.length === 6, { raw: raw.trades, filt: filt.trades, ex: excluded.length });
  check("nft: raw volume = filtered volume + excluded volume, exactly", raw.volume === filt.volume + excluded.reduce((s, t) => s + t.price, 0), { raw: raw.volume, filt: filt.volume });
  check("nft: a trade caught by several filters is excluded once but counted under each filter",
    w.flags.get(43).length === 3 && w.flagged.self_trade === 2 && w.flagged.reward_venue === 2 && w.flagged.zero_fee === 2 && w.flagged.circular_flow === 2, w.flagged);
  check("nft: an onward resale of one token (A→B→C) is not flagged", !w.flags.has(trades.findIndex((t) => t.token_id === 88)) && !w.flags.has(trades.findLastIndex((t) => t.token_id === 88)));
  check("nft: the filter is idempotent (filtering the kept trades removes nothing)", washFilter(w.kept, opts).kept.length === w.kept.length);
  const shuffled = [...trades].reverse();
  const ws = washFilter(shuffled, opts);
  check("nft: the result does not depend on input order", JSON.stringify(ws.flagged) === JSON.stringify(w.flagged) && ws.kept.length === w.kept.length);
  check("nft: filtered figures never exceed raw figures", filt.volume <= raw.volume && filt.trades <= raw.trades && filt.tokens_traded <= raw.tokens_traded);
  const clean = washFilter(Array.from({ length: 40 }, (_, i) => tr(i)), opts);
  check("nft: with no wash trades raw and filtered are identical", clean.kept.length === 40 && Object.values(clean.flagged).every((n) => n === 0));
  const cheap = washFilter([tr(0, { fee: 0, price: NFT.wash.zero_fee_min_price - 0.5 })], opts);
  check("nft: a zero-fee sale below the minimum price is not flagged as zero_fee", cheap.flagged.zero_fee === 0);
}

// ── 5. derivative path conservation (#191) ──────────────────────────────────
{
  const LIMITS = { max_depth: DRV.traversal.max_depth, max_steps: DRV.traversal.max_steps };
  const IDX = lookthroughIndex(EDGES, DRV_AS_OF);
  const exp = (holdings) => attributeExposure(holdings, IDX, LIMITS);
  const via = exp([{ observation_key: "k1", subject_id: "ast_wsteth", amount: "10" }]).exposure;
  const direct = exp([{ observation_key: "k1", subject_id: "ast_steth", amount: "11.5" }]).exposure;
  const base = exp([{ observation_key: "k1", subject_id: "ast_eth", amount: "11.5" }]).exposure;
  check("path: 10 wstETH, 11.5 stETH and 11.5 ETH attribute the same base exposure", via.ast_eth === "11.5" && direct.ast_eth === "11.5" && base.ast_eth === "11.5", { via, direct, base });
  const split = exp([{ observation_key: "a", subject_id: "ast_wsteth", amount: "3.3" }, { observation_key: "b", subject_id: "ast_wsteth", amount: "6.7" }]).exposure;
  check("path: splitting a holding into two observations conserves the total exactly", split.ast_eth === via.ast_eth, split);
  const dup = exp([{ observation_key: "a", subject_id: "ast_wsteth", amount: "10" }, { observation_key: "a", subject_id: "ast_wsteth", amount: "10" }]);
  check("path: the same observation seen twice is counted once", dup.exposure.ast_eth === "11.5" && dup.deduplicated.length === 1, dup);
  const e = (id, from, to, ratio) => ({ id, kind: "wraps", from_id: from, to_id: to, ratio, state: "current", valid_from: 0, source_ref: "synthetic", observed_at: Date.parse(DRV_AS_OF) - DAY });
  const thirds = lookthroughIndex([e("t1", "ast_x3", "ast_x2", "0.333333333333333333"), e("t2", "ast_x2", "ast_x1", "3"), e("t3", "ast_x1", "ast_base", "1.5")], DRV_AS_OF);
  const r3 = resolve("ast_x3", thirds, LIMITS);
  check("path: multi-hop ratios multiply exactly (no float drift)", r3.state === "resolved" && r3.weights[0].units_per_unit === "1.4999999999999999985", r3.weights);
  const fork = lookthroughIndex([e("f1", "ast_basket", "ast_p", "0.25"), e("f2", "ast_basket", "ast_q", "0.75"), e("f3", "ast_p", "ast_base", "2"), e("f4", "ast_q", "ast_base", "2")], DRV_AS_OF);
  const rf = resolve("ast_basket", fork, LIMITS);
  check("path: two paths to one base sum exactly to the combined weight", rf.state === "resolved" && rf.weights.length === 1 && rf.weights[0].units_per_unit === "2" && rf.weights[0].paths.length === 2, rf.weights);
  const r = attributeExposure([{ observation_key: "z", subject_id: "ast_basket", amount: "4" }], fork, LIMITS);
  check("path: attributed units equal amount × combined weight, every path cited", r.exposure.ast_base === "8" && r.state === "complete", r);
  const broken = attributeExposure([{ observation_key: "z", subject_id: "ast_basket", amount: "4" }],
    lookthroughIndex([e("f1", "ast_basket", "ast_p", "0.25"), e("f2", "ast_basket", "ast_q", "0.75"), e("f3", "ast_p", "ast_base", "2"), { ...e("f4", "ast_q", "ast_base", "2"), state: "disputed" }], DRV_AS_OF), LIMITS);
  check("path: one unusable path leaves the whole holding unresolved, not partially attributed", broken.state === "partial" && !("ast_base" in broken.exposure), broken);
  check("path: exact decimal round-trip", ratString(parseDecimal("123.456000")) === "123.456" && parseDecimal("1e3") === null);
}

// ── 6. common-key mapping (#177) agrees with every class evaluator ─────────
{
  const stb = [...new Set(Object.values(STB_DIMS).flatMap((g) => [...g.required, ...g.optional]))];
  const evaluators = { stablecoin: stb, rwa: RWA_FACTORS, native_crypto: NAT_FACTORS, protocol_token: PT_FACTORS, derivative_position: DRV_DIMS, nft_collection: NFT_DIMS };
  for (const [track, dims] of Object.entries(evaluators)) {
    const mapped = Object.keys(CLASS_MAPPINGS[track].factors).sort();
    check(`mapping: ${track} maps exactly the evaluator's dimensions`, JSON.stringify(mapped) === JSON.stringify([...dims].sort()), { mapped, dims });
  }
  // Where an evaluator states its own common key per factor, the registry must state the same one.
  const own = { native_crypto: NAT_KEYS, protocol_token: PT_KEYS, nft_collection: NFT_KEYS };
  const disagree = Object.entries(own).flatMap(([track, keys]) => Object.entries(keys).filter(([k, v]) => CLASS_MAPPINGS[track].factors[k]?.maps_to !== v).map(([k, v]) => `${track}.${k}: evaluator ${v}, registry ${CLASS_MAPPINGS[track].factors[k]?.maps_to}`));
  check("mapping: the registry's common key equals the evaluator's own COMMON_KEY_OF for every factor that states one", !disagree.length, disagree);
  check("mapping: no class dimension is named like a common key but mapped elsewhere",
    Object.values(CLASS_MAPPINGS).every((m) => Object.entries(m.factors).every(([k, v]) => !COMMON_DIMENSIONS.includes(k) || v.maps_to === k)));
}

// ── 7. evaluators never change their inputs (S05-015) ───────────────────────
{
  const deepFreeze = (o) => { if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
  const runs = {
    stablecoin: [FX_STB, (f) => evaluateStablecoin(f.dossier, FX_STB.FIXTURE_PARAMS, { as_of: FX_STB.AS_OF, hybrid_rules: FX_STB.HYBRID_RULES })],
    rwa: [FX_RWA, (f) => evaluateRwa(f.dossier, FX_RWA.FIXTURE_PARAMS, { as_of: FX_RWA.AS_OF })],
    native_crypto: [FX_NAT, (f) => evaluateNative(f.dossier, FX_NAT.FIXTURE_PARAMS, { as_of: FX_NAT.AS_OF })],
    protocol_token: [FX_PT, (f) => evaluateProtocolToken(f.dossier, FX_PT.FIXTURE_PARAMS, { as_of: FX_PT.AS_OF })],
    derivative_position: [FX_DRV, (f) => evaluatePosition(f.position, { edges: FX_DRV.EDGES, ratings: FX_DRV.RATINGS, P: FX_DRV.FIXTURE_PARAMS, as_of: FX_DRV.AS_OF })],
    nft_collection: [FX_NFT, (f) => evaluateNftCollection(f.dossier, FX_NFT.FIXTURE_PARAMS, { as_of: FX_NFT.AS_OF })],
  };
  for (const [cls, [FX, run]] of Object.entries(runs)) {
    const fixtures = FX.FIXTURES.map((f) => structuredClone({ ...f, dossier: f.dossier, position: f.position }));
    const before = JSON.stringify(fixtures);
    const thrown = [];
    for (const f of fixtures) { deepFreeze(f); try { run(f); } catch (e) { if (e instanceof TypeError && /read only|not extensible|frozen|Cannot (assign|add|delete)/i.test(e.message)) thrown.push(`${f.id}: ${e.message}`); } }
    check(`inputs: the ${cls} evaluator mutates none of its ${fixtures.length} fixture inputs`, !thrown.length && JSON.stringify(fixtures) === before, thrown);
  }
  // Contradiction lowers confidence; the severity and the raw evidence stay as observed.
  const plain = evaluateRwa(complete("rwa_cx"), RWA, { as_of: RWA_AS_OF });
  const withCounter = complete("rwa_cx", {}, (l) => [...l, { id: "e_cx", subject_id: "rwa_cx", factor: "reserve_attestation", document_ref: "synthetic-doc/rwa_cx/e_cx",
    document_date: daysBefore(5), source_class: "curated_research", reviewers: ["reviewer_a"], contradicts: "e_att", finding: { claim: "composition differs" },
    resolution: { outcome: "superseded", reviewers: ["reviewer_a", "reviewer_b"] } }]);
  const rawBefore = JSON.stringify(withCounter.evidence);
  const cx = evaluateRwa(deepFreeze(withCounter), RWA, { as_of: RWA_AS_OF });
  const sev = (ev) => ev.dimensions.find((d) => d.key === "reserve_attestation").severity;
  check("contradiction: resolved counterevidence lowers confidence, keeps the severity, and leaves the evidence as recorded",
    cx.confidence_level === "Medium confidence" && plain.confidence_level === "High confidence" && sev(cx) === sev(plain) && JSON.stringify(withCounter.evidence) === rawBefore,
    { cx: cx.confidence_level, plain: plain.confidence_level });
}

// ── 8. invariances (S05-029, S05-034, S05-038, S05-044, S05-047, S05-054, S05-055) ─
{
  const evals = {
    stablecoin: [FX_STB, (d) => evaluateStablecoin(d, FX_STB.FIXTURE_PARAMS, { as_of: FX_STB.AS_OF, hybrid_rules: FX_STB.HYBRID_RULES }), "dossier"],
    rwa: [FX_RWA, (d) => evaluateRwa(d, FX_RWA.FIXTURE_PARAMS, { as_of: FX_RWA.AS_OF }), "dossier"],
    native_crypto: [FX_NAT, (d) => evaluateNative(d, FX_NAT.FIXTURE_PARAMS, { as_of: FX_NAT.AS_OF }), "dossier"],
    protocol_token: [FX_PT, (d) => evaluateProtocolToken(d, FX_PT.FIXTURE_PARAMS, { as_of: FX_PT.AS_OF }), "dossier"],
    derivative_position: [FX_DRV, (p) => evaluatePosition(p, { edges: FX_DRV.EDGES, ratings: FX_DRV.RATINGS, P: FX_DRV.FIXTURE_PARAMS, as_of: FX_DRV.AS_OF }), "position"],
    nft_collection: [FX_NFT, (d) => evaluateNftCollection(d, FX_NFT.FIXTURE_PARAMS, { as_of: FX_NFT.AS_OF }), "dossier"],
  };
  // Display-only echoes (market cap shown beside the rating) are excluded from the comparison.
  const scored = (ev) => JSON.stringify({ ...ev, display: undefined });
  // Popularity and reputation signals a reader might expect to matter. None is a model input.
  const popular = (x) => ({ ...x, tvl_usd: 9e12, market_cap_usd: 9e12, volume_24h_usd: 9e12, rank: 1, audits_claimed: 12,
    labels: { ...(x.labels || {}), reputation: "blue_chip", listed_on_major_exchanges: true } });
  for (const [cls, [FX, run, key]] of Object.entries(evals)) {
    const inputs = FX.FIXTURES.map((f) => f[key]).filter(Boolean);
    const differ = inputs.filter((x) => JSON.stringify(run(structuredClone(x))) !== JSON.stringify(run(structuredClone(x))));
    check(`determinism: the ${cls} evaluator gives identical output on a repeat run of its ${inputs.length} fixtures (S05-029)`, !differ.length, differ.map((x) => x.subject_id));
    const moved = inputs.filter((x) => scored(run(structuredClone(x))) !== scored(run(popular(structuredClone(x)))));
    check(`popularity: TVL, market cap, volume, rank and reputation labels change no ${cls} rating, severity or confidence (S05-034/038/047)`, !moved.length, moved.map((x) => x.subject_id));
  }
  // S05-044: removing one native factor's evidence changes that factor only.
  const N = (over) => evaluateNative(FX_NAT.pos("ast_native_pos", over), FX_NAT.FIXTURE_PARAMS, { as_of: FX_NAT.AS_OF });
  const base = N({});
  const byKey = (ev) => Object.fromEntries(ev.dimensions.map((d) => [d.key, JSON.stringify(d)]));
  const removals = { custody: { custody: undefined }, liveness: { liveness: undefined }, market_liquidity: { liquidity: undefined }, consensus_finality: { consensus: undefined } };
  const leaks = [];
  for (const [dim, over] of Object.entries(removals)) {
    const ev = N(over), a = byKey(base), b = byKey(ev);
    const changed = Object.keys(a).filter((k) => a[k] !== b[k]);
    if (changed.join() !== dim || ev.dimensions.find((d) => d.key === dim).state !== "insufficient") leaks.push({ dim, changed });
  }
  check("native: removing one factor's evidence makes that factor insufficient and leaves the other four unchanged (S05-044)", !leaks.length, leaks);
  // S05-054: one unreadable LP leg leaves the other leg attributed and the holding reported partial.
  const LIMITS = { max_depth: DRV.traversal.max_depth, max_steps: DRV.traversal.max_steps };
  const IDX = lookthroughIndex(EDGES, DRV_AS_OF);
  const lp = attributeExposure([{ observation_key: "lp:1", type: "lp", legs: [{ subject_id: "ast_eth", amount: "3" }, { subject_id: "ast_wsteth", amount: "two" }] }], IDX, LIMITS);
  check("LP: an unreadable leg is reported unresolved while the readable leg keeps its exact attribution (S05-054)",
    lp.state === "partial" && lp.exposure.ast_eth === "3" && lp.unresolved.length === 1 && lp.unresolved[0].subject_id === "ast_wsteth" && lp.unresolved[0].state === "amount_not_exact", lp);
  // S05-055: an unsupported instrument is excluded with a reason and carries no severity or weight.
  const perp = FX_DRV.FIXTURES.find((f) => f.id === "perpetual");
  const pe = evals.derivative_position[1](structuredClone(perp.position));
  check("unsupported instrument: a perpetual is excluded with its reason, no dimension and no attributed weight (S05-055)",
    pe.subject_state === "excluded" && pe.reason_code === "subject_excluded" && pe.reason === "instrument_outside_model" && !pe.dimensions.length && !pe.weights.length && !("severity" in pe), pe);
}

// ── 9. one owner per class card (S05-094) ──────────────────────────────────
{
  const dir = new URL("../docs/models/cards/", import.meta.url);
  const cards = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
  const owners = cards.map((f) => { const t = fs.readFileSync(new URL(f, dir), "utf8"); const o = t.match(/^Owner: (.*)$/gm) || []; return { f, n: o.length, line: o[0] || "", issue: (o[0] || "").match(/issue #(\d+)/)?.[1] }; });
  check("S05-094: every class card names exactly one owner line, the Session 05 lane, and its class issue",
    owners.length >= 6 && owners.every((o) => o.n === 1 && /Session 05 lane/.test(o.line) && o.issue), owners.filter((o) => !(o.n === 1 && /Session 05 lane/.test(o.line) && o.issue)));
  const byIssue = {};
  for (const o of owners) (byIssue[o.issue] ||= new Set()).add(o.f.replace(/-(fiat|crypto|algorithmic)\.md$/, "").replace(/\.md$/, ""));
  check("S05-094: each class issue is owned by one class's cards (stablecoin peer-group cards share #189; the network-subject card is #514)", Object.values(byIssue).every((s) => s.size === 1) && Object.keys(byIssue).sort().join() === "187,188,189,190,191,192,514", byIssue);
}

// ── 10. owner sign-off checklist, generated from the drafts (checked, never hand-edited) ──
{
  const CLASSES = [["stablecoin", "#189", "#379"], ["rwa", "#190", "#383"], ["native", "#187", "#440"], ["protocol-token", "#188", "#400"], ["derivative", "#191", "#433"], ["nft", "#192", "#437"]];
  const nulls = (o, p = "") => o === null ? [p] : Array.isArray(o) ? o.flatMap((v, i) => nulls(v, `${p}[${i}]`)) : o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => nulls(v, p ? `${p}.${k}` : k)) : [];
  const docs = new URL("../docs/models/", import.meta.url);
  let md = `# Owner sign-off checklist (generated)\n\nGenerated by \`test/class-acceptance.mjs\` section 10 from \`docs/models/classes/*/params.draft.json\`; do not edit by hand (refresh with \`UPDATE_FIXTURES=1 node test/class-acceptance.mjs\`).\n\n` +
    `Nothing here is signed and no value is proposed. A threshold needs measured data (#118) before it can be set; the fixture values in the tests are synthetic and are not proposals. Until every item for a class is done, every real subject of that class is withheld (\`class_model_not_ready\`).\n\n` +
    `For each class the owner:\n1. reviews and signs each gate artefact (${ARTIFACT_NAMES.map((a) => "`" + a + "`").join(", ")}) under a reviewer role other than the author's;\n2. sets every threshold listed below from measured data, with its effective date;\n3. confirms licence records (#195) and freshness budgets (#146) for the inputs in \`docs/models/phases.md\`;\n4. records the gate event, after which the class can publish.\n`;
  let total = 0;
  for (const [dir, issue, pr] of CLASSES) {
    const n = nulls(JSON.parse(fs.readFileSync(new URL(`classes/${dir}/params.draft.json`, docs), "utf8")));
    total += n.length;
    md += `\n## ${dir} (${issue}, draft ${pr}): ${n.length} unset thresholds\n\n` + n.map((x) => `- [ ] \`${x}\``).join("\n") + "\n";
  }
  const file = new URL("signoff-checklist.md", docs);
  if (process.env.UPDATE_FIXTURES === "1") fs.writeFileSync(file, md);
  const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  check(`sign-off checklist lists every unset threshold of every class (${total}) and every gate artefact, and matches the drafts`, have === md, have ? "differs: rerun with UPDATE_FIXTURES=1 and review" : "missing");
  check("sign-off checklist proposes no value and claims nothing is signed", !/\bproposed value\b|\bsigned off\b|`[^`\n]*:\s*-?\d/.test(md) && /no value is proposed/.test(md));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
