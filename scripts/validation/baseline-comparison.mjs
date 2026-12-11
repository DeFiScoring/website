/* Paired comparison of a class model against simple baselines (#251). Offline only.
 *
 * The baseline functions themselves (liquidity, volatility, market cap with
 * versioned descriptors) are session 10's slice of #251 (PR #317). This module
 * is the comparison rule the #248 runner applies to any model and any baseline
 * exposing `score(view, subject) → { severity, abstained, reason }`;
 * `fromRanking` adapts a baseline that returns a whole-cohort ranking with
 * abstentions, which is the shape #317's functions return.
 *
 * Rule: every model is scored on the same panel (same universe, decision
 * dates, outcome labels and horizon). Each comparison is paired: only
 * subject-decisions where neither the model nor that baseline abstained are
 * compared, and abstentions are reported per model. The metric is concordance
 * (the probability that a subject-decision followed by an event within the
 * horizon has a higher severity than one that was not; ties count one half),
 * per class and regime. The interval for the paired difference comes from a
 * seeded percentile bootstrap that resamples subjects (blocks).
 */

import { createView } from './as-of-view.mjs';

export const COMPARISON_VERSION = '0.1.0';
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();

/**
 * Adapt a ranking baseline. `rank(view)` returns { severity: Map subject → number,
 * abstained: Map subject → reason } for the cohort at view.decision_time; it
 * is called once per decision date.
 */
export function fromRanking({ id, version, kind, rank }) {
  const cache = new Map();
  return {
    id, version, kind,
    score(view, s) {
      if (!cache.has(view.decision_time)) cache.set(view.decision_time, rank(view));
      const r = cache.get(view.decision_time);
      if (r.severity.has(s)) return { severity: r.severity.get(s), abstained: false };
      return { severity: null, abstained: true, reason: r.abstained.get(s) || 'baseline_input_missing_or_stale' };
    },
  };
}

// ── scoring panel and comparison ───────────────────────────────────────────

/**
 * Score a model on the decision panel of a walk-forward spec. Every read goes
 * through the guarded view. Returns rows { fold, class, regime, subject, t,
 * severity, abstained, event } where `event` = an outcome starts within the
 * horizon after t.
 */
export function scorePanel(entries, spec, model) {
  const rows = [];
  const eventCache = new Map();
  const dataEnd = ms(spec.data_range.end);
  for (const f of spec.folds) {
    for (let D = ms(f.test.start); D <= ms(f.test.end); D += spec.step_seconds * 1000) {
      const view = createView(entries, iso(D));
      const members = view.cohort(spec.universe).active;
      const regime = spec.regimes.classify(view, members);
      for (const s of members) {
        if (!eventCache.has(s)) eventCache.set(s, spec.outcome.label(entries, s));
        const r = model.score(view, s, null);
        const event = eventCache.get(s).some((e) => ms(e.start) > D && ms(e.start) - D <= spec.horizon_seconds * 1000 && ms(e.start) <= dataEnd);
        rows.push({ fold: f.id, class: spec.class_of(s), regime, subject: s, t: iso(D), severity: r.abstained ? null : r.severity, abstained: !!r.abstained, event });
      }
    }
  }
  return rows;
}

