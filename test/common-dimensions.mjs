/* Common asset risk dimensions (#177): reference features reproduce independently computed
 * fixture values; spec and registry agree; no M1 feature needs an owned node; class mappings.
 * Standalone: `node test/common-dimensions.mjs`.
 */
import { toChecksumAddress } from "../worker/lib/ids.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMON_DIMENSIONS, FEATURES, AVAILABILITY, CLASS_MAPPINGS, DIMENSION_STATES,
  exitCostOrderBook, exitCostConstantProduct, liquidityAtLadder, realizedVolatility, maxDrawdown, maxPegDeviation,
  topNShare, governanceFacets, dependencyList, observationQuality,
} from "../worker/lib/common-dimensions.js";
import { DIMENSION_KEYS } from "../worker/lib/quantity.js";
import { buildReturnSeries, seriesVolatility, seriesDrawdown, FLAGS as MQ_FLAGS } from "../worker/lib/return-series.js";
import * as F from "./fixtures/common-dimensions/fixtures.mjs";
import {
  LEVELS, ATTRIBUTION_METHODS, measureConcentration, concentrationOutputProblems, attributionProblems,
  topNSum, largestShare, hhi as hhiOf, effectiveNumber,
  thresholdCount,
} from "../worker/lib/concentration.js";
import { topShare as nativeTopShare } from "../worker/lib/class-native.js";
import { operatorConcentration } from "../worker/lib/class-derivative.js";
import { holderConcentration } from "../worker/lib/class-nft.js";
import * as K from "./fixtures/concentration/fixtures.mjs";
import { FIXTURES as NATIVE_FIXTURES } from "./fixtures/class-native/networks.mjs";
import { F as DERIV } from "./fixtures/class-derivative/positions.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = fs.readFileSync(path.join(root, "docs/models/common-dimensions.md"), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const close = (a, b, eps = 1e-12) => Math.abs(a - b) <= eps;
const round12 = (x) => Math.round(x * 1e12) / 1e12;

// ── 1. liquidity ────────────────────────────────────────────────────────────
{
  const ob = exitCostOrderBook(F.BOOK, F.LADDER);
  check("order book: exit cost at four ladder sizes matches the hand-computed fixture", JSON.stringify(ob.steps) === JSON.stringify(F.BOOK_EXPECT), ob.steps);
  const pool = exitCostConstantProduct(F.POOL, F.LADDER);
  check("constant-product pool, no fee: 10,000 costs exactly 1/101 (99.0099… bps)", close(pool.steps[3].cost_bps, F.POOL_EXPECT_10000_BPS, 1e-6), pool.steps[3]);
  const fee = exitCostConstantProduct(F.POOL_FEE, F.LADDER);
  check("constant-product pool, 0.3% fee: matches the independent value", close(fee.steps[3].cost_bps, F.POOL_FEE_EXPECT_10000_BPS, 1e-6), fee.steps[3]);
  check("pool cost rises with size", pool.steps.every((s, i) => !i || s.cost_bps > pool.steps[i - 1].cost_bps));
  const agg = liquidityAtLadder([ob, pool], F.LADDER);
  check("liquidity dimension: best venue per size, coverage stated, depth-limited size still quoted by the pool",
    agg.venue_coverage === 2 && agg.steps[0].best_cost_bps === Math.min(100, pool.steps[0].cost_bps) && agg.steps[3].venues_quoting === 1, agg);
  check("at least three ladder sizes are required", exitCostOrderBook(F.BOOK, [500, 1000]).reason === "ladder_too_short" && liquidityAtLadder([ob], [1, 2]).reason === "ladder_too_short");
  check("a non-increasing ladder is refused", exitCostConstantProduct(F.POOL, [500, 500, 1000]).reason === "ladder_not_increasing");
  check("TVL or market cap alone is refused: depth required", liquidityAtLadder({ tvl: 5e9, market_cap: 1e10 }, F.LADDER).reason === "depth_required"
    && exitCostOrderBook({ mid: 1, bids: [] }, F.LADDER).reason === "depth_required");
  check("no usable venue → insufficient, not a mid value", liquidityAtLadder([], F.LADDER).state === "insufficient");
}

// ── 2. volatility and drawdown ──────────────────────────────────────────────
{
  const v = realizedVolatility(F.VOL_PRICES, { periods_per_year: 365 });
  check("realized volatility matches the Python value to 1e-12", close(v.realized_volatility, F.VOL_EXPECT), v);
  check("realized volatility needs three prices", realizedVolatility([1, 2], { periods_per_year: 365 }).state === "insufficient");
  const d = maxDrawdown(F.DD_PRICES);
  check("max drawdown 0.5 from index 3 to 4 (not the earlier 0.25)", d.max_drawdown === F.DD_EXPECT.max_drawdown && d.peak_index === 3 && d.trough_index === 4, d);
  check("pegged: max deviation from the reference is 0.03", maxPegDeviation(F.PEG_PRICES, 1).max_peg_deviation === F.PEG_EXPECT);
  check("no reference → insufficient", maxPegDeviation(F.PEG_PRICES, undefined).state === "insufficient");
}

