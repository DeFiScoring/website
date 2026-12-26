// Deterministic risk-model comparison on one portfolio revision (#851, parent #843).
//
// A registry of comparable calculations, a compatibility check that runs
// before anything is computed, and a few exact calculations the acceptance
// names. No inference: every run records zero model tokens, and nothing here
// can call an AI binding.

import { dec, str } from './loan-health.js';
import { canonical, hashOf } from './pi-hash.js';

const S = 10n ** 18n;
const absent = (v) => v === undefined || v === null || v === '';

// Content-addressed results are JSON evidence. Copy before freezing: a
// caller's mutable result, coverage or exclusions must not change a saved hash.
function immutableEvidence(value) {
  const freeze = (v) => {
    if (v && typeof v === 'object') {
      for (const child of Object.values(v)) freeze(child);
      Object.freeze(v);
    }
    return v;
  };
  return freeze(JSON.parse(canonical(value)));
}

export const REGISTRY = Object.freeze({
  leverage: { version: '1', unit: 'ratio', basis: ['valuation'] },
  exposure: { version: '1', unit: 'usd', basis: ['valuation'] },
  drawdown_hist: { version: '1', unit: 'fraction', basis: ['valuation', 'horizon'], min_samples: 30 },
  flow_adjusted_return: { version: '1', unit: 'fraction', basis: ['valuation', 'currency'] },
  liquidity_by_size: { version: '1', unit: 'usd', basis: ['valuation', 'scenario'] },
  correlated_shock: { version: '1', unit: 'usd', basis: ['valuation', 'scenario'] },
  conditional_tail: { version: '1', unit: 'fraction', basis: ['valuation', 'horizon'], min_samples: 250 },
});

/** Incompatibilities between two runs; [] means they may be compared. */
export function incompatibilities(a, b) {
  const p = [];
  // A missing basis is never "equal" to another missing basis (#851): it is named.
  for (const k of ['snapshot_hash', 'membership_version', 'cutoff', 'price_basis']) {
    if (absent(a[k]) || absent(b[k])) p.push(`${k} missing`);
    else if (a[k] !== b[k]) p.push(`${k} differs`);
  }
  // Optional basis fields can be preflighted without a computed run. Once
  // one side records a field, the other must record the same evidence.
  for (const k of ['input_hash', 'baseline', 'coverage', 'exclusions']) {
    if (absent(a[k]) && absent(b[k])) continue;
    if (absent(a[k]) || absent(b[k])) p.push(`${k} missing`);
    else if (hashOf(a[k]) !== hashOf(b[k])) p.push(`${k} differs`);
  }
  if (a.metric === b.metric) {
    for (const k of REGISTRY[a.metric]?.basis || []) {
      if (k === 'valuation') continue;
      if (absent(a[k]) || absent(b[k])) p.push(`${k} missing for ${a.metric}`);
      else if (a[k] !== b[k]) p.push(`${k} differs for ${a.metric}`);
    }
  }
  return p;
}

const rankable = (v) => (typeof v === 'number' ? Number.isFinite(v) : dec(v) !== null);
// Two decimal strings compare exactly; a number compares as a number.
function compareValues(x, y) {
  const [a, b] = typeof x === 'string' && typeof y === 'string' ? [dec(x), dec(y)] : [Number(x), Number(y)];
  return a > b ? 1 : a < b ? -1 : 0;
}

/**
 * Rank subjects under several metrics without voting. Each metric ranks on
 * its own, largest first. A reversal names two metrics and every pair of
 * subjects they put in opposite orders, wherever they rank; an equal value is
 * not an order. A subject with no value is `unranked`, never last.
 */
export function compareRankings(results) {
  const metrics = Object.keys(results);
  const orders = {}, unranked = {};
  for (const m of metrics) {
    const rows = Object.entries(results[m]);
    orders[m] = rows.filter(([, v]) => rankable(v)).sort((x, y) => compareValues(y[1], x[1]) || (x[0] < y[0] ? -1 : 1)).map(([s]) => s);
    unranked[m] = rows.filter(([, v]) => !rankable(v)).map(([s]) => s).sort();
  }
  const reversals = [];
  for (let i = 0; i < metrics.length; i++) for (let j = i + 1; j < metrics.length; j++) {
    const [a, b] = [metrics[i], metrics[j]];
    const both = orders[a].filter((s) => orders[b].includes(s)), pairs = [];
    for (let x = 0; x < both.length; x++) for (let y = x + 1; y < both.length; y++) {
      if (compareValues(results[a][both[x]], results[a][both[y]]) * compareValues(results[b][both[x]], results[b][both[y]]) < 0) pairs.push([both[x], both[y]]);
    }
    if (pairs.length) reversals.push({ metrics: [a, b], leaders: [orders[a][0], orders[b][0]], pairs, explanation: `${a} and ${b} measure different quantities; neither overrides the other` });
  }
  return { orders, unranked, reversals, combined_rank: null };
}

