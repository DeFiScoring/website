// worker/lib/source-policy.js
// ----------------------------------------------------------------------------
// Source hierarchy for capitalization inputs (#161). Policy text:
// docs/methodology/capitalization-sources.md.
//
// selectInputs() is pure: observations + a source registry + a policy version
// → the chosen price and circulating-supply observations, every rejected
// observation with its reason, a divergence report, and a verdict that says
// whether a cap may be computed and whether it may be published.
//
// Ages are judged only by worker/lib/freshness.js (#146), the one place
// freshness thresholds are compared. Prices and supplies are compared exactly
// (cap-math parseDecimal, BigInt); no JavaScript number touches a value.
// ----------------------------------------------------------------------------

import { parseDecimal } from './cap-math.js';
import { freshness, FRESHNESS } from './freshness.js';

export const VERDICTS = Object.freeze({
  adequate: 'adequate',                          // inputs chosen
  singleSource: 'single-source',                 // computed, flagged
  divergentDefinitions: 'divergent-definitions', // computed from the policy's definition, divergence shown
  conflicting: 'conflicting',                    // withheld
  staleInput: 'stale-input',                     // withheld or flagged, per policy
  noAttributableSupply: 'no-attributable-supply',// withheld
  noPrice: 'no-price',                           // withheld (extension: nothing usable to price with)
  licenceRestricted: 'licence-restricted',       // computed internally, not published
  policyNotCalibrated: 'policy-not-calibrated',  // withheld: a threshold is still a placeholder
});

// Verdict precedence (first applicable wins); flags carry the rest.
const PRECEDENCE = [
  'policy-not-calibrated', 'conflicting', 'no-attributable-supply', 'no-price', 'stale-input',
  'licence-restricted', 'divergent-definitions', 'single-source', 'adequate',
];
const COMPUTABLE = new Set(['adequate', 'single-source', 'divergent-definitions', 'licence-restricted', 'stale-input']);

export const PENDING = Object.freeze({ value: null, pending: 'to be set after baseline measurement' });

/**
 * Policy versions. Thresholds that need the baseline measurement are PENDING
 * placeholders; a policy with a placeholder selects nothing
 * (`policy-not-calibrated`). Replacing one is a reviewed change and a new
 * version.
 */
export const SOURCE_POLICY_V1 = Object.freeze({
  version: '1.0.0',
  effective_from: Date.UTC(2026, 11, 1),
  price: {
    // Ordered tiers by source kind, per class. A class not listed uses default.
    tiers: {
      default: ['venue', 'aggregator', 'oracle'],
      stablecoin: ['venue', 'aggregator', 'oracle'],
      rwa: ['issuer_nav', 'venue', 'aggregator'],
    },
    quote_currency: 'USD',
    min_independent_groups: 2,       // agreeing independence groups for 'adequate'
    tolerance_bps: PENDING,          // max deviation from the chosen price
    on_disagreement: 'conflicting',  // beyond tolerance: withheld, no cap
  },
  supply: {
    definition: 'circulating',
    attribution_order: ['chain_derived', 'issuer_reported', 'third_party_computed'],
    divergence_bps: PENDING,         // spread above which circulating sources diverge
  },
  stale: 'withhold',                 // 'withhold' | 'flag' when an input is freshness 'stale'
  publishable_licence_classes: ['redistributable'],
});

export const SOURCE_POLICIES = Object.freeze([SOURCE_POLICY_V1]);

export function sourcePolicyAt(t, policies = SOURCE_POLICIES) {
  return policies.filter((p) => p.effective_from <= t).sort((a, b) => b.effective_from - a.effective_from)[0] || null;
}

function val(x) { return x && typeof x === 'object' && 'pending' in x ? null : x; }

/** Names of policy parameters that are still placeholders. */
export function uncalibrated(policy) {
  const out = [];
  if (val(policy.price.tolerance_bps) === null) out.push('price.tolerance_bps');
  if (val(policy.supply.divergence_bps) === null) out.push('supply.divergence_bps');
  return out;
}

// ---- exact helpers -------------------------------------------------------------------

function toScale(d, scale) { return d.int * 10n ** BigInt(scale - d.scale); }

/** |a − b| / b in basis points, exact, rounded up (so a bound is never understated). */
function deviationBps(a, b) {
  const da = parseDecimal(a), db = parseDecimal(b);
  const s = Math.max(da.scale, db.scale);
  const x = toScale(da, s), y = toScale(db, s);
  if (y === 0n) return x === 0n ? 0n : 10n ** 18n;
  const diff = x > y ? x - y : y - x;
  return (diff * 10000n + y - 1n) / y;
}

