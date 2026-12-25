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
 *   - every class × regime cell is listed per fold, empty ones included; cells
 *     below the minimum counts report "insufficient" and no metric;
 *   - a run cannot read a window that starts before the first archive date;
 *   - a class model is reported beside the three baselines (#251) with
 *     intervals; a report without them says so and is not publishable;
 *   - regime definitions are versioned, frozen and state their parameters; the
 *     report version is a hash of everything that defines the run, and the report carries a
 *     content hash so a rerun can be compared byte for byte.
 *
 * Results are historical evaluation, not forecasts.
 */

import { createHash } from 'node:crypto';
import { createView } from './as-of-view.mjs';
// The two modules import each other: both use the other only inside functions.
import { compareToBaselines, comparisonOptions, COMPARISON_VERSION } from './baseline-comparison.mjs';
import { warningMetrics, definitionsHash, OUTCOMES_VERSION } from './outcomes.mjs';
import { exceedanceBacktest, tailRiskAt, REFERENCE_PARAMS as TAIL_REFERENCE_PARAMS, TAIL_RISK_VERSION, METHODS as TAIL_METHODS } from './tail-risk.mjs';

export const HARNESS_VERSION = '0.2.0';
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
  'No window starts before the first archive date; nothing earlier was recorded as it was known then.',
  'Outcome thresholds and minimum counts are pending baseline measurement unless stated with a reviewed version.',
]);

/**
 * warning_rule.min_severity must be a finite number, or null for a run that
 * issues no warnings (every non-abstaining decision is silent). A non-finite
 * value (Infinity, NaN) is refused: it has no canonical form in the report.
 */
function checkWarningRule(spec) {
  const v = spec.warning_rule?.min_severity;
  if (v === null || (typeof v === 'number' && Number.isFinite(v))) return;
  throw Object.assign(new Error(`invalid walk-forward spec: warning_rule.min_severity must be a finite number, or null for a run that issues no warnings (got ${String(v)})`),
    { code: 'invalid_spec', problems: ['warning_rule.min_severity must be finite or null'] });
}

function checkTailSpec(t) {
  const p = [];
  if (!Array.isArray(t.subjects) || !t.subjects.length) p.push('tail_risk.subjects must list at least one subject');
  if (!TAIL_METHODS.includes(t.method)) p.push(`tail_risk.method must be one of ${TAIL_METHODS.join(', ')}`);
  if (!(typeof t.level === 'number' && t.level > 0 && t.level < 1)) p.push('tail_risk.level must be in (0, 1)');
  return p;
}

export const TAIL_LIMITATIONS = Object.freeze([
  'Tail figures are loss quantiles over a stated historical window at a stated horizon and level; they are not a probability of loss.',
  'Each fold reads only data known at or before its test end; subjects below the minimum history or backtest length abstain with the reason and carry no test statistic.',
  'Minimum counts, horizons and levels are reference values pending baseline measurement unless stated with a reviewed version.',
]);

/** Test dates are inclusive; repeated/overlapping folds would double count decisions. */
export function checkTestWindows(folds) {
  const problems = [];
  let priorEnd = -Infinity;
  for (const f of folds) {
    const start = ms(f.test.start), end = ms(f.test.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) problems.push(`fold ${f.id}: invalid test window`);
    else if (start <= priorEnd) problems.push(`fold ${f.id}: overlapping or non-forward test window`);
    priorEnd = Math.max(priorEnd, end);
  }
  if (problems.length) throw Object.assign(new Error('invalid walk-forward spec: ' + problems.join('; ')), { code: 'invalid_spec', problems });
}

/** Missing/non-finite severities cannot be interpreted as successful silence. */
export function scoreAbstained(r) {
  return r?.abstained !== false || !Number.isFinite(r.severity);
}

