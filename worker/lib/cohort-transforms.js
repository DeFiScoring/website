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

export const COHORT_TRANSFORMS_VERSION = '2.2.0';

// RWA (rules 2.0.0, docs/methodology/rwa-cohorts.md): both RWA cohorts rank
// one value, supply x issuer NAV per token, as RWA.xyz's bridged token value
// does. Market value (supply x market price) and a reported fund-level NAV
// are comparison measures only: shown beside the ranked value, never ranked.
export const MEASURE = Object.freeze({
  rwaNavValue: 'rwa_nav_value',
  rwaMarketValue: 'rwa_market_value',
  rwaFundNav: 'rwa_fund_nav',
  nftIndicative: 'nft_indicative_value',
});

// RWA cohorts are split by tokenization type (whether the token can move to
// wallets outside the issuing platform), not by valuation basis.
export const COHORT = Object.freeze({
  'rwa-distributed': MEASURE.rwaNavValue,
  'rwa-represented': MEASURE.rwaNavValue,
  'nft-indicative': MEASURE.nftIndicative,
});
export const TOKENIZATION_TYPES = Object.freeze(['distributed', 'represented']);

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
  excludedStablecoin: 'excluded-stablecoin',
  typeUnclassified: 'type-unclassified',
});

const RANKABLE = new Set([ROW_STATUS.computed, ROW_STATUS.curated, ROW_STATUS.partial]);
const ISO = /^[A-Z]{3}$/;
const ROLE_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/; // a role slug, not a personal name
const DAY_MS = 86_400_000;
const isoDay = (ms) => new Date(ms - (ms % DAY_MS)).toISOString().slice(0, 10);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---- shared ---------------------------------------------------------------------

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null');
const NOT_VALUE = new Set(['source', 'evidence', 'obs_id', 'curated']);
const valueOf = (o) => canonical(Object.fromEntries(Object.entries(o).filter(([k]) => !NOT_VALUE.has(k))));
const reported = (o) => o.status !== 'unavailable' && o.status !== 'empty';

/**
 * Latest observation for (subject, kind) at or before asOf. Several at that same
 * time must agree: when they differ, none is chosen and the status is
 * `conflicting`. When they agree, the pick does not depend on the input order.
 */
function latest(observations, subjectId, kind, asOf) {
  let same = [];
  for (const o of observations) {
    if (!o || o.subject_id !== subjectId || o.kind !== kind) continue;
    if (asOf != null && o.observed_at > asOf) continue;
    if (!same.length || o.observed_at > same[0].observed_at) same = [o];
    else if (o.observed_at === same[0].observed_at) same.push(o);
  }
  if (same.length < 2) return same[0] ?? null;
  // A source that failed beside one that answered is no contradiction.
  if (same.some(reported)) same = same.filter(reported);
  if (new Set(same.map(valueOf)).size > 1) return { subject_id: subjectId, kind, observed_at: same[0].observed_at, status: 'conflicting' };
  const keyed = same.map((o) => [canonical(o), o]);
  return keyed.reduce((a, b) => (b[0] < a[0] ? b : a))[1];
}
const isBudget = (ms) => Number.isFinite(ms) && ms >= 0;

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
  const EXCLUDED = new Set([ROW_STATUS.excludedSpam, ROW_STATUS.identityUnresolved, ROW_STATUS.excludedStablecoin]);
  const excluded = sorted.filter((r) => EXCLUDED.has(r.status));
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

function curatedProblem(c, asOf) {
  if (!c) return null;
  if (!c.steward_role || !ROLE_RE.test(c.steward_role)) return 'curated-without-steward-role';
  if (!c.document_ref || !String(c.document_ref).trim()) return 'curated-without-document';
  if (!Number.isInteger(c.review_date)) return 'curated-without-review-date';
  // A review recorded after the snapshot was not known at it: the snapshot is rebuilt without it.
  if (asOf != null && c.review_date > asOf) return 'curated-reviewed-after-snapshot';
  return null;
}

