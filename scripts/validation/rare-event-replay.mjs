/* The archived #772 validation report on a synthetic cohort. Offline only.
 *
 *   node scripts/validation/rare-event-replay.mjs --write
 *
 * It shows what a report holds and what it withholds. Every row is invented:
 * no figure here describes a wallet, a market or a model. The independent
 * replay is in test/risk-rare-event.mjs, which reads only the archived rows.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { preRegister, validationReport, decisionRecord } from './rare-event.mjs';

const at = (base, days) => new Date(Date.parse(base) + days * 864e5).toISOString();

/** 48 observations in 24 event groups: 6 groups with a loss, 4 with an exit, 2 censored, 12 quiet. */
export function syntheticStudy() {
  const observations = [];
  for (let g = 0; g < 24; g++) for (let k = 0; k < 2; k++) {
    const kind = g % 4 === 0 ? 'loss' : g % 6 === 1 ? 'exit' : g % 12 === 5 ? 'censored' : 'none';
    const predicted_at = at('2026-01-05T00:00:00Z', g);
    const event = kind === 'loss' || kind === 'exit';
    observations.push({
      id: `o${String(g).padStart(2, '0')}${k}`, group: `G${String(g).padStart(2, '0')}`, predicted_at, horizon_days: 30, outcome: kind,
      ...(event ? { event_at: at(predicted_at, 5 + (g % 7) + k) } : {}),
      observed_until: at(predicted_at, kind === 'censored' ? 12 : 45),
      // Group 22 is quiet but scored high, so the report has false alarms to count.
      p_model: g % 11 === 3 ? null : Number(((kind === 'loss' || g === 22 ? 0.55 : 0.08) + (g % 5) * 0.04 + k * 0.01).toFixed(2)),
      p_base: 0.2,
    });
  }
  const pick = (from, to) => observations.filter((o) => Number(o.group.slice(1)) >= from && Number(o.group.slice(1)) < to);
  const folds = [{ id: 'f1', cutoff: '2026-06-30T00:00:00Z', train: pick(0, 6), test: pick(6, 12) }, { id: 'f2', cutoff: '2026-06-30T00:00:00Z', train: pick(12, 18), test: pick(18, 24) }];
  const universe = Object.fromEntries(folds.map((f) => [f.id, [...f.train, ...f.test].map((o) => o.id)]));
  const registration = preRegister({ endpoint: 'liquidation_within_30d', baseline: 'health_factor_rule', challengers: ['synthetic_challenger'], eligibility_version: 'elig_test_1', horizon_days: 30,
    decision_costs: { miss: 10, false_alarm: 1 }, registered_at: '2026-01-01T00:00:00Z', cohort_ids: observations.map((o) => o.id), calibration_rule: { method: 'equal_width_bins', bins: 5 } });
  return { registration, observations, folds, tuning_log: [{ fold: 'f1', used: ['f1'] }, { fold: 'f2', used: ['f2'] }], holdout: 'holdout', universe_by_fold: universe, evaluated_by_fold: universe,
    label_cutoff: '2026-06-30T00:00:00Z', budget: 10, min_independent: 10 };
}

export function archivedReports() {
  const st = syntheticStudy();
  const supported = validationReport(st), below_support = validationReport({ ...st, min_independent: 25 });
  const decision = decisionRecord({ registration: st.registration, results: supported, replay_hash: supported.report_hash, decision: 'collect_more_evidence',
    rationale: 'The cohort is synthetic. It checks the arithmetic and cannot support a decision about a model.', cohort_ids: st.observations.map((o) => o.id) });
  return JSON.parse(JSON.stringify({ label: 'SYNTHETIC. Invented rows that check the report. No figure describes a wallet, a market or a model.', registration: st.registration, observations: st.observations, supported, below_support, decision }));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  fs.writeFileSync(new URL('../../docs/validation/risk/R13-772-synthetic-report.json', import.meta.url), JSON.stringify(archivedReports(), null, 1) + '\n');
}
