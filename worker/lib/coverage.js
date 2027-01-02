// worker/lib/coverage.js — entity and cap-weighted coverage (#167).
// ----------------------------------------------------------------------------
// Pure kernel: snapshot rows + chain legs + reference totals -> metric rows.
// Plus two thin D1 helpers (persistCoverage, coverageSeries). publication-gate.js
// stores the rows when it publishes. Contract: docs/data-contracts/capitalization.md, "Coverage".
//
// Wording rule: coverage is "of the catalogue" or "of the stated reference",
// never a share of "the market" without the reference named.
//
// Exact arithmetic throughout: counts are integers; USD values are decimal
// strings at cap-math's OUTPUT_SCALE, summed as BigInt. A ratio is floored to
// 6 decimal places and may exceed 1 only for a partial reference, where it
// is flagged rather than capped.
// ----------------------------------------------------------------------------

import { parseDecimal, formatFixed, OUTPUT_SCALE } from './cap-math.js';

export const COVERAGE_RULES_VERSION = '1.1.0';
// Owner decision (#169, 2026-12-10): in a fixed-size cohort, a candidate that
// passes the inclusion policy but falls outside the size cut counts in the
// eligible denominator, so the cut shows in the headline entity ratio. The
// snapshot keeps it as excluded:outside-cohort-size (n_eligible unchanged);
// coverage counts it as eligible. Rules 1.0.0 left it out.
export const SIZE_CUT_REASON = 'outside-cohort-size';
const isSizeCut = (r) => r.row_status === 'excluded' && r.reason === SIZE_CUT_REASON;
export const METRIC_STATUS = Object.freeze(['computed', 'not-available', 'partial-reference', 'stale-reference', 'not-applicable']);
export const ALL_CHAINS = '*';
export const WORDING = Object.freeze({
  entity: 'ranked subjects of the eligible catalogued subjects in this cohort, including eligible subjects outside the cohort size',
  entity_catalogued: 'ranked subjects of all catalogued subjects in this cohort',
  cap_weighted: 'sum of published caps of the stated reference total; not a share of the market unless the reference says so',
});
// By-chain attribution: an asset's cap is split across chains in proportion
// to its counted native-leg supply (netted per #164); bridged and excluded
// legs carry no share. Shares are allocated in micro-USD by largest
// remainder, ties broken by chain id, so the per-chain caps sum exactly to
// the asset's cap.
export const CHAIN_RULE = 'native-leg supply share (netted, #164); largest remainder at 6 dp, ties by chain id';

const RATIO_SCALE = 6;
const RATIO_ONE = 10n ** BigInt(RATIO_SCALE);
// USD decimal string -> micro-USD BigInt. More than 6 places is refused:
// published caps and reference totals are stated at OUTPUT_SCALE or coarser.
const usd = (s) => {
  if (typeof s !== 'string') throw new TypeError('USD values are decimal strings, never numbers');
  const d = parseDecimal(s);
  if (!d || d.int < 0n || d.scale > OUTPUT_SCALE) throw new TypeError(`not a non-negative USD decimal (<= ${OUTPUT_SCALE} dp): ${s}`);
  return d.int * 10n ** BigInt(OUTPUT_SCALE - d.scale);
};
const fmtUsd = (micro) => formatFixed(micro, OUTPUT_SCALE);
const ratio = (num, den) => formatFixed((num * RATIO_ONE) / den, RATIO_SCALE);

/** Split one asset's cap (USD decimal string) across its counted native legs. */
export function splitByChain(capValue, legs) {
  const total = usd(capValue);
  const counted = (legs || []).filter((l) => l.counted && l.leg !== 'bridged');
  const byChain = new Map();
  for (const l of counted) {
    if (typeof l.chain !== 'string' || !l.chain) throw new TypeError('a counted leg needs its chain');
    const q = parseDecimal(l.supply?.base ?? l.base);
    const dec = l.supply?.decimals ?? l.decimals;
    if (!q || !Number.isInteger(dec)) throw new TypeError('a counted leg needs { base, decimals }');
    byChain.set(l.chain, (byChain.get(l.chain) || []).concat([{ int: q.int, dec }]));
  }
  if (!byChain.size) return { status: 'not-attributable', shares: [] };
  const maxDec = Math.max(...[...byChain.values()].flat().map((x) => x.dec));
  const weights = [...byChain.entries()].map(([chain, xs]) => [chain, xs.reduce((s, x) => s + x.int * 10n ** BigInt(maxDec - x.dec), 0n)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const W = weights.reduce((s, [, w]) => s + w, 0n);
  if (W === 0n) return { status: 'not-attributable', shares: [] };
  const parts = weights.map(([chain, w]) => ({ chain, floor: (total * w) / W, rem: (total * w) % W }));
  let left = total - parts.reduce((s, p) => s + p.floor, 0n);
  const order = [...parts].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.chain < b.chain ? -1 : 1));
  for (const p of order) { if (left === 0n) break; p.floor += 1n; left -= 1n; }
  return { status: 'computed', shares: parts.map((p) => ({ chain: p.chain, value: fmtUsd(p.floor) })) };
}