// ── 2b. volatility and drawdown over a return series (#512) ─────────────────
{
  // Limits for this fixture only (the shape test/return-series.mjs uses);
  // shipped limits stay null and the builder would call the series insufficient.
  const CFG = { version: "market-quality-config/fixture", change_ref: "test/common-dimensions.mjs fixture (not a production limit)",
    limits: { repeated_stale_max_repeats: null, thin_liquidity_min_volume: null, inflated_volume_max_turnover: null,
      cross_source_max_deviation: null, cross_source_min_agreeing: null, min_points: 3 } };
  const H = 3600_000, T0 = Date.UTC(2026, 11, 1);
  const at = (i) => new Date(T0 + i * H).toISOString();
  const obs = (vals, subject = () => "asset:a") => vals.map((v, i) => v === null ? null : ({ observation_id: `o${i}`, subject_id: subject(i), source_id: "src:p",
    observed_at: new Date(T0 + i * H + 300_000).toISOString(), value_text: String(v) })).filter(Boolean);
  const spec = (n, extra = {}) => ({ subject_id: "asset:a", primary_source: "src:p", window_start: at(0), window_end: at(n - 1), interval_seconds: 3600, lifecycle_edges: [], config: CFG, ...extra });
  const P = { periods_per_year: 8760 };

  // (1) gap-free: the dimension equals the series feature and the bare-array reference.
  const prices = [100, 104, 99, 101, 97, 103];
  const s = buildReturnSeries(spec(prices.length), obs(prices));
  const v = realizedVolatility(s, P), sv = seriesVolatility(s, P), av = realizedVolatility(prices, P);
  const d = maxDrawdown(s), sd = seriesDrawdown(s), ad = maxDrawdown(prices);
  check("series: realized_volatility on a gap-free builder series equals seriesVolatility and the bare-array value (1e-12)",
    v.state === "assessed" && v.realized_volatility === sv.realized_volatility && close(v.realized_volatility, av.realized_volatility) && v.returns === av.returns && v.lineage.gaps.intervals === 0, { v, av });
  check("series: max_drawdown on a gap-free builder series equals seriesDrawdown and the bare-array value (1e-12)",
    d.state === "assessed" && d.max_drawdown === sd.max_drawdown && close(d.max_drawdown, ad.max_drawdown)
    && d.peak_at === at(ad.peak_index) && d.trough_at === at(ad.trough_index) && d.spans_gap === false, { d, ad });

  // (2) outage gap: reported in lineage, and no return or drawdown bridges it.
  const gapped = [100, 102, null, null, 95, 97, 96, 99];
  const g = buildReturnSeries(spec(gapped.length), obs(gapped));
  const gv = realizedVolatility(g, P), gd = maxDrawdown(g);
  const bridged = realizedVolatility(gapped.filter((x) => x !== null), P);
  const adjacentOnly = Math.sqrt(((r) => { const m = r.reduce((a, x) => a + x, 0) / r.length; return r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1); })(
    [[100, 102], [95, 97], [97, 96], [96, 99]].map(([a, b]) => Math.log(b / a)))) * Math.sqrt(8760);
  check("series: an outage gap is reported (venue_outage_gap, 2 intervals in one run) and volatility uses adjacent returns only",
    gv.state === "assessed" && gv.returns === 4 && gv.lineage.gaps.intervals === 2 && gv.lineage.gaps.runs === 1
    && g.points.filter((p) => p.state === "gap").every((p) => p.flags.includes(MQ_FLAGS.VENUE_OUTAGE_GAP))
    && close(gv.realized_volatility, adjacentOnly) && !close(gv.realized_volatility, bridged.realized_volatility), { gv, bridged, adjacentOnly });
  check("series: drawdown across the gap is reported as spanning it, from observed prices only",
    gd.state === "assessed" && close(gd.max_drawdown, (102 - 95) / 102) && gd.spans_gap === true && gd.lineage.gaps.intervals === 2, gd);

  // Redenomination: 1 old = 100 new at interval 3. Old prints are divided by the
  // ratio, so the edge makes no return; the bare array sees a 99% fall.
  const redenom = [10000, 10100, 10200, 103, 104, 105];
  const edge = [{ id: "e1", kind: "redenominated_to", from: "asset:a", to: "asset:b", ratio: "100", effective_at: at(3) }];
  const r = buildReturnSeries(spec(redenom.length, { lifecycle_edges: edge }), obs(redenom, (i) => (i < 3 ? "asset:a" : "asset:b")));
  const rv = realizedVolatility(r, P), rd = maxDrawdown(r);
  check("series: a redenomination produces no artificial return (drawdown 0, volatility equals the rescaled prices')",
    rv.state === "assessed" && rd.state === "assessed" && rd.max_drawdown === 0 && rv.lineage.applied_edges.join() === "e1"
    && close(rv.realized_volatility, realizedVolatility([100, 101, 102, 103, 104, 105], P).realized_volatility) && maxDrawdown(redenom).max_drawdown > 0.98, { rv, rd });

  // (3) bare arrays unchanged; a hand-made object is refused, never computed.
  check("series: bare-array calls keep their reference results",
    close(realizedVolatility(F.VOL_PRICES, { periods_per_year: 365 }).realized_volatility, F.VOL_EXPECT)
    && maxDrawdown(F.DD_PRICES).peak_index === 3 && !("lineage" in maxDrawdown(F.DD_PRICES)) && !("lineage" in realizedVolatility(prices, P)));
  const forged = { ...s };
  check("series: an object not returned by buildReturnSeries is insufficient, never computed",
    realizedVolatility(forged, P).reason === "series_not_from_builder" && maxDrawdown(forged).reason === "series_not_from_builder");
  check("series: with the shipped (null) limits the series is insufficient and no value is given",
    realizedVolatility(buildReturnSeries({ ...spec(prices.length), config: undefined }, obs(prices)), P).state === "insufficient");
}