/** An asset's tokenization type, or the reason it cannot be placed in a cohort. */
export function tokenizationType(asset, { asOf } = {}) {
  const t = asset.tokenizationType;
  if (!TOKENIZATION_TYPES.includes(t)) return { type: null, reason: t == null ? 'type-not-declared' : 'type-unknown' };
  const p = curatedProblem(asset.typeEvidence, asOf);
  if (!asset.typeEvidence || p) return { type: null, reason: p ? p.replace('curated', 'type') : 'type-without-evidence' };
  return { type: t, evidence: { stewardRole: asset.typeEvidence.steward_role, documentRef: asset.typeEvidence.document_ref, reviewDate: asset.typeEvidence.review_date } };
}

const usable = (o, asOf) => {
  if (!o) return 'no-observation';
  if (o.status === 'empty') return 'empty-feed';
  if (o.status === 'unavailable') return 'source-unavailable';
  if (o.status === 'conflicting') return 'conflicting-observations';
  const cp = curatedProblem(o.curated, asOf);
  if (cp) return cp;
  if (!o.curated && (!o.source || !o.evidence)) return 'no-evidence';
  return null;
};
const withheldStatus = (reason) => (reason === 'empty-feed' || reason === 'source-unavailable' ? ROW_STATUS.unavailable : ROW_STATUS.withheld);

/** Exact USD value of `supply` × a per-token amount, or a withheld reason. */
function perTokenValue(supply, perToken, fx, measure) {
  const r = circulatingCapUsd(supply, perToken, fx);
  if (r.status === CAP_STATUS.computed || r.status === CAP_STATUS.observedZero) return { value: { ...r, measure } };
  return { reason: r.status === CAP_STATUS.missingFx ? 'missing-fx' : r.reason || r.status };
}

/**
 * One RWA asset, ranked by supply × issuer NAV per token (rwa_nav_value).
 *   asset: { id, tokenizationType: 'distributed'|'represented',
 *            typeEvidence: { steward_role, document_ref, review_date },
 *            assetClass?: 'stablecoin' }
 *   observations (by kind):
 *     supply:   { supply: {base, decimals}, observed_at, source, evidence, curated? }
 *               token supply, netted per #164 by the caller. A distributed
 *               asset's supply must be chain-observed; a represented asset's
 *               may be platform-reported with steward evidence (curated).
 *     nav:      { navPerToken: {amount, currency}, valuation_date, series?, fx?,
 *                 observed_at, source, evidence, curated? } issuer-reported
 *     price:    { price: {amount, currency}, fx?, observed_at, source, evidence }   comparison only
 *     fund_nav: { amount: {value, currency}, valuation_date, fx?, observed_at, source, evidence } comparison only
 * `navBudgetMs` is required: without it nothing is ranked. `supplyBudgetMs`
 * defaults to it. A stale NAV is withheld with dated history. (RWA.xyz carries the last NAV
 * forward; this transform does not present a stale value as current.)
 */