/** Whole-token amount of a supply row as an exact decimal string. */
function wholeUnits(row) {
  const int = BigInt(row.amount_base);
  const d = row.decimals;
  if (d === 0) return int.toString();
  const s = int.toString().padStart(d + 1, '0');
  const t = (s.slice(0, -d) + '.' + s.slice(-d)).replace(/0+$/, '').replace(/\.$/, '');
  return t;
}

/** Spread (max − min) / min as a percentage string with 2 decimals, exact half-up. */
function spreadPct(values) {
  const ds = values.map(parseDecimal);
  const s = Math.max(...ds.map((d) => d.scale));
  const xs = ds.map((d) => toScale(d, s));
  const min = xs.reduce((a, b) => (b < a ? b : a)), max = xs.reduce((a, b) => (b > a ? b : a));
  if (min === 0n) return null;
  const hundredths = ((max - min) * 10000n * 2n + min) / (2n * min);
  const str = hundredths.toString().padStart(3, '0');
  return str.slice(0, -2) + '.' + str.slice(-2);
}

/**
 * Rows of one source that state different values for the same, latest instant.
 * Nothing says which is right, so none may be chosen: picking one would make
 * the figure depend on row order. `keyOf` names the series (source, chain).
 */
function selfContradictions(candidates, keyOf, valueOf) {
  const latest = new Map();
  for (const c of candidates) {
    const k = keyOf(c.row), prev = latest.get(k);
    if (!prev || c.row.observed_at > prev[0].row.observed_at) latest.set(k, [c]);
    else if (c.row.observed_at === prev[0].row.observed_at) prev.push(c);
  }
  return [...latest.values()].filter((cs) => cs.some((c) => deviationBps(valueOf(c.row), valueOf(cs[0].row)) !== 0n)).flat();
}

const byId = (a, b) => (a.row.obs_id < b.row.obs_id ? -1 : a.row.obs_id > b.row.obs_id ? 1 : 0);
const bySource = (a, b) => (a.row.source_id < b.row.source_id ? -1 : a.row.source_id > b.row.source_id ? 1 : 0);

// ---- selector -------------------------------------------------------------------------

/**
 * selectInputs({ class, at, prices, supplies, sources, policy })
 *   class    — primary class (#151), chooses the price tier list
 *   at       — unix ms the cap will describe (effective time)
 *   prices   — price_observations rows (#160 shape)
 *   supplies — supply_observations rows (#160 shape), any definition; a row
 *              may carry `exclusions` (array) describing its circulating
 *              definition (what it excludes)
 *   sources  — registry: [{ source_id, kind, attests: ['price', 'supply:circulating', …],
 *              licence_class, independence_group }]
 *   policy   — a policy version object
 * Returns { verdict, flags, computable, publishable, chosen, rejected, divergence,
 *           definitions, policy_version, freshness_budget }.
 */
