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
import { checkTestWindows, scoreAbstained } from './walk-forward.mjs';

export const COMPARISON_VERSION = '0.2.0';
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();

/**
 * Adapt a ranking baseline. `rank(view)` returns { severity: Map subject → number,
 * abstained: Map subject → reason } for the cohort at view.decision_time; it
 * is called once per decision date.
 */
export function fromRanking({ id, version, kind, rank }) {
  // A timestamp can recur in another archive/run; never reuse that ranking.
  const cache = new WeakMap();
  return {
    id, version, kind,
    score(view, s) {
      if (!cache.has(view)) cache.set(view, rank(view));
      const r = cache.get(view);
      if (r.severity.has(s)) return { severity: r.severity.get(s), abstained: false };
      return { severity: null, abstained: true, reason: r.abstained.get(s) || 'baseline_input_missing_or_stale' };
    },
  };
}

// ── scoring panel and comparison ───────────────────────────────────────────

/**
 * Score a model on the decision panel of a walk-forward spec. Every read goes
 * through the guarded view. Returns rows { fold, class, regime, subject, t,
 * severity, abstained, event, event_ids } where `event` = an outcome starts within the
 * horizon after t, or null for a censored decision. IDs identify distinct outcomes.
 */
export function scorePanel(entries, spec, model) {
  checkTestWindows(spec.folds);
  const rows = [];
  const eventCache = new Map();
  const dataStart = ms(spec.data_range.start), dataEnd = ms(spec.data_range.end);
  for (const f of spec.folds) {
    // Fitted as the walk-forward run fits it: on a view that ends with the fold's training.
    const params = model.fit ? model.fit(createView(entries, f.train.end)) : null;
    for (let D = ms(f.test.start); D <= ms(f.test.end); D += spec.step_seconds * 1000) {
      const view = createView(entries, iso(D));
      const members = view.cohort(spec.universe).active;
      const regime = spec.regimes.classify(view, members, spec.regimes.params);
      for (const s of members) {
        if (!eventCache.has(s)) eventCache.set(s, spec.outcome.label(entries, s));
        const r = model.score(view, s, params);
        // Require a complete outcome horizon for both positive and negative labels.
        const censored = D < dataStart || D + spec.horizon_seconds * 1000 > dataEnd;
        const event_ids = censored ? [] : [...new Set(eventCache.get(s)
          .filter((e) => ms(e.start) > D && ms(e.start) - D <= spec.horizon_seconds * 1000)
          .map((e) => JSON.stringify([s, e.type ?? null, ms(e.start)])))].sort();
        const abstained = scoreAbstained(r);
        rows.push({ fold: f.id, class: spec.class_of(s), regime, subject: s, t: iso(D), severity: abstained ? null : r.severity, abstained,
          event: censored ? null : event_ids.length > 0, event_ids });
      }
    }
  }
  return rows;
}