// ── 3. concentration ────────────────────────────────────────────────────────
{
  const E = { chain_namespace: F.HOLDER_CHAIN, checksum: toChecksumAddress };
  const c = topNShare(F.HOLDERS, { n: 2, excluded: F.HOLDER_EXCLUSIONS, ...E });
  check("top-2 holder share 0.7 after excluding the custodial address (eip155: case-insensitive)", c.share === F.HOLDER_EXPECT && c.holders === 4 && c.excluded[0].reason === "custodial" && c.address_policy === "eip155", c);
  check("top-1 share: 0.4 with the custodial exclusion, 0.5 without it (the exclusion is applied)",
    topNShare(F.HOLDERS, { n: 1, excluded: F.HOLDER_EXCLUSIONS, ...E }).share === 0.4 && topNShare(F.HOLDERS, { n: 1, ...E }).share === 0.5);
  check("exclusion without a reason is refused", topNShare(F.HOLDERS, { n: 2, excluded: [{ address: F.HOLDERS[1].address }], ...E }).reason === "exclusion_without_reason");
  {
    const lp = topNShare(F.LP_POSITIONS, { n: 2, excluded: F.LP_EXCLUSIONS, ...E });
    check("#177 top-2 LP share 0.875 after excluding a router contract; 0.85 without the exclusion",
      lp.state === "assessed" && lp.share === F.LP_EXPECT && lp.excluded[0].reason === "contract" && topNShare(F.LP_POSITIONS, { n: 2, ...E }).share === 0.85, lp);
    const f = FEATURES.find((x) => x.key === "top_n_lp_share");
    check("#177 top_n_lp_share is a concentration feature computed by topNShare, not collected (M2)",
      f && f.dimension === "concentration" && /topNShare/.test(f.formula) && f.availability === "M2-external" && f.needs_own_node === false);
  }
  check("fewer holders than n → insufficient", topNShare(F.HOLDERS.slice(0, 2), { n: 3, excluded: F.HOLDER_EXCLUSIONS, ...E }).state === "insufficient");
  // #621: an observation dated after as_of is not known yet; a negative age is not fresh.
  {
    const now = "2026-11-30T00:00:00.000Z", h = (n) => new Date(Date.parse(now) + n * 3600e3).toISOString();
    const P = { as_of: now, max_age_seconds: 6 * 3600, max_spread: 0.01, min_sources: 2 };
    const obs = [{ value: 1.001, source: "s_a", as_of: h(-1) }, { value: 0.999, source: "s_b", as_of: h(-2) }];
    const withFuture = observationQuality([...obs, { value: 1.2, source: "s_c", as_of: h(3) }], P);
    check("#621: a future-dated observation is ignored (state and source count unchanged)",
      JSON.stringify({ ...withFuture, future_observations: undefined }) === JSON.stringify(observationQuality(obs, P)), withFuture);
    check("#621: only-future observations are insufficient, not stale or fresh", observationQuality([{ value: 1, source: "s_a", as_of: h(1) }], P).state === "insufficient");
  }
  // Address policy by chain (docs/data-contracts/identifiers.md; #621).
  const lower = "0x" + "ab".repeat(20), checksum = toChecksumAddress(lower);
  const split = [{ address: lower, amount: 400 }, { address: checksum, amount: 400 }, { address: "0x" + "12".repeat(20), amount: 100 }, { address: "0x" + "34".repeat(20), amount: 100 }];
  const sp = topNShare(split, { n: 1, ...E });
  check("eip155: one holder in two spellings (lower and EIP-55) is one holder, not two", sp.state === "assessed" && sp.holders === 3 && sp.share === 0.666666666667, sp);
  check("eip155: two spellings with different balances are refused, never summed",
    topNShare([{ address: lower, amount: 400 }, { address: checksum, amount: 300 }], { n: 1, ...E }).reason === "conflicting_balances_for_one_holder");
  const typo = checksum.slice(0, 3) + (checksum[3] === checksum[3].toLowerCase() ? checksum[3].toUpperCase() : checksum[3].toLowerCase()) + checksum.slice(4);
  check("eip155: a mixed-case spelling with a bad checksum is refused", topNShare([{ address: typo, amount: 1 }], { n: 1, ...E }).reason === "address_not_valid_for_chain");
  check("eip155: without a checksum speller a mixed-case address is refused, not guessed",
    topNShare([{ address: checksum, amount: 1 }], { n: 1, chain_namespace: "eip155" }).reason === "address_not_valid_for_chain");
  const sol = [{ address: "So1anaHolderAbc", amount: 300 }, { address: "so1anaholderabc", amount: 200 }, { address: "Other1", amount: 100 }];
  check("solana: base58 is case-sensitive, so case variants are distinct holders and exclusions never fold",
    topNShare(sol, { n: 1, chain_namespace: "solana" }).holders === 3 && topNShare(sol, { n: 1, chain_namespace: "solana", excluded: [{ address: "SO1ANAHOLDERABC", reason: "custodial" }] }).holders === 3);
  check("no chain stated: nothing is folded (exact match) and the policy is reported",
    topNShare(F.HOLDERS, { n: 2, excluded: F.HOLDER_EXCLUSIONS }).address_policy === "exact_unspecified_chain" && topNShare(F.HOLDERS, { n: 2, excluded: F.HOLDER_EXCLUSIONS }).holders === 5);
}