function checkSpec(spec) {
  checkWarningRule(spec);
  checkTestWindows(spec.folds);
  const p = [];
  if (spec.tail_risk) p.push(...checkTailSpec(spec.tail_risk));
  if (!spec.regimes || spec.regimes.frozen !== true || !spec.regimes.version) p.push('regimes must be versioned and frozen before a run');
  // A value the classifier closes over is not in its source text, so it has to be stated.
  else if (!isParams(spec.regimes.params)) p.push('regimes.params must state every threshold and window the classifier uses ({} when it has none)');
  p.push(...baselineProblems(spec));
  for (const f of spec.folds) {
    if (!(ms(f.train.end) + spec.embargo_seconds * 1000 <= ms(f.test.start))) p.push(`fold ${f.id}: test starts inside the embargo after training`);
    if (spec.embargo_seconds < spec.horizon_seconds) p.push(`fold ${f.id}: embargo shorter than the outcome horizon`);
  }
  for (let i = 1; i < spec.folds.length; i++) {
    if (ms(spec.folds[i].train.end) < ms(spec.folds[i - 1].train.end)) p.push('folds must move forward in time');
  }
  if (p.length) throw Object.assign(new Error('invalid walk-forward spec: ' + p.join('; ')), { code: 'invalid_spec', problems: p });
}