/** Concordance of severity with outcome over non-abstaining rows; null when a side is empty. */
export function concordance(rows) {
  const pos = rows.filter((r) => !r.abstained && r.event === true && Number.isFinite(r.severity)).map((r) => r.severity);
  const neg = rows.filter((r) => !r.abstained && r.event === false && Number.isFinite(r.severity)).map((r) => r.severity);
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

/** The settings of a comparison, defaults filled in. They are stated in every result, insufficient ones included. */
export function comparisonOptions({ resamples = 400, seed = 1, level = 0.95, min_events = null, min_subjects = null } = {}) {
  return { resamples, seed, level, min_events, min_subjects };
}
const INTERVAL_METHOD = 'bootstrap over subjects (blocks), percentile';

/**
 * Paired comparison of a class model against baselines on identical panels.
 * Per class × regime: concordance of each, the paired difference
 * (model − baseline), and a bootstrap interval over subjects.
 */
export function compareToBaselines(entries, spec, model, baselines, options = {}) {
  const { resamples, seed, level, min_events, min_subjects } = comparisonOptions(options);
  const dataStart = ms(spec.data_range.start), dataEnd = ms(spec.data_range.end);
  const panels = { [model.id]: scorePanel(entries, spec, model) };
  for (const b of baselines) panels[b.id] = scorePanel(entries, spec, b);
  const cellKey = (r) => `${r.class}|${r.regime}`;
  const cells = [...new Set(panels[model.id].map(cellKey))].sort();
  const out = [];
  for (const ck of cells) {
    const [cls, regime] = ck.split('|');
    const byModel = Object.fromEntries(Object.entries(panels).map(([id, rows]) => [id, rows.filter((r) => cellKey(r) === ck)]));
    const subjects = [...new Set(byModel[model.id].map((r) => r.subject))].sort();
    const distinctEvents = (rows) => new Set(rows.flatMap((r) => r.event_ids)).size;
    const events = distinctEvents(byModel[model.id]);
    const counts = { subjects: subjects.length, subject_decisions: byModel[model.id].length, events, censored_decisions: byModel[model.id].filter((r) => r.event === null).length,
      abstentions: Object.fromEntries(Object.entries(byModel).map(([id, rows]) => [id, rows.filter((r) => r.abstained).length])) };
    if (!Number.isInteger(min_events) || !Number.isInteger(min_subjects) || events < min_events || subjects.length < min_subjects) {
      out.push({ class: cls, regime, status: 'insufficient', counts, comparisons: null });
      continue;
    }
    // Check each paired population independently. Keep the cell fail-closed
    // if even one requested comparison is underpowered, with counts visible.
    const pairs = baselines.map((b) => {
      const key = (r) => JSON.stringify([r.fold, r.subject, r.t]);
      const bScored = new Map(byModel[b.id].filter((r) => !r.abstained && r.event !== null).map((r) => [key(r), r]));
      const pairedM = byModel[model.id].filter((r) => !r.abstained && r.event !== null && bScored.has(key(r)));
      const pairedB = pairedM.map((r) => bScored.get(key(r)));
      const pairedSubjects = [...new Set(pairedM.map((r) => r.subject))].sort();
      const pairedEvents = distinctEvents(pairedM);
      const adequate = pairedEvents >= min_events && pairedSubjects.length >= min_subjects &&
        pairedM.some((r) => r.event === true) && pairedM.some((r) => r.event === false);
      return { b, pairedM, pairedB, pairedSubjects, pairedEvents, adequate };
    });
    counts.paired = Object.fromEntries(pairs.map(({ b, pairedM, pairedSubjects, pairedEvents, adequate }) =>
      [b.id, { decisions: pairedM.length, subjects: pairedSubjects.length, events: pairedEvents, adequate }]));
    if (!pairs.length || pairs.some((p) => !p.adequate)) {
      out.push({ class: cls, regime, status: 'insufficient', counts, comparisons: null });
      continue;
    }
    const comparisons = [];
    for (const { b, pairedM, pairedB, pairedSubjects } of pairs) {
      const mC = concordance(pairedM);
      const bC = concordance(pairedB);
      const rnd = mulberry32(seed);
      const bySubj = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.subject)) m.set(r.subject, []); m.get(r.subject).push(r); } return m; };
      const mm = bySubj(pairedM), bb = bySubj(pairedB);
      const diffs = [];
      for (let k = 0; k < resamples; k++) {
        const pickM = [], pickB = [];
        for (let i = 0; i < pairedSubjects.length; i++) {
          const s = pairedSubjects[Math.floor(rnd() * pairedSubjects.length)];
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
        interval: { level, low: lo, high: hi, method: INTERVAL_METHOD, resamples, seed, effective: diffs.length },
        advantage,
        statement: advantage
          ? `In this historical evaluation the model ordered outcomes better than the ${b.kind || b.id} baseline; the interval excludes zero.`
          : `In this historical evaluation the model did not order outcomes better than the ${b.kind || b.id} baseline beyond the uncertainty interval.`,
      });
    }
    out.push({ class: cls, regime, status: 'complete', counts, comparisons });
  }
  return { format: 'baseline-comparison/1', comparison_version: COMPARISON_VERSION, model: { id: model.id, version: model.version },
    baselines: baselines.map((b) => ({ id: b.id, version: b.version, kind: b.kind ?? null })),
    outcome: spec.outcome.definition_version, horizon_seconds: spec.horizon_seconds, data_range: { start: iso(dataStart), end: iso(dataEnd) },
    uncertainty: { method: INTERVAL_METHOD, level, resamples, seed }, minimums: { min_events, min_subjects },
    rules: 'same universe, decision dates, outcomes and horizon; complete outcome horizons only; compared only where neither side abstained; distinct-event and subject minimums per pair; concordance; paired subject bootstrap', cells: out };
}

/** Copy that says a model beats something. Quoting a rule against such copy is not a claim, so scan only published pages. */
export const OUTPERFORMANCE_COPY = Object.freeze([
  /\b(outperform\w*|out-perform\w*|beats?|beating|better than|superior to|more (accurate|reliable|predictive) than|ahead of|improves? (up)?on)\b[^.]{0,100}\b(baselines?|market[- ]?cap(itali[sz]ation)?|volatility|liquidity|benchmarks?)\b/i,
  // "ranks risk better than size alone", "a higher hit rate than market cap": the comparison need not touch its "than".
  /\b(better|higher|stronger|lower|fewer|more)\b[^.;:!?]{0,60}\bthan\b[^.;:!?]{0,40}\b(baselines?|market[- ]?cap(itali[sz]ation)?|volatility|liquidity|size|benchmarks?)\b/i,
  /\b(baselines?|market[- ]?cap(itali[sz]ation)?|volatility|liquidity|benchmarks?)\b[^.]{0,60}\b(is|are|was|were) (beaten|outperformed)\b/i,
]);
/** The first claim in a text, markup removed, or null. */
export function outperformanceClaim(text) {
  const t = String(text).replace(/<[^>]*>/g, ' ').replace(/[*_`]/g, '').replace(/\s+/g, ' ');
  for (const re of OUTPERFORMANCE_COPY) { const m = re.exec(t); if (m) return m[0]; }
  return null;
}

/** May site copy say this model outperforms a baseline? Only where the comparison shows an advantage. */
export function outperformanceClaimAllowed(comparison, baselineId) {
  const cs = comparison.cells.filter((c) => c.status === 'complete').flatMap((c) => c.comparisons.filter((x) => x.baseline === baselineId));
  return cs.length > 0 && cs.every((x) => x.advantage);
}
