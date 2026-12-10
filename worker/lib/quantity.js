/* Quantity contract (#174).
 *
 * The product emits several numbers that look alike and mean different things:
 * a 300–850 wallet index where higher is better, a 0–100 protocol number where
 * higher is SAFER, a browser-side RWA number on 300–850 that fuses market size
 * into risk, and a 0–1 coverage fraction that is not model confidence. Nothing
 * in a payload said which was which.
 *
 * This module is the machine form of docs/data-contracts/quantities.md. Every
 * new /api/v1 payload and every snapshot row (#175, #179) tags each number with
 * one of the five quantities below and passes `validateQuantity`. A field named
 * `score` without a `quantity` discriminator is refused by `validatePayload`.
 *
 * What this module deliberately does NOT own:
 *   - band cut-offs and abstention reasons for asset risk (#178,
 *     worker/lib/asset-bands.js);
 *   - the wallet bands, which stay in worker/lib/score.js and are imported
 *     here only so their words are counted in the vocabulary-overlap check;
 *   - subject identity. SUBJECT_TYPES is provisional until #110 publishes the
 *     subject-binding contract, and is replaced by it, not extended.
 *
 * Pure data and pure functions: no I/O, no storage, safe to import from the
 * Worker, from tests and from build scripts.
 */

import { BANDS as WALLET_BANDS } from './score.js';

/** Provisional until #110. */
export const SUBJECT_TYPES = Object.freeze(['wallet', 'protocol', 'asset']);

/** Every quantity value is in exactly one of these states. */
export const STATES = Object.freeze(['present', 'withheld', 'not_applicable']);

/** ISO-8601 duration (date part, optional time part), or the literal point_in_time. */
const ISO_DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/;
export function isHorizon(h) {
  return h === 'point_in_time' || (typeof h === 'string' && ISO_DURATION.test(h));
}

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const CURRENCY = /^[A-Z]{3}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{2,63}$/;

/**
 * The five quantities. `labels` is the complete vocabulary a payload or a page
 * may attach to a value of this quantity; the test asserts no label string is
 * shared between any two quantities, nor with the wallet pillar tiers.
 */
export const QUANTITIES = Object.freeze({
  risk_severity: Object.freeze({
    field: 'risk_severity',
    answers: 'How bad loss or impairment could be for this subject, per dimension or overall.',
    json_type: 'object',
    value_type: 'ordinal_severity_level',
    direction: 'higher_is_more_risk',
    horizon_required: true,
    // Ordinal levels, lowest first. Cut-offs that map a model output to one of
    // these are a model-version parameter (#178), not a constant here.
    labels: Object.freeze(['Low risk', 'Moderate risk', 'Elevated risk', 'High risk', 'Severe risk']),
    subject_types: Object.freeze(['protocol', 'asset']),
    must_not_compare_with: Object.freeze(['wallet_creditworthiness', 'market_size', 'coverage', 'model_confidence']),
  }),
  model_confidence: Object.freeze({
    field: 'model_confidence',
    answers: "How far the model's own evidence supports its output.",
    json_type: 'object',
    value_type: 'ordinal_confidence_level',
    direction: 'higher_is_more_supported',
    horizon_required: false,
    labels: Object.freeze(['Low confidence', 'Medium confidence', 'High confidence']),
    subject_types: Object.freeze(['protocol', 'asset']),
    must_not_compare_with: Object.freeze(['risk_severity', 'coverage', 'wallet_creditworthiness', 'market_size']),
  }),
  coverage: Object.freeze({
    field: 'coverage',
    answers: 'What share of required inputs was observed.',
    json_type: 'object',
    value_type: 'fraction',
    range: Object.freeze([0, 1]),
    direction: 'higher_is_more_observed',
    horizon_required: false,
    labels: Object.freeze(['fully observed', 'partly observed', 'nothing observed']),
    subject_types: Object.freeze(['wallet', 'protocol', 'asset']),
    must_not_compare_with: Object.freeze(['model_confidence', 'risk_severity', 'wallet_creditworthiness', 'market_size']),
  }),
  market_size: Object.freeze({
    field: 'market_size',
    answers: 'Capitalization, TVL or floor-based indicative value.',
    json_type: 'object',
    value_type: 'currency_amount',
    direction: 'none',
    horizon_required: false,
    labels: Object.freeze([]),
    subject_types: Object.freeze(['protocol', 'asset']),
    must_not_compare_with: Object.freeze(['risk_severity', 'model_confidence', 'wallet_creditworthiness']),
  }),
  wallet_creditworthiness: Object.freeze({
    field: 'wallet_creditworthiness',
    answers: 'The existing 300–850 wallet index.',
    json_type: 'object',
    value_type: 'integer_index',
    range: Object.freeze([300, 850]),
    direction: 'higher_is_more_creditworthy',
    horizon_required: false,
    // Owned by worker/lib/score.js; copied by reference so this list cannot drift.
    labels: Object.freeze(WALLET_BANDS.map((b) => b.label)),
    subject_types: Object.freeze(['wallet']),
    must_not_compare_with: Object.freeze(['risk_severity', 'market_size', 'model_confidence']),
  }),
});

