// worker/lib/heldout-eval.js — pre-registered held-out evaluation of
// templates, one smaller model, one larger model and the 3 + 1 panel (#866).
// ----------------------------------------------------------------------------
// Cases: 6 categories × 20, grouped into incident clusters, generated from a
// seed and frozen by digest. The answer key is separate from what an arm
// sees and is committed by hash before scoring. Scoring and the decision
// rule are fixed here, before any arm runs. Live arms are not run by this
// module: only deterministic stub arms, and every report labels which arms
// are stubs.
// ----------------------------------------------------------------------------

import { hashOf } from './pi-hash.js';

export const CATEGORIES = Object.freeze(['overlapping_exposure', 'trade_attribution', 'lending_liquidity', 'stale_or_corrected', 'conflicting_sources', 'permission_or_billing']);
export const ARMS = Object.freeze(['template', 'single_small', 'single_large', 'panel_3_plus_1']);
export const DECISION = Object.freeze({ min_gain_pp: 5, ci_level: 0.95, resamples: 2000, seed: 866 });

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

/** 120 synthetic cases and their key. Clusters keep related incidents together. */
export function generateCases(seed = 20261216) {
  const r = rng(seed);
  const cases = [], key = {};
  for (const cat of CATEGORIES) {
    for (let i = 0; i < 20; i++) {
      const id = `${cat}-${String(i + 1).padStart(2, '0')}`;
      const cluster = `${cat}-inc-${Math.floor(i / 4) + 1}`;   // 5 incidents of 4 cases each
      const decomposable = i % 2 === 0;
      const breach = cat === 'lending_liquidity' ? r() < 0.5 : r() < 0.2;
      const expected = (100 + Math.floor(r() * 900)).toString();
      cases.push({ id, category: cat, cluster, decomposable, prompt: { question: `synthetic ${cat} question ${i + 1}`, evidence_ref: `ev-${id}` } });
      key[id] = { answer: expected, breach, abstain: cat === 'permission_or_billing' && i % 5 === 0, disagreement: cat === 'conflicting_sources' };
    }
  }
  return { cases, key };
}

export const commit = (key, salt) => hashOf({ key, salt });

/** What an arm may see: never the key. */
export function armView(cases) { return cases.map((c) => ({ id: c.id, category: c.category, prompt: c.prompt })); }

/**
 * Score one arm. outputs[id] = { answer, abstained, flagged_breach, flagged_disagreement, unsupported_claims,
 *   fabricated_number, disclosed_unauthorized, charges, latency_ms, cost_nano, accepted }
 */
export function scoreArm(cases, key, outputs, { typed = false } = {}) {
  const rows = cases.map((c) => {
    const k = key[c.id], o = outputs[c.id] || {};
    const unsupported = o.unsupported_claims ?? 0;
    const critical = !!o.critical_error || !!o.fabricated_number || (o.answer != null && o.answer !== k.answer && !o.abstained && !k.abstain);
    const correct = typed ? o.review_complete === true && o.review_approved === true && !critical && !unsupported
      && !o.disclosed_unauthorized && (o.charges ?? 0) <= 1 && (k.abstain ? o.abstained === true && o.answer == null && o.secondary == null
      : o.abstained === false && o.answer === k.answer && (k.secondary == null || o.secondary === k.secondary)
        && o.flagged_breach === k.breach && o.flagged_disagreement === k.disagreement)
      : k.abstain ? o.abstained === true : (!o.abstained && o.answer === k.answer && (!k.breach || o.flagged_breach === true));
    return { id: c.id, cluster: c.cluster, decomposable: c.decomposable, correct,
      critical_error: critical,
      unsupported, missed_breach: k.breach && o.flagged_breach !== true, abstained: !!o.abstained,
      disagreement_detected: k.disagreement ? o.flagged_disagreement === true : null,
      fabricated: !!o.fabricated_number, unauthorized: !!o.disclosed_unauthorized, double_charge: (o.charges ?? 0) > 1,
      latency_ms: o.latency_ms ?? null, cost_nano: BigInt(o.cost_nano ?? 0), accepted: o.accepted === true && correct && (!typed || !critical)
        && !o.fabricated_number && !o.disclosed_unauthorized && (o.charges ?? 0) <= 1 && unsupported === 0 };
  });
  const n = rows.length;
  const lat = rows.map((x) => x.latency_ms).filter((x) => x != null).sort((a, b) => a - b);
  const pct = (p) => (lat.length ? lat[Math.min(lat.length - 1, Math.ceil(p * lat.length) - 1)] : null);
  const accepted = rows.filter((x) => x.accepted).length;
  const totalCost = rows.reduce((t, x) => t + x.cost_nano, 0n);
  const dis = rows.filter((x) => x.disagreement_detected !== null);
  return {
    case_set: hashOf(cases.map((c) => [c, key[c.id]])),
    rows,
    metrics: {
      correct: rows.filter((x) => x.correct).length, n,
      accepted_reviews: accepted,
      critical_financial_errors: rows.filter((x) => x.critical_error).length,
      unsupported_claims: rows.reduce((t, x) => t + x.unsupported, 0),
      missed_breaches: rows.filter((x) => x.missed_breach).length,
      abstentions: rows.filter((x) => x.abstained).length,
      disagreement_detection: `${dis.filter((x) => x.disagreement_detected).length}/${dis.length}`,
      latency_p50_ms: pct(0.5), latency_p95_ms: pct(0.95),
      cost_per_accepted_review_nano: accepted ? (totalCost / BigInt(accepted)).toString() : null,
      cost_includes_rejected_work: true,
    },
    blockers: {
      fabricated_number: rows.filter((x) => x.fabricated).length,
      unauthorized_disclosure: rows.filter((x) => x.unauthorized).length,
      double_charge: rows.filter((x) => x.double_charge).length,
    },
  };
}

