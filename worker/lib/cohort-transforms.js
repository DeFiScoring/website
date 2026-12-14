// worker/lib/cohort-transforms.js
// ----------------------------------------------------------------------------
// Cross-class cohort transforms: RWA size cohorts (#171) and the NFT
// indicative cohort (#172). Pure: these take observation-shaped rows and an
// `asOf`, and return cohort objects. They read no tables, and their output is
// what #165 snapshots and #166 serves.
//
// Rules shared by every cohort:
//   - One cohort is exactly one measure. A row with any other measure is a
//     programming error (`rankCohort` throws), so peers are only ever compared
//     on the same valuation basis and no total mixes measures.
//   - Money is exact: every USD figure comes from #163's cap-math.
//   - Nothing unknown becomes zero. A missing, stale, unevidenced or empty
//     input gives a withheld row with a reason, and the last value is kept
//     only as dated history.
//   - Coverage is reported for each cohort, on #167's definitions: the
//     denominator is the eligible subjects (ranked + withheld); excluded
//     subjects are catalogued but not eligible (ranked + withheld + excluded
//     = catalogued), and the remainder is broken down by status and reason.
//     The reference total is either named, with its source and date, or
//     `not-available`.
// ----------------------------------------------------------------------------

import { circulatingCapUsd, sumCaps, parseDecimal, formatFixed, roundHalfEven, CAP_STATUS } from './cap-math.js';

export const COHORT_TRANSFORMS_VERSION = '1.0.0';

export const MEASURE = Object.freeze({
  rwaDistributed: 'rwa_distributed',
  rwaRepresented: 'rwa_represented',
  rwaNav: 'rwa_nav',
  nftIndicative: 'nft_indicative_value',
});

export const COHORT = Object.freeze({
  'rwa-distributed': MEASURE.rwaDistributed,
  'rwa-represented': MEASURE.rwaRepresented,
  'rwa-nav': MEASURE.rwaNav,
  'nft-indicative': MEASURE.nftIndicative,
});

export const COHORT_STATUS = Object.freeze({ noneYet: 'none-yet', published: 'published', partial: 'partial', unavailable: 'unavailable' });

export const ROW_STATUS = Object.freeze({
  computed: 'computed',
  curated: 'curated',
  partial: 'partial',               // NFT: indicative shown, sales or bids unavailable
  staleNav: 'stale-nav',
  staleFloor: 'stale-floor',
  noFloor: 'no-floor',
  noEligibleSupply: 'no-eligible-supply',
  withheld: 'withheld',
  unavailable: 'unavailable',
  notApplicable: 'not-applicable',
  excludedSpam: 'excluded-spam',
  identityUnresolved: 'identity-unresolved',
});

const RANKABLE = new Set([ROW_STATUS.computed, ROW_STATUS.curated, ROW_STATUS.partial]);
const ISO = /^[A-Z]{3}$/;
const ROLE_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/; // a role slug, not a personal name
const DAY_MS = 86_400_000;
const isoDay = (ms) => new Date(ms - (ms % DAY_MS)).toISOString().slice(0, 10);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---- shared ---------------------------------------------------------------------

/** Latest observation for (subject, kind) at or before asOf. */
function latest(observations, subjectId, kind, asOf) {
  let best = null;
  for (const o of observations) {
    if (!o || o.subject_id !== subjectId || o.kind !== kind) continue;
    if (asOf != null && o.observed_at > asOf) continue;
    if (!best || o.observed_at > best.observed_at) best = o;
  }
  return best;
}

/** A decimal amount in `currency` converted to exact USD (cap-math). */
function amountUsd(value, currency, fx, measure) {
  const d = parseDecimal(value);
  if (!d) return { status: CAP_STATUS.rejectedInput, reason: 'amount-not-decimal' };
  const r = circulatingCapUsd({ base: d.int.toString(), decimals: d.scale }, { amount: '1', currency }, currency === 'USD' ? undefined : fx);
  return r.status === CAP_STATUS.computed || r.status === CAP_STATUS.observedZero ? { ...r, measure } : r;
}

