/* Asset-risk bands, onboarding thresholds and abstention (#178).
 *
 * Machine form of docs/models/bands-and-abstention.md. Everything numeric here
 * is a PARAMETER of a model version (#176), passed in, never a constant read
 * by the scorer:
 *
 *   params = {
 *     severity_scale: { min: 0, max: 100 },     // integer severity index, higher = more risk
 *     horizon: 'P30D',                          // ISO-8601 or 'point_in_time' (#174)
 *     bands: [{ key, floor }, …],               // highest floor first, labels come from quantity.js
 *     hysteresis: 0..,                          // points past a boundary before a band change
 *     dimensions: { required: [...], optional: [...] },
 *     aggregation: { method: 'worst_of' } | { method: 'weighted_mean', weights: { dim: w } },
 *     onboarding: { min_required_assessed, min_coverage, min_sources,
 *                   max_input_age_days, min_history_days, effective_from },
 *   }
 *
 * The browser copy at assets/js/asset-bands.js mirrors `bandFor` and the
 * reference table; test/asset-bands.mjs asserts they agree on every integer
 * of the scale, the same pattern as the wallet bands in test/facts.mjs.
 *
 * Bands are ordinal descriptions, not probabilities (#118, #249). Nothing
 * here claims calibration.
 */

import { QUANTITIES, isHorizon } from './quantity.js';
import { UNKNOWN_BAND } from './bands.js';

export const SEVERITY_LEVELS = QUANTITIES.risk_severity.labels; // lowest first

/** Band key → label. Keys are stable identifiers; labels are the #174 vocabulary. */
export const BAND_KEYS = Object.freeze(['low', 'moderate', 'elevated', 'high', 'severe']);
export const BAND_LABELS = Object.freeze(Object.fromEntries(BAND_KEYS.map((k, i) => [k, SEVERITY_LEVELS[i]])));

/**
 * Reference band table on the 0–100 severity index. PROVISIONAL: it fixes the
 * structure (five ordered bands, boundaries defined once as floors) so the
 * parity test and the decision logic have something to run against. Per-class
 * cut-offs are set in class model cards (#113) after baseline measurement and
 * replace these through a new model version; `effective_from: null` means it
 * is not in effect for any published rating.
 */
export const REFERENCE_BANDS = Object.freeze({
  scale: Object.freeze({ min: 0, max: 100 }),
  effective_from: null,
  bands: Object.freeze([
    Object.freeze({ key: 'severe',   floor: 80 }),
    Object.freeze({ key: 'high',     floor: 60 }),
    Object.freeze({ key: 'elevated', floor: 40 }),
    Object.freeze({ key: 'moderate', floor: 20 }),
    Object.freeze({ key: 'low',      floor: 0 }),
  ]),
});

/** The one label for "no overall rating", shared with the wallet's unscored state. */
export const ABSENT_LABEL = UNKNOWN_BAND.label;

/**
 * Stable abstention reason codes, in precedence order: when several apply,
 * the first is the primary and the rest are secondary. Precedence puts
 * "should never be rated" before "not rated yet" before "evidence problems".
 */
export const REASONS = Object.freeze([
  { code: 'subject_tombstoned',              text: 'The subject has been tombstoned (merged, migrated or removed).' },
  { code: 'subject_excluded',                text: 'The subject matches an exclusion in the class model card.' },
  { code: 'subject_model_mismatch',          text: 'The model version does not declare this subject type or class.' },
  { code: 'override_withholding',            text: 'An active, expiring override withholds the rating (#184).' },
  { code: 'class_model_not_ready',           text: 'No active, gate-passed model version exists for this class (#186), or its thresholds are not set.' },
  { code: 'below_onboarding_threshold',      text: 'The subject does not yet meet the minimum evidence to enter the rated universe.' },
  { code: 'required_dimension_insufficient', text: 'A required dimension could not be assessed.' },
  { code: 'sources_in_conflict',             text: 'Sources disagree beyond tolerance and the conflict is unresolved.' },
  { code: 'input_stale',                     text: 'A required input is older than its maximum age.' },
]);
export const REASON_CODES = Object.freeze(REASONS.map((r) => r.code));

/** Publication states. */
export const STATES = Object.freeze(['rated', 'partially_assessed', 'withheld', 'pending_review', 'not_applicable']);

/** Per-dimension states (aligned with #119/#177 where they overlap). */
export const DIMENSION_STATES = Object.freeze(['assessed', 'not_applicable', 'insufficient', 'stale', 'conflicting']);

// ── band lookup ─────────────────────────────────────────────────────────────