export const QUANTITY_KEYS = Object.freeze(Object.keys(QUANTITIES));

/**
 * Every number the product emits today, each assigned exactly one quantity.
 * This is an inventory of the legacy surface, not a statement that the legacy
 * fields carry a `quantity` tag (they do not, and #180 keeps their shapes).
 * `conforms: false` marks a number that breaks the contract and names the
 * issue that resolves it.
 */
export const LEGACY_INVENTORY = Object.freeze([
  {
    id: 'wallet_score',
    where: 'GET /api/wallet-score → score',
    scale: '300–850 integer',
    quantity: 'wallet_creditworthiness',
    direction: 'higher_is_more_creditworthy',
    horizon: 'point_in_time',
    conforms: true,
  },
  {
    id: 'wallet_coverage',
    where: 'GET /api/wallet-score → coverage',
    scale: '0–1 fraction of pillar weight observed',
    quantity: 'coverage',
    direction: 'higher_is_more_observed',
    horizon: null,
    conforms: true,
    note: 'Share of weight observed; not model confidence.',
  },
  {
    id: 'wallet_pillars',
    where: 'GET /api/wallet-score → pillars.*.score',
    scale: '0–100 per pillar',
    quantity: 'wallet_creditworthiness',
    direction: 'higher_is_more_creditworthy',
    horizon: 'point_in_time',
    conforms: true,
    note: 'Components of the wallet index; tier words (Strong/Solid/Thin/Weak) never reuse band words.',
  },
  {
    id: 'protocol_safety_score',
    where: 'GET /api/score/{slug} → score',
    scale: '0–100',
    quantity: 'risk_severity',
    direction: 'higher_is_safer',
    horizon: 'point_in_time',
    conforms: false,
    note: 'Legacy scale runs opposite to risk_severity (higher = safer). Published name is "Protocol Safety Score". Value and shape frozen by #180; asset risk moves to /api/v1.',
    resolved_by: ['#180', '#119'],
  },
  {
    id: 'protocol_pillars',
    where: 'GET /api/score/{slug} → pillars.*',
    scale: '0–100 per pillar',
    quantity: 'risk_severity',
    direction: 'higher_is_safer',
    horizon: 'point_in_time',
    conforms: false,
    note: 'Components of the Protocol Safety Score; same inverted direction.',
    resolved_by: ['#180'],
  },
  {
    id: 'rwa_asset_number',
    where: 'assets/js/rwa-asset-score.js (browser only)',
    scale: '300–850 with letter grades',
    quantity: 'risk_severity',
    direction: 'higher_is_safer',
    horizon: null,
    conforms: false,
    note: 'Shares the wallet scale, uses different tier cut-offs, and adds up to 130 points from TVL — market size fused into risk.',
    resolved_by: ['#121', '#190'],
  },
  {
    id: 'protocol_tvl',
    where: 'GET /api/score/{slug} → tvl inputs',
    scale: 'USD amount',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: true,
  },
]);

// ── validation ──────────────────────────────────────────────────────────────

function err(errors, code, detail) { errors.push(detail ? `${code}: ${detail}` : code); }

/**
 * Validate one quantity value. Returns { ok, errors }. Never throws.
 *
 * Shapes (all carry `quantity`, `state` and `subject_type`):
 *   risk_severity    { level (label), direction, horizon, dimension? }
 *   model_confidence { level (label) }
 *   coverage         { value 0..1, observed, required, missing: [] }
 *   market_size      { amount ≥ 0, currency 'USD', as_of ISO }
 *   wallet_creditworthiness { value 300..850 integer, band (label), horizon }
 * A withheld value carries `reason_code` and no `level`/`value`.
 * A not_applicable value carries neither.
 */
