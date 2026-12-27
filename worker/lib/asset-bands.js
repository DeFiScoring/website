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
 *     dimensions: { required, optional, standalone? },   // standalone: shown while the class is not ready (#186)
 *     aggregation: { method: 'worst_of' }
 *                | { method: 'weighted_mean', weights: { dim: w }, non_compensating: [dim, …] },  // #525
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

/** Reasons under which nothing is shown, not even dimensions. */
export const HARD_REASONS = Object.freeze(['subject_tombstoned', 'subject_excluded', 'subject_model_mismatch', 'override_withholding']);

/**
 * The abstention contract as one versioned object (#178). Every published item
 * names the vocabulary it was decided under by `version`; `hash` is the
 * SHA-256 of the canonical contract body. Adding, removing, renaming or
 * reordering a reason code, state or the absent label changes the hash, and
 * test/asset-bands.mjs pins it, so such a change cannot land without a new
 * version and an updated table in docs/models/bands-and-abstention.md §5.
 * The hash is a literal so this module imports no package (the score path is
 * copied without node_modules by scripts/score-mutants.mjs); the test
 * recomputes it from ABSTENTION_CONTRACT_BODY.
 */
export const ABSTENTION_CONTRACT_VERSION = '1';
export const ABSTENTION_CONTRACT_BODY = Object.freeze({
  version: ABSTENTION_CONTRACT_VERSION,
  reasons: REASONS.map((r) => ({ code: r.code, text: r.text, shows_dimensions: !HARD_REASONS.includes(r.code) })),
  states: [...STATES],
  dimension_states: [...DIMENSION_STATES],
  absent_label: ABSENT_LABEL,
});
export const ABSTENTION_CONTRACT = Object.freeze({
  ...ABSTENTION_CONTRACT_BODY,
  hash: 'df3d40cd9f247584a0f061208519bc79728605f2159de6b04b416bb209f63a60',
});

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

/**
 * Set onboarding thresholds that cannot be applied (empty = ok); null is "not
 * set" and is unsetThresholds' business. A threshold of the wrong type compares
 * false and so never withholds: `max_input_age_days: "7"` would switch the age
 * limit off, `effective_from: "TBD"` would read as in effect. Registration
 * refuses such a document and decide() treats the class as not ready.
 */
export function onboardingProblems(onboarding) {
  const whole = (v) => Number.isInteger(v) && v >= 0;
  const usable = {
    min_required_assessed: whole, min_sources: whole,
    min_coverage: (v) => Number.isFinite(v) && v >= 0 && v <= 1,
    max_input_age_days: (v) => Number.isFinite(v) && v > 0,
    min_history_days: (v) => Number.isFinite(v) && v >= 0,
    effective_from: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && Number.isFinite(Date.parse(v)),
  };
  return Object.keys(usable).filter((k) => onboarding?.[k] != null && !usable[k](onboarding[k])).map((k) => 'onboarding_value_invalid:' + k);
}

/**
 * Problems with a parameter document's aggregation and display declarations
 * (empty = ok). The registry calls this when a version is registered (#525):
 *
 * - `weighted_mean` needs a positive weight for every required dimension, and
 *   must name its non-compensating dimensions in `aggregation.non_compensating`
 *   (a non-empty subset of the weighted required dimensions). The overall
 *   value is then never lower (more favourable) than any of them.
 * - `dimensions.standalone`, when present, is a subset of the declared
 *   dimensions (#186).
 *
 * Already-registered documents are never re-validated: parameters are
 * immutable, and decide() keeps their original arithmetic (see aggregate()).
 */