const isParams = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** The baselines every class-model report carries (#251). */
export const REQUIRED_BASELINES = Object.freeze(['liquidity', 'volatility', 'market_cap']);

function baselineProblems(spec) {
  if (spec.baselines === undefined) return [];
  if (!Array.isArray(spec.baselines)) return ['baselines must be a list'];
  const kinds = spec.baselines.map((b) => b.kind), p = [];
  for (const k of REQUIRED_BASELINES) if (kinds.filter((x) => x === k).length !== 1) p.push(`baselines must hold exactly one ${k} baseline`);
  if (spec.baselines.some((b) => !b.id || !b.version)) p.push('every baseline needs an id and a version');
  if (new Set([spec.model.id, ...spec.baselines.map((b) => b.id)]).size !== spec.baselines.length + 1) p.push('model and baseline ids must differ');
  return p;
}
const comparisonOf = (spec) => ({ min_events: spec.min_events ?? null, min_subjects: spec.min_subjects ?? null, ...(spec.comparison || {}) });

/** Nothing before the first archive date was recorded as it was known then (#245). */
function checkArchiveStart(spec, firstArchive) {
  if (!Number.isFinite(firstArchive)) throw Object.assign(new Error('invalid walk-forward spec: the archive is empty'), { code: 'invalid_spec', problems: ['the archive is empty'] });
  const starts = [['data_range.start', spec.data_range.start], ...spec.folds.flatMap((f) => [[`fold ${f.id} train.start`, f.train.start], [`fold ${f.id} test.start`, f.test.start]])];
  const problems = starts.filter(([, t]) => !(ms(t) >= firstArchive)).map(([k, t]) => `${k} ${t} is before the first archive date ${iso(firstArchive)}`);
  if (problems.length) throw Object.assign(new Error('invalid walk-forward spec: ' + problems.join('; ')), { code: 'before_first_archive', problems });
}

function regimeHash(r) {
  return sha256({ version: r.version, labels: r.labels, params: r.params, classify: r.classify.toString() });
}

/** Tail-risk settings that define the optional tail block (absent → undefined, so the hash is unchanged). */
function tailIdentity(t) {
  if (!t) return undefined;
  const params = t.params || TAIL_REFERENCE_PARAMS;
  return { format: TAIL_FORMAT, version: TAIL_RISK_VERSION, subjects: [...t.subjects].sort(), method: t.method, level: t.level, dataset: t.dataset || 'price', params };
}

/** Identity of a run: changing the model, params, regimes, folds, outcome or windows changes it. */
export function reportVersion(spec) {
  checkWarningRule(spec);
  checkTestWindows(spec.folds);
  return sha256({
    harness: HARNESS_VERSION, outcomes: OUTCOMES_VERSION, definitions: definitionsHash(), outcome: spec.outcome.definition_version,
    model: { id: spec.model.id, version: spec.model.version, params_hash: spec.model.params_hash },
    regimes: regimeHash(spec.regimes), folds: spec.folds, universe: spec.universe, survivorship: spec.survivorship || 'archived_membership',
    step_seconds: spec.step_seconds, embargo_seconds: spec.embargo_seconds, horizon_seconds: spec.horizon_seconds,
    warning_rule: spec.warning_rule, min_events: spec.min_events ?? null, min_subjects: spec.min_subjects ?? null,
    tail_risk: tailIdentity(spec.tail_risk),
    baselines: spec.baselines ? { comparison_version: COMPARISON_VERSION, options: comparisonOptions(comparisonOf(spec)), list: spec.baselines.map((b) => ({ id: b.id, version: b.version, kind: b.kind })) } : null,
  });
}

export const TAIL_FORMAT = 'walk-forward-tail/1';

/**
 * Optional tail-risk block for one fold (#511). One-step exceedance backtest
 * of `method` at `level` over the fold's test decision dates, per subject.
 * Every figure comes from tail-risk.mjs through an as-of view at its decision
 * time; the realized loss is read at the next decision date, and the last
 * decision date is the fold's test end, so nothing after the fold's as-of
 * (its test end) is read. Below the method's minimum history, or below
 * `backtest_min_obs` scored decisions, the subject abstains with the reason
 * and counts and carries no test statistic.
 */
function tailBlock(entries, t, f, step_seconds) {
  const params = t.params || TAIL_REFERENCE_PARAMS;
  const dataset = t.dataset || 'price';
  const times = [];
  for (let D = ms(f.test.start); D <= ms(f.test.end); D += step_seconds * 1000) times.push(iso(D));
  const subjects = [...t.subjects].sort().map((subject_id) => {
    const bt = exceedanceBacktest(entries, { subject_id, decision_times: times, method: t.method, level: t.level, params, dataset });
    const base = { subject_id, horizon_days: bt.horizon_days, level: bt.level, method: bt.method,
      sample_size: bt.n, decisions: Math.max(0, times.length - 1), abstained_decisions: bt.abstained, exceedances: bt.exceedances, expected_exceedances: bt.expected };
    if (bt.state === 'assessed') {
      return { ...base, status: 'assessed', rate_ci95: bt.rate_ci95,
        kupiec: { lr: bt.kupiec.lr, p_value: bt.kupiec.p_value },
        christoffersen: { lr_ind: bt.christoffersen.lr_ind, p_ind: bt.christoffersen.p_ind, lr_cc: bt.christoffersen.lr_cc, p_cc: bt.christoffersen.p_cc,
          transitions: bt.christoffersen.transitions } };
    }
    // Reason: the short-history rule at the first decision if the method was not assessed there, else too few scored decisions.
    const first = tailRiskAt(entries, { subject_id, as_of: times[0], dataset, params, methods: [t.method] }).methods[t.method];
    const reason = first.state !== 'assessed'
      ? { state: first.state, reason: first.reason || first.state, n_obs: first.n_obs ?? null, min_obs: first.min_obs ?? params.min_obs[t.method] ?? null }
      : { state: 'insufficient_history', reason: 'below_backtest_min_obs', n_obs: bt.n, min_obs: params.backtest_min_obs };
    return { ...base, status: 'abstained', abstention: reason, kupiec: null, christoffersen: null };
  });
  return { format: TAIL_FORMAT, as_of: iso(f.test.end), basis: 'historical exceedance backtest over the fold test window; not a forecast', subjects };
}

/**
 * Run a walk-forward evaluation.
 *   entries: archive entries (pit-archive/1 shape)
 *   spec: { model: { id, version, params_hash, fit?(view) → params, score(view, subject_id, params) → { severity|null, abstained, reason? } },
 *           universe, class_of(subject_id), folds: [{ id, train:{start,end}, test:{start,end} }], step_seconds,
 *           embargo_seconds, horizon_seconds, regimes: { version, frozen, labels, params, classify(view, members, params) },
 *           warning_rule: { min_severity }, outcome: { definition_version, label(entries, subject_id) → [{ start }] },
 *           min_events, min_subjects, survivorship?: 'archived_membership' | 'survivors_only', data_range: { start, end } }
 *   baselines?: the liquidity, volatility and market_cap baselines, each { id, version, kind, score(view, subject) }; with
 *     them the report carries the paired comparison. comparison?: { resamples, seed, level, min_events, min_subjects }.
 *   tail_risk?: optional { subjects: [subject_id], method, level, dataset?, params? } → a per-fold walk-forward-tail/1 block (#511);
 *     absent, the report is byte-identical to a run without the option.
 *   warning_rule.min_severity: finite number, or null for a run that issues no warnings; non-finite values are refused.
 */
export function runWalkForward(entries, spec) {
  checkSpec(spec);
  const report_version = reportVersion(spec);
  const dataEnd = ms(spec.data_range.end);
  const firstArchive = entries.reduce((m, e) => (ms(e.ingested_at) < m ? ms(e.ingested_at) : m), Infinity);
  checkArchiveStart(spec, firstArchive);
  const classes = [...new Set(entries.filter((e) => e.kind === 'membership' && e.universe === spec.universe).map((e) => spec.class_of(e.subject_id)))].sort();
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
    // Every cell is listed, so a class or regime with nothing in it is visible.
    for (const cls of classes) for (const reg of spec.regimes.labels) cell(cls, reg);
    let decisions = 0, abstained = 0;
    for (let D = ms(f.test.start); D <= ms(f.test.end); D += spec.step_seconds * 1000) {
      const view = createView(entries, iso(D));
      let members = view.cohort(spec.universe).active;
      if (survivors) members = members.filter((s) => survivors.has(s));
      const regime = spec.regimes.classify(view, members, spec.regimes.params);
      if (!spec.regimes.labels.includes(regime)) throw new Error(`regime classifier returned undeclared label ${regime}`);
      for (const s of members) {
        const c = cell(spec.class_of(s), regime);
        c.subjects.add(s); c.decisions++; decisions++;
        const end = endedLater.get(s);
        if (end && ms(end.valid_to) > D) c.later_ended.add(s);
        const r = spec.model.score(view, s, params);
        // Attribution is independent of score availability; abstention cannot erase an event.
        for (const ev of eventsFor(s)) {
          const st = ms(ev.start);
          if (st > D && st - D <= spec.horizon_seconds * 1000 && st <= dataEnd) c.events.set(JSON.stringify([s, ev.type ?? null, st]), { subject: s, type: ev.type, start: ev.start });
        }
        if (scoreAbstained(r)) { c.abstentions.push({ subject: s, t: iso(D), reason: r?.reason || 'invalid_or_missing_severity' }); abstained++; continue; }
        if (spec.warning_rule.min_severity !== null && r.severity >= spec.warning_rule.min_severity) c.warnings.push({ subject: s, t: iso(D) });
      }
    }
    const cellReports = [...cells.values()].sort((a, b) => (a.class + a.regime < b.class + b.regime ? -1 : 1)).map((c) => {
      const counts = { subjects: c.subjects.size, decisions: c.decisions, events: c.events.size, warnings: c.warnings.length,
        abstentions: c.abstentions.length, subjects_later_ended: c.later_ended.size };
      const enough = c.decisions > 0 && Number.isInteger(spec.min_subjects) && c.subjects.size >= spec.min_subjects;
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
      // Only present when the option is set, so a run without it keeps its exact keys and bytes.
      ...(spec.tail_risk ? { tail_risk: tailBlock(entries, spec.tail_risk, f, spec.step_seconds) } : {}),
    });
  }
  const body = {
    format: 'walk-forward-report/1', harness_version: HARNESS_VERSION, report_version,
    model: { id: spec.model.id, version: spec.model.version, params_hash: spec.model.params_hash },
    outcome: { definition_version: spec.outcome.definition_version, outcomes_version: OUTCOMES_VERSION, definitions_hash: definitionsHash(), horizon_seconds: spec.horizon_seconds },
    regimes: { version: spec.regimes.version, hash: regimeHash(spec.regimes), labels: spec.regimes.labels, params: spec.regimes.params },
    universe: spec.universe, survivorship: spec.survivorship || 'archived_membership',
    data_range: { start: iso(spec.data_range.start), end: iso(spec.data_range.end) },
    first_archive_date: Number.isFinite(firstArchive) ? iso(firstArchive) : null,
    minimums: { min_events: spec.min_events ?? null, min_subjects: spec.min_subjects ?? null },
    folds,
    baselines: spec.baselines
      ? { status: 'compared', required: [...REQUIRED_BASELINES], ...compareToBaselines(entries, spec, spec.model, spec.baselines, comparisonOf(spec)) }
      : { status: 'missing', required: [...REQUIRED_BASELINES], reason: 'no_baseline_supplied' },
    // An archived, survivor-inclusive run beside its baselines is the only kind that may be cited.
    publishable: Boolean(spec.baselines) && !survivors,
    limitations: [...LIMITATIONS],
    ...(spec.tail_risk ? { tail_risk: { ...tailIdentity(spec.tail_risk), limitations: [...TAIL_LIMITATIONS] } } : {}),
  };
  return { ...body, content_hash: sha256(body) };
}
