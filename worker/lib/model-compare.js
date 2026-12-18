// Deterministic risk-model comparison on one portfolio revision (#851, parent #843).
//
// A registry of comparable calculations, a compatibility check that runs
// before anything is computed, and a few exact calculations the acceptance
// names. No inference: every run records zero model tokens, and nothing here
// can call an AI binding.

import { dec, str } from './loan-health.js';
import { hashOf } from './pi-hash.js';

const S = 10n ** 18n;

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
  const absent = (v) => v === undefined || v === null || v === '';
  // A missing basis is never "equal" to another missing basis (#851): it is named.
  for (const k of ['snapshot_hash', 'membership_version', 'cutoff', 'price_basis']) {
    if (absent(a[k]) || absent(b[k])) p.push(`${k} missing`);
    else if (a[k] !== b[k]) p.push(`${k} differs`);
  }
  // Runs carry the hash of the inputs they actually read; a run without one is compared on its labels only.
  // Both without one: compared on labels only. One with and one without: refused.
  if (!absent(a.input_hash) || !absent(b.input_hash)) {
    if (absent(a.input_hash) || absent(b.input_hash)) p.push('input_hash missing');
    else if (a.input_hash !== b.input_hash) p.push('input_hash differs');
  }
  if (a.metric === b.metric) {
    for (const k of REGISTRY[a.metric]?.basis || []) if (k !== 'valuation' && a[k] !== b[k]) p.push(`${k} differs for ${a.metric}`);
  }
  return p;
}

/**
 * Rank subjects under several metrics without voting. Each metric ranks on
 * its own; a reversal names the metrics whose orders disagree and the driver.
 */
export function compareRankings(results) {
  const metrics = Object.keys(results);
  const orders = Object.fromEntries(metrics.map((m) => [m, Object.entries(results[m]).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(([s]) => s)]));
  const reversals = [];
  for (let i = 0; i < metrics.length; i++) for (let j = i + 1; j < metrics.length; j++) {
    if (orders[metrics[i]][0] !== orders[metrics[j]][0]) reversals.push({ metrics: [metrics[i], metrics[j]], leaders: [orders[metrics[i]][0], orders[metrics[j]][0]], explanation: `${metrics[i]} and ${metrics[j]} measure different quantities; neither overrides the other` });
  }
  return { orders, reversals, combined_rank: null };
}

/**
 * Time-linked return over sub-periods. Each period: { start, end, flow_after?, currency? }.
 * The next period starts at end + flow_after. Refuses invalid bases and FX gaps.
 */
export function linkedReturn(periods, { currency = 'USD', fx = {} } = {}) {
  let growth = S;
  for (const [i, p] of periods.entries()) {
    const rate = p.currency && p.currency !== currency ? dec(fx[p.currency] ?? '') : S;
    if (rate === null) return { ok: false, reason: `missing FX ${p.currency}->${currency} for period ${i + 1}` };
    const s = dec(p.start), e = dec(p.end);
    if (s === null || e === null || s <= 0n) return { ok: false, reason: `invalid capital base in period ${i + 1}` };
    if (i > 0) {
      const prev = periods[i - 1];
      const expect = dec(prev.end) + (dec(prev.flow_after ?? '0') ?? 0n);
      if (expect !== s) return { ok: false, reason: `period ${i + 1} start does not equal prior end plus flow` };
    }
    growth = (growth * ((e * S) / s)) / S;
  }
  return { ok: true, return_fraction: str(growth - S, 6), return_pct: str((growth - S) * 100n, 4) };
}

/** A tail measure refuses to run on too few samples. */
export function tailMeasure(samples, metric = 'conditional_tail', q = 0.05) {
  const min = REGISTRY[metric].min_samples;
  if (!Array.isArray(samples) || samples.length < min) return { ok: false, reason: `insufficient tail samples: ${samples?.length ?? 0} < ${min}` };
  const sorted = [...samples].sort((a, b) => a - b);
  const k = Math.max(1, Math.floor(sorted.length * q));
  const tail = sorted.slice(0, k);
  return { ok: true, value: tail.reduce((s, x) => s + x, 0) / k, samples: sorted.length };
}

/**
 * Joint collateral, debt and depth shock. Liquidations sell collateral into
 * one finite depth per asset, consumed in order: liquidity is never reused.
 * positions: [{ id, asset_id, collateral_units: "d", price: "d", debt_usd: "d", threshold: "d" }]
 * depth: { asset_id: "usd available before price impact" }
 */
