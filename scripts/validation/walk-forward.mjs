/* Walk-forward validation harness (#248). Offline only: runs on recorded or
 * synthetic archive entries (pit-archive/1 shape, #245), never in the request
 * path, no network.
 *
 * Guarantees:
 *   - look-ahead: every model, fit and regime read goes through a guarded
 *     as-of view at the decision time; touching a later-ingested or
 *     later-observed entry fails the run, naming the record and the times;
 *   - parameters for a fold are fitted on a view that ends at the fold's
 *     training end, before an embargo at least as long as the outcome horizon;
 *   - survivorship: the universe at each decision date is the archived
 *     membership at that date, including subjects that later ended; the report
 *     counts them per fold;
 *   - cells (class × regime) below the minimum counts report "insufficient"
 *     and no metric;
 *   - regime definitions are versioned and frozen; the report version is a
 *     hash of everything that defines the run, and the report carries a
 *     content hash so a rerun can be compared byte for byte.
 *
 * Results are historical evaluation, not forecasts.
 */

import { createHash } from 'node:crypto';
import { createView } from './as-of-view.mjs';
import { warningMetrics, OUTCOMES_VERSION } from './outcomes.mjs';

export const HARNESS_VERSION = '0.1.0';
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(typeof t === 'number' ? t : ms(t)).toISOString();

