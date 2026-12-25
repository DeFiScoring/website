/**
 * Common risk dimensions for assets (#177): keys, feature registry and pure
 * reference implementations. Specification: docs/models/common-dimensions.md.
 *
 * Nothing here is collected by a running job yet. These functions define what
 * each feature means so that class models (#113) and baselines (#118) compute
 * the same thing. They take observations as arguments and never fetch.
 *
 * Rules held here:
 *  - Liquidity is a cost at a ladder of trade sizes, from depth or pool state.
 *    Capitalization and TVL are never accepted as a substitute.
 *  - A dimension that cannot be computed is `insufficient`, never a mid value.
 *  - No governance controls is `not_applicable`, not the best value.
 *  - Our own observation quality feeds confidence and coverage, not severity.
 *  - Ladders, windows and limits are parameters of a model version (#176).
 */

import { seriesVolatility, seriesDrawdown } from './return-series.js';

export const COMMON_DIMENSIONS = Object.freeze([
  'liquidity', 'volatility_drawdown', 'concentration', 'governance', 'operational_dependencies', 'data_oracle_quality',
]);
export const DIMENSION_STATES = Object.freeze(['assessed', 'not_applicable', 'insufficient', 'stale', 'conflicting']);
export const AVAILABILITY = Object.freeze(['M1-external', 'M2-external', 'later-first-party']);
export const DEPENDENCY_TYPES = Object.freeze(['bridge', 'custodian', 'sequencer', 'upstream_protocol', 'issuer', 'oracle']);
export const CONTROL_FACETS = Object.freeze(['upgrade', 'pause', 'mint', 'freeze', 'parameter']);
export const CONTROL_HOLDERS = Object.freeze(['eoa', 'multisig', 'governance', 'timelock']);
export const EXCLUSION_REASONS = Object.freeze(['custodial', 'bridge', 'contract', 'burn', 'issuer_treasury']);
export const MIN_LADDER_STEPS = 3;

/**
 * Feature registry. Units are exact; staleness limits are null until baseline
 * measurement (#118). `needs_own_node` is false for every M1 feature.
 */