/** Concordance of severity with outcome over non-abstaining rows; null when a side is empty. */
export function concordance(rows) {
  const pos = rows.filter((r) => !r.abstained && r.event).map((r) => r.severity);
  const neg = rows.filter((r) => !r.abstained && !r.event).map((r) => r.severity);
  if (!pos.length || !neg.length) return null;
  let c = 0;
  for (const p of pos) for (const n of neg) c += p > n ? 1 : p === n ? 0.5 : 0;
  return c / (pos.length * neg.length);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired comparison of a class model against baselines on identical panels.
 * Per class × regime: concordance of each, the paired difference
 * (model − baseline), and a bootstrap interval over subjects.
 */
export function compareToBaselines(entries, spec, model, baselines, { resamples = 400, seed = 1, level = 0.95, min_events = null, min_subjects = null } = {}) {
  const panels = { [model.id]: scorePanel(entries, spec, model) };
  for (const b of baselines) panels[b.id] = scorePanel(entries, spec, b);
  const cellKey = (r) => `${r.class}|${r.regime}`;
  const cells = [...new Set(panels[model.id].map(cellKey))].sort();
  const out = [];
  for (const ck of cells) {
    const [cls, regime] = ck.split('|');
    const byModel = Object.fromEntries(Object.entries(panels).map(([id, rows]) => [id, rows.filter((r) => cellKey(r) === ck)]));
    const subjects = [...new Set(byModel[model.id].map((r) => r.subject))].sort();
    const events = byModel[model.id].filter((r) => r.event).length;
    const counts = { subjects: subjects.length, subject_decisions: byModel[model.id].length, events,
      abstentions: Object.fromEntries(Object.entries(byModel).map(([id, rows]) => [id, rows.filter((r) => r.abstained).length])) };
    if (!Number.isInteger(min_events) || !Number.isInteger(min_subjects) || events < min_events || subjects.length < min_subjects) {
      out.push({ class: cls, regime, status: 'insufficient', counts, comparisons: null });
      continue;
    }
    const comparisons = [];
    for (const b of baselines) {
      // Paired: only subject-decisions where neither the model nor this baseline abstained.
      const key = (r) => `${r.subject}|${r.t}`;
      const bScored = new Map(byModel[b.id].filter((r) => !r.abstained).map((r) => [key(r), r]));
      const pairedM = byModel[model.id].filter((r) => !r.abstained && bScored.has(key(r)));
      const pairedB = pairedM.map((r) => bScored.get(key(r)));
      const mC = concordance(pairedM);
      const bC = concordance(pairedB);
      const rnd = mulberry32(seed);
      const bySubj = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.subject)) m.set(r.subject, []); m.get(r.subject).push(r); } return m; };
      const mm = bySubj(pairedM), bb = bySubj(pairedB);
      const diffs = [];
      for (let k = 0; k < resamples; k++) {
        const pickM = [], pickB = [];
        for (let i = 0; i < subjects.length; i++) {
          const s = subjects[Math.floor(rnd() * subjects.length)];
          pickM.push(...(mm.get(s) || [])); pickB.push(...(bb.get(s) || []));
        }
        const a = concordance(pickM), c = concordance(pickB);
        if (a != null && c != null) diffs.push(a - c);
      }
      diffs.sort((x, y) => x - y);
      const lo = diffs.length ? diffs[Math.floor(((1 - level) / 2) * (diffs.length - 1))] : null;
      const hi = diffs.length ? diffs[Math.ceil((1 - (1 - level) / 2) * (diffs.length - 1))] : null;
      const diff = mC != null && bC != null ? mC - bC : null;
      const advantage = lo != null && lo > 0;
      comparisons.push({
        baseline: b.id, baseline_version: b.version, paired_decisions: pairedM.length, model_concordance: mC, baseline_concordance: bC, difference: diff,
        interval: { level, low: lo, high: hi, method: 'bootstrap over subjects (blocks), percentile', resamples, seed, effective: diffs.length },
        advantage,
        statement: advantage
          ? `In this historical evaluation the model ordered outcomes better than the ${b.kind || b.id} baseline; the interval excludes zero.`
          : `In this historical evaluation the model did not order outcomes better than the ${b.kind || b.id} baseline beyond the uncertainty interval.`,
      });
    }
    out.push({ class: cls, regime, status: 'complete', counts, comparisons });
  }
  return { format: 'baseline-comparison/1', comparison_version: COMPARISON_VERSION, model: { id: model.id, version: model.version },
    rules: 'same universe, decision dates, outcomes and horizon; compared only where neither side abstained (abstentions counted per model); concordance; paired subject bootstrap', cells: out };
}

/** May site copy say this model outperforms a baseline? Only where the comparison shows an advantage. */
export function outperformanceClaimAllowed(comparison, baselineId) {
  const cs = comparison.cells.filter((c) => c.status === 'complete').flatMap((c) => c.comparisons.filter((x) => x.baseline === baselineId));
  return cs.length > 0 && cs.every((x) => x.advantage);
}
