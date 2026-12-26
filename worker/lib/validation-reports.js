// worker/lib/validation-reports.js — published validation reports (#252, #248).
// ----------------------------------------------------------------------------
// One entry per model version whose validation report has been published. The
// model history route and /methodology/validation/ both read this list, so they
// cannot disagree. It is empty: no report has been published, and a class
// without one reads "No validation report yet".
//
// Entry: { version_id, class_label, published_on, walk_forward, baselines,
//          stability: [{ test, ...part }], outcomes }
// Part:  { status: 'complete' | 'insufficient', data_range, event_count,
//          model_version, report_hash, metric }
//   metric is { name, value, horizon } when complete and null when
//   insufficient. A baselines part also has comparisons:
//   [{ baseline, result: 'better' | 'worse' | 'no_difference' }], every
//   comparison that was run, unfavourable ones included.
// Adding an entry publishes it: that needs the review #248 and #527 require.
// ----------------------------------------------------------------------------

export const VALIDATION_REPORTS = Object.freeze([]);

export const COMPARISON_RESULTS = Object.freeze(['better', 'worse', 'no_difference']);
const RANGE = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const text = (v) => typeof v === 'string' && v.trim() !== '';

function partProblems(p, at, version) {
  if (!p || typeof p !== 'object') return [`${at}:missing`];
  const out = [], range = RANGE.exec(p.data_range ?? '');
  if (!range || range[1] > range[2]) out.push(`${at}:data_range`);
  if (!Number.isInteger(p.event_count) || p.event_count < 0) out.push(`${at}:event_count`);
  if (p.model_version !== version) out.push(`${at}:model_version`);
  if (!/^[0-9a-f]{64}$/.test(p.report_hash ?? '')) out.push(`${at}:report_hash`);
  if (p.status === 'insufficient') { if (p.metric !== null) out.push(`${at}:metric_on_insufficient`); }
  else if (p.status !== 'complete') out.push(`${at}:status`);
  else if (![p.metric?.name, p.metric?.value, p.metric?.horizon].every(text)) out.push(`${at}:metric`);
  return out;
}

/** Why a list cannot be published; empty when it can. */
export function validationReportProblems(reports, classes) {
  const out = [], seen = new Set();
  reports.forEach((r, i) => {
    const at = `reports[${i}]`, version = String(r.version_id ?? '').split('@')[1];
    if (!version) out.push(`${at}:version_id`);
    if (seen.has(r.version_id)) out.push(`${at}:duplicate_version`);
    seen.add(r.version_id);
    if (!classes.includes(r.class_label)) out.push(`${at}:class_label`);
    if (!DATE.test(r.published_on ?? '')) out.push(`${at}:published_on`);
    for (const k of ['walk_forward', 'baselines', 'outcomes']) out.push(...partProblems(r[k], `${at}.${k}`, version));
    const cs = r.baselines?.comparisons;
    if (!Array.isArray(cs) || !cs.length || cs.some((c) => !text(c.baseline) || !COMPARISON_RESULTS.includes(c.result))) out.push(`${at}.baselines:comparisons`);
    if (!Array.isArray(r.stability) || !r.stability.length) out.push(`${at}.stability:missing`);
    else r.stability.forEach((s, j) => {
      if (!text(s?.test)) out.push(`${at}.stability[${j}]:test`);
      out.push(...partProblems(s, `${at}.stability[${j}]`, version));
    });
  });
  return out;
}

/** The class's newest published report, or null. */
export const latestReportFor = (class_label, reports = VALIDATION_REPORTS) =>
  reports.filter((r) => r.class_label === class_label).sort((a, b) => (a.published_on < b.published_on ? 1 : -1))[0] ?? null;

/** The walk-forward part of a version's report, in the shape a history period links. */
export function publishedReportFor(version_id, reports = VALIDATION_REPORTS) {
  const r = reports.find((x) => x.version_id === version_id);
  if (!r) return null;
  const { status, data_range, event_count, model_version, report_hash, metric } = r.walk_forward;
  return { status, data_range, event_count, model_version, report_hash, metric };
}