export function rwaRow(asset, observations, { asOf, navBudgetMs, supplyBudgetMs = navBudgetMs } = {}) {
  const measure = MEASURE.rwaNavValue;
  const tt = tokenizationType(asset, { asOf });
  const base = { id: asset.id, measure, tokenizationType: tt.type, ...(tt.evidence ? { typeEvidence: tt.evidence } : {}) };
  // RWA.xyz excludes stablecoins from RWA figures; they are counted once, in the fungible total.
  if (asset.assetClass === 'stablecoin') return { ...base, status: ROW_STATUS.excludedStablecoin, reason: 'stablecoin-counted-in-fungible-total' };
  if (!tt.type) return { ...base, status: ROW_STATUS.typeUnclassified, reason: tt.reason };

  const so = latest(observations, asset.id, 'supply', asOf);
  const sp = usable(so, asOf);
  if (sp) return { ...base, status: withheldStatus(sp), reason: `supply:${sp}` };
  if (so.curated && tt.type === 'distributed') return { ...base, status: ROW_STATUS.withheld, reason: 'supply:distributed-must-be-chain-observed' };
  const supply = { base: so.supply?.base, decimals: so.supply?.decimals, observedAt: so.observed_at, source: so.source ?? null,
    ...(so.curated ? { curated: { stewardRole: so.curated.steward_role, documentRef: so.curated.document_ref, reviewDate: so.curated.review_date } } : {}) };

  if (!Number.isFinite(asOf)) return { ...base, supply, status: ROW_STATUS.withheld, reason: 'as-of-not-set' };
  if (!isBudget(navBudgetMs)) return { ...base, supply, status: ROW_STATUS.withheld, reason: 'nav:budget-not-set' };
  if (!isBudget(supplyBudgetMs)) return { ...base, supply, status: ROW_STATUS.withheld, reason: 'supply:budget-not-set' };

  const no = latest(observations, asset.id, 'nav', asOf);
  const np = usable(no, asOf);
  if (np) return { ...base, supply, status: withheldStatus(np), reason: `nav:${np}` };
  const nt = no.navPerToken;
  if (!nt || !ISO.test(String(nt.currency || ''))) return { ...base, supply, status: ROW_STATUS.withheld, reason: 'nav:currency-invalid' };
  if (!Number.isInteger(no.valuation_date)) return { ...base, supply, status: ROW_STATUS.withheld, reason: 'nav:without-valuation-date' };
  if (no.valuation_date > asOf) return { ...base, supply, valuationDate: no.valuation_date, status: ROW_STATUS.withheld, reason: 'nav:valuation-after-snapshot' };
  // The FX used for a non-USD NAV must be observed for the valuation date.
  if (nt.currency !== 'USD' && no.fx && no.fx.date !== isoDay(no.valuation_date)) {
    return { ...base, supply, valuationDate: no.valuation_date, status: ROW_STATUS.withheld, reason: 'nav:fx-not-for-valuation-date' };
  }
  const nav = { perToken: nt.amount, currency: nt.currency, valuationDate: no.valuation_date, series: no.series ?? null, source: no.source ?? null,
    ...(no.curated ? { curated: { stewardRole: no.curated.steward_role, documentRef: no.curated.document_ref, reviewDate: no.curated.review_date } } : {}) };
  const navAgeMs = asOf - no.valuation_date;
  const v = perTokenValue({ base: supply.base, decimals: supply.decimals }, { amount: nt.amount, currency: nt.currency }, no.fx, measure);
  if (!v.value) return { ...base, supply, nav, status: ROW_STATUS.withheld, reason: `value:${v.reason}` };
  if (navAgeMs > navBudgetMs) {
    return { ...base, supply, nav, navAgeMs, status: ROW_STATUS.staleNav, reason: 'nav-older-than-budget',
      history: { value: v.value.value, currency: 'USD', valuationDate: no.valuation_date } };
  }
  if (!(asOf - so.observed_at <= supplyBudgetMs)) return { ...base, supply, nav, navAgeMs, status: ROW_STATUS.withheld, reason: 'supply:older-than-budget' };
  return { ...base, supply, nav, navAgeMs, value: v.value, status: so.curated || no.curated ? ROW_STATUS.curated : ROW_STATUS.computed };
}

/**
 * What a snapshot row stores of an asset's NAV evidence (#171), for the
 * member's `inputs.rwa`: the tokenization type and who reviewed it, the NAV's
 * valuation date, series and age at the snapshot, and the steward evidence of
 * a curated supply or NAV. Roles and document references, never a name.
 */
export function navEvidence(row) {
  const at = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const review = (e) => (e ? { steward_role: e.stewardRole, document_ref: e.documentRef, reviewed_at: at(e.reviewDate) } : null);
  const n = row?.nav, s = row?.supply;
  const valued = n?.valuationDate ?? row?.valuationDate ?? null;
  return {
    tokenization_type: row?.tokenizationType ?? null, type_review: review(row?.typeEvidence),
    nav_valuation_date: at(valued), nav_age_s: row?.navAgeMs == null ? null : (row.navAgeMs - (row.navAgeMs % 1000)) / 1000,
    nav_series: n?.series ?? null, nav_source_id: n?.source ?? null, nav_review: review(n?.curated),
    supply_source_id: s?.source ?? null, supply_observed_at: at(s?.observedAt), supply_review: review(s?.curated),
  };
}