/**
 * Exact ratio a/b to 6 places. Both are cap-math results. Comparisons
 * (divergence) round half-even; coverage ratios are floored, as in #167, so
 * coverage is never overstated by rounding.
 */
function ratio6(a, b, { floor = false } = {}) {
  const x = parseDecimal(a.exact), y = parseDecimal(b.exact);
  if (!x || !y || y.int === 0n) return null;
  // (x.int / 10^xs) / (y.int / 10^ys) = x.int * 10^ys / (y.int * 10^xs)
  const SCALE = 30;
  const num = x.int * 10n ** BigInt(y.scale + SCALE), den = y.int * 10n ** BigInt(x.scale);
  const q = num / den;
  return formatFixed(floor ? q / 10n ** BigInt(SCALE - 6) : roundHalfEven(q, SCALE, 6), 6);
}

/** Entity coverage ratio, floored to 6 places (#167). */
const countRatio = (n, d) => (d === 0 ? null : formatFixed((BigInt(n) * 1_000_000n) / BigInt(d), 6));

// Reference coverage, in #167's states: computed, not-available,
// partial-reference (the reference covers part of the cohort, or is smaller
// than what is ranked) and stale-reference (older than the stated budget).
function referenceCoverage(numerator, reference, measure, asOf, referenceBudgetMs) {
  if (!reference) return { status: 'not-available', reason: 'no reference total named for this cohort' };
  if (reference.measure !== measure) return { status: 'not-available', reason: `reference measures ${reference.measure}, cohort measures ${measure}` };
  if (!reference.source || reference.asOf == null) return { status: 'not-available', reason: 'reference total without its source and date' };
  const ref = amountUsd(reference.total, 'USD', undefined, measure);
  if (ref.status !== CAP_STATUS.computed) return { status: 'not-available', reason: 'reference total is not a positive amount' };
  const out = { reference: { total: ref.value, source: reference.source, asOf: reference.asOf }, ratio: ratio6(numerator, ref, { floor: true }) };
  if (reference.scope === 'partial') return { status: 'partial-reference', reason: 'reference covers part of the cohort', ...out };
  const a = parseDecimal(numerator.exact), b = parseDecimal(ref.exact);
  if (a.int * 10n ** BigInt(b.scale) > b.int * 10n ** BigInt(a.scale)) return { status: 'partial-reference', reason: 'ranked sum exceeds the reference', ...out };
  if (asOf != null && Number.isFinite(referenceBudgetMs) && asOf - reference.asOf > referenceBudgetMs) {
    return { status: 'stale-reference', reason: 'reference older than its budget', ...out };
  }
  return { status: 'computed', ...out };
}

/**
 * Ranks one cohort. Every row must carry the cohort's measure; a row with any
 * other measure throws, because comparing across valuation bases is a bug,
 * not a data state. Rows in a rankable state are ordered by their exact sort
 * key (descending, ties by ID). All other rows are kept with their status.
 * `inTotal: false` rows are ranked and shown, but left out of the cohort total
 * (for example an RWA that is already counted in the fungible total, #164).
 */