export function jointShock(positions, { price_shock = {}, debt_shock = {}, depth = {} }) {
  const left = Object.fromEntries(Object.entries(depth).map(([k, v]) => [k, dec(v)]));
  const rows = [];
  // A position that cannot be valued is excluded with its reason: it never
  // throws, never counts as safe and never draws on the shared depth.
  const exclusions = [];
  for (const p of [...positions].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const missing = ['price', 'collateral_units', 'debt_usd', 'threshold'].filter((f) => dec(p[f]) === null);
    const pShock = dec(price_shock[p.asset_id] ?? '0'), dShock = dec(debt_shock[p.debt_asset_id] ?? '0');
    if (pShock === null || dShock === null) missing.push('shock');
    if (missing.length) { exclusions.push({ id: p.id, reason: `cannot value: missing ${missing.join(', ')}` }); continue; }
    const px = (dec(p.price) * (S + pShock)) / S;
    const colUsd = (dec(p.collateral_units) * px) / S;
    const weighted = (colUsd * dec(p.threshold)) / S;
    // Debt shock: a debt denominated in an asset that moves raises (or lowers) the USD owed.
    const debt = (dec(p.debt_usd) * (S + dShock)) / S;
    const needs = weighted < debt;
    let sold = 0n, shortfall = 0n;
    if (needs) {
      const avail = left[p.asset_id] ?? 0n;
      const want = colUsd < debt ? colUsd : debt;
      sold = want < avail ? want : avail;
      left[p.asset_id] = avail - sold;
      shortfall = debt - sold;
    }
    rows.push({ id: p.id, driver: needs ? (dShock > 0n && (colUsd * dec(p.threshold)) / S >= dec(p.debt_usd) ? 'debt shock pushed debt above weighted collateral' : 'collateral below threshold after shock') : 'none', denominator: 'debt_usd', debt_shock: str(dShock, 4), collateral_usd: str(colUsd, 2), debt_usd: str(debt, 2), liquidated_usd: str(sold, 2), shortfall_usd: str(shortfall, 2) });
  }
  return { rows, exclusions, depth_remaining: Object.fromEntries(Object.entries(left).map(([k, v]) => [k, str(v, 2)])) };
}

/** Run a registered deterministic model. Hosted AI is never used. */
export function runModel(metric, compute, ctx) {
  if (!REGISTRY[metric]) return { ok: false, reason: `unknown model ${metric}` };
  const result = compute(ctx);
  const basis = Object.fromEntries((REGISTRY[metric].basis || []).filter((k) => k !== 'valuation').map((k) => [k, ctx[k] ?? null]));
  const body = { metric, model_version: REGISTRY[metric].version, snapshot_hash: ctx.snapshot_hash, membership_version: ctx.membership_version ?? null, cutoff: ctx.cutoff, price_basis: ctx.price_basis, ...basis, input_hash: ctx.inputs === undefined ? null : hashOf(ctx.inputs), baseline: ctx.baseline ?? null, exclusions: ctx.exclusions ?? [], result };
  return { ok: true, ...body, inference_usage: { calls: 0, input_tokens: 0, output_tokens: 0 }, run_hash: hashOf(body) };
}

/**
 * Compare two runs only when they read identical inputs. Refuses with the
 * named incompatibilities otherwise; never returns a partial comparison.
 */
export function compareRuns(a, b) {
  const problems = incompatibilities(a, b);
  if (problems.length) return { ok: false, reason: 'inputs_not_identical', problems };
  return { ok: true, input_hash: a.input_hash, snapshot_hash: a.snapshot_hash, runs: [{ metric: a.metric, model_version: a.model_version, run_hash: a.run_hash, result: a.result }, { metric: b.metric, model_version: b.model_version, run_hash: b.run_hash, result: b.result }] };
}

/** Save a comparison into a pinned report: a new version; earlier versions untouched. */
export function pinComparison(report, comparison) {
  const versions = [...(report?.versions || [])];
  const v = Object.freeze({ version: versions.length + 1, comparison, hash: hashOf(comparison), prev: versions.at(-1)?.hash ?? null });
  return Object.freeze({ report_id: report?.report_id ?? 'rpt_new', versions: Object.freeze([...versions, v]) });
}