/** Comparison measures for one asset: market value and reported fund NAV. Never ranked. */
function rwaComparisons(asset, row, observations, asOf) {
  const out = { id: asset.id };
  const supply = row.supply && { base: row.supply.base, decimals: row.supply.decimals };
  const po = latest(observations, asset.id, 'price', asOf);
  if (supply && po && !usable(po, asOf) && !po.curated) {
    const m = perTokenValue(supply, po.price, po.fx, MEASURE.rwaMarketValue);
    if (m.value) out.marketValue = { measure: MEASURE.rwaMarketValue, value: m.value.value, observedAt: po.observed_at };
    if (m.value && row.value) out.marketToNavValue = ratio6(m.value, row.value);
  }
  const fo = latest(observations, asset.id, 'fund_nav', asOf);
  if (fo && !usable(fo, asOf) && fo.amount && Number.isInteger(fo.valuation_date) && fo.valuation_date <= asOf) {
    const f = amountUsd(fo.amount.value, fo.amount.currency, fo.fx, MEASURE.rwaFundNav);
    if (f.status === CAP_STATUS.computed) {
      out.fundNav = { measure: MEASURE.rwaFundNav, value: f.value, valuationDate: fo.valuation_date };
      if (row.value) out.tokenShareOfFundNav = ratio6(row.value, f);
    }
  }
  return out;
}

/**
 * The two RWA cohorts: rwa-distributed and rwa-represented, both ranked by
 * rwa_nav_value. An asset sits in the cohort of its tokenization type.
 * Assets without an evidenced type are listed in `unclassified` (outside both
 * denominators); stablecoins are excluded rows of their type's cohort when
 * typed, else listed in `unclassified` with the stablecoin reason.
 * `comparisons` carries market value and fund NAV beside the ranked value; a
 * market/NAV ratio is flagged only when the caller passes
 * `divergenceThreshold` (set after baseline measurement).
 */