export function rankCohort(cohort, rows, { asOf, reference, referenceBudgetMs } = {}) {
  const measure = COHORT[cohort];
  if (!measure) throw new TypeError(`unknown cohort ${cohort}`);
  for (const r of rows) {
    if (r.measure !== measure) throw new TypeError(`cohort ${cohort} (${measure}) cannot rank a ${r.measure} row (${r.id})`);
  }
  const sorted = [...rows].sort(byId);
  const rankable = sorted.filter((r) => RANKABLE.has(r.status) && r.value && r.value.status === CAP_STATUS.computed);
  rankable.sort((a, b) => (a.value.sortKey > b.value.sortKey ? -1 : a.value.sortKey < b.value.sortKey ? 1 : byId(a, b)));
  const ranked = rankable.map((r, i) => ({ ...r, rank: i + 1 }));
  const excluded = sorted.filter((r) => r.status === ROW_STATUS.excludedSpam || r.status === ROW_STATUS.identityUnresolved);
  const notApplicable = sorted.filter((r) => r.status === ROW_STATUS.notApplicable);
  const withheld = sorted.filter((r) => !rankable.includes(r) && !excluded.includes(r) && !notApplicable.includes(r));
  const totalTerms = ranked.filter((r) => r.inTotal !== false).map((r) => r.value);
  const total = totalTerms.length ? sumCaps(totalTerms) : null;
  // #167: entity coverage is ranked / eligible; excluded rows are catalogued
  // but never eligible, and not-applicable rows are outside the cohort.
  const denominator = ranked.length + withheld.length;
  const catalogued = denominator + excluded.length;
  const remainder = {};
  for (const r of [...withheld, ...excluded]) {
    const k = `${excluded.includes(r) ? 'excluded' : 'withheld'}:${r.reason || r.status}`;
    remainder[k] = (remainder[k] || 0) + 1;
  }
  let status;
  if (catalogued === 0) status = COHORT_STATUS.noneYet;
  else if (ranked.length === 0) status = COHORT_STATUS.unavailable;
  else if (withheld.length > 0) status = COHORT_STATUS.partial;
  else status = COHORT_STATUS.published;
  return {
    cohort, measure, asOf: asOf ?? null, status, version: COHORT_TRANSFORMS_VERSION,
    label: measure === MEASURE.nftIndicative ? 'indicative' : null,
    ranked, withheld, excluded, notApplicable,
    total: total ? { measure, value: total.value, exact: total.exact, currency: 'USD', terms: total.terms } : null,
    coverage: {
      ranked: ranked.length, withheld: withheld.length, excluded: excluded.length, denominator, catalogued,
      remainder: Object.fromEntries(Object.entries(remainder).sort(([a], [b]) => (a < b ? -1 : 1))),
      inTotal: totalTerms.length, notInTotal: ranked.length - totalTerms.length,
      ratio: countRatio(ranked.length, denominator),
      cataloguedRatio: countRatio(ranked.length, catalogued),
      reference: catalogued === 0 ? { status: 'not-applicable', reason: 'empty cohort' }
        : total ? referenceCoverage(total, reference, measure, asOf, referenceBudgetMs) : { status: 'not-available', reason: 'nothing ranked' },
    },
  };
}

// ---- RWA (#171) ------------------------------------------------------------------

export const RWA_MEASURES = Object.freeze({ distributed: MEASURE.rwaDistributed, represented: MEASURE.rwaRepresented, nav: MEASURE.rwaNav });

function curatedProblem(c) {
  if (!c) return null;
  if (!c.steward_role || !ROLE_RE.test(c.steward_role)) return 'curated-without-steward-role';
  if (!c.document_ref || !String(c.document_ref).trim()) return 'curated-without-document';
  if (!Number.isInteger(c.review_date)) return 'curated-without-review-date';
  return null;
}

/**
 * One RWA asset × one measure.
 *   asset: { id, measures: ['distributed'|'represented'|'nav', …], inFungibleTotal? }
 *   observations (kind = the measure name):
 *     distributed: { supply: {base, decimals}, price: {amount, currency}, fx?, observed_at, source, evidence }
 *     represented: { amount: {value, currency}, fx?, observed_at, source, evidence, curated? }
 *     nav:         { amount: {value, currency}, valuation_date, fx?, observed_at, source, evidence, curated? }
 *   An observation with status 'empty' (a successful but empty feed) or
 *   'unavailable' is withheld, never treated as zero.
 */