// ── 4. governance ───────────────────────────────────────────────────────────
{
  const g = governanceFacets({ controls: F.CONTROLS });
  check("control facets: list, minimum delay 0, EOA-controlled facets named",
    JSON.stringify(g.facets) === '["mint","pause","upgrade"]' && g.min_change_delay_seconds === 0 && JSON.stringify(g.eoa_controlled_facets) === '["pause"]', g);
  const none = governanceFacets({ controls: [], immutable_verified: true });
  check("no controls (verified) → not_applicable with reason, no value", none.state === "not_applicable" && none.reason === "no_admin_controls" && !("min_change_delay_seconds" in none));
  check("empty controls without verification → insufficient (not best score)", governanceFacets({ controls: [] }).state === "insufficient");
  check("controls not read → insufficient", governanceFacets({}).state === "insufficient");
  check("unclassified holder type → insufficient", governanceFacets({ controls: [{ facet: "upgrade", holder_type: "someone", delay_seconds: 0 }] }).reason === "control_unclassified");
}

// ── 5. dependencies and 6. data quality ─────────────────────────────────────
{
  const d = dependencyList(F.DEPS);
  check("dependency list grouped by type; two oracle dependencies", d.count === 4 && d.price_dependency_count === 2 && d.by_type.bridge[0] === "bridge_a", d);
  check("untyped or unsourced dependency → insufficient", dependencyList([{ id: "x", type: "friend", source: "s", as_of: "2026-01-01" }]).state === "insufficient"
    && dependencyList([{ id: "x", type: "bridge" }]).state === "insufficient");
  const q = observationQuality(F.OBS_DISAGREE, F.OBS_PARAMS);
  check("two sources 5% apart with a 2% limit → conflicting; feeds confidence, carries no severity",
    q.state === "conflicting" && q.spread === 0.05 && q.source_count === 2 && q.feeds === "confidence" && !("severity" in q), q);
  check("observations older than the limit → stale", observationQuality(F.OBS_DISAGREE, { ...F.OBS_PARAMS, as_of: "2026-12-11T00:00:00.000Z" }).state === "stale");
  const spreadOf = (...values) => observationQuality(values.map((value, i) => ({ ...F.OBS_DISAGREE[0], source: `s_${i}`, value })), F.OBS_PARAMS);
  check("sources that disagree in sign, or about zero, conflict and give no spread",
    [[-1, 5], [5, -1], [0, 5], [-5, 0], [5e-324, 1e308]].every((v) => { const r = spreadOf(...v); return r.state === "conflicting" && r.spread === null; }), spreadOf(-1, 5));
  check("equal readings have no spread, also at zero and below; two negative ones are compared by size",
    [0, -3].every((v) => { const r = spreadOf(v, v); return r.state === "assessed" && r.spread === 0; }) && spreadOf(-2, -4).spread === 1, spreadOf(0, 0));
  check("amounts and reserves outside the number range give no figure",
    topNShare([1e308, 1e308, 1].map((amount, i) => ({ address: `h${i}`, amount })), { n: 1 }).reason === "share_not_computable"
    && exitCostConstantProduct({ reserve_base: 1e-300, reserve_quote: 1e300 }, [1, 2, 3]).reason === "cost_not_computable"
    && maxPegDeviation([1], 5e-324).reason === "deviation_not_computable");
  check("one source with a minimum of two → insufficient", observationQuality(F.OBS_DISAGREE.slice(0, 1), F.OBS_PARAMS).state === "insufficient");
  check("unset limits → insufficient", observationQuality(F.OBS_DISAGREE, { as_of: F.AS_OF }).reason === "parameters_unset");
}