export function canonical(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('non-finite number in report');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const sha256 = (v) => 'sha256:' + createHash('sha256').update(typeof v === 'string' ? v : canonical(v)).digest('hex');

/** Phrases a report may not contain: no forward-looking statement, no accuracy guarantee. */
export const BANNED_PHRASES = Object.freeze([
  /\bwill (predict|prevent|avoid|protect)\b/i, /\bpredicts?\b/i, /\bforecasts? (that|the)\b/i, /\bguarantee/i,
  /\baccura(te|cy) of \d/i, /\bproven to\b/i, /\bensures?\b/i, /\brisk-free\b/i,
]);

export function lintReportText(texts) {
  const hits = [];
  for (const t of texts) for (const re of BANNED_PHRASES) if (re.test(t)) hits.push({ text: t, pattern: String(re) });
  return hits;
}

export const LIMITATIONS = Object.freeze([
  'Historical evaluation on archived inputs; it describes how warnings related to past outcomes and is not a forecast.',
  'Cells below the minimum counts are reported as insufficient and carry no metric.',
  'Abstentions are counted separately from misses.',
  'Outcome thresholds and minimum counts are pending baseline measurement unless stated with a reviewed version.',
]);

function checkSpec(spec) {
  const p = [];
  if (!spec.regimes || spec.regimes.frozen !== true || !spec.regimes.version) p.push('regimes must be versioned and frozen before a run');
  for (const f of spec.folds) {
    if (!(ms(f.train.end) + spec.embargo_seconds * 1000 <= ms(f.test.start))) p.push(`fold ${f.id}: test starts inside the embargo after training`);
    if (spec.embargo_seconds < spec.horizon_seconds) p.push(`fold ${f.id}: embargo shorter than the outcome horizon`);
  }
  for (let i = 1; i < spec.folds.length; i++) {
    if (ms(spec.folds[i].train.end) < ms(spec.folds[i - 1].train.end)) p.push('folds must move forward in time');
  }
  if (p.length) throw Object.assign(new Error('invalid walk-forward spec: ' + p.join('; ')), { code: 'invalid_spec', problems: p });
}

function regimeHash(r) {
  return sha256({ version: r.version, labels: r.labels, classify: r.classify.toString() });
}

/** Identity of a run: changing the model, params, regimes, folds, outcome or windows changes it. */
export function reportVersion(spec) {
  return sha256({
    harness: HARNESS_VERSION, outcomes: OUTCOMES_VERSION, outcome: spec.outcome.definition_version,
    model: { id: spec.model.id, version: spec.model.version, params_hash: spec.model.params_hash },
    regimes: regimeHash(spec.regimes), folds: spec.folds, universe: spec.universe, survivorship: spec.survivorship || 'archived_membership',
    step_seconds: spec.step_seconds, embargo_seconds: spec.embargo_seconds, horizon_seconds: spec.horizon_seconds,
    warning_rule: spec.warning_rule, min_events: spec.min_events ?? null, min_subjects: spec.min_subjects ?? null,
  });
}

/**
 * Run a walk-forward evaluation.
 *   entries: archive entries (pit-archive/1 shape)
 *   spec: { model: { id, version, params_hash, fit?(view) → params, score(view, subject_id, params) → { severity|null, abstained, reason? } },
 *           universe, class_of(subject_id), folds: [{ id, train:{start,end}, test:{start,end} }], step_seconds,
 *           embargo_seconds, horizon_seconds, regimes: { version, frozen, labels, classify(view, members) },
 *           warning_rule: { min_severity }, outcome: { definition_version, label(entries, subject_id) → [{ start }] },
 *           min_events, min_subjects, survivorship?: 'archived_membership' | 'survivors_only', data_range: { start, end } }
 */
export function runWalkForward(entries, spec) {
  checkSpec(spec);
  const report_version = reportVersion(spec);
  const dataEnd = ms(spec.data_range.end);
  const firstArchive = entries.reduce((m, e) => (ms(e.ingested_at) < m ? ms(e.ingested_at) : m), Infinity);
  // Survivors-only exists to demonstrate the bias; it is never the default.
  const survivors = spec.survivorship === 'survivors_only' ? new Set(createView(entries, iso(dataEnd)).cohort(spec.universe).active) : null;
  // Outcomes are labelled ex post from the full archive: that is the target, not an input.
  const eventCache = new Map();
  const eventsFor = (s) => { if (!eventCache.has(s)) eventCache.set(s, spec.outcome.label(entries, s)); return eventCache.get(s); };
  const endedLater = new Map(); // subject → end reason, for membership that ends after a decision date
  for (const e of entries) if (e.kind === 'membership' && e.universe === spec.universe && e.valid_to) endedLater.set(e.subject_id, { valid_to: e.valid_to, end_reason: e.end_reason });

  const folds = [];
  for (const f of spec.folds) {
    const fitView = createView(entries, f.train.end);
    const params = spec.model.fit ? spec.model.fit(fitView) : null;
    const cells = new Map();
    const cell = (cls, reg) => {
      const k = `${cls}|${reg}`;
      if (!cells.has(k)) cells.set(k, { class: cls, regime: reg, warnings: [], abstentions: [], subjects: new Set(), decisions: 0, later_ended: new Set(), events: new Map() });
      return cells.get(k);
    };
    let decisions = 0, abstained = 0;
    for (let D = ms(f.test.start); D <= ms(f.test.end); D += spec.step_seconds * 1000) {
      const view = createView(entries, iso(D));
      let members = view.cohort(spec.universe).active;
      if (survivors) members = members.filter((s) => survivors.has(s));
      const regime = spec.regimes.classify(view, members);
      if (!spec.regimes.labels.includes(regime)) throw new Error(`regime classifier returned undeclared label ${regime}`);
      for (const s of members) {
        const c = cell(spec.class_of(s), regime);
        c.subjects.add(s); c.decisions++; decisions++;
        const end = endedLater.get(s);
        if (end && ms(end.valid_to) > D) c.later_ended.add(s);
        const r = spec.model.score(view, s, params);
        if (r.abstained) { c.abstentions.push({ subject: s, t: iso(D), reason: r.reason || null }); abstained++; continue; }
        if (r.severity != null && r.severity >= spec.warning_rule.min_severity) c.warnings.push({ subject: s, t: iso(D) });
        // Events whose start falls after this decision and within the horizon belong to the cell the subject was in.
        for (const ev of eventsFor(s)) {
          const st = ms(ev.start);
          if (st > D && st - D <= spec.horizon_seconds * 1000 && st <= dataEnd) c.events.set(`${s}|${ev.start}`, { subject: s, type: ev.type, start: ev.start });
        }
      }
    }
    const cellReports = [...cells.values()].sort((a, b) => (a.class + a.regime < b.class + b.regime ? -1 : 1)).map((c) => {
      const counts = { subjects: c.subjects.size, decisions: c.decisions, events: c.events.size, warnings: c.warnings.length,
        abstentions: c.abstentions.length, subjects_later_ended: c.later_ended.size };
      const enough = Number.isInteger(spec.min_subjects) && c.subjects.size >= spec.min_subjects;
      const m = warningMetrics({
        warnings: c.warnings, events: [...c.events.values()], abstentions: c.abstentions,
        horizon_seconds: spec.horizon_seconds, dedupe_seconds: spec.warning_rule.dedupe_seconds || 0,
        data_range: { start: f.test.start, end: iso(Math.min(dataEnd, ms(f.test.end) + spec.horizon_seconds * 1000)) },
        min_events: enough ? spec.min_events : null,
      });
      if (m.status !== 'complete') return { class: c.class, regime: c.regime, status: 'insufficient', counts, metrics: null };
      return { class: c.class, regime: c.regime, status: 'complete', counts,
        metrics: { lead_time_seconds: m.lead_time_seconds, missed: m.counts.missed, false_alarms: m.counts.false_alarms,
          censored_warnings: m.counts.censored_warnings, rates: m.rates } };
    });
    folds.push({
      id: f.id, train: f.train, test: f.test, embargo_seconds: spec.embargo_seconds, fitted_params: params,
      counts: { decisions, abstained, abstention_rate: decisions ? abstained / decisions : null,
        subjects_later_ended: new Set([...cells.values()].flatMap((c) => [...c.later_ended])).size },
      cells: cellReports,
    });
  }
  const body = {
    format: 'walk-forward-report/1', harness_version: HARNESS_VERSION, report_version,
    model: { id: spec.model.id, version: spec.model.version, params_hash: spec.model.params_hash },
    outcome: { definition_version: spec.outcome.definition_version, outcomes_version: OUTCOMES_VERSION, horizon_seconds: spec.horizon_seconds },
    regimes: { version: spec.regimes.version, hash: regimeHash(spec.regimes), labels: spec.regimes.labels },
    universe: spec.universe, survivorship: spec.survivorship || 'archived_membership',
    data_range: { start: iso(spec.data_range.start), end: iso(spec.data_range.end) },
    first_archive_date: Number.isFinite(firstArchive) ? iso(firstArchive) : null,
    minimums: { min_events: spec.min_events ?? null, min_subjects: spec.min_subjects ?? null },
    folds, baselines: spec.baselines_report || [], limitations: [...LIMITATIONS],
  };
  return { ...body, content_hash: sha256(body) };
}