export function rwaRow(asset, key, observations, { asOf, navBudgetMs } = {}) {
  const measure = RWA_MEASURES[key];
  if (!measure) throw new TypeError(`unknown RWA measure ${key}`);
  const base = { id: asset.id, measure, inTotal: !asset.inFungibleTotal, alsoInFungibleTotal: !!asset.inFungibleTotal };
  if (!(asset.measures || []).includes(key)) return { ...base, status: ROW_STATUS.notApplicable, reason: 'measure does not apply to this asset' };
  const o = latest(observations, asset.id, key, asOf);
  if (!o) return { ...base, status: ROW_STATUS.withheld, reason: 'no-observation' };
  const dated = { observedAt: o.observed_at, source: o.source ?? null };
  if (o.status === 'empty') return { ...base, ...dated, status: ROW_STATUS.unavailable, reason: 'empty-feed' };
  if (o.status === 'unavailable') return { ...base, ...dated, status: ROW_STATUS.unavailable, reason: 'source-unavailable' };
  const cp = curatedProblem(o.curated);
  if (cp) return { ...base, ...dated, status: ROW_STATUS.withheld, reason: cp };
  if (!o.curated && (!o.source || !o.evidence)) return { ...base, ...dated, status: ROW_STATUS.withheld, reason: 'no-evidence' };
  if (key === 'distributed' && o.curated) return { ...base, ...dated, status: ROW_STATUS.withheld, reason: 'distributed-must-be-chain-observed' };

  let value;
  if (key === 'distributed') {
    const r = circulatingCapUsd(o.supply, o.price, o.fx);
    value = r.status === CAP_STATUS.computed || r.status === CAP_STATUS.observedZero ? { ...r, measure } : r;
  } else {
    if (!o.amount || !ISO.test(String(o.amount.currency || ''))) return { ...base, ...dated, status: ROW_STATUS.withheld, reason: 'amount-currency-invalid' };
    if (key === 'nav') {
      if (!Number.isInteger(o.valuation_date)) return { ...base, ...dated, status: ROW_STATUS.withheld, reason: 'nav-without-valuation-date' };
      // The FX used for a non-USD NAV must be observed for the valuation date.
      if (o.amount.currency !== 'USD' && o.fx && o.fx.date !== isoDay(o.valuation_date)) {
        return { ...base, ...dated, valuationDate: o.valuation_date, status: ROW_STATUS.withheld, reason: 'fx-not-for-valuation-date' };
      }
    }
    value = amountUsd(o.amount.value, o.amount.currency, o.fx, measure);
  }
  if (value.status !== CAP_STATUS.computed && value.status !== CAP_STATUS.observedZero) {
    return { ...base, ...dated, status: ROW_STATUS.withheld, reason: value.status === CAP_STATUS.missingFx ? 'missing-fx' : value.reason || value.status };
  }
  const row = { ...base, ...dated, value, status: o.curated ? ROW_STATUS.curated : ROW_STATUS.computed };
  if (o.curated) row.curated = { stewardRole: o.curated.steward_role, documentRef: o.curated.document_ref, reviewDate: o.curated.review_date };
  if (key === 'nav') {
    row.valuationDate = o.valuation_date;
    row.navAgeMs = asOf != null ? asOf - o.valuation_date : null;
    if (navBudgetMs != null && asOf != null && row.navAgeMs > navBudgetMs) {
      return { ...base, ...dated, status: ROW_STATUS.staleNav, reason: 'nav-older-than-budget', valuationDate: o.valuation_date, navAgeMs: row.navAgeMs,
        history: { value: value.value, currency: 'USD', valuationDate: o.valuation_date } };
    }
  }
  return row;
}

/**
 * The three RWA cohorts, each ranked within its own measure. There is no
 * cross-measure total. When both distributed and NAV are computed for an
 * asset, a divergence block states their exact ratio; it is flagged when the
 * caller passes `divergenceThreshold` (set after baseline measurement).
 */