export function rwaCohorts(assets, observations, { asOf, navBudgetMs, supplyBudgetMs, references = {}, referenceBudgetMs, divergenceThreshold } = {}) {
  const rowsBy = { distributed: [], represented: [] };
  const unclassified = [], comparisons = [];
  for (const a of [...assets].sort(byId)) {
    const row = rwaRow(a, observations, { asOf, navBudgetMs, supplyBudgetMs });
    if (row.tokenizationType) rowsBy[row.tokenizationType].push(row);
    else unclassified.push({ id: a.id, status: row.status, reason: row.reason });
    if (row.status === ROW_STATUS.excludedStablecoin || row.status === ROW_STATUS.typeUnclassified) continue;
    const c = rwaComparisons(a, row, observations, asOf);
    if (c.marketToNavValue && divergenceThreshold != null) {
      const dev = parseDecimal(c.marketToNavValue), one = 1_000_000n, th = parseDecimal(divergenceThreshold);
      const off = dev.int > one ? dev.int - one : one - dev.int;
      c.flagged = off > th.int * 10n ** BigInt(6 - th.scale);
      c.threshold = divergenceThreshold;
    }
    if (Object.keys(c).length > 1) comparisons.push(c);
  }
  return {
    asOf: asOf ?? null,
    rulesVersion: COHORT_TRANSFORMS_VERSION,
    cohorts: {
      'rwa-distributed': rankCohort('rwa-distributed', rowsBy.distributed, { asOf, reference: references['rwa-distributed'], referenceBudgetMs }),
      'rwa-represented': rankCohort('rwa-represented', rowsBy.represented, { asOf, reference: references['rwa-represented'], referenceBudgetMs }),
    },
    unclassified,
    comparisons,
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
    if (p?.status === 'conflicting') return { error: 'quote-price-conflicting' };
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
 * range when a contract hosts several collections). `floorBudgetMs` is required:
 * without it nothing is ranked. `eligibleBudgetMs` defaults to it.
 *   observations: floor { amount, currency | quoteAssetId, observed_at, source, status? }
 *                 eligible { base, definition: 'nft_eligible', observed_at, source }
 *                 sales { window, count, volume: {amount, currency}, observed_at, source, status? }
 *                 bids { levels: [{ price, quantity }], observed_at, source, status? }
 *                 price (of a quote asset) { amount (USD), observed_at }
 */
export function nftRow(collection, observations, { asOf, floorBudgetMs, eligibleBudgetMs = floorBudgetMs, bidLevels = DEFAULT_BID_LEVELS } = {}) {
  const measure = MEASURE.nftIndicative;
  const base = { id: collection.id, measure, label: 'indicative', identity: { contract: collection.contract ?? null, tokenRange: collection.tokenRange ?? null } };
  if (collection.inclusion && collection.inclusion.status === 'excluded') {
    // Listed with its reason and its review state (#153 queue): never shown as confirmed when no one reviewed it.
    // A review needs a date, and one recorded after the snapshot was not known at it.
    const inc = collection.inclusion;
    const known = !!inc.review_state && Number.isInteger(inc.reviewed_at) && !(asOf != null && inc.reviewed_at > asOf);
    return { ...base, status: ROW_STATUS.excludedSpam, reason: inc.reason || 'excluded-by-inclusion-policy',
      review: known ? { state: inc.review_state, reviewedAt: inc.reviewed_at, reviewerRole: inc.reviewer_role ?? null } : { state: 'unreviewed', reviewedAt: null, reviewerRole: null } };
  }
  if (collection.identity !== 'resolved' || !collection.contract) return { ...base, status: ROW_STATUS.identityUnresolved, reason: 'collection identity not resolved to a contract' };

  const fl = latest(observations, collection.id, 'floor', asOf);
  if (!fl) return { ...base, status: ROW_STATUS.noFloor, reason: 'no valid listing observed' };
  if (fl.status === 'unavailable') return { ...base, status: ROW_STATUS.unavailable, reason: 'floor source unavailable', observedAt: fl.observed_at };
  if (fl.status === 'conflicting') return { ...base, status: ROW_STATUS.withheld, reason: 'floor:conflicting-observations', observedAt: fl.observed_at };
  const floor = { amount: fl.amount, currency: fl.currency ?? null, quoteAssetId: fl.quoteAssetId ?? null, observedAt: fl.observed_at, source: fl.source ?? null };
  if (!Number.isFinite(asOf)) return { ...base, status: ROW_STATUS.withheld, reason: 'as-of-not-set', floor };
  if (!isBudget(floorBudgetMs) || !isBudget(eligibleBudgetMs)) return { ...base, status: ROW_STATUS.withheld, reason: 'floor:budget-not-set', floor };
  if (asOf - fl.observed_at > floorBudgetMs) {
    return { ...base, status: ROW_STATUS.staleFloor, reason: 'floor older than budget', history: floor };
  }
  const el = latest(observations, collection.id, 'eligible', asOf);
  if (el?.status === 'conflicting') return { ...base, status: ROW_STATUS.withheld, reason: 'eligible-supply:conflicting-observations', floor };
  if (!el || el.status === 'unavailable' || typeof el.base !== 'string' || !/^(0|[1-9][0-9]*)$/.test(el.base) || el.base === '0') {
    return { ...base, status: ROW_STATUS.noEligibleSupply, reason: 'eligible supply unavailable', floor };
  }
  if (!(asOf - el.observed_at <= eligibleBudgetMs)) return { ...base, status: ROW_STATUS.noEligibleSupply, reason: 'eligible supply older than budget', floor };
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
  const stale = (o) => asOf - o.observed_at > floorBudgetMs;
  const disagree = (o) => ({ status: 'conflicting', reason: 'observations of the same time disagree', observedAt: o.observed_at });
  const unitOf = (o) => (o.currency ? { currency: o.currency } : o.quoteAssetId ? { quoteAssetId: o.quoteAssetId } : null);
  const floorUnit = fl.quoteAssetId ? { quoteAssetId: fl.quoteAssetId } : { currency: fl.currency };
  const sameUnit = (u) => !u || (u.currency && u.currency === floorUnit.currency) || (u.quoteAssetId && u.quoteAssetId === floorUnit.quoteAssetId);
  const toUsd = (amount) => (usd.quotePrice ? mulDec(amount, usd.quotePrice.amount) : amount);
  const DEC = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/, INT = /^(0|[1-9][0-9]*)$/;

  const sl = latest(observations, collection.id, 'sales', asOf);
  let sales;
  if (!sl || sl.status === 'unavailable') { parts.push('sales'); sales = { status: 'unavailable' }; }
  else if (sl.status === 'conflicting') { parts.push('sales'); sales = disagree(sl); }
  else if (stale(sl)) { parts.push('sales'); sales = { status: 'stale', reason: 'sales observation older than budget', observedAt: sl.observed_at }; }
  else if (!INT.test(String(sl.count))) { parts.push('sales'); sales = { status: 'rejected-input', reason: 'sales count not a whole number', observedAt: sl.observed_at }; }
  else {
    sales = { status: String(sl.count) === '0' ? 'observed-zero' : 'observed', window: sl.window, count: String(sl.count), volume: sl.volume ?? null, observedAt: sl.observed_at, source: sl.source ?? null, washTradingFlag: null /* reserved for #113 */ };
    // Average executed price against the floor: evidence only, no threshold
    // (a threshold would be an invented number; #113 owns manipulation).
    const vol = sl.volume;
    if (String(sl.count) !== '0' && vol && DEC.test(String(vol.amount))) {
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
  else if (bd.status === 'conflicting') { parts.push('bids'); bids = disagree(bd); }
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

/**
 * What a snapshot row stores of a collection's sales and bids (#172), for the
 * member's `inputs.nft`. Evidence beside the indicative value, never part of
 * it. A part that was not usable keeps its status and reason and no figure.
 * The two sources the value itself was made from are stored too: the read
 * checks their licences before it serves the value.
 */
export function nftEvidence(row) {
  const at = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const s = row?.sales, b = row?.bids;
  const none = (x) => ({ status: x?.status ?? 'unavailable', reason: x?.reason ?? 'not-observed', observed_at: at(x?.observedAt), source_id: null });
  const seen = (x) => x && (x.status === 'observed' || x.status === 'observed-zero');
  return {
    floor_source_id: row?.floor?.source ?? null, eligible_supply_source_id: row?.eligibleSupply?.source ?? null,
    executed_sales: seen(s) ? {
      status: s.status, reason: null, observed_at: at(s.observedAt), source_id: s.source, window: s.window ?? null, count: s.count,
      volume: s.volume ? { value: String(s.volume.amount), unit: s.volume.currency ?? s.volume.quoteAssetId ?? null } : null,
      average_to_floor: s.averageToFloor ?? null, wash_trading_flag: null,
    } : none(s),
    bid_depth: seen(b) ? {
      status: b.status, reason: null, observed_at: at(b.observedAt), source_id: b.source, unit: b.currency,
      levels: b.depth.map((d) => ({ level: d.level, min_price: d.minPrice, quantity: d.quantity, value: d.value })),
      absorbable_floor_sales: b.absorbableFloorSales, exceeds_eligible_supply: b.exceedsEligibleSupply,
    } : none(b),
  };
}

export function nftIndicativeCohort(collections, observations, { asOf, floorBudgetMs, eligibleBudgetMs, bidLevels, reference, referenceBudgetMs } = {}) {
  const rows = [...collections].sort(byId).map((c) => nftRow(c, observations, { asOf, floorBudgetMs, eligibleBudgetMs, bidLevels }));
  return rankCohort('nft-indicative', rows, { asOf, reference, referenceBudgetMs });
}