/**
 * Time-linked return over sub-periods, in `currency`.
 * Period: { start, end, flow_after?, currency?, fx_start?, fx_end? }.
 * The next period starts at end + flow_after. A period held in another
 * currency needs the rate at its start and at its end: with one rate for both,
 * the currency's own move would be left out of the return. Refuses an invalid
 * base, flow or rate. Exact until the final rounding.
 */
export function linkedReturn(periods, { currency = 'USD' } = {}) {
  if (!Array.isArray(periods) || !periods.length) return { ok: false, reason: 'no periods' };
  let num = 1n, den = 1n, expected = null;
  for (const [i, p] of periods.entries()) {
    const n = i + 1, foreign = p.currency && p.currency !== currency;
    const r0 = foreign ? dec(p.fx_start) : S, r1 = foreign ? dec(p.fx_end) : S;
    if (r0 === null || r1 === null || r0 <= 0n || r1 <= 0n) return { ok: false, reason: `missing FX ${p.currency}->${currency} for period ${n}: a rate is needed at its start and end` };
    const s = dec(p.start), e = dec(p.end), flow = dec(p.flow_after ?? '0');
    if (s === null || e === null || s <= 0n || e < 0n) return { ok: false, reason: `invalid capital base in period ${n}` };
    if (flow === null) return { ok: false, reason: `invalid flow after period ${n}` };
    if (expected !== null && expected !== s * r0) return { ok: false, reason: `period ${n} start does not equal prior end plus flow` };
    expected = (e + flow) * r1;
    num *= e * r1; den *= s * r0;
  }
  const gain = ((num - den) * S * 100n) / den;   // percent, 18 places
  return { ok: true, return_fraction: str(((num - den) * S) / den, 6), return_pct: str(gain, 4) };
}

/** A tail measure refuses to run on too few samples, or on one that is not a number. */
export function tailMeasure(samples, metric = 'conditional_tail', q = 0.05) {
  const min = REGISTRY[metric]?.min_samples;
  if (!min) return { ok: false, reason: `${metric} is not a tail measure` };
  if (!Array.isArray(samples) || samples.length < min) return { ok: false, reason: `insufficient tail samples: ${samples?.length ?? 0} < ${min}` };
  const bad = samples.filter((x) => !Number.isFinite(x)).length;
  if (bad) return { ok: false, reason: `${bad} sample${bad === 1 ? ' is' : 's are'} not a number` };
  const share = dec(String(q));
  if (share === null || share <= 0n || share >= S) return { ok: false, reason: 'invalid tail share' };
  const sorted = [...samples].sort((a, b) => a - b);
  // Exact: 100 × 0.29 is 29, not 28.999….
  const k = Math.max(1, Number((BigInt(sorted.length) * share) / S));
  const tail = sorted.slice(0, k);
  return { ok: true, value: tail.reduce((s, x) => s + x, 0) / k, samples: sorted.length };
}

/**
 * Joint collateral, debt and depth shock. Liquidations sell collateral into
 * one finite depth per asset, consumed in order: liquidity is never reused.
 * positions: [{ id, asset_id, collateral_units: "d", price: "d", debt_usd: "d", threshold: "d" }]
 * depth: { asset_id: "usd available before price impact, after the shock" }
 * An asset with no usable depth is unknown, not zero: what could be sold, and
 * so the shortfall, stays null for a position that has to sell it.
 */
