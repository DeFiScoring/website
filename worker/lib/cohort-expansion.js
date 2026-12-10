// worker/lib/cohort-expansion.js — gated cohort expansion (#170).
// ----------------------------------------------------------------------------
// Procedure: docs/methodology/cohort-expansion.md (EXPANSION_VERSION).
// Pure. A step (for example 25 -> 100) is allowed only when the previous
// step met every gate for its stated period. Gate thresholds are recorded
// decisions set from the #169 baseline. An unset gate refuses the step:
// nothing here supplies a default number.
// ----------------------------------------------------------------------------

export const EXPANSION_VERSION = '1.0.0';
export const STEP_STATES = Object.freeze(['proposed', 'gates-met', 'shadow', 'published', 'rolled-back']);

// Gate definitions. `max` gates fail when the measured value is above the
// threshold. Thresholds are null until recorded from a measured baseline.
export const GATES = Object.freeze({
  freshness_p95_s: { kind: 'max', unit: 'seconds', what: '95th percentile observation age at snapshot time' },
  withheld_rate: { kind: 'max', unit: 'ratio', what: 'withheld rows / eligible rows (decimal string)' },
  unexplained_rank_changes: { kind: 'max', unit: 'count', what: 'shadow-diff rank changes not explained by inputs' },
  d1_rows_read: { kind: 'max', unit: 'rows', what: 'D1 rows read per snapshot build' },
  d1_rows_written: { kind: 'max', unit: 'rows', what: 'D1 rows written per snapshot build' },
  subrequests: { kind: 'max', unit: 'count', what: 'Worker subrequests per snapshot build' },
});
export const UNSET_GATES = Object.freeze(Object.fromEntries(Object.keys(GATES).map((k) => [k, null])));

const dec = (s) => {
  if (typeof s === 'number' && Number.isInteger(s)) return { n: BigInt(s), scale: 0 };
  if (typeof s !== 'string' || !/^\d+(\.\d+)?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  return { n: BigInt(i + f), scale: f.length };
};
const gt = (a, b) => {
  const s = Math.max(a.scale, b.scale);
  return a.n * 10n ** BigInt(s - a.scale) > b.n * 10n ** BigInt(s - b.scale);
};

/**
 * evaluateGates({ from, to, measured: [{period_end, ...metrics}], gates, minPeriods })
 * Every recorded period of the previous step must meet every gate.
 * Returns { status: 'gates-met' | 'refused', failing: [{gate, reason, ...}] }.
 */
export function evaluateGates({ from, to, measured, gates = UNSET_GATES, minPeriods }) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from) throw new TypeError('a step grows the cohort: to > from');
  const failing = [];
  for (const g of Object.keys(GATES)) {
    if (gates[g] === null || gates[g] === undefined) failing.push({ gate: g, reason: 'gate-not-set' });
  }
  if (!Number.isInteger(minPeriods) || minPeriods < 1) failing.push({ gate: 'period', reason: 'gate-not-set' });
  else if (!Array.isArray(measured) || measured.length < minPeriods) failing.push({ gate: 'period', reason: 'not-enough-measured-periods', have: measured?.length ?? 0, need: minPeriods });
  for (const m of measured || []) {
    for (const [g, def] of Object.entries(GATES)) {
      if (gates[g] === null || gates[g] === undefined) continue;
      const v = dec(m[g]), lim = dec(gates[g]);
      if (!lim) throw new TypeError(`gate ${g} must be a decimal string or integer`);
      if (!v) { failing.push({ gate: g, reason: 'not-measured', period_end: m.period_end }); continue; }
      if (def.kind === 'max' && gt(v, lim)) failing.push({ gate: g, reason: 'above-threshold', measured: m[g], threshold: gates[g], period_end: m.period_end });
    }
  }
  return { version: EXPANSION_VERSION, from, to, status: failing.length ? 'refused' : 'gates-met', failing };
}

/** withheld / eligible from a snapshot header, as an exact 6 dp decimal string. */
export function withheldRate(header) {
  if (!header.n_eligible) return null;
  const q = (BigInt(header.n_withheld) * 1000000n) / BigInt(header.n_eligible);
  const s = q.toString().padStart(7, '0');
  return `${s.slice(0, -6)}.${s.slice(-6)}`;
}

/**
 * Cohort markers between the last snapshot of the previous step and the
 * first of the new one.
 *   entered-cohort: ranked now, not ranked before
 *   left-cohort:    ranked before, not ranked now (with the row's reason)
 *   cohort-growth:  a rank change caused only by entrants ranked above it
 *                   (its own inputs unchanged), so it is not a market move
 */
export function cohortMarkers(prevRows, nextRows) {
  const inputsKey = (r) => { const i = typeof r.inputs === 'string' ? JSON.parse(r.inputs) : (r.inputs || {}); return `${i?.price_obs_id ?? ''}|${i?.supply_obs_id ?? ''}|${i?.fx_obs_id ?? ''}`; };
  const P = new Map(prevRows.map((r) => [r.subject_id, r])), N = new Map(nextRows.map((r) => [r.subject_id, r]));
  const entered = [], left = [], growth = [], moved = [], displaced = [];
  for (const [id, n] of N) {
    const p = P.get(id);
    const was = p?.rank ?? null, now = n.rank ?? null;
    if (now !== null && was === null) entered.push({ subject_id: id, rank: now });
  }
  const enteredSet = new Set(entered.map((e) => e.subject_id));
  for (const [id, p] of P) {
    const n = N.get(id);
    if (p.rank !== null && (n?.rank ?? null) === null) left.push({ subject_id: id, previous_rank: p.rank, reason: n?.reason ?? 'not-in-snapshot' });
  }
  for (const [id, n] of N) {
    const p = P.get(id);
    if (!p || p.rank === null || n.rank === null || p.rank === n.rank) continue;
    const sameInputs = inputsKey(p) === inputsKey(n);
    const entrantsAbove = [...enteredSet].filter((e) => N.get(e).rank < n.rank).length;
    const leaversAbove = left.filter((l) => l.previous_rank < p.rank).length;
    if (sameInputs && n.rank - p.rank === entrantsAbove - leaversAbove) growth.push({ subject_id: id, from: p.rank, to: n.rank, entrants_above: entrantsAbove });
    else if (sameInputs) displaced.push({ subject_id: id, from: p.rank, to: n.rank, entrants_above: entrantsAbove });
    else moved.push({ subject_id: id, from: p.rank, to: n.rank });
  }
  const byId = (a, b) => (a.subject_id < b.subject_id ? -1 : 1);
  return { entered: entered.sort(byId), left: left.sort(byId), cohort_growth: growth.sort(byId), market_moves: moved.sort(byId), displaced: displaced.sort(byId) };
}

/** Coverage movement between two steps, from #167 metric rows (chain '*'). */
export function coverageMovement(prevMetrics, nextMetrics) {
  const pick = (ms, metric, chain = '*') => ms.find((m) => m.metric === metric && m.chain === chain) || null;
  const out = {};
  for (const metric of ['entity', 'entity_catalogued', 'cap_weighted']) {
    const a = pick(prevMetrics, metric), b = pick(nextMetrics, metric);
    out[metric] = {
      before: a && { status: a.status, numerator: a.numerator, denominator: a.denominator, ratio: a.ratio },
      after: b && { status: b.status, numerator: b.numerator, denominator: b.denominator, ratio: b.ratio },
    };
  }
  return out;
}