export function validateQuantity(v) {
  const errors = [];
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return { ok: false, errors: ['not_an_object'] };
  }
  const def = QUANTITIES[v.quantity];
  if (!def) {
    return { ok: false, errors: [`unknown_quantity: ${JSON.stringify(v.quantity)}`] };
  }
  if (!STATES.includes(v.state)) err(errors, 'bad_state', JSON.stringify(v.state));
  if (!SUBJECT_TYPES.includes(v.subject_type)) {
    err(errors, 'bad_subject_type', JSON.stringify(v.subject_type));
  } else if (!def.subject_types.includes(v.subject_type) && v.state !== 'not_applicable') {
    err(errors, 'quantity_not_defined_for_subject', `${v.quantity} on ${v.subject_type}`);
  }

  if (v.state === 'withheld') {
    if (typeof v.reason_code !== 'string' || !REASON_CODE.test(v.reason_code)) {
      err(errors, 'withheld_without_reason_code');
    }
    for (const k of ['level', 'value', 'amount', 'band']) {
      if (v[k] !== undefined && v[k] !== null) err(errors, 'withheld_carries_value', k);
    }
    return { ok: errors.length === 0, errors };
  }
  if (v.state === 'not_applicable') {
    for (const k of ['level', 'value', 'amount', 'band']) {
      if (v[k] !== undefined && v[k] !== null) err(errors, 'not_applicable_carries_value', k);
    }
    return { ok: errors.length === 0, errors };
  }
  if (v.state !== 'present') return { ok: false, errors };

  switch (v.quantity) {
    case 'risk_severity':
      if (v.direction !== def.direction) err(errors, 'severity_direction_missing_or_wrong', JSON.stringify(v.direction));
      if (!isHorizon(v.horizon)) err(errors, 'severity_horizon_missing_or_invalid', JSON.stringify(v.horizon));
      if (!def.labels.includes(v.level)) err(errors, 'severity_level_not_in_vocabulary', JSON.stringify(v.level));
      if (v.amount !== undefined || v.currency !== undefined) err(errors, 'severity_carries_market_size');
      // An optional severity index is on the 0–100 scale; a 300–850 wallet index is not a severity.
      if (v.value !== undefined && v.value !== null && !(typeof v.value === 'number' && v.value >= 0 && v.value <= 100)) err(errors, 'severity_value_out_of_scale', JSON.stringify(v.value));
      break;
    case 'model_confidence':
      if (!def.labels.includes(v.level)) err(errors, 'confidence_level_not_in_vocabulary', JSON.stringify(v.level));
      break;
    case 'coverage': {
      const { value, observed, required, missing } = v;
      if (typeof value !== 'number' || !(value >= 0 && value <= 1)) err(errors, 'coverage_out_of_range', JSON.stringify(value));
      if (!Number.isInteger(observed) || !Number.isInteger(required) || required <= 0 || observed < 0 || observed > required) {
        err(errors, 'coverage_needs_numerator_and_denominator');
      }
      if (!Array.isArray(missing)) {
        err(errors, 'coverage_without_missing_list');
      } else if (Number.isInteger(observed) && Number.isInteger(required) && missing.length !== required - observed) {
        err(errors, 'coverage_missing_list_length_mismatch', `${missing.length} != ${required - observed}`);
      }
      break;
    }
    case 'market_size':
      if (typeof v.amount !== 'number' || !Number.isFinite(v.amount) || v.amount < 0) err(errors, 'market_size_amount_invalid');
      if (typeof v.currency !== 'string' || !CURRENCY.test(v.currency)) err(errors, 'market_size_currency_invalid');
      if (typeof v.as_of !== 'string' || !ISO_DATETIME.test(v.as_of)) err(errors, 'market_size_without_as_of');
      if (v.level !== undefined) err(errors, 'market_size_carries_level');
      break;
    case 'wallet_creditworthiness':
      if (!Number.isInteger(v.value) || v.value < def.range[0] || v.value > def.range[1]) err(errors, 'wallet_index_out_of_range', JSON.stringify(v.value));
      if (v.band !== undefined && !def.labels.includes(v.band)) err(errors, 'wallet_band_not_in_vocabulary', JSON.stringify(v.band));
      // A wallet item never carries a severity or confidence label, under any key.
      if (v.level !== undefined && !def.labels.includes(v.level)) err(errors, 'wallet_band_not_in_vocabulary', JSON.stringify(v.level));
      if (v.horizon !== undefined) err(errors, 'wallet_index_carries_horizon');
      break;
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Validate a new-endpoint payload: every object reachable from it that has a
 * `quantity` key must validate, and no key named `score` may hold a bare
 * number (it must be an object with a `quantity` discriminator).
 */
export function validatePayload(payload) {
  const errors = [];
  const walk = (node, at) => {
    if (Array.isArray(node)) { node.forEach((n, i) => walk(n, `${at}[${i}]`)); return; }
    if (!node || typeof node !== 'object') return;
    if ('quantity' in node) {
      const r = validateQuantity(node);
      for (const e of r.errors) errors.push(`${at}: ${e}`);
    }
    for (const [k, val] of Object.entries(node)) {
      if (k === 'score' && (val === null || typeof val !== 'object' || !('quantity' in val))) {
        errors.push(`${at}.score: score_without_quantity_discriminator`);
      }
      walk(val, `${at}.${k}`);
    }
  };
  walk(payload, '$');
  return { ok: errors.length === 0, errors };
}

/** Every label used by any quantity, with its owner. */
export function labelOwners() {
  const out = [];
  for (const [q, def] of Object.entries(QUANTITIES)) for (const l of def.labels) out.push({ quantity: q, label: l });
  return out;
}

/** Common asset risk dimension keys (#177); defined with their features in common-dimensions.js. */
export { COMMON_DIMENSIONS as DIMENSION_KEYS } from './common-dimensions.js';