export function jointShock(positions, { price_shock = {}, debt_shock = {}, depth = {} } = {}) {
  const usable = (v) => { const d = dec(v); return d === null || d < 0n ? null : d; };
  const moves = (shock) => Object.values(shock).some((v) => dec(v) !== 0n);
  const left = Object.fromEntries(Object.entries(depth).map(([k, v]) => [k, usable(v)]));
  const rows = [];
  // A position that cannot be valued is excluded with its reason: it never
  // throws, never counts as safe and never draws on the shared depth.
  const exclusions = [];
  for (const p of [...positions].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const missing = ['price', 'collateral_units', 'debt_usd', 'threshold'].filter((f) => usable(p[f]) === null || (f === 'threshold' && dec(p[f]) > S));
    // A shock names an asset. A position that does not say which asset it holds
    // or owes cannot be matched to it, which is not the same as being unmoved.
    if (moves(price_shock) && !p.asset_id) missing.push('asset_id');
    if (moves(debt_shock) && !p.debt_asset_id && usable(p.debt_usd) !== 0n) missing.push('debt_asset_id');
    const pShock = dec(price_shock[p.asset_id] ?? '0'), dShock = dec(debt_shock[p.debt_asset_id] ?? '0');
    // A value cannot fall by more than all of itself.
    if (pShock === null || dShock === null || pShock < -S || dShock < -S) missing.push('shock');
    if (missing.length) { exclusions.push({ id: p.id, reason: `cannot value: missing or invalid ${missing.join(', ')}` }); continue; }
    const px = (dec(p.price) * (S + pShock)) / S;
    const colUsd = (dec(p.collateral_units) * px) / S;
    const weighted = (colUsd * dec(p.threshold)) / S;
    // Debt shock: a debt denominated in an asset that moves raises (or lowers) the USD owed.
    const debt = (dec(p.debt_usd) * (S + dShock)) / S;
    const needs = weighted < debt;
    let sold = 0n, shortfall = 0n;
    if (needs) {
      const avail = left[p.asset_id] ?? null;
      const want = colUsd < debt ? colUsd : debt;
      if (avail === null) sold = shortfall = null;
      else {
        sold = want < avail ? want : avail;
        left[p.asset_id] = avail - sold;
        shortfall = debt - sold;
      }
    }
    rows.push({ id: p.id, driver: needs ? (dShock > 0n && weighted >= dec(p.debt_usd) ? 'debt shock pushed debt above weighted collateral' : 'collateral below threshold after shock') : 'none', denominator: 'debt_usd', debt_shock: str(dShock, 4), collateral_usd: str(colUsd, 2), debt_usd: str(debt, 2),
      liquidated_usd: sold === null ? null : str(sold, 2), shortfall_usd: shortfall === null ? null : str(shortfall, 2), ...(sold === null ? { reason: `market depth unknown for ${p.asset_id}` } : {}) });
  }
  return { rows, exclusions, depth_remaining: Object.fromEntries(Object.entries(left).map(([k, v]) => [k, v === null ? null : str(v, 2)])) };
}

/** Run a registered deterministic model. Hosted AI is never used. */
export function runModel(metric, compute, ctx) {
  if (!REGISTRY[metric]) return { ok: false, reason: `unknown model ${metric}` };
  // The deterministic computation sees a detached, frozen JSON basis.
  // Compute the digest before executing the calculation.
  const frozenCtx = immutableEvidence(ctx);
  const input_hash = frozenCtx.inputs === undefined ? null : hashOf(frozenCtx.inputs);
  const result = compute(frozenCtx);
  const basis = Object.fromEntries((REGISTRY[metric].basis || []).filter((k) => k !== 'valuation').map((k) => [k, frozenCtx[k] ?? null]));
  const body = immutableEvidence({ metric, model_version: REGISTRY[metric].version, snapshot_hash: frozenCtx.snapshot_hash, membership_version: frozenCtx.membership_version ?? null, cutoff: frozenCtx.cutoff, price_basis: frozenCtx.price_basis, ...basis, input_hash, baseline: frozenCtx.baseline ?? null, exclusions: frozenCtx.exclusions ?? [], ...(frozenCtx.coverage === undefined ? {} : { coverage: frozenCtx.coverage }), result });
  return Object.freeze({ ok: true, ...body, inference_usage: Object.freeze({ calls: 0, input_tokens: 0, output_tokens: 0 }), run_hash: hashOf(body) });
}

/**
 * Compare two runs only when they read identical inputs. Refuses with the
 * named incompatibilities otherwise; never returns a partial comparison.
 */
export function compareRuns(a, b) {
  const problems = incompatibilities(a, b);
  // Label-only preflight is not proof that the actual inputs were identical.
  if (absent(a.input_hash) && absent(b.input_hash)) problems.push('input_hash missing');
  if (a.ok !== true || b.ok !== true || absent(a.run_hash) || absent(b.run_hash)) problems.push('model run incomplete');
  if (a.ok === true && b.ok === true) {
    for (const [label, run] of [['first', a], ['second', b]]) {
      const { ok, inference_usage, run_hash, ...body } = run;
      if (run_hash !== hashOf(body)) problems.push(`${label} run hash mismatch`);
    }
  }
  if (problems.length) return { ok: false, reason: 'inputs_not_identical', problems };
  return { ok: true, input_hash: a.input_hash, snapshot_hash: a.snapshot_hash, runs: [{ metric: a.metric, model_version: a.model_version, run_hash: a.run_hash, result: a.result }, { metric: b.metric, model_version: b.model_version, run_hash: b.run_hash, result: b.result }] };
}

/** Save a comparison into a pinned report: a new version; earlier versions untouched. */
export function pinComparison(report, comparison) {
  const versions = [...(report?.versions || [])];
  const frozen = immutableEvidence(comparison);
  const v = Object.freeze({ version: versions.length + 1, comparison: frozen, hash: hashOf(frozen), prev: versions.at(-1)?.hash ?? null });
  return Object.freeze({ report_id: report?.report_id ?? 'rpt_new', versions: Object.freeze([...versions, v]) });
}