export function selectInputs({ class: cls = null, at, prices = [], supplies = [], sources = [], policy = SOURCE_POLICY_V1 } = {}) {
  if (!policy || typeof policy.version !== 'string') throw new TypeError('a policy version is required');
  if (!Number.isSafeInteger(at)) throw new TypeError('at (unix ms) is required');
  const registry = new Map(sources.map((s) => [s.source_id, s]));
  const flags = new Set();
  const rejected = [];
  const reject = (row, kind, reason) => rejected.push({ obs_id: row.obs_id, source_id: row.source_id, input: kind, reason });
  let budget = 'approved';

  const missing = uncalibrated(policy);
  if (missing.length) flags.add('policy-not-calibrated');

  const ageCheck = (row, dataset, kind) => {
    if (row.observed_at > at) { reject(row, kind, 'observed-after-effective-time'); return false; }
    const f = freshness(dataset, row.observed_at, at);
    if (f.budget === 'provisional') budget = 'provisional';
    if (!f.usable) { reject(row, kind, `freshness-${f.freshness}`); flags.add('stale-input-rejected'); return false; }
    if (f.freshness === FRESHNESS.STALE && policy.stale === 'withhold') {
      reject(row, kind, 'freshness-stale'); flags.add('stale-input-rejected'); return false;
    }
    return true;
  };

  // ---- price
  const tiers = policy.price.tiers[cls] || policy.price.tiers.default;
  const priceOk = [];
  for (const p of prices) {
    const src = registry.get(p.source_id);
    if (!src) { reject(p, 'price', 'source-not-registered'); continue; }
    if (!(src.attests || []).includes('price')) { reject(p, 'price', 'source-cannot-attest-price'); continue; }
    const tier = tiers.indexOf(src.kind);
    if (tier < 0) { reject(p, 'price', `source-kind-not-in-tiers:${src.kind}`); continue; }
    if (p.status !== 'observed') { reject(p, 'price', `status-${p.status}`); continue; }
    if (p.quote_currency !== policy.price.quote_currency) { reject(p, 'price', `quote-currency-${p.quote_currency}`); continue; }
    if (!ageCheck(p, 'price_observation', 'price')) continue;
    priceOk.push({ row: p, src, tier, stale: freshness('price_observation', p.observed_at, at).freshness === FRESHNESS.STALE });
  }
  // Best: lowest tier, then most recent, then source id and observation id,
  // so the choice never depends on the order the rows were read in.
  priceOk.sort((a, b) => a.tier - b.tier || b.row.observed_at - a.row.observed_at || bySource(a, b) || byId(a, b));
  // Within a tier a lower-ranked candidate is not rejected; across tiers,
  // record why a higher tier lost when it did (it was rejected above).
  let chosenPrice = priceOk[0] || null;
  let priceVerdict = null;
  if (!chosenPrice) priceVerdict = rejected.some((r) => r.input === 'price' && /^(freshness|observed-after)/.test(r.reason)) ? 'stale-input' : 'no-price';
  else {
    // One candidate per independence group (the best in each).
    const groups = new Map();
    for (const c of priceOk) if (!groups.has(c.src.independence_group)) groups.set(c.src.independence_group, c);
    const tol = val(policy.price.tolerance_bps);
    if (tol !== null) {
      const disagree = [...groups.values()].filter((c) => c !== chosenPrice && deviationBps(c.row.price, chosenPrice.row.price) > BigInt(tol));
      for (const c of disagree) reject(c.row, 'price', `beyond-tolerance:${deviationBps(c.row.price, chosenPrice.row.price)}bps`);
      if (disagree.length) priceVerdict = policy.price.on_disagreement;
    }
    if (groups.size < policy.price.min_independent_groups) flags.add('single-price-source');
    for (const c of priceOk) if (c !== chosenPrice && !rejected.some((r) => r.obs_id === c.row.obs_id)) reject(c.row, 'price', c.tier > chosenPrice.tier ? 'lower-tier' : 'not-preferred-within-tier');
    if (chosenPrice.stale) flags.add('stale-input');
    const torn = selfContradictions(priceOk, (r) => r.source_id, (r) => r.price);
    if (torn.length) {
      priceVerdict = 'conflicting';
      for (const c of torn) {
        const i = rejected.findIndex((r) => r.obs_id === c.row.obs_id);
        if (i >= 0) rejected.splice(i, 1);
        reject(c.row, 'price', 'source-contradicts-itself');
      }
      if (torn.includes(chosenPrice)) chosenPrice = null;
    }
  }

  // ---- supply
  const definitions = {};
  for (const s of supplies) {
    if (s.status === 'observed' || s.status === 'observed_zero') {
      (definitions[s.definition] ||= []).push({ obs_id: s.obs_id, source_id: s.source_id, value: wholeUnits(s), exclusions: s.exclusions || null });
    }
  }
  const want = policy.supply.definition;
  const supplyOk = [];
  for (const s of supplies) {
    if (s.definition !== want) { reject(s, 'supply', `definition-${s.definition}-not-${want}`); continue; }
    const src = registry.get(s.source_id);
    if (!src) { reject(s, 'supply', 'source-not-registered'); continue; }
    if (!(src.attests || []).includes(`supply:${want}`)) { reject(s, 'supply', `source-cannot-attest-supply:${want}`); continue; }
    if (s.status !== 'observed' && s.status !== 'observed_zero') { reject(s, 'supply', `status-${s.status}`); continue; }
    const rank = policy.supply.attribution_order.indexOf(s.attribution);
    if (rank < 0) { reject(s, 'supply', `attribution-${s.attribution}`); continue; }
    if (!ageCheck(s, 'supply_observation', 'supply')) continue;
    supplyOk.push({ row: s, src, rank, stale: freshness('supply_observation', s.observed_at, at).freshness === FRESHNESS.STALE });
  }
  supplyOk.sort((a, b) => a.rank - b.rank || b.row.observed_at - a.row.observed_at || bySource(a, b) || byId(a, b));
  let chosenSupply = supplyOk[0] || null;
  let supplyVerdict = null;
  let divergence = null;
  if (!chosenSupply) {
    // Only stale circulating rows → stale-input; otherwise there is no
    // attributable circulating supply (total/max are never substituted).
    supplyVerdict = rejected.some((r) => r.input === 'supply' && /^(freshness|observed-after)/.test(r.reason))
      ? 'stale-input' : 'no-attributable-supply';
  } else {
    if (chosenSupply.stale) flags.add('stale-input');
    // Divergence across circulating sources (one per source, the best each).
    const perSource = new Map();
    for (const c of supplyOk) if (!perSource.has(c.row.source_id)) perSource.set(c.row.source_id, c);
    if (perSource.size > 1) {
      const vals = [...perSource.values()].map((c) => ({ obs_id: c.row.obs_id, source_id: c.row.source_id, attribution: c.row.attribution, value: wholeUnits(c.row), exclusions: c.row.exclusions || null }));
      const spread = spreadPct(vals.map((v) => v.value));
      const exclSets = new Set(vals.map((v) => JSON.stringify([...(v.exclusions || [])].sort())));
      const thr = val(policy.supply.divergence_bps);
      const spreadBps = spread === null ? null : BigInt(spread.replace('.', ''));
      const diverges = exclSets.size > 1 || (thr !== null && spreadBps !== null && spreadBps > BigInt(thr));
      divergence = { definition: want, values: vals, spread_pct: spread, divergent: diverges, chosen: chosenSupply.row.obs_id,
        why_chosen: `attribution order ${policy.supply.attribution_order.join(' > ')}, then most recent` };
      if (diverges) flags.add('divergent-definitions');
    }
    for (const c of supplyOk) if (c !== chosenSupply) reject(c.row, 'supply', c.rank > chosenSupply.rank ? 'lower-attribution-tier' : 'not-preferred-within-tier');
    const torn = selfContradictions(supplyOk, (r) => `${r.source_id}|${r.chain_ref ?? ''}`, wholeUnits);
    if (torn.length) {
      supplyVerdict = 'conflicting';
      for (const c of torn) {
        const i = rejected.findIndex((r) => r.obs_id === c.row.obs_id);
        if (i >= 0) rejected.splice(i, 1);
        reject(c.row, 'supply', 'source-contradicts-itself');
      }
      if (torn.includes(chosenSupply)) chosenSupply = null;
    }
  }

  // ---- independence and licence
  if (chosenPrice && chosenSupply && chosenPrice.src.independence_group === chosenSupply.src.independence_group) {
    flags.add('single-source');
  }
  if (flags.has('single-price-source')) flags.add('single-source');
  const licence = [chosenPrice?.src, chosenSupply?.src].filter(Boolean);
  const unlicensed = licence.filter((s) => !policy.publishable_licence_classes.includes(s.licence_class || 'unrecorded'));
  if (unlicensed.length) flags.add('licence-restricted');

  // ---- verdict
  const candidates = new Set();
  if (flags.has('policy-not-calibrated')) candidates.add('policy-not-calibrated');
  if (priceVerdict) candidates.add(priceVerdict);
  if (supplyVerdict) candidates.add(supplyVerdict);
  if (flags.has('stale-input')) candidates.add('stale-input');
  for (const f of ['licence-restricted', 'divergent-definitions', 'single-source']) if (flags.has(f)) candidates.add(f);
  candidates.add('adequate');
  const verdict = PRECEDENCE.find((v) => candidates.has(v));
  // A 'flag'-policy stale input computes; under 'withhold' it was rejected above.
  const computable = COMPUTABLE.has(verdict) && !!chosenPrice && !!chosenSupply;
  const publishable = computable && !flags.has('licence-restricted');

  return {
    verdict,
    flags: [...flags].sort(),
    computable,
    publishable,
    chosen: {
      price: chosenPrice ? { obs_id: chosenPrice.row.obs_id, source_id: chosenPrice.row.source_id, tier: tiers[chosenPrice.tier] } : null,
      supply: chosenSupply ? { obs_id: chosenSupply.row.obs_id, source_id: chosenSupply.row.source_id, definition: chosenSupply.row.definition, attribution: chosenSupply.row.attribution } : null,
    },
    rejected: rejected.sort((a, b) => (a.input + a.obs_id < b.input + b.obs_id ? -1 : 1)),
    divergence,
    definitions,
    uncalibrated: missing,
    unlicensed_sources: unlicensed.map((s) => s.source_id),
    policy_version: policy.version,
    freshness_budget: budget,
  };
}