export function aggregationProblems(doc) {
  const p = [];
  const agg = doc?.aggregation;
  const required = doc?.dimensions?.required || [];
  const declared = [...required, ...(doc?.dimensions?.optional || [])];
  if (agg && !['worst_of', 'weighted_mean'].includes(agg.method)) p.push('aggregation_method_unknown');
  if (agg?.method === 'weighted_mean') {
    const weighted = (k) => typeof agg.weights?.[k] === 'number' && agg.weights[k] > 0;
    for (const k of required) if (!weighted(k)) p.push('aggregation_weight_missing:' + k);
    const nc = agg.non_compensating;
    if (!Array.isArray(nc) || !nc.length) p.push('aggregation_non_compensating_undeclared');
    else for (const k of nc) if (!required.includes(k) || !weighted(k)) p.push('aggregation_non_compensating_unknown:' + k);
  } else if (agg && 'non_compensating' in agg) {
    p.push('aggregation_non_compensating_without_weighted_mean');
  }
  const st = doc?.dimensions?.standalone;
  if (st !== undefined) {
    if (!Array.isArray(st)) p.push('dimensions_standalone_not_list');
    else for (const k of st) if (!declared.includes(k)) p.push('dimensions_standalone_unknown:' + k);
  }
  return p;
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
    if (!(w > 0)) return null;
    const mean = Math.round(s / w);
    // #525: a document that declares non-compensating dimensions never lets the
    // mean be more favourable than any of them. A document registered before
    // the declaration existed has no key and keeps its original arithmetic, so
    // historical snapshots reconstruct unchanged; registration now refuses
    // such a document (aggregationProblems).
    const nc = agg.non_compensating;
    if (nc === undefined) return mean;
    if (!Array.isArray(nc) || !nc.length || nc.some((k) => !required.includes(k))) return null;
    const floors = dims.filter((d) => nc.includes(d.key)).map((d) => d.severity);
    return Math.max(mean, ...floors);
  }
  return null;
}

/**
 * Dimensions shown while the class is not ready (#186). A version that
 * declares `dimensions.standalone` shows only those, and shows them without a
 * band label unless its thresholds are set and in effect (a band table that is
 * not in effect is not presented as one). A version without the key shows
 * every declared dimension as before, so existing versions and their
 * snapshots reconstruct unchanged.
 */
function standaloneView(shown, params, onb, now) {
  const st = params?.dimensions?.standalone;
  if (!Array.isArray(st)) return shown;
  const inEffect = !unsetThresholds(onb).length && !(Date.parse(onb.effective_from) > now);
  return shown.filter((d) => st.includes(d.key)).map((d) => (inEffect ? d : { ...d, band: null, label: null }));
}