/** Validate a band table. Returns a list of problems (empty = ok). */
export function bandTableProblems(table) {
  const p = [];
  if (!table || !Array.isArray(table.bands) || !table.scale) return ['band_table_malformed'];
  const { min, max } = table.scale;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min >= max) p.push('scale_invalid');
  const keys = table.bands.map((b) => b.key);
  if (new Set(keys).size !== keys.length) p.push('duplicate_band_key');
  if (keys.some((k) => !BAND_KEYS.includes(k))) p.push('unknown_band_key');
  // Ordered highest floor first, strictly descending, bottom band at scale min.
  for (let i = 1; i < table.bands.length; i++) {
    if (!(table.bands[i - 1].floor > table.bands[i].floor)) p.push('floors_not_strictly_descending');
  }
  // Severity order must follow the label order: a higher floor is a worse band.
  const rank = (k) => BAND_KEYS.indexOf(k);
  for (let i = 1; i < table.bands.length; i++) {
    if (!(rank(table.bands[i - 1].key) > rank(table.bands[i].key))) p.push('band_order_contradicts_severity');
  }
  if (table.bands.length && table.bands[table.bands.length - 1].floor !== min) p.push('bottom_band_not_at_scale_min');
  if (table.bands.some((b) => !Number.isInteger(b.floor) || b.floor < min || b.floor > max)) p.push('floor_outside_scale');
  return [...new Set(p)];
}

/** Band key for an integer severity, or null when not a representable value. */
export function bandFor(severity, table = REFERENCE_BANDS) {
  if (typeof severity !== 'number' || !Number.isFinite(severity)) return null;
  if (severity < table.scale.min || severity > table.scale.max) return null;
  for (const b of table.bands) if (severity >= b.floor) return b.key;
  return null;
}

/** "40–59". Ceilings are derived from the next band's floor, never typed. */
export function bandRanges(table = REFERENCE_BANDS) {
  return table.bands.map((b, i) => ({
    key: b.key,
    label: BAND_LABELS[b.key],
    floor: b.floor,
    ceil: i === 0 ? table.scale.max : table.bands[i - 1].floor - 1,
  }));
}

/**
 * Band with hysteresis. A subject leaves its previous band only once its
 * severity is at least `h` points past the boundary it crossed. Without a
 * previous band, or with h = 0, this is plain bandFor.
 */
export function bandWithHysteresis(severity, prevKey, h, table = REFERENCE_BANDS) {
  const raw = bandFor(severity, table);
  if (raw == null || !prevKey || !h || raw === prevKey) return raw;
  const ranges = bandRanges(table);
  const prev = ranges.find((r) => r.key === prevKey);
  if (!prev) return raw;
  if (severity > prev.ceil && severity - prev.ceil < h + 1) return prevKey; // rising, not far enough
  if (severity < prev.floor && prev.floor - severity < h + 1) return prevKey; // falling, not far enough
  return raw;
}

// ── publication decision ───────────────────────────────────────────────────

const DAY = 86400000;

/** Which onboarding thresholds are not set (null/undefined). */
export function unsetThresholds(onboarding) {
  const need = ['min_required_assessed', 'min_coverage', 'min_sources', 'max_input_age_days', 'min_history_days', 'effective_from'];
  if (!onboarding) return need;
  return need.filter((k) => onboarding[k] === null || onboarding[k] === undefined);
}

function aggregate(dims, params, required) {
  const agg = params.aggregation || { method: 'worst_of' };
  if (!dims.length) return null;
  if (agg.method === 'worst_of') return Math.max(...dims.map((d) => d.severity));
  if (agg.method === 'weighted_mean') {
    let s = 0, w = 0;
    for (const d of dims) {
      const wt = agg.weights?.[d.key];
      if (typeof wt !== 'number' || wt <= 0) {
        if (required.includes(d.key)) return null; // a required dimension without a weight: refuse, never guess
        continue;                                  // optional and unweighted: shown, not aggregated
      }
      s += wt * d.severity; w += wt;
    }
    return w > 0 ? Math.round(s / w) : null;
  }
  return null;
}

/**
 * Decide what may be published for one subject under one model version.
 *
 * input = {
 *   subject: { type, class, tombstoned?, excluded_by? },
 *   model:   { subject_types, classes, gate_passed, state },   // registry view (#176/#186)
 *   override: { withhold: true, reason, expires_at } | null,   // #184
 *   now: ISO string,
 *   history_days, sources (independent source count), coverage (0..1),
 *   dimensions: [{ key, state, severity?, as_of?, conflict? }],
 *   pending_review?: boolean,
 *   prev_band?: band key (for hysteresis)
 * }
 *
 * Returns { state, reasons: [primary, ...secondary], overall: null | {severity, band, label},
 *           dimensions: [...publishable dimension values], label }.
 * The overall rating is NEVER computed with a missing required dimension.
 */