function entityMetric(metric, num, den, remainder) {
  if (den === 0) return { metric, status: 'not-applicable', numerator: '0', denominator: '0', ratio: null, reason: 'empty-cohort', remainder: null };
  return { metric, status: 'computed', numerator: String(num), denominator: String(den), ratio: ratio(BigInt(num), BigInt(den)), reason: null, remainder };
}

function remainderOf(rows) {
  const r = {};
  for (const x of rows) if (x.row_status !== 'ranked') {
    const k = `${x.row_status}:${x.reason || 'unspecified'}`;
    r[k] = (r[k] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * reference = { total: USD decimal string, source, as_of (ISO), licence,
 *               scope: 'full' | 'partial' } | null
 * opts.referenceBudgetSeconds: older than this at snapshot time -> stale.
 */
function capMetric(sumMicro, reference, snapshotAt, opts) {
  const base = { metric: 'cap_weighted', numerator: fmtUsd(sumMicro), reference_source: null, reference_as_of: null, reference_licence: null, remainder: null };
  if (!reference) return { ...base, status: 'not-available', denominator: null, ratio: null, reason: 'no-reference-total' };
  if (!reference.source || !reference.as_of) throw new TypeError('a reference total needs its source and as_of');
  const den = usd(reference.total);
  const ref = { reference_source: reference.source, reference_as_of: reference.as_of, reference_licence: reference.licence ?? null };
  if (den === 0n) return { ...base, ...ref, status: 'not-available', denominator: fmtUsd(den), ratio: null, reason: 'zero-reference-total' };
  const r = ratio(sumMicro, den);
  const age = (Date.parse(snapshotAt) - Date.parse(reference.as_of)) / 1000;
  let status = 'computed', reason = null;
  if (reference.scope === 'partial') { status = 'partial-reference'; reason = 'reference-covers-part-of-cohort'; }
  if (sumMicro > den) { status = 'partial-reference'; reason = 'ranked-sum-exceeds-reference'; }
  if (status === 'computed' && Number.isFinite(opts.referenceBudgetSeconds) && age > opts.referenceBudgetSeconds) { status = 'stale-reference'; reason = 'reference-older-than-budget'; }
  return { ...base, ...ref, status, denominator: fmtUsd(den), ratio: r, reason };
}

/**
 * computeCoverage({ header, rows, chains, legs, references }, opts)
 *   header: rank snapshot header (snapshot_id, cohort_id, snapshot_at, n_*)
 *   rows: rank_snapshot_rows (row_status, reason, cap_value, subject_id)
 *   chains: Map subject_id -> [CAIP-2 chain ids where it is deployed]
 *   legs: Map subject_id -> netted legs [{ chain, leg, counted, supply:{base, decimals} }]
 *   references: { '*': reference|null, [chain]: reference|null }
 * Returns { metrics: [...rows], invariants: {...} }.
 */
export function computeCoverage({ header, rows, chains = new Map(), legs = new Map(), references = {} }, opts = {}) {
  const inSnapshot = rows.filter((r) => r.row_status === 'ranked' || r.row_status === 'withheld');
  const eligible = rows.filter((r) => r.row_status === 'ranked' || r.row_status === 'withheld' || isSizeCut(r));
  const ranked = rows.filter((r) => r.row_status === 'ranked');
  if (header && (header.n_catalogued !== rows.length || header.n_eligible !== inSnapshot.length || header.n_ranked !== ranked.length)) {
    throw new Error('coverage rows do not reconcile with the snapshot universe');
  }
  const out = [];
  const push = (chain, m) => out.push({ chain, ...m });
  const eligRem = remainderOf(eligible), allRem = remainderOf(rows);
  push(ALL_CHAINS, entityMetric('entity', ranked.length, eligible.length, eligRem));
  push(ALL_CHAINS, entityMetric('entity_catalogued', ranked.length, rows.length, allRem));
  let sum = 0n;
  const chainSum = new Map();
  const unattributed = [];
  for (const r of ranked) {
    sum += usd(r.cap_value);
    const split = splitByChain(r.cap_value, legs.get(r.subject_id));
    if (split.status !== 'computed') { unattributed.push(r.subject_id); continue; }
    for (const s of split.shares) chainSum.set(s.chain, (chainSum.get(s.chain) || 0n) + usd(s.value));
  }
  push(ALL_CHAINS, capMetric(sum, references[ALL_CHAINS] ?? null, header?.snapshot_at, opts));

  const allChains = new Set([...chainSum.keys()]);
  for (const r of rows) for (const c of chains.get(r.subject_id) || []) allChains.add(c);
  for (const c of [...allChains].sort()) {
    const on = (r) => (chains.get(r.subject_id) || []).includes(c);
    const el = eligible.filter(on), rk = ranked.filter(on), cat = rows.filter(on);
    push(c, entityMetric('entity', rk.length, el.length, remainderOf(el)));
    push(c, entityMetric('entity_catalogued', rk.length, cat.length, remainderOf(cat)));
    push(c, capMetric(chainSum.get(c) || 0n, references[c] ?? null, header?.snapshot_at, opts));
  }
  const attributed = [...chainSum.values()].reduce((s, v) => s + v, 0n);
  const unattributedSum = ranked.filter((r) => unattributed.includes(r.subject_id)).reduce((s, r) => s + usd(r.cap_value), 0n);
  return {
    rules_version: COVERAGE_RULES_VERSION,
    metrics: out,
    invariants: {
      // Per-chain caps plus caps with no attributable leg sum exactly to the cohort sum.
      chain_sum_exact: attributed + unattributedSum === sum,
      cohort_cap_sum: fmtUsd(sum), chain_attributed_sum: fmtUsd(attributed), unattributed: unattributed.sort(),
    },
  };
}

// ---- D1 helpers -------------------------------------------------------------

/** `guard(snapshotId)`: statements that run first in the same batch (publication-fence.js). */
export async function persistCoverage(db, header, result, { now = new Date().toISOString(), guard = () => [] } = {}) {
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM coverage_metrics WHERE snapshot_id = ?').bind(header.snapshot_id).first();
  if (existing?.n) return { result: 'no-op', snapshot_id: header.snapshot_id };
  const stmts = result.metrics.map((m) => db.prepare(
    `INSERT INTO coverage_metrics (snapshot_id, cohort_id, snapshot_at, chain, metric, status, numerator, denominator, ratio,
       reason, reference_source, reference_as_of, reference_licence, remainder, rules_version, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(header.snapshot_id, header.cohort_id, header.snapshot_at, m.chain, m.metric, m.status, m.numerator, m.denominator, m.ratio,
    m.reason, m.reference_source ?? null, m.reference_as_of ?? null, m.reference_licence ?? null,
    m.remainder == null ? null : JSON.stringify(m.remainder), result.rules_version, now));
  await db.batch([...guard(header.snapshot_id), ...stmts]);
  return { result: 'applied', snapshot_id: header.snapshot_id, rows: stmts.length };
}

/** Coverage rows of one snapshot, or a series by cohort/chain/metric and time range. */
export async function coverageSeries(db, { cohort, chain = ALL_CHAINS, metric, from, to, snapshotId } = {}) {
  const where = [], binds = [];
  if (snapshotId) { where.push('snapshot_id = ?'); binds.push(snapshotId); }
  if (cohort) { where.push('cohort_id = ?'); binds.push(cohort); }
  if (chain && !snapshotId) { where.push('chain = ?'); binds.push(chain); }
  if (metric) { where.push('metric = ?'); binds.push(metric); }
  if (from) { where.push('snapshot_at >= ?'); binds.push(from); }
  if (to) { where.push('snapshot_at <= ?'); binds.push(to); }
  const { results } = await db.prepare(
    `SELECT * FROM coverage_metrics ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY snapshot_at, snapshot_id, chain, metric LIMIT 2000`,
  ).bind(...binds).all();
  return results.map((r) => ({ ...r, remainder: r.remainder == null ? null : JSON.parse(r.remainder) }));
}