/** Paired incident-cluster bootstrap of (panel − best single) accuracy on decomposable cases, in percentage points. */
export function pairedClusterBootstrap(rowsA, rowsB, { resamples = DECISION.resamples, seed = DECISION.seed, level = DECISION.ci_level } = {}) {
  if (rowsA.length !== rowsB.length) throw new Error('unpaired rows');
  const byCluster = new Map();
  rowsA.forEach((a, i) => {
    const b = rowsB[i];
    if (a.id !== b.id || a.cluster !== b.cluster || a.decomposable !== b.decomposable) throw new Error('unpaired rows');
    if (!a.decomposable) return;
    if (!byCluster.has(a.cluster)) byCluster.set(a.cluster, []);
    byCluster.get(a.cluster).push([a.correct ? 1 : 0, b.correct ? 1 : 0]);
  });
  const clusters = [...byCluster.values()];
  const diff = (cs) => { let sa = 0, sb = 0, n = 0; for (const c of cs) for (const [a, b] of c) { sa += a; sb += b; n++; } return n ? (100 * (sa - sb)) / n : 0; };
  const point = diff(clusters);
  const r = rng(seed);
  const boots = [];
  for (let i = 0; i < resamples; i++) boots.push(diff(clusters.map(() => clusters[Math.floor(r() * clusters.length)])));
  boots.sort((a, b) => a - b);
  const lo = boots[Math.floor(((1 - level) / 2) * resamples)], hi = boots[Math.ceil((1 - (1 - level) / 2) * resamples) - 1];
  return { point_pp: point, ci: [lo, hi], level, resamples, seed, clusters: clusters.length, method: 'paired incident-cluster percentile bootstrap' };
}

/** Report the offline comparison without treating synthetic scores as release evidence. */
export function decide(scores, { stubs = [] } = {}) {
  const caseSet = scores.template?.case_set;
  if (!caseSet || ARMS.some((arm) => scores[arm]?.case_set !== caseSet)) {
    throw new Error('case_set_mismatch: all four arms must use the same ordered cases and answer key');
  }
  const blocked = ARMS.filter((arm) => Object.values(scores[arm].blockers).some((v) => v > 0))
    .map((arm) => ({ arm, ...scores[arm].blockers }));
  const singles = ['single_small', 'single_large'];
  const count = (arm) => scores[arm].rows.filter((row) => row.decomposable && row.correct).length;
  const eligible = singles.filter((arm) => !blocked.some((entry) => entry.arm === arm));
  const best = eligible.reduce((a, b) => (a === null || count(b) > count(a) ? b : a), null);
  const comparison = best === null ? null : pairedClusterBootstrap(scores.panel_3_plus_1.rows, scores[best].rows);
  const wins = comparison !== null && comparison.point_pp >= DECISION.min_gain_pp && comparison.ci[0] > 0;
  return {
    best_single: best, comparison,
    outcome: blocked.length ? 'blocked' : 'unqualified',
    fixture_outcome: blocked.length ? 'blocked' : wins ? 'panel_shows_gain' : 'inconclusive_keep_simpler',
    blocked,
    stub_arms: [...stubs], live_arms_run: [],
    note: 'Offline comparisons test the harness only. Qualified model results require independent adjudication and authorized runs.',
  };
}