export function decide(input, params) {
  const reasons = new Set();
  const now = Date.parse(input.now);
  const subj = input.subject || {};
  const model = input.model || {};
  const onb = params?.onboarding || {};
  const table = { scale: params?.severity_scale || REFERENCE_BANDS.scale, bands: params?.bands || [] };

  if (subj.type && model.subject_types && !model.subject_types.includes(subj.type)) {
    // Not a subject this kind of model rates at all.
    if (subj.type === 'wallet') {
      return { state: 'not_applicable', reasons: ['subject_model_mismatch'], overall: null, dimensions: [], label: ABSENT_LABEL };
    }
    reasons.add('subject_model_mismatch');
  }
  if (subj.class && model.classes && !model.classes.includes(subj.class)) reasons.add('subject_model_mismatch');
  if (subj.tombstoned) reasons.add('subject_tombstoned');
  if (subj.excluded_by) reasons.add('subject_excluded');
  const ov = input.override;
  if (ov && ov.withhold && Date.parse(ov.expires_at) > now) reasons.add('override_withholding');

  const paramProblems = bandTableProblems(table);
  if (!model.gate_passed || model.state !== 'active' || unsetThresholds(onb).length || paramProblems.length ||
      !isHorizon(params?.horizon) || Date.parse(onb.effective_from) > now) {
    reasons.add('class_model_not_ready');
  }

  const required = params?.dimensions?.required || [];
  const optional = params?.dimensions?.optional || [];
  const byKey = new Map((input.dimensions || []).map((d) => [d.key, d]));
  const maxAge = onb.max_input_age_days;

  // Classify each declared dimension; stale/conflicting/insufficient are never assessed.
  const shown = [];
  let requiredAssessed = 0;
  for (const key of [...required, ...optional]) {
    const d = byKey.get(key);
    let state = d?.state || 'insufficient';
    if (state === 'assessed' && !(Number.isInteger(d.severity) && d.severity >= table.scale.min && d.severity <= table.scale.max)) state = 'insufficient';
    if (state === 'assessed' && Number.isFinite(maxAge) && d.as_of && (now - Date.parse(d.as_of)) > maxAge * DAY) state = 'stale';
    if (state === 'assessed' && d.conflict) state = 'conflicting';
    const isReq = required.includes(key);
    if (isReq && state === 'assessed') requiredAssessed++;
    if (isReq && state === 'stale') reasons.add('input_stale');
    if (isReq && state === 'conflicting') reasons.add('sources_in_conflict');
    if (isReq && state === 'insufficient') reasons.add('required_dimension_insufficient');
    const tbl = table.bands.length && !paramProblems.length ? table : null;
    shown.push(state === 'assessed'
      ? { key, state, required: isReq, severity: d.severity, band: tbl ? bandFor(d.severity, tbl) : null,
          label: tbl ? BAND_LABELS[bandFor(d.severity, tbl)] : null, as_of: d.as_of || null }
      : { key, state, required: isReq, severity: null, band: null, label: null, as_of: d?.as_of || null });
  }

  // Onboarding thresholds (only meaningful once set).
  if (!unsetThresholds(onb).length) {
    // A required-dimension shortfall already explained by insufficient /
    // conflicting / stale is reported under that specific code, not twice.
    const explained = reasons.has('required_dimension_insufficient') || reasons.has('sources_in_conflict') || reasons.has('input_stale');
    if ((!explained && requiredAssessed < onb.min_required_assessed) ||
        !(input.coverage >= onb.min_coverage) ||
        !(input.sources >= onb.min_sources) ||
        !(input.history_days >= onb.min_history_days)) {
      reasons.add('below_onboarding_threshold');
    }
  }

  const ordered = REASON_CODES.filter((c) => reasons.has(c));
  // Hard exclusions show nothing, not even dimensions.
  const hard = ['subject_tombstoned', 'subject_excluded', 'subject_model_mismatch', 'override_withholding'];
  if (ordered.some((c) => hard.includes(c))) {
    return { state: 'withheld', reasons: ordered, overall: null, dimensions: [], label: ABSENT_LABEL };
  }
  if (ordered.length) {
    const anyAssessed = shown.some((d) => d.state === 'assessed');
    return { state: anyAssessed ? 'partially_assessed' : 'withheld', reasons: ordered, overall: null,
             dimensions: anyAssessed ? shown : [], label: ABSENT_LABEL };
  }

  const sev = aggregate(shown.filter((d) => d.state === 'assessed'), params, required);
  if (sev == null) {
    return { state: 'withheld', reasons: ['class_model_not_ready'], overall: null, dimensions: shown, label: ABSENT_LABEL };
  }
  const band = bandWithHysteresis(sev, input.prev_band, params.hysteresis || 0, table);
  const overall = { severity: sev, band, label: BAND_LABELS[band], direction: 'higher_is_more_risk', horizon: params.horizon };
  if (input.pending_review) {
    return { state: 'pending_review', reasons: [], overall: null, dimensions: shown, label: ABSENT_LABEL, pending: overall };
  }
  return { state: 'rated', reasons: [], overall, dimensions: shown, label: overall.label };
}