/**
 * Decide what may be published for one subject under one model version.
 *
 * input = {
 *   subject: { type, class, tombstoned?, excluded_by?, exclusion_reason? },
 *   model:   { subject_types, classes, gate_passed, state },   // registry view (#176/#186)
 *   override: { withhold: true, reason, expires_at } | null,   // #184
 *   now: ISO string,
 *   history_days, sources (independent source count), coverage (0..1),
 *   dimensions: [{ key, state, severity?, as_of?, conflict? }],
 *   pending_review?: boolean,
 *   prev_band?: band key (for hysteresis),
 *   override_floor?: lowest overall severity the caps in force allow (#184, #525)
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
  // An exclusion matched from the version's exclusions artifact (#186) may name
  // its own hard reason code (e.g. subject_model_mismatch); otherwise subject_excluded.
  if (subj.excluded_by) reasons.add(HARD_REASONS.includes(subj.exclusion_reason) ? subj.exclusion_reason : 'subject_excluded');
  const ov = input.override;
  // Only an expiry that has passed ends it: one that cannot be read has not.
  if (ov && ov.withhold && !(Date.parse(ov.expires_at) <= now)) reasons.add('override_withholding');
  // A floor that cannot be applied withholds: it says a reviewer raised the severity.
  const floor = input.override_floor ?? null;
  if (floor !== null && !Number.isInteger(floor)) reasons.add('override_withholding');

  const paramProblems = [...bandTableProblems(table), ...onboardingProblems(onb)];
  if (!model.gate_passed || model.state !== 'active' || unsetThresholds(onb).length || paramProblems.length ||
      !isHorizon(params?.horizon) || Date.parse(onb.effective_from) > now) {
    reasons.add('class_model_not_ready');
  }

  const required = params?.dimensions?.required || [];
  const optional = params?.dimensions?.optional || [];
  // A dimension given twice is a conflict: the order of the list must not decide the rating.
  const byKey = new Map();
  for (const d of input.dimensions || []) byKey.set(d.key, byKey.has(d.key) ? { key: d.key, state: 'conflicting' } : d);
  const maxAge = onb.max_input_age_days;

  // Classify each declared dimension; stale/conflicting/insufficient are never assessed.
  const shown = [];
  let requiredAssessed = 0;
  for (const key of [...required, ...optional]) {
    const d = byKey.get(key);
    let state = d?.state || 'insufficient';
    if (state === 'assessed' && !(Number.isInteger(d.severity) && d.severity >= table.scale.min && d.severity <= table.scale.max)) state = 'insufficient';
    // #178: an assessed dimension must be dated. An undated (or unparseable) as_of
    // cannot be checked against the maximum age, so it reads as stale, never as fresh.
    // Nor can one dated after the decision: it is not an input the decision could have had.
    if (state === 'assessed' && !(Date.parse(d.as_of) <= now)) state = 'stale';
    if (state === 'assessed' && Number.isFinite(maxAge) && (now - Date.parse(d.as_of)) > maxAge * DAY) state = 'stale';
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
        !(Number.isFinite(input.coverage) && input.coverage <= 1 && input.coverage >= onb.min_coverage) ||
        !(Number.isInteger(input.sources) && input.sources >= onb.min_sources) ||
        !(Number.isFinite(input.history_days) && input.history_days >= onb.min_history_days)) {
      reasons.add('below_onboarding_threshold');
    }
  }

  const ordered = REASON_CODES.filter((c) => reasons.has(c));
  // Hard exclusions show nothing, not even dimensions.
  if (ordered.some((c) => HARD_REASONS.includes(c))) {
    return { state: 'withheld', reasons: ordered, overall: null, dimensions: [], label: ABSENT_LABEL };
  }
  if (ordered.length) {
    const visible = ordered.includes('class_model_not_ready') ? standaloneView(shown, params, onb, now) : shown;
    const anyAssessed = visible.some((d) => d.state === 'assessed');
    return { state: anyAssessed ? 'partially_assessed' : 'withheld', reasons: ordered, overall: null,
             dimensions: anyAssessed ? visible : [], label: ABSENT_LABEL };
  }

  const combined = aggregate(shown.filter((d) => d.state === 'assessed'), params, required);
  if (combined == null) {
    return { state: 'withheld', reasons: ['class_model_not_ready'], overall: null, dimensions: standaloneView(shown, params, onb, now), label: ABSENT_LABEL };
  }
  // A reviewer's floor binds the overall rating whatever the aggregation does with its dimension,
  // and hysteresis never holds the band below the floor's own band (#525).
  const least = floor === null ? table.scale.min : Math.min(Math.max(floor, table.scale.min), table.scale.max);
  const sev = Math.max(combined, least);
  const held = bandWithHysteresis(sev, input.prev_band, params.hysteresis || 0, table);
  const band = BAND_KEYS[Math.max(BAND_KEYS.indexOf(held), BAND_KEYS.indexOf(bandFor(least, table)))];
  const overall = { severity: sev, band, label: BAND_LABELS[band], direction: 'higher_is_more_risk', horizon: params.horizon };
  if (input.pending_review) {
    return { state: 'pending_review', reasons: [], overall: null, dimensions: shown, label: ABSENT_LABEL, pending: overall };
  }
  return { state: 'rated', reasons: [], overall, dimensions: shown, label: overall.label };
}