// ── 7. registry, spec and mapping agree ─────────────────────────────────────
{
  check("six dimensions; quantity.js re-exports the same keys", COMMON_DIMENSIONS.length === 6 && DIMENSION_KEYS === COMMON_DIMENSIONS);
  check("every dimension has at least one feature", COMMON_DIMENSIONS.every((d) => FEATURES.some((f) => f.dimension === d)));
  check("every feature has unit, window, sources, formula, availability tag; staleness limit null until measured",
    FEATURES.every((f) => f.unit && f.window && f.sources.length && f.formula && AVAILABILITY.includes(f.availability) && f.staleness_limit_seconds === null));
  check("no M1 feature needs an owner-operated node", FEATURES.filter((f) => f.availability === "M1-external").every((f) => f.needs_own_node === false && f.sources.some((s) => s !== "node_rpc")));
  const section = (key) => { const i = DOC.indexOf("#### `" + key + "`"); if (i < 0) return null; const rest = DOC.slice(i + 1); const j = rest.search(/\n#{2,4} /); return j < 0 ? rest : rest.slice(0, j); };
  for (const f of FEATURES) {
    const s = section(f.key);
    const fields = ["Formula:", "Unit:", "Window:", "Required observations:", "Sources:", "Staleness limit:", "Failure mode:", "Availability:", "Collected today: no"];
    check(`spec: ${f.key} has every field, its availability tag matches, collected today: no`,
      s && fields.every((x) => s.includes(x)) && s.includes(`Availability: ${f.availability}.`) && f.sources.every((x) => s.includes(x)), fields.filter((x) => !s?.includes(x)));
  }
  check("spec lists the five dimension states and says insufficient never defaults to a mid value",
    DIMENSION_STATES.every((x) => DOC.includes("`" + x + "`")) && /never defaults to a mid value/.test(DOC));
  check("#177 spec states a horizon rule: backward-looking windows, no forecast", /\*\*Horizon\.\*\*/.test(DOC) && /never forward/.test(DOC) && /No dimension is a forecast/.test(DOC));
  check("spec claims no collection today", /No feature on this page is collected by a running job today/.test(DOC) && !/Collected today: yes/.test(DOC));
  const tracks = ["stablecoin", "rwa", "native_crypto", "protocol_token", "derivative_position", "nft_collection"];
  check("every class track has a mapping entry", tracks.every((t) => t in CLASS_MAPPINGS));
  const all = Object.values(CLASS_MAPPINGS).flatMap((m) => Object.values(m.factors));
  check("every mapped factor targets a common key or is class-specific with a justification",
    all.every((x) => COMMON_DIMENSIONS.includes(x.maps_to) || (x.maps_to === "class_specific" && x.justification?.length >= 30)));
  check("every class track names its draft and maps at least four factors",
    tracks.every((t) => /^PR #\d+$/.test(CLASS_MAPPINGS[t].draft || "") && Object.keys(CLASS_MAPPINGS[t].factors).length >= 4), tracks.map((t) => [t, CLASS_MAPPINGS[t].draft]));
  check("every common key is used by at least one class (no orphan dimension)",
    COMMON_DIMENSIONS.every((k) => all.some((x) => x.maps_to === k)), COMMON_DIMENSIONS.filter((k) => !all.some((x) => x.maps_to === k)));
  check("spec's class-mapping table names every mapped factor", Object.values(CLASS_MAPPINGS).every((m) => Object.keys(m.factors).every((k) => DOC.includes(`| ${k} |`))));
  const rowMismatch = Object.entries(CLASS_MAPPINGS).flatMap(([c, m]) => Object.entries(m.factors).filter(([k, f]) => !DOC.includes(`| ${k} | ${f.maps_to.replace("class_specific", "class-specific")} |`)).map(([k, f]) => `${c}.${k}→${f.maps_to}`));
  check("spec's class-mapping table states the same common key as the code for every factor", !rowMismatch.length, rowMismatch);
}

// ── 8. shared concentration library and dated attribution (#513) ────────────
{
  const E = { chain_namespace: "eip155", checksum: toChecksumAddress };
  const ent = (holdings, attributions, extra = {}) => measureConcentration(holdings, { level: "entity", n: 1, q: 0.5, as_of: K.BEFORE, network: K.NET, attributions, min_confidence: "medium", ...E, ...extra });
  const IND = "unattributed_independent", ONE = "unattributed_one_entity";

  // three keys → one entity
  const a = measureConcentration(K.THREE_KEYS, { level: "address", n: 1, q: 0.5, ...E });
  const e = ent(K.THREE_KEYS, K.THREE_KEYS_ATTRIBUTIONS);
  check("#513 three keys: address level reproduces the hand-computed top-1, HHI, threshold count and unit count",
    a.metrics[IND].top_n_share === K.THREE_KEYS_EXPECT.address.top1 && a.metrics[IND].hhi === K.THREE_KEYS_EXPECT.address.hhi &&
    a.metrics[IND].threshold_count === 3 && thresholdCount(Array(10).fill(0.1), 0.3) === 4 && thresholdCount(Array(10).fill(1), 0.3) === 4 && thresholdCount(Array(10).fill(1), 0.29) === 3 && a.metrics[IND].units === 6 && a.unattributed_share === 0, a.metrics);
  check("#513 three keys: entity level reproduces the hand-computed top-1, HHI, threshold count, Gini and effective number",
    e.state === "assessed" && e.metrics[IND].top_n_share === K.THREE_KEYS_EXPECT.entity.top1 && e.metrics[IND].hhi === K.THREE_KEYS_EXPECT.entity.hhi &&
    e.metrics[IND].threshold_count === 2 && e.metrics[IND].units === 4 && e.metrics[IND].gini === K.THREE_KEYS_EXPECT.entity.gini &&
    close(e.metrics[IND].effective_number, 1 / K.THREE_KEYS_EXPECT.entity.hhi) && e.unattributed_share === 0, e.metrics);
  check("#513 three keys: entity-level concentration is strictly higher than address-level (top-1 and HHI)",
    e.metrics[IND].top_n_share > a.metrics[IND].top_n_share && e.metrics[IND].hhi > a.metrics[IND].hhi);
  check("#513 three keys: the upper-case spelling of a key folds to the lower-case attribution (holderKey, eip155)",
    e.groups[0].unit === "ent_a" && e.groups[0].members.length === 3 && e.groups[0].members.every((m) => m === m.toLowerCase()), e.groups[0]);
  check("#513 every output names its level and unattributed share", concentrationOutputProblems(a).length === 0 && concentrationOutputProblems(e).length === 0 && a.level === "address" && e.level === "entity");
  const { level: _l, ...noLevel } = e; const { unattributed_share: _u, ...noUnattr } = e;
  check("#513 an output without its level or its unattributed share is rejected",
    concentrationOutputProblems(noLevel).includes("level_missing") && concentrationOutputProblems(noUnattr).includes("unattributed_share_missing"));
  const withWeight = (weight, level = "address") => measureConcentration([...K.THREE_KEYS.slice(1), { ...K.THREE_KEYS[0], weight }], { level, n: 1, as_of: K.BEFORE, network: K.NET, min_confidence: "medium", ...E });
  check("#513 a participant whose weight cannot be read withholds the measurement at both levels; it may be the largest",
    [null, undefined, -1, NaN, "900"].every((w) => ["address", "entity"].every((l) => withWeight(w, l).reason === "weight_unreadable")) && withWeight(0).state === "assessed", withWeight(null));
  check("#513 weights whose sum leaves the number range give no figure", measureConcentration([1, 2].map((i) => ({ participant: `k${i}`, weight: 1.7e308 })), { level: "address", n: 1 }).reason === "weight_not_computable");
  check("#513 a measurement without a stated level is refused", measureConcentration(K.THREE_KEYS, { n: 1, ...E }).reason === "level_not_stated");

  // Corroborating sources do not create additional holdings. Keep both evidence records.
  const corroboration = { ...K.THREE_KEYS_ATTRIBUTIONS[0], attribution_id: "corroboration-fixture", source: "fixture:second-source" };
  const corroborated = ent(K.THREE_KEYS, [...K.THREE_KEYS_ATTRIBUTIONS, corroboration]);
  check("#513 corroboration preserves both concentration scenarios and the once-counted denominator",
    JSON.stringify(corroborated.metrics) === JSON.stringify(e.metrics) &&
    JSON.stringify(corroborated.denominator) === JSON.stringify(e.denominator) &&
    corroborated.groups.reduce((sum, g) => sum + g.weight, 0) === e.denominator.total_weight, corroborated.metrics);
  const group = corroborated.groups.find((g) => g.unit === corroboration.entity_id);
  check("#513 corroboration retains both source references but one member and its weight",
    group.members.length === new Set(group.members).size &&
    group.attributions.some((r) => r.attribution_id === corroboration.attribution_id && r.source === corroboration.source) &&
    group.attributions.some((r) => r.attribution_id === K.THREE_KEYS_ATTRIBUTIONS[0].attribution_id), group);
  const replay = ent(K.THREE_KEYS, [...K.THREE_KEYS_ATTRIBUTIONS, K.THREE_KEYS_ATTRIBUTIONS[0]]);
  check("#513 repeated evidence also conserves weight",
    JSON.stringify(replay.metrics) === JSON.stringify(e.metrics) &&
    replay.groups.reduce((sum, g) => sum + g.weight, 0) === e.denominator.total_weight, replay.metrics);
  check("#513 corroboration is order-independent",
    JSON.stringify(corroborated) === JSON.stringify(ent(K.permute(K.THREE_KEYS), K.permute([...K.THREE_KEYS_ATTRIBUTIONS, corroboration]))));

  // large unattributed share → both bounds
  const big = ent(K.LARGE_UNATTRIBUTED, K.LARGE_UNATTRIBUTED_ATTRIBUTIONS);
  check("#513 large unattributed share: kept as its own bucket (0.6), not merged into the largest holder, not dropped",
    big.unattributed_share === K.LARGE_UNATTRIBUTED_EXPECT.unattributed_share && big.unattributed.length === 4 && big.unattributed.every((u) => u.reason === "no_attribution") &&
    big.groups.length === 1 && big.groups[0].weight === 40 && big.denominator.total_weight === 100, big);
  check("#513 large unattributed share: both bounds reported (independent 0.4 / 0.25; one entity 0.6 / 0.52)",
    big.metrics[IND].top_n_share === K.LARGE_UNATTRIBUTED_EXPECT.independent.top1 && big.metrics[IND].hhi === round12(K.LARGE_UNATTRIBUTED_EXPECT.independent.hhi) &&
    big.metrics[ONE].top_n_share === K.LARGE_UNATTRIBUTED_EXPECT.one_entity.top1 && big.metrics[ONE].hhi === round12(K.LARGE_UNATTRIBUTED_EXPECT.one_entity.hhi), big.metrics);
  check("#513 partial only against a stated limit; no limit stated → assessed with the share reported",
    big.state === "assessed" && ent(K.LARGE_UNATTRIBUTED, K.LARGE_UNATTRIBUTED_ATTRIBUTIONS, { max_unattributed_share: 0.5 }).state === "partial");

  // conflicting sources
  const cf = ent(K.CONFLICT_HOLDINGS, K.CONFLICT_ATTRIBUTIONS);
  check("#513 two sources attributing one key to different entities → conflicting; the key's weight stays unattributed with both candidates",
    cf.state === "conflicting" && cf.unattributed.length === 1 && cf.unattributed[0].reason === "conflicting_attribution" &&
    JSON.stringify(cf.unattributed[0].candidate_entities) === JSON.stringify(["ent_a", "ent_z"]) && cf.unattributed_share === 0.5, cf);

  // expiring attribution (as-of before and after T_END)
  const before = ent(K.EXPIRING_HOLDINGS, K.EXPIRING_ATTRIBUTIONS, { as_of: K.BEFORE });
  const after = ent(K.EXPIRING_HOLDINGS, K.EXPIRING_ATTRIBUTIONS, { as_of: K.AFTER });
  const atEnd = ent(K.EXPIRING_HOLDINGS, K.EXPIRING_ATTRIBUTIONS, { as_of: K.T_END });
  check("#513 expired attribution: before T it applies (ent_a 0.6, nothing unattributed)",
    before.groups[0].unit === "ent_a" && before.groups[0].share === 0.6 && before.unattributed_share === 0, before.groups);
  check("#513 expired attribution: at and after T it does not apply; the weight is unattributed as not_valid_at_as_of",
    [after, atEnd].every((r) => r.unattributed_share === 0.6 && r.unattributed.every((u) => u.reason === "not_valid_at_as_of") && r.groups.length === 1 && r.groups[0].unit === "ent_b"), after);
  check("#513 expired attribution: the one-entity bound still shows the possible 0.6 holder; the independent bound does not invent it",
    after.metrics[ONE].top_n_share === 0.6 && after.metrics[IND].top_n_share === 0.4, after.metrics);
  check("#513 an attribution not yet valid at as_of does not apply",
    ent(K.EXPIRING_HOLDINGS, K.EXPIRING_ATTRIBUTIONS, { as_of: "2025-12-31T23:59:59.000Z" }).unattributed_share === 1);

  // low confidence and inferred
  const low = ent(K.LOW_CONF_HOLDINGS, K.LOW_CONF_ATTRIBUTIONS);
  check("#513 low-confidence attribution below the stated floor is unattributed (below_confidence_floor), never merged",
    low.unattributed_share === 0.6 && low.unattributed.every((u) => u.reason === "below_confidence_floor") && !low.groups.some((g) => g.unit === "ent_a"), low);
  check("#513 the same attribution applies when the consumer's floor is low",
    ent(K.LOW_CONF_HOLDINGS, K.LOW_CONF_ATTRIBUTIONS, { min_confidence: "low" }).groups[0].unit === "ent_a");
  check("#513 no confidence floor stated above address level → insufficient (no default floor)",
    ent(K.LOW_CONF_HOLDINGS, K.LOW_CONF_ATTRIBUTIONS, { min_confidence: null }).reason === "confidence_floor_not_stated");
  const noInf = ent(K.EXPIRING_HOLDINGS, K.INFERRED_ATTRIBUTIONS, { allowed_methods: ATTRIBUTION_METHODS.filter((m) => m !== "inferred") });
  const withInf = ent(K.EXPIRING_HOLDINGS, K.INFERRED_ATTRIBUTIONS);
  check("#513 an inferred-only attribution excluded by the consumer is unattributed (method_excluded)",
    noInf.unattributed_share === 0.6 && noInf.unattributed.every((u) => u.reason === "method_excluded"), noInf);
  check("#513 an inferred attribution, when used, carries its label and method",
    withInf.groups[0].unit === "ent_a" && withInf.groups[0].attributions.every((x) => x.method === "inferred" && x.label === "inferred (medium confidence)") &&
    concentrationOutputProblems(withInf).length === 0, withInf.groups[0]);

  // single entity
  const one = ent(K.SINGLE_HOLDINGS, K.SINGLE_ATTRIBUTIONS, { n: 1 });
  check("#513 single-entity set: top-1 1, HHI 1, effective number 1, Gini 0, entropy not defined (null)",
    one.metrics[IND].top_n_share === 1 && one.metrics[IND].hhi === 1 && one.metrics[IND].effective_number === 1 && one.metrics[IND].gini === 0 &&
    one.metrics[IND].normalized_entropy === null && one.metrics[IND].threshold_count === 1, one.metrics);

  // order permutation
  const perm = ent(K.permute(K.THREE_KEYS), K.permute(K.THREE_KEYS_ATTRIBUTIONS));
  const permBig = ent(K.permute(K.LARGE_UNATTRIBUTED, 1), K.LARGE_UNATTRIBUTED_ATTRIBUTIONS);
  const permCf = ent(K.permute(K.CONFLICT_HOLDINGS, 1), K.permute(K.CONFLICT_ATTRIBUTIONS, 1));
  check("#513 permuting holdings and attributions changes no byte of the output",
    JSON.stringify(perm) === JSON.stringify(e) && JSON.stringify(permBig) === JSON.stringify(big) && JSON.stringify(permCf) === JSON.stringify(cf));

  // contract validator
  const good = K.att(K.addr("f"), "ent_f");
  check("#513 attribution validator: a complete record passes; missing method, confidence, source or validity is refused",
    attributionProblems(good).length === 0 &&
    ["method", "confidence", "source", "valid_from"].every((f) => attributionProblems({ ...good, [f]: undefined }).length > 0) &&
    attributionProblems({ ...good, valid_to: good.valid_from }).includes("valid_to_invalid") &&
    attributionProblems({ ...good, status: "superseded" }).includes("superseded_by_mismatch"));
  check("#513 an invalid attribution record makes the measurement insufficient, never silently applied",
    ent(K.THREE_KEYS, [...K.THREE_KEYS_ATTRIBUTIONS, { ...good, method: "guess" }]).reason === "attribution_invalid");
  check("#513 a withdrawn or superseded attribution does not apply",
    ent(K.SINGLE_HOLDINGS, K.SINGLE_ATTRIBUTIONS.map((x) => ({ ...x, status: "withdrawn" }))).unattributed.every((u) => u.reason === "status_not_current"));
  check("#513 levels are address, operator, entity", JSON.stringify(LEVELS) === JSON.stringify(["address", "operator", "entity"]));

  // equivalence with the five existing helpers on their own fixtures (outputs unchanged)
  const exKeys = new Set(F.HOLDER_EXCLUSIONS.map((x) => x.address.toLowerCase()));
  const libTop = (bals, n, ex, opts) => measureConcentration(bals.filter((b) => !ex.has(b.address.toLowerCase())).map((b) => ({ participant: b.address, weight: b.amount })), { level: "address", n, ...opts }).metrics[IND].top_n_share;
  check("#513 equivalence: common-dimensions.topNShare (n=2 and n=1, with and without the exclusion; split spellings) equals the library at address level",
    libTop(F.HOLDERS, 2, exKeys, E) === topNShare(F.HOLDERS, { n: 2, excluded: F.HOLDER_EXCLUSIONS, ...E }).share &&
    libTop(F.HOLDERS, 1, exKeys, E) === topNShare(F.HOLDERS, { n: 1, excluded: F.HOLDER_EXCLUSIONS, ...E }).share &&
    libTop(F.HOLDERS, 1, new Set(), E) === topNShare(F.HOLDERS, { n: 1, ...E }).share &&
    libTop(F.HOLDERS, 2, new Set(), {}) === topNShare(F.HOLDERS, { n: 2 }).share);
  {
    const lower = "0x" + "ab".repeat(20);
    const split = [{ address: lower, amount: 400 }, { address: toChecksumAddress(lower), amount: 400 }, { address: "0x" + "12".repeat(20), amount: 100 }, { address: "0x" + "34".repeat(20), amount: 100 }];
    check("#513 equivalence: topNShare's two-spellings fixture (one holder) gives the same share in the library",
      libTop(split, 1, new Set(), E) === topNShare(split, { n: 1, ...E }).share && libTop(split, 1, new Set(), E) === 0.666666666667);
  }
  const nativeLists = []; JSON.stringify(NATIVE_FIXTURES, (k, v) => { if (k === "operator_shares") nativeLists.push(v); return v; });
  check(`#513 equivalence: class-native.topShare delegates to topNSum; identical on its test case and on ${nativeLists.length} fixture operator lists (n=1..5)`,
    nativeLists.length > 0 && nativeTopShare(K.NATIVE_HELPER_CASE.shares, K.NATIVE_HELPER_CASE.n) === 0.5 &&
    nativeLists.every((xs) => [1, 2, 3, 4, 5].every((n) => nativeTopShare(xs, n) === topNSum(xs, n))));
  const derivCases = [DERIV.slashOk.operators, DERIV.slashConcentrated.operators];
  check("#513 equivalence (not delegated): class-derivative.operatorConcentration top_share equals the library's largest share on its fixtures",
    derivCases.every((ops) => operatorConcentration(ops).top_share === largestShare(ops.map((o) => o.stake)) &&
      round12(operatorConcentration(ops).top_share) === measureConcentration(ops.map((o) => ({ participant: o.id, weight: o.stake })), { level: "address", n: 1 }).metrics[IND].top_n_share) &&
    operatorConcentration(DERIV.slashConcentrated.operators).top_share === 0.5);
  const nft = holderConcentration(K.NFT_HELPER_CASE);
  check("#513 equivalence: class-nft.holderConcentration delegates to largestShare; its fixture still gives 0.75",
    nft.top_share === 0.75 && nft.top_share === largestShare([30, 10]) && nft.items_excluded === 960 && nft.unique_holders === 2);
  check("#513 primitives: hhi and effective number agree with the measurement", hhiOf([30, 20, 15, 15]) === K.THREE_KEYS_EXPECT.entity.hhi && effectiveNumber(0.25) === 4);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