export function rwaCohorts(assets, observations, { asOf, navBudgetMs, references = {}, referenceBudgetMs, divergenceThreshold } = {}) {
  const rowsBy = { distributed: [], represented: [], nav: [] };
  for (const a of [...assets].sort(byId)) for (const k of Object.keys(rowsBy)) rowsBy[k].push(rwaRow(a, k, observations, { asOf, navBudgetMs }));
  const divergence = [];
  for (const a of [...assets].sort(byId)) {
    const d = rowsBy.distributed.find((r) => r.id === a.id), n = rowsBy.nav.find((r) => r.id === a.id);
    if (!d || !n || !d.value || !n.value || d.value.status !== CAP_STATUS.computed || n.value.status !== CAP_STATUS.computed) continue;
    const ratio = ratio6(d.value, n.value);
    const entry = { id: a.id, distributedUsd: d.value.value, navUsd: n.value.value, distributedToNav: ratio };
    if (divergenceThreshold != null) {
      const dev = parseDecimal(ratio), one = 1_000_000n;
      const off = dev.int > one ? dev.int - one : one - dev.int;
      entry.flagged = off > parseDecimal(divergenceThreshold).int * 10n ** BigInt(6 - parseDecimal(divergenceThreshold).scale);
      entry.threshold = divergenceThreshold;
    }
    divergence.push(entry);
  }
  return {
    asOf: asOf ?? null,
    cohorts: {
      'rwa-distributed': rankCohort('rwa-distributed', rowsBy.distributed, { asOf, reference: references['rwa-distributed'], referenceBudgetMs }),
      'rwa-represented': rankCohort('rwa-represented', rowsBy.represented, { asOf, reference: references['rwa-represented'], referenceBudgetMs }),
      'rwa-nav': rankCohort('rwa-nav', rowsBy.nav, { asOf, reference: references['rwa-nav'], referenceBudgetMs }),
    },
    divergence,
  };
}

// ---- NFT (#172) ------------------------------------------------------------------

export const DEFAULT_BID_LEVELS = Object.freeze(['1', '0.9', '0.8']); // fractions of the floor

function mulDec(a, b) {
  const x = parseDecimal(a), y = parseDecimal(b);
  return x && y ? formatFixed(x.int * y.int, x.scale + y.scale) : null;
}
function cmpDec(a, b) {
  const x = parseDecimal(a), y = parseDecimal(b);
  const s = x.scale > y.scale ? x.scale : y.scale;
  const p = x.int * 10n ** BigInt(s - x.scale), q = y.int * 10n ** BigInt(s - y.scale);
  return p < q ? -1 : p > q ? 1 : 0;
}
function addDec(a, b) {
  const x = parseDecimal(a), y = parseDecimal(b);
  const s = x.scale > y.scale ? x.scale : y.scale;
  return formatFixed(x.int * 10n ** BigInt(s - x.scale) + y.int * 10n ** BigInt(s - y.scale), s);
}

/** Floor price in USD at asOf: a USD/ISO quote directly, or a crypto quote via a dated price observation. */
function floorUsd(floor, observations, asOf, budgetMs) {
  if (ISO.test(String(floor.currency || ''))) return { amount: floor.amount, currency: floor.currency, fx: floor.fx };
  if (floor.quoteAssetId) {
    const p = latest(observations, floor.quoteAssetId, 'price', asOf);
    if (!p || p.status === 'unavailable') return { error: 'no-quote-price' };
    if (budgetMs != null && Math.abs(floor.observed_at - p.observed_at) > budgetMs) return { error: 'quote-price-not-contemporaneous' };
    const amt = mulDec(floor.amount, p.amount);
    return amt ? { amount: amt, currency: 'USD', quotePrice: { assetId: floor.quoteAssetId, amount: p.amount, observedAt: p.observed_at } } : { error: 'floor-not-decimal' };
  }
  return { error: 'floor-currency-invalid' };
}

/**
 * One NFT collection. Inclusion (#153) is decided upstream and passed in as
 * `collection.inclusion`; identity must be resolved to a contract (and token
 * range when a contract hosts several collections).
 *   observations: floor { amount, currency | quoteAssetId, observed_at, source, status? }
 *                 eligible { base, definition: 'nft_eligible', observed_at, source }
 *                 sales { window, count, volume: {amount, currency}, observed_at, source, status? }
 *                 bids { levels: [{ price, quantity }], observed_at, source, status? }
 *                 price (of a quote asset) { amount (USD), observed_at }
 */
