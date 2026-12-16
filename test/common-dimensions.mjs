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
import * as F from "./fixtures/common-dimensions/fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = fs.readFileSync(path.join(root, "docs/models/common-dimensions.md"), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const close = (a, b, eps = 1e-12) => Math.abs(a - b) <= eps;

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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