export const FEATURES = Object.freeze([
  { key: 'exit_cost_bps', dimension: 'liquidity', unit: 'basis points of mid value, per ladder size', window: 'point_in_time', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed', 'indexer'], formula: 'exitCostOrderBook / exitCostConstantProduct', staleness_limit_seconds: null },
  { key: 'venue_coverage', dimension: 'liquidity', unit: 'count of venues read', window: 'point_in_time', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed', 'indexer'], formula: 'number of venues with a usable book or pool', staleness_limit_seconds: null },
  { key: 'realized_volatility', dimension: 'volatility_drawdown', unit: 'annualized standard deviation of log returns (fraction)', window: 'parameter (e.g. P30D)', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed'], formula: 'realizedVolatility over a buildReturnSeries series (seriesVolatility, #512)', staleness_limit_seconds: null },
  { key: 'max_drawdown', dimension: 'volatility_drawdown', unit: 'fraction of running peak', window: 'parameter (e.g. P90D)', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed'], formula: 'maxDrawdown over a buildReturnSeries series (seriesDrawdown, #512)', staleness_limit_seconds: null },
  { key: 'max_peg_deviation', dimension: 'volatility_drawdown', unit: 'fraction of reference value', window: 'parameter (e.g. P7D)', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed', 'indexer'], formula: 'maxPegDeviation (pegged assets, instead of raw return)', staleness_limit_seconds: null },
  { key: 'top_n_holder_share', dimension: 'concentration', unit: 'fraction of non-excluded supply', window: 'point_in_time', availability: 'M2-external', needs_own_node: false,
    sources: ['indexer'], formula: 'topNShare over holders after stated exclusions', staleness_limit_seconds: null },
  { key: 'top_n_venue_share', dimension: 'concentration', unit: 'fraction of measured volume', window: 'parameter (e.g. P30D)', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed'], formula: 'topNShare over venue volumes', staleness_limit_seconds: null },
  { key: 'top_n_lp_share', dimension: 'concentration', unit: 'fraction of measured pool liquidity', window: 'point_in_time', availability: 'M2-external', needs_own_node: false,
    sources: ['indexer'], formula: 'topNShare over liquidity-provider positions after stated exclusions', staleness_limit_seconds: null },
  { key: 'control_facets', dimension: 'governance', unit: 'list of {facet, holder_type, delay_seconds}', window: 'point_in_time', availability: 'later-first-party', needs_own_node: true,
    sources: ['node_rpc', 'curated_research'], formula: 'governanceFacets (control facets from #110)', staleness_limit_seconds: null },
  { key: 'min_change_delay_seconds', dimension: 'governance', unit: 'seconds', window: 'point_in_time', availability: 'later-first-party', needs_own_node: true,
    sources: ['node_rpc', 'curated_research'], formula: 'minimum delay over control facets', staleness_limit_seconds: null },
  { key: 'dependency_list', dimension: 'operational_dependencies', unit: 'typed list', window: 'point_in_time', availability: 'M2-external', needs_own_node: false,
    sources: ['curated_research', 'issuer_filing'], formula: 'dependencyList', staleness_limit_seconds: null },
  { key: 'price_dependency_count', dimension: 'data_oracle_quality', unit: 'count of oracle dependencies', window: 'point_in_time', availability: 'M2-external', needs_own_node: false,
    sources: ['curated_research', 'indexer'], formula: 'oracle entries in dependencyList', staleness_limit_seconds: null },
  { key: 'observation_agreement', dimension: 'data_oracle_quality', unit: 'max relative spread between our sources (fraction); feeds confidence, not severity', window: 'point_in_time', availability: 'M1-external', needs_own_node: false,
    sources: ['market_feed', 'indexer'], formula: 'observationQuality', staleness_limit_seconds: null },
]);

/**
 * How each class track maps its factors onto the common keys (#113 acceptance).
 * `class_specific` needs a justification. Tracks without a draft are unmapped.
 */
export const CLASS_MAPPINGS = Object.freeze({
  stablecoin: { issue: 189, draft: 'PR #379', factors: {
    peg_stress: { maps_to: 'volatility_drawdown', note: 'pegged treatment: deviation from reference instead of raw return' },
    reserve_evidence: { maps_to: 'class_specific', justification: 'off-chain reserve attestation age and type has no counterpart outside reserve-backed assets' },
    collateral: { maps_to: 'class_specific', justification: 'over-collateralization ratio is a property of the issuance mechanism, not of the market or holders' },
    redemption: { maps_to: 'liquidity', note: 'primary redemption path, alongside secondary-market exit cost' },
    freeze_controls: { maps_to: 'governance' },
    oracle_dependence: { maps_to: 'data_oracle_quality' },
  } },
  rwa: { issue: 190, draft: 'PR #383', factors: {
    legal_claim: { maps_to: 'class_specific', justification: 'holder claim and creditor ranking come from offering documents and exist only for off-chain-backed instruments' },
    issuer_custodian: { maps_to: 'operational_dependencies' },
    nav_valuation: { maps_to: 'data_oracle_quality', note: 'NAV age and source is the asset’s own price dependence' },
    reserve_attestation: { maps_to: 'class_specific', justification: 'attestation of off-chain holdings has no on-chain equivalent to measure' },
    settlement: { maps_to: 'liquidity', note: 'primary settlement cycle; secondary ladder where a market exists' },
    gates_recourse: { maps_to: 'class_specific', justification: 'contractual gate and recourse rights are legal terms, not market or control facts' },
  } },
  native_crypto: { issue: 187, draft: 'PR #440', factors: {
    consensus_finality: { maps_to: 'class_specific', justification: 'finality, reorg depth and consensus failures are properties of the network itself, with no counterpart for a token on a host chain' },
    concentration: { maps_to: 'concentration', note: 'operator and client shares instead of holder balances' },
    liveness: { maps_to: 'operational_dependencies', note: 'the network is its own operational dependency: halts and degraded periods' },
    custody: { maps_to: 'governance', note: 'protocol-level freeze or admin capability: who can change or stop holdings, as the evaluator (COMMON_KEY_OF) and card state' },
    market_liquidity: { maps_to: 'liquidity', note: 'exit cost at the ladder, same rule as every class' },
  } },
  protocol_token: { issue: 188, draft: 'PR #400', factors: {
    supply_unlocks: { maps_to: 'class_specific', justification: 'scheduled unlocks and mint authority dilute a governance token; there is no counterpart for a reserve-backed or native asset' },
    governance_controls: { maps_to: 'governance' },
    treasury: { maps_to: 'class_specific', justification: "a treasury holding the protocol's own token is a reflexive exposure specific to protocol tokens" },
    exploit_history: { maps_to: 'operational_dependencies', note: 'incident record of the protocol the token governs' },
    realizable_liquidity: { maps_to: 'liquidity', note: 'exit cost at the ladder; protocol-owned liquidity stated separately' },
  } },
  derivative_position: { issue: 191, draft: 'PR #433', factors: {
    underlying: { maps_to: 'class_specific', justification: 'look-through to the underlying asset’s own dimensions; a position has no market or holder facts of its own beyond the wrapper' },
    counterparty: { maps_to: 'operational_dependencies', note: 'issuer or protocol of the receipt and its redemption path' },
    leverage: { maps_to: 'class_specific', justification: 'leverage multiplies exposure through the position structure, which no spot asset has' },
    slashing: { maps_to: 'operational_dependencies', note: 'validator operators the staking position depends on' },
    depeg: { maps_to: 'volatility_drawdown', note: 'pegged treatment: discount of the receipt to its underlying' },
    bridge: { maps_to: 'operational_dependencies', note: 'bridge of a bridged representation' },
  } },
  nft_collection: { issue: 192, draft: 'PR #437', factors: {
    sales_activity: { maps_to: 'liquidity', note: 'executed, wash-filtered sales stand in for a continuous market' },
    ownership_concentration: { maps_to: 'concentration', note: 'holders after escrow, staking and bridge exclusions' },
    bid_depth: { maps_to: 'liquidity', note: 'executable bids at item-count ladder sizes' },
    metadata_mutability: { maps_to: 'governance', note: 'who can change what the token points to' },
  } },
});

const round = (x, dp = 9) => Math.round(x * 10 ** dp) / 10 ** dp;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// ln(b / a) for two positive finite numbers. The quotient of extreme prices can leave the
// number range although its logarithm does not.
const logReturn = (a, b) => { const r = b / a; return finite(r) && r > 0 ? Math.log(r) : Math.log(b) - Math.log(a); };

// A cost that is not a number is no estimate: the venue is withheld, never read as costless.
const venueSteps = (steps, meta) => (steps.some((s) => s.state === 'assessed' && !finite(s.cost_bps))
  ? { state: 'insufficient', reason: 'cost_not_computable' } : { state: 'assessed', ...meta, steps });

function ladderProblem(ladder) {
  if (!Array.isArray(ladder) || ladder.length < MIN_LADDER_STEPS) return 'ladder_too_short';
  if (ladder.some((x) => !finite(x) || x <= 0) || ladder.some((x, i) => i && x <= ladder[i - 1])) return 'ladder_not_increasing';
  return null;
}

/**
 * Cost to sell `notional / mid` units into bids, at each ladder notional (quote units).
 * bids: [{ price, size }] best first; size in base units. Unfillable sizes are insufficient_depth.
 */
export function exitCostOrderBook({ bids, mid }, ladder) {
  const lp = ladderProblem(ladder);
  if (lp) return { state: 'insufficient', reason: lp };
  if (!finite(mid) || mid <= 0 || !Array.isArray(bids) || !bids.length) return { state: 'insufficient', reason: 'depth_required' };
  const book = [...bids].filter((b) => finite(b.price) && finite(b.size) && b.price > 0 && b.size > 0).sort((a, b) => b.price - a.price);
  // No buyer bids above the mid of the same book: the two were not observed together, and the
  // exit would look better than free.
  if (book.length && book[0].price > mid) return { state: 'insufficient', reason: 'bid_above_mid' };
  const depth = book.reduce((s, b) => s + b.size, 0);
  const steps = ladder.map((notional) => {
    let qty = notional / mid, proceeds = 0;
    // Rounding dust, relative to the size: a fixed amount is dust for one token and a fortune for another.
    const want = qty, dust = want * 1e-12;
    for (const b of book) { const take = Math.min(qty, b.size); proceeds += take * b.price; qty -= take; if (qty <= dust) break; }
    if (qty > dust) return { notional, state: 'insufficient_depth', filled_fraction: round(depth / want, 9) };
    return { notional, state: 'assessed', cost_bps: round((1 - proceeds / (want * mid)) * 1e4, 6) };
  });
  return venueSteps(steps, { venue_kind: 'order_book' });
}

/** Constant-product pool (x·y = k): cost to sell notional/mid base units, fee as a fraction. */
export function exitCostConstantProduct({ reserve_base, reserve_quote, fee = 0 }, ladder) {
  const lp = ladderProblem(ladder);
  if (lp) return { state: 'insufficient', reason: lp };
  if (!finite(reserve_base) || !finite(reserve_quote) || reserve_base <= 0 || reserve_quote <= 0 || !(fee >= 0 && fee < 1)) return { state: 'insufficient', reason: 'depth_required' };
  const mid = reserve_quote / reserve_base;
  const steps = ladder.map((notional) => {
    const dx = notional / mid, dxf = dx * (1 - fee);
    const out = (reserve_quote * dxf) / (reserve_base + dxf);
    return { notional, state: 'assessed', cost_bps: round((1 - out / (dx * mid)) * 1e4, 6) };
  });
  return venueSteps(steps, { venue_kind: 'constant_product', mid });
}

/**
 * Liquidity dimension from per-venue results: best venue cost at each ladder size,
 * with venue coverage stated. Market size inputs are refused.
 */
export function liquidityAtLadder(venueResults, ladder, { min_venues = 1 } = {}) {
  if (venueResults && !Array.isArray(venueResults) && ('tvl' in venueResults || 'market_cap' in venueResults)) return { state: 'insufficient', reason: 'depth_required' };
  const lp = ladderProblem(ladder);
  if (lp) return { state: 'insufficient', reason: lp };
  const usable = (venueResults || []).filter((v) => v && v.state === 'assessed' && Array.isArray(v.steps));
  if (usable.length < min_venues) return { state: 'insufficient', reason: 'too_few_venues', venue_coverage: usable.length };
  const steps = ladder.map((notional) => {
    const costs = usable.map((v) => v.steps.find((s) => s.notional === notional)).filter((s) => s && s.state === 'assessed').map((s) => s.cost_bps);
    return costs.length ? { notional, state: 'assessed', best_cost_bps: Math.min(...costs), venues_quoting: costs.length } : { notional, state: 'insufficient_depth' };
  });
  return { state: 'assessed', venue_coverage: usable.length, steps };
}

// The realized_volatility and max_drawdown features take a series from the
// return-series builder (#512): an outage gap is reported, never bridged, and
// a redenomination is applied as a ratio, so it makes no artificial return.
// A bare price array keeps the reference behaviour below (gap-free by
// construction); any other object must be a builder series or is refused.
const isSeriesInput = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
function fromSeries(fn, series, opts) {
  try { return fn(series, opts); } catch (e) {
    if (e instanceof TypeError) return { state: 'insufficient', reason: 'series_not_from_builder' };
    throw e;
  }
}

/**
 * Annualized realized volatility: sample standard deviation of log returns × sqrt(periods_per_year).
 * Given a buildReturnSeries() series, delegates to seriesVolatility (adjacent usable intervals only, with lineage).
 */
export function realizedVolatility(prices, { periods_per_year }) {
  if (isSeriesInput(prices)) return fromSeries(seriesVolatility, prices, { periods_per_year });
  if (!Array.isArray(prices) || prices.length < 3 || prices.some((p) => !finite(p) || p <= 0) ) return { state: 'insufficient', reason: 'need_three_positive_prices' };
  if (!finite(periods_per_year) || periods_per_year <= 0) return { state: 'insufficient', reason: 'periods_per_year_invalid' };
  const r = prices.slice(1).map((p, i) => logReturn(prices[i], p));
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const variance = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return { state: 'assessed', realized_volatility: Math.sqrt(variance) * Math.sqrt(periods_per_year), returns: r.length };
}

/**
 * Maximum peak-to-trough decline as a fraction of the running peak.
 * Given a buildReturnSeries() series, delegates to seriesDrawdown (usable points only; reports spans_gap).
 */
export function maxDrawdown(prices) {
  if (isSeriesInput(prices)) return fromSeries(seriesDrawdown, prices);
  if (!Array.isArray(prices) || prices.length < 2 || prices.some((p) => !finite(p) || p <= 0)) return { state: 'insufficient', reason: 'need_two_positive_prices' };
  let peak = prices[0], peakI = 0, best = { max_drawdown: 0, peak_index: 0, trough_index: 0 };
  prices.forEach((p, i) => {
    if (p > peak) { peak = p; peakI = i; }
    const dd = (peak - p) / peak;
    if (dd > best.max_drawdown) best = { max_drawdown: dd, peak_index: peakI, trough_index: i };
  });
  return { state: 'assessed', ...best };
}

/** Pegged assets: largest absolute deviation from the reference value, as a fraction. */
export function maxPegDeviation(prices, reference_value) {
  if (!Array.isArray(prices) || !prices.length || !finite(reference_value) || reference_value <= 0) return { state: 'insufficient', reason: 'need_prices_and_reference' };
  // Zero is a price (nobody pays anything). A missing or negative one is not, and hides what happened then.
  if (prices.some((p) => !finite(p) || p < 0)) return { state: 'insufficient', reason: 'price_unreadable' };
  const max = prices.reduce((m, p) => Math.max(m, Math.abs(p / reference_value - 1)), 0);
  return finite(max * 1e12) ? { state: 'assessed', max_peg_deviation: round(max, 12) } : { state: 'insufficient', reason: 'deviation_not_computable' };
}

/**
 * Holder key under the chain's documented address policy
 * (docs/data-contracts/identifiers.md, #621):
 *   eip155   lower case; all-lower and all-upper accepted; mixed case must be a valid EIP-55 checksum
 *   bip122   hex lower-cased; other (base58/bech32) strings compared exactly
 *   solana   base58 is case-sensitive: never folded
 *   (none)   no chain stated: compared exactly, never folded, for holders and exclusions alike
 * Returns the key, or null for an EVM spelling that fails (or cannot be given) the checksum.
 * `checksum` is the EIP-55 speller from worker/lib/ids.js (toChecksumAddress), passed in by
 * the caller: this module is imported widely and must not pull a hash package into them.
 * Without it, a mixed-case EVM spelling cannot be verified and is refused, never guessed.
 */
export function holderKey(address, chain_namespace = null, checksum = null) {
  const a = String(address ?? '').trim();
  if (chain_namespace === 'eip155') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return null;
    const body = a.slice(2), lower = '0x' + body.toLowerCase();
    const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
    if (!mixed) return lower;
    return typeof checksum === 'function' && checksum(lower) === a ? lower : null;
  }
  if (chain_namespace === 'bip122') return /^[0-9a-fA-F]+$/.test(a) ? a.toLowerCase() : a;
  return a;
}

/**
 * Share of the top `n` balances after stated exclusions. Each exclusion needs a reason
 * from EXCLUSION_REASONS; an exclusion without one is refused rather than applied.
 * Addresses are keyed by holderKey(chain_namespace). Rows that resolve to one holder
 * collapse when their amounts agree (a redelivery) and are refused when they differ:
 * one address has one balance, so summing two spellings would double-count it.
 */
export function topNShare(balances, { n, excluded = [], chain_namespace = null, checksum = null }) {
  const bad = excluded.filter((e) => !e.address || !EXCLUSION_REASONS.includes(e.reason));
  if (bad.length) return { state: 'insufficient', reason: 'exclusion_without_reason', bad };
  if (!Number.isInteger(n) || n < 1 || !Array.isArray(balances)) return { state: 'insufficient', reason: 'bad_parameters' };
  const badAddr = [...balances.map((b) => b.address), ...excluded.map((e) => e.address)].filter((a) => holderKey(a, chain_namespace, checksum) === null);
  if (badAddr.length) return { state: 'insufficient', reason: 'address_not_valid_for_chain', chain_namespace, bad: badAddr };
  const ex = new Set(excluded.map((e) => holderKey(e.address, chain_namespace, checksum)));
  const holders = new Map();
  for (const b of balances) {
    const k = holderKey(b.address, chain_namespace, checksum);
    if (ex.has(k)) continue;
    // The holder with the unreadable balance may be the largest one: skipping it would understate the share.
    if (!finite(b.amount) || b.amount < 0) return { state: 'insufficient', reason: 'balance_unreadable', holder: k };
    if (b.amount === 0) continue;
    if (holders.has(k) && holders.get(k) !== b.amount) return { state: 'insufficient', reason: 'conflicting_balances_for_one_holder', holder: k };
    holders.set(k, b.amount);
  }
  const kept = [...holders.values()].sort((a, b) => b - a);
  const total = kept.reduce((s, x) => s + x, 0);
  if (!finite(total)) return { state: 'insufficient', reason: 'share_not_computable' };
  if (!total || kept.length < n) return { state: 'insufficient', reason: 'too_few_holders', holders: kept.length };
  return { state: 'assessed', share: round(kept.slice(0, n).reduce((s, x) => s + x, 0) / total, 12), n, holders: kept.length,
    address_policy: chain_namespace || 'exact_unspecified_chain',
    excluded: excluded.map((e) => ({ address: e.address, reason: e.reason })) };
}

/**
 * Governance control facets (#110). `controls` undefined → insufficient.
 * An empty list counts only with `immutable_verified`, and then the dimension
 * is not_applicable — never the best value.
 */
export function governanceFacets({ controls, immutable_verified = false } = {}) {
  if (!Array.isArray(controls)) return { state: 'insufficient', reason: 'controls_not_read' };
  if (!controls.length) return immutable_verified ? { state: 'not_applicable', reason: 'no_admin_controls' } : { state: 'insufficient', reason: 'empty_without_verification' };
  const bad = controls.filter((c) => !CONTROL_FACETS.includes(c.facet) || !CONTROL_HOLDERS.includes(c.holder_type) || !(Number.isInteger(c.delay_seconds) && c.delay_seconds >= 0));
  if (bad.length) return { state: 'insufficient', reason: 'control_unclassified', bad };
  return {
    state: 'assessed', facets: [...new Set(controls.map((c) => c.facet))].sort(),
    min_change_delay_seconds: Math.min(...controls.map((c) => c.delay_seconds)),
    eoa_controlled_facets: [...new Set(controls.filter((c) => c.holder_type === 'eoa').map((c) => c.facet))].sort(),
  };
}

/** Typed dependency list; each entry needs a known type, a source and an as-of. */
export function dependencyList(deps) {
  if (!Array.isArray(deps)) return { state: 'insufficient', reason: 'dependencies_not_researched' };
  const bad = deps.filter((d) => !d.id || !DEPENDENCY_TYPES.includes(d.type) || !d.source || !d.as_of);
  if (bad.length) return { state: 'insufficient', reason: 'dependency_untyped_or_unsourced', bad };
  const by_type = Object.fromEntries(DEPENDENCY_TYPES.map((t) => [t, deps.filter((d) => d.type === t).map((d) => d.id).sort()]));
  return { state: 'assessed', count: deps.length, by_type, price_dependency_count: by_type.oracle.length };
}

/**
 * Quality of OUR observation of a value: source count, agreement and age.
 * Output is for confidence and coverage; it carries no severity by design.
 */
export function observationQuality(obs, { as_of, max_age_seconds, max_spread, min_sources }) {
  if (![max_age_seconds, max_spread, min_sources].every(finite)) return { state: 'insufficient', reason: 'parameters_unset', feeds: 'confidence' };
  // An observation dated after as_of is not known yet (#621): a negative age is not "fresh".
  const known = (obs || []).filter((o) => !(Date.parse(o.as_of) > Date.parse(as_of)));
  const future_observations = (obs || []).length - known.length;
  const fresh = known.filter((o) => finite(o.value) && o.source && (Date.parse(as_of) - Date.parse(o.as_of)) / 1000 <= max_age_seconds);
  const sources = [...new Set(fresh.map((o) => o.source))];
  if (!fresh.length) return { state: known.length ? 'stale' : 'insufficient', source_count: 0, feeds: 'confidence', ...(future_observations ? { future_observations } : {}) };
  const vals = fresh.map((o) => o.value), lo = Math.min(...vals), hi = Math.max(...vals);
  // Relative to the smaller magnitude. Values of different sign, or zero against anything else, agree on nothing.
  const relative = lo === hi ? 0 : lo > 0 || hi < 0 ? (hi - lo) / Math.min(Math.abs(lo), Math.abs(hi)) : Infinity;
  const spread = finite(relative * 1e12) ? round(relative, 12) : null;
  if (sources.length < min_sources) return { state: 'insufficient', reason: 'too_few_sources', source_count: sources.length, spread, feeds: 'confidence' };
  return { state: spread === null || spread > max_spread ? 'conflicting' : 'assessed', source_count: sources.length, spread, feeds: 'confidence' };
}