export function nftRow(collection, observations, { asOf, floorBudgetMs, bidLevels = DEFAULT_BID_LEVELS } = {}) {
  const measure = MEASURE.nftIndicative;
  const base = { id: collection.id, measure, label: 'indicative', identity: { contract: collection.contract ?? null, tokenRange: collection.tokenRange ?? null } };
  if (collection.inclusion && collection.inclusion.status === 'excluded') return { ...base, status: ROW_STATUS.excludedSpam, reason: collection.inclusion.reason || 'excluded-by-inclusion-policy' };
  if (collection.identity !== 'resolved' || !collection.contract) return { ...base, status: ROW_STATUS.identityUnresolved, reason: 'collection identity not resolved to a contract' };

  const fl = latest(observations, collection.id, 'floor', asOf);
  if (!fl) return { ...base, status: ROW_STATUS.noFloor, reason: 'no valid listing observed' };
  if (fl.status === 'unavailable') return { ...base, status: ROW_STATUS.unavailable, reason: 'floor source unavailable', observedAt: fl.observed_at };
  const floor = { amount: fl.amount, currency: fl.currency ?? null, quoteAssetId: fl.quoteAssetId ?? null, observedAt: fl.observed_at, source: fl.source ?? null };
  if (floorBudgetMs != null && asOf != null && asOf - fl.observed_at > floorBudgetMs) {
    return { ...base, status: ROW_STATUS.staleFloor, reason: 'floor older than budget', history: floor };
  }
  const el = latest(observations, collection.id, 'eligible', asOf);
  if (!el || el.status === 'unavailable' || typeof el.base !== 'string' || !/^(0|[1-9][0-9]*)$/.test(el.base) || el.base === '0') {
    return { ...base, status: ROW_STATUS.noEligibleSupply, reason: 'eligible supply unavailable', floor };
  }
  const usd = floorUsd(fl, observations, asOf, floorBudgetMs);
  if (usd.error) return { ...base, status: ROW_STATUS.withheld, reason: usd.error, floor };
  const v = circulatingCapUsd({ base: el.base, decimals: 0 }, { amount: usd.amount, currency: usd.currency }, usd.fx);
  if (v.status !== CAP_STATUS.computed) return { ...base, status: ROW_STATUS.withheld, reason: v.reason || v.status, floor };
  const value = { ...v, measure };

  const parts = [];
  // Sales and bids are evidence beside the indicative value; they never
  // change it. Each is used only when fresh against the same budget as the
  // floor, in the floor's unit (bids without a stated unit are quoted like the
  // floor), and well-formed. Otherwise it is listed as missing, with a reason.
  const stale = (o) => floorBudgetMs != null && asOf != null && asOf - o.observed_at > floorBudgetMs;
  const unitOf = (o) => (o.currency ? { currency: o.currency } : o.quoteAssetId ? { quoteAssetId: o.quoteAssetId } : null);
  const floorUnit = fl.quoteAssetId ? { quoteAssetId: fl.quoteAssetId } : { currency: fl.currency };
  const sameUnit = (u) => !u || (u.currency && u.currency === floorUnit.currency) || (u.quoteAssetId && u.quoteAssetId === floorUnit.quoteAssetId);
  const toUsd = (amount) => (usd.quotePrice ? mulDec(amount, usd.quotePrice.amount) : amount);
  const DEC = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/, INT = /^(0|[1-9][0-9]*)$/;

  const sl = latest(observations, collection.id, 'sales', asOf);
  let sales;
  if (!sl || sl.status === 'unavailable') { parts.push('sales'); sales = { status: 'unavailable' }; }
  else if (stale(sl)) { parts.push('sales'); sales = { status: 'stale', reason: 'sales observation older than budget', observedAt: sl.observed_at }; }
  else if (!INT.test(String(sl.count))) { parts.push('sales'); sales = { status: 'rejected-input', reason: 'sales count not a whole number', observedAt: sl.observed_at }; }
  else {
    sales = { status: sl.count === '0' ? 'observed-zero' : 'observed', window: sl.window, count: sl.count, volume: sl.volume ?? null, observedAt: sl.observed_at, source: sl.source ?? null, washTradingFlag: null /* reserved for #113 */ };
    // Average executed price against the floor: evidence only, no threshold
    // (a threshold would be an invented number; #113 owns manipulation).
    const vol = sl.volume;
    if (sl.count !== '0' && vol && DEC.test(String(vol.amount))) {
      const volUsd = vol.currency === 'USD' ? vol.amount : sameUnit(unitOf(vol)) && unitOf(vol) ? toUsd(vol.amount) : null;
      const f = parseDecimal(usd.amount), v = volUsd && parseDecimal(volUsd);
      sales.averageToFloor = v && f.int > 0n
        ? formatFixed(roundHalfEven((v.int * 10n ** BigInt(f.scale + 30)) / (BigInt(sl.count) * f.int * 10n ** BigInt(v.scale)), 30, 6), 6)
        : null;
      if (!v) sales.averageToFloorReason = 'sales volume in a unit that cannot be converted at the floor time';
    }
  }

  const bd = latest(observations, collection.id, 'bids', asOf);
  let bids;
  if (!bd || bd.status === 'unavailable') { parts.push('bids'); bids = { status: 'unavailable' }; }
  else if (stale(bd)) { parts.push('bids'); bids = { status: 'stale', reason: 'bid book older than budget', observedAt: bd.observed_at }; }
  else if (!sameUnit(unitOf(bd))) { parts.push('bids'); bids = { status: 'unit-mismatch', reason: 'bids quoted in a different unit from the floor', observedAt: bd.observed_at }; }
  else if (!(bd.levels || []).every((b) => b && DEC.test(String(b.price)) && INT.test(String(b.quantity)))) {
    parts.push('bids'); bids = { status: 'rejected-input', reason: 'bid level without a decimal price and a whole quantity', observedAt: bd.observed_at };
  } else {
    const levels = (bd.levels || []).map((b) => ({ price: toUsd(String(b.price)), quantity: String(b.quantity) }));
    const floorUsdAmt = usd.amount;
    const depth = bidLevels.map((lv) => {
      const threshold = mulDec(floorUsdAmt, lv);
      let value0 = '0', qty = 0n;
      for (const b of levels) if (cmpDec(b.price, threshold) >= 0) { value0 = addDec(value0, mulDec(b.price, b.quantity)); qty += BigInt(b.quantity); }
      return { level: lv, minPrice: threshold, quantity: qty.toString(), value: value0 };
    });
    const atFloor = levels.reduce((q, b) => (cmpDec(b.price, floorUsdAmt) >= 0 ? q + BigInt(b.quantity) : q), 0n);
    bids = {
      status: levels.length ? 'observed' : 'observed-zero', currency: 'USD', depth, absorbableFloorSales: atFloor.toString(),
      // More bids at the floor than items exist: the book cannot all fill. Shown, not capped.
      exceedsEligibleSupply: atFloor > BigInt(el.base),
      observedAt: bd.observed_at, source: bd.source ?? null,
    };
  }
  return {
    ...base, value, floor: { ...floor, usd: usd.amount, quotePrice: usd.quotePrice ?? null },
    eligibleSupply: { base: el.base, definition: el.definition ?? 'nft_eligible', observedAt: el.observed_at, source: el.source ?? null },
    sales, bids,
    status: parts.length ? ROW_STATUS.partial : ROW_STATUS.computed,
    ...(parts.length ? { missing: parts } : {}),
  };
}

export function nftIndicativeCohort(collections, observations, { asOf, floorBudgetMs, bidLevels, reference, referenceBudgetMs } = {}) {
  const rows = [...collections].sort(byId).map((c) => nftRow(c, observations, { asOf, floorBudgetMs, bidLevels }));
  return rankCohort('nft-indicative', rows, { asOf, reference, referenceBudgetMs });
}
