/* Quantity contract (#174).
 *
 * The product emits several numbers that look alike and mean different things:
 * a 300–850 wallet index where higher is better, a 0–100 protocol number where
 * higher is SAFER, a browser-side RWA number on 300–850 that fuses market size
 * into risk, and a 0–1 coverage fraction that is not model confidence. Nothing
 * in a payload said which was which.
 *
 * This module is the machine form of docs/data-contracts/quantities.md and of
 * docs/data-contracts/schemas/quantity.schema.json. The tables in the doc and
 * the schema file are rendered from the definitions below
 * (`renderQuantityTables`, `quantitySchema`) and test/quantity.mjs fails when
 * the committed files differ; `node test/quantity.mjs --write` regenerates them.
 *
 * Every new /api/v1 payload and every snapshot row (#175, #179) tags each
 * number with one of the five quantities below and passes `validateQuantity`.
 * A field named `score` without a `quantity` discriminator is refused by
 * `validatePayload`.
 *
 * What this module deliberately does NOT own:
 *   - band cut-offs and abstention reasons for asset risk (#178,
 *     worker/lib/asset-bands.js);
 *   - the wallet bands, which stay in worker/lib/score.js and are imported
 *     here only so their words are counted in the vocabulary-overlap check;
 *   - subject identity, which is worker/lib/subject.js (#156). SUBJECT_TYPES
 *     below mirrors it; see the note there.
 *
 * Pure data and pure functions: no I/O, no storage, no npm package, safe to
 * import from the Worker, from tests and from build scripts.
 */

import { BANDS as WALLET_BANDS } from './score.js';

export const QUANTITIES_CONTRACT_VERSION = '1.3.0';

/**
 * Canonical subject types (#156). worker/lib/subject.js is the source; this is
 * a literal mirror, not an import, because this module is a financial root
 * (scripts/financial-deps.mjs) and subject.js pulls ids.js, which imports an
 * npm package. test/quantity.mjs and test/subject.mjs fail if the two differ.
 */
export const SUBJECT_TYPES = Object.freeze(['wallet', 'asset', 'deployment', 'protocol', 'nft_collection', 'entity', 'portfolio']);
/** Deprecated input spellings, normalized to the canonical type (mirror of subject.js). */
export const SUBJECT_TYPE_ALIASES = Object.freeze({ issuer: 'entity' });
/** Subject types that carry a scored number (all but `entity`, which carries facts). */
const SCORED = Object.freeze(['wallet', 'asset', 'deployment', 'protocol', 'nft_collection', 'portfolio']);

/** Every quantity value is in exactly one of these states. */
export const STATES = Object.freeze(['present', 'withheld', 'not_applicable']);

/** How a quantity uses `horizon`. */
export const HORIZON_RULES = Object.freeze(['required', 'point_in_time', 'not_used']);

/** ISO-8601 duration (date part, optional time part) longer than zero, or the literal point_in_time. */
const ISO_DURATION = /^P(?=.*[1-9])(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/;
export function isHorizon(h) {
  return h === 'point_in_time' || (typeof h === 'string' && ISO_DURATION.test(h));
}

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
/** A day that exists: `2026-02-30` has the right shape and is no date. */
function isRealDateTime(s) {
  if (!ISO_DATETIME.test(s) || !Number.isFinite(Date.parse(s))) return false;
  const day = Date.parse(`${s.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === s.slice(0, 10);
}
const CURRENCY = /^[A-Z]{3}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{2,63}$/;
/** Exact non-negative decimal string, the cap-math convention (worker/lib/cap-math.js DEC_RE). */
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * The five quantities. `labels` is the complete vocabulary a payload or a page
 * may attach to a value of this quantity; the test asserts no label string is
 * shared between any two quantities, nor with the wallet pillar tiers.
 *
 * `unit` names what one value is measured in; units are pairwise distinct.
 * `horizon_rule`: `required` (an ISO-8601 duration or point_in_time on every
 * present value), `point_in_time` (the horizon is fixed; a value may state it
 * and may state nothing else), `not_used` (a value must not carry a horizon).
 * `direction` is stated on every present value of a directional quantity.
 */
export const QUANTITIES = Object.freeze({
  risk_severity: Object.freeze({
    field: 'risk_severity',
    answers: 'How bad loss or impairment could be for this subject, per dimension or overall.',
    json_type: 'object',
    value_type: 'ordinal_severity_level',
    unit: 'severity level (ordinal, 5 levels)',
    direction: 'higher_is_more_risk',
    horizon_rule: 'required',
    horizon_required: true,
    // Ordinal levels, lowest first. Cut-offs that map a model output to one of
    // these are a model-version parameter (#178), not a constant here.
    labels: Object.freeze(['Low risk', 'Moderate risk', 'Elevated risk', 'High risk', 'Severe risk']),
    // Owner decisions 2026-12-22 (docs/data-contracts/subjects.md): a portfolio
    // states its aggregate risk and its total value as two separate values. A
    // `protocol` severity is defined for draft models only; none is published.
    subject_types: Object.freeze(['asset', 'deployment', 'protocol', 'portfolio']),
    must_not_compare_with: Object.freeze(['wallet_creditworthiness', 'market_size', 'coverage', 'model_confidence']),
  }),
  model_confidence: Object.freeze({
    field: 'model_confidence',
    answers: "How far the model's own evidence supports its output.",
    json_type: 'object',
    value_type: 'ordinal_confidence_level',
    unit: 'confidence level (ordinal, 3 levels)',
    direction: 'higher_is_more_supported',
    horizon_rule: 'not_used',
    horizon_required: false,
    labels: Object.freeze(['Low confidence', 'Medium confidence', 'High confidence']),
    subject_types: SCORED,
    must_not_compare_with: Object.freeze(['risk_severity', 'coverage', 'wallet_creditworthiness', 'market_size']),
  }),
  coverage: Object.freeze({
    field: 'coverage',
    answers: 'What share of required inputs was observed.',
    json_type: 'object',
    value_type: 'fraction',
    unit: 'fraction of required inputs observed (0–1)',
    range: Object.freeze([0, 1]),
    direction: 'higher_is_more_observed',
    horizon_rule: 'not_used',
    horizon_required: false,
    labels: Object.freeze(['fully observed', 'partly observed', 'nothing observed']),
    subject_types: SCORED,
    must_not_compare_with: Object.freeze(['model_confidence', 'risk_severity', 'wallet_creditworthiness', 'market_size']),
  }),
  market_size: Object.freeze({
    field: 'market_size',
    answers: 'Capitalization, TVL or floor-based indicative value.',
    json_type: 'object',
    value_type: 'currency_amount',
    unit: 'currency amount (ISO 4217 code), number or exact decimal string',
    direction: 'none',
    horizon_rule: 'not_used',
    horizon_required: false,
    labels: Object.freeze([]),
    subject_types: Object.freeze(['asset', 'protocol', 'nft_collection', 'portfolio']),
    must_not_compare_with: Object.freeze(['risk_severity', 'model_confidence', 'wallet_creditworthiness', 'coverage']),
  }),
  wallet_creditworthiness: Object.freeze({
    field: 'wallet_creditworthiness',
    answers: 'The existing 300–850 wallet index.',
    json_type: 'object',
    value_type: 'integer_index',
    unit: 'index points, integer 300–850',
    range: Object.freeze([300, 850]),
    direction: 'higher_is_more_creditworthy',
    horizon_rule: 'point_in_time',
    horizon_required: false,
    // Owned by worker/lib/score.js; copied by reference so this list cannot drift.
    labels: Object.freeze(WALLET_BANDS.map((b) => b.label)),
    subject_types: Object.freeze(['wallet']),
    must_not_compare_with: Object.freeze(['risk_severity', 'market_size', 'model_confidence', 'coverage']),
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
  {
    id: 'health_score_legacy',
    where: 'POST /api/health-score → score; stored in health_scores; read back by GET /api/health-score/{wallet}/history, GET /api/score-explanation, /badge/{wallet} and /card/{wallet}',
    scale: '300–850 integer',
    quantity: 'wallet_creditworthiness',
    direction: 'higher_is_more_creditworthy',
    horizon: 'point_in_time',
    conforms: true,
    note: 'The same number as wallet_score since #173, with its `model`. Rows stored before then came from an older four-pillar arithmetic and have no model.',
  },
  {
    id: 'intel_defi_score',
    where: 'POST /api/intel/event → intel_events.defi_score; GET /api/intel/summary → avg_defi_score',
    scale: '300–850 integer, client-reported, range-checked only',
    quantity: 'wallet_creditworthiness',
    direction: 'higher_is_more_creditworthy',
    horizon: 'point_in_time',
    conforms: true,
    note: 'A wallet index as reported by the browser, keyed by a hashed wallet; the average is a statistic of reported indices, not a new quantity.',
  },
  {
    id: 'v1_circulating_market_cap',
    where: 'GET /api/v1/rankings/{cohort} and /api/v1 capitalization → circulating_market_cap {value, unit}',
    scale: 'USD, exact decimal string',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: false,
    note: 'A market size, but the object carries no `quantity` tag and its as-of is the snapshot time, not a field of the value.',
    resolved_by: ['#166'],
  },
  {
    id: 'v1_fully_diluted_valuation',
    where: 'GET /api/v1 capitalization → fully_diluted_valuation {value, unit, effective_at}',
    scale: 'currency amount, exact decimal string',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: false,
    note: 'A market size with its own as-of (effective_at); no `quantity` tag.',
    resolved_by: ['#166'],
  },
  {
    id: 'v1_rank',
    where: 'GET /api/v1/rankings/{cohort} → rank, previous_rank',
    scale: 'ordinal position, 1 = largest',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: true,
    note: 'An ordering by circulating market cap. It is derived from market_size, carries no amount, and a better rank is larger, not safer.',
  },
  {
    id: 'snapshot_item_severity',
    where: 'risk_snapshot_items.item_json → overall and dimensions[].severity (GET /api/v1/snapshots/…)',
    scale: 'severity level per model version (#178)',
    quantity: 'risk_severity',
    direction: 'higher_is_more_risk',
    horizon: 'per model version',
    conforms: false,
    note: 'The public reads add the `quantity` tag to each value, beside its direction and horizon. The state is on the item, not on the value.',
    resolved_by: ['#179'],
  },
  {
    id: 'v1_rating_value',
    where: 'GET /api/v1/ratings, /api/v1/assets/{id}/evidence, /api/v1/assets/{id}/peers and /api/v1/compare → value of a rating; dimensions[].value in a comparison',
    scale: '0–100 severity index of one model version, with its band',
    quantity: 'risk_severity',
    direction: 'higher_is_more_risk',
    horizon: 'per model version, on every value',
    conforms: true,
    note: 'The published severity of the snapshot item. `quantity`, `direction` and `horizon` travel with every figure; a withheld rating has a null value and a reason.',
  },
  {
    id: 'dimension_severity',
    where: 'dimension_values.severity (migrations/0020_risk_lineage.sql)',
    scale: 'integer severity index per dimension (scale per model version)',
    quantity: 'risk_severity',
    direction: 'higher_is_more_risk',
    horizon: 'required (NOT NULL column)',
    conforms: true,
    note: 'The table pins direction = higher_is_more_risk and a non-null horizon.',
  },
  {
    id: 'evaluation_confidence_level',
    where: 'model_evaluations.confidence_level (migrations/0020_risk_lineage.sql)',
    scale: 'Low / Medium / High confidence',
    quantity: 'model_confidence',
    direction: 'higher_is_more_supported',
    horizon: null,
    conforms: true,
  },
  {
    id: 'evaluation_coverage',
    where: 'model_evaluations.coverage_json (migrations/0020_risk_lineage.sql)',
    scale: '0–1 with observed, required and missing',
    quantity: 'coverage',
    direction: 'higher_is_more_observed',
    horizon: null,
    conforms: true,
  },
  {
    id: 'override_min_severity',
    where: 'risk_overrides.min_severity (migrations/0034_risk_overrides.sql)',
    scale: '0–100 severity index floor for one dimension',
    quantity: 'risk_severity',
    direction: 'higher_is_more_risk',
    horizon: 'that of the capped dimension',
    conforms: true,
    note: 'A floor on a dimension severity, not a separate number.',
  },
  {
    id: 'nft_indicative_value',
    where: 'worker/lib/class-nft.js holdingsFigure → value (count × an indicative collection figure)',
    scale: 'currency amount, indicative, collection-level',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: false,
    note: 'A market size with no currency or as-of field and no `quantity` tag; class-nft.js labels it "Indicative, collection-level". Its subject is the collection, which class-nft.js writes as {type: asset, class: nft_collection}.',
    resolved_by: ['#172'],
  },
  {
    id: 'snapshot_item_coverage',
    where: 'risk_snapshot_items.item_json → coverage {value, sources, history_days} (GET /api/v1/snapshots/{id}/items/…)',
    scale: '0–1 fraction, null when withheld before evaluation',
    quantity: 'coverage',
    direction: 'higher_is_more_observed',
    horizon: null,
    conforms: false,
    note: 'Share of required inputs observed for the published item. Unlike evaluation_coverage it does not carry observed, required and missing, and it has no `quantity` tag.',
    resolved_by: ['#175', '#179'],
  },
  {
    id: 'v1_coverage_entity_ratio',
    where: 'GET /api/v1/coverage → metrics[entity|entity_catalogued].ratio (coverage_metrics)',
    scale: '0–1 fraction of subjects (ranked / eligible or catalogued)',
    quantity: 'coverage',
    direction: 'higher_is_more_observed',
    horizon: null,
    conforms: false,
    note: 'Catalogue coverage of a ranking cohort: a share of subjects, not of one subject\'s required inputs. It must never be read as model confidence or as a risk signal. It has no `quantity` tag.',
    resolved_by: ['#167', '#174'],
  },
  {
    id: 'v1_coverage_cap_weighted_ratio',
    where: 'GET /api/v1/coverage → metrics[cap_weighted] (coverage_metrics)',
    scale: 'sum of published caps / a stated reference total (fraction), with the reference source',
    quantity: 'market_size',
    direction: 'none',
    horizon: null,
    conforms: false,
    note: 'A ratio of two market sizes; meaningful only with its named reference, and never a share of "the market" without one. It has no `quantity` tag.',
    resolved_by: ['#167', '#174'],
  },
]);

// ── validation ──────────────────────────────────────────────────────────────

function err(errors, code, detail) { errors.push(detail ? `${code}: ${detail}` : code); }

/**
 * Validate one quantity value. Returns { ok, errors }. Never throws.
 *
 * Shapes (all carry `quantity`, `state` and `subject_type`; a present value of
 * a directional quantity also carries `direction` equal to the quantity's):
 *   risk_severity    { level (label), direction, horizon, value? 0..100, dimension? }
 *   model_confidence { level (label), direction }
 *   coverage         { value 0..1, observed, required, missing: [string], direction }
 *   market_size      { amount ≥ 0 (number or exact decimal string), currency ISO 4217, as_of ISO }
 *   wallet_creditworthiness { value 300..850 integer, band? (label), direction, horizon? = point_in_time }
 * A withheld value carries `reason_code` and no `level`/`value`/`amount`/`band`.
 * A not_applicable value carries none of them.
 * `horizon` follows the quantity's horizon_rule (see QUANTITIES).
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

  // Direction: stated on every present value of a directional quantity.
  if (def.direction !== 'none' && v.quantity !== 'risk_severity' && v.direction !== def.direction) {
    err(errors, 'direction_missing_or_wrong', JSON.stringify(v.direction));
  }
  if (def.direction === 'none' && v.direction !== undefined && v.direction !== 'none') {
    err(errors, 'direction_not_used', JSON.stringify(v.direction));
  }
  // Horizon: per horizon_rule (risk_severity's `required` is checked below).
  if (def.horizon_rule === 'not_used' && v.horizon !== undefined) err(errors, 'horizon_not_used', JSON.stringify(v.horizon));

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
      } else {
        if (missing.some((m) => typeof m !== 'string' || !m)) err(errors, 'coverage_missing_entry_not_a_name');
        if (Number.isInteger(observed) && Number.isInteger(required) && missing.length !== required - observed) {
          err(errors, 'coverage_missing_list_length_mismatch', `${missing.length} != ${required - observed}`);
        }
        if (new Set(missing).size !== missing.length) err(errors, 'coverage_missing_entry_repeated');
        // Weights may make the value differ from observed ÷ required, but not at the ends: all observed is 1, none is 0, some is neither.
        if (Number.isInteger(observed) && observed >= 0 && observed <= required && ((value === 1) !== (observed === required) || (value === 0) !== (observed === 0))) {
          err(errors, 'coverage_value_contradicts_counts', `${value} with ${observed} of ${required}`);
        }
      }
      break;
    }
    case 'market_size': {
      const a = v.amount;
      const okNumber = typeof a === 'number' && Number.isFinite(a) && a >= 0;
      const okDecimal = typeof a === 'string' && DECIMAL.test(a);
      if (!okNumber && !okDecimal) err(errors, 'market_size_amount_invalid', JSON.stringify(a));
      if (typeof v.currency !== 'string' || !CURRENCY.test(v.currency)) err(errors, 'market_size_currency_invalid');
      if (typeof v.as_of !== 'string' || !isRealDateTime(v.as_of)) err(errors, 'market_size_without_as_of');
      if (v.level !== undefined) err(errors, 'market_size_carries_level');
      break;
    }
    case 'wallet_creditworthiness':
      if (!Number.isInteger(v.value) || v.value < def.range[0] || v.value > def.range[1]) err(errors, 'wallet_index_out_of_range', JSON.stringify(v.value));
      if (v.band !== undefined && !def.labels.includes(v.band)) err(errors, 'wallet_band_not_in_vocabulary', JSON.stringify(v.band));
      // A wallet item never carries a severity or confidence label, under any key.
      if (v.level !== undefined && !def.labels.includes(v.level)) err(errors, 'wallet_band_not_in_vocabulary', JSON.stringify(v.level));
      // The wallet index is point in time: it may say so, and may say nothing else.
      if (v.horizon !== undefined && v.horizon !== 'point_in_time') err(errors, 'wallet_index_carries_horizon', JSON.stringify(v.horizon));
      break;
  }
  return { ok: errors.length === 0, errors };
}

/** Canonical subject type for an input spelling (alias-aware); null when unknown. */
function canonicalSubjectType(t) {
  const c = Object.prototype.hasOwnProperty.call(SUBJECT_TYPE_ALIASES, t) ? SUBJECT_TYPE_ALIASES[t] : t;
  return SUBJECT_TYPES.includes(c) ? c : null;
}

/**
 * Check one `subject` reference. With `parseSubject` (worker/lib/subject.js)
 * the id is checked against its type's id grammar; without it only the shape
 * and the type are checked. Returns { subject } or { error }.
 */
function checkSubjectRef(ref, parseSubject) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return { error: 'subject_missing' };
  if (!('subject_type' in ref) && ('type' in ref || 'id' in ref)) return { error: 'subject_not_contract_shape' };
  if (parseSubject) {
    const p = parseSubject(ref);
    return p.status === 'valid' ? { subject: p.subject } : { error: `subject_${String(p.status).replace(/-/g, '_')}` };
  }
  const t = canonicalSubjectType(ref.subject_type);
  if (!t) return { error: 'subject_unknown_type' };
  if (typeof ref.subject_id !== 'string' || !ref.subject_id) return { error: 'subject_malformed' };
  return { subject: { subject_type: t, subject_id: ref.subject_id } };
}

/**
 * Validate a new-endpoint payload: every object reachable from it that has a
 * `quantity` key must validate, and no key named `score` may hold a bare
 * number (it must be an object with a `quantity` discriminator).
 *
 * Opt-in `{ requireSubject: true }` adds the #156 cross-check: the payload
 * must carry a contract `subject` ({subject_type, subject_id}; the legacy
 * {type, id} shape alone is refused), and every nested quantity's
 * `subject_type` must equal the subject in force where it sits. A nested
 * object with its own `subject` (e.g. a portfolio's per-asset legs) sets the
 * subject for its subtree. Pass `parseSubject` from worker/lib/subject.js to
 * also check id grammar; subject.js's validateQuantityPayload() does that.
 */
export function validatePayload(payload, { requireSubject = false, parseSubject = null } = {}) {
  const errors = [];
  const walk = (node, at, expected) => {
    if (Array.isArray(node)) { node.forEach((n, i) => walk(n, `${at}[${i}]`, expected)); return; }
    if (!node || typeof node !== 'object') return;
    let here = expected;
    if (requireSubject && at !== '$' && node.subject && typeof node.subject === 'object') {
      const r = checkSubjectRef(node.subject, parseSubject);
      if (r.error) errors.push(`${at}.subject: ${r.error}`);
      else here = r.subject;
    }
    if ('quantity' in node) {
      const r = validateQuantity(node);
      for (const e of r.errors) errors.push(`${at}: ${e}`);
      if (requireSubject && here && QUANTITIES[node.quantity] && node.subject_type !== here.subject_type) {
        errors.push(`${at}: quantity_subject_mismatch: ${node.quantity} on ${JSON.stringify(node.subject_type)} under a ${here.subject_type} subject`);
      }
    }
    for (const [k, val] of Object.entries(node)) {
      if (k === 'score' && (val === null || typeof val !== 'object' || !('quantity' in val))) {
        errors.push(`${at}.score: score_without_quantity_discriminator`);
      }
      if (requireSubject && k === 'subject') continue;
      walk(val, `${at}.${k}`, here);
    }
  };
  let top = null;
  if (requireSubject) {
    const r = checkSubjectRef(payload && typeof payload === 'object' ? payload.subject : null, parseSubject);
    if (r.error) errors.push(`$.subject: ${r.error}`);
    else top = r.subject;
  }
  walk(payload, '$', top);
  return { ok: errors.length === 0, errors };
}

/** Every label used by any quantity, with its owner. */
export function labelOwners() {
  const out = [];
  for (const [q, def] of Object.entries(QUANTITIES)) for (const l of def.labels) out.push({ quantity: q, label: l });
  return out;
}

// ── generated documentation and JSON Schema ────────────────────────────────
// docs/data-contracts/quantities.md (between GENERATED markers) and
// docs/data-contracts/schemas/quantity.schema.json are rendered from the
// definitions above; test/quantity.mjs fails when the committed files differ
// and `node test/quantity.mjs --write` regenerates them.

const cell = (x) => String(x).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
const mdRow = (cells) => `| ${cells.map(cell).join(' | ')} |`;
const tick = (x) => '`' + x + '`';
const HORIZON_TEXT = Object.freeze({
  required: '**Required**: ISO-8601 duration or `point_in_time`',
  point_in_time: '`point_in_time`: may be stated, nothing else may',
  not_used: 'Not used: must be absent',
});

/** Markdown for the three contract tables: { quantities, compare, inventory }. */
export function renderQuantityTables() {
  const quantities = [
    mdRow(['Quantity (canonical field)', 'Answers', 'Unit', 'Direction', 'Horizon', 'Subject types', 'Label vocabulary']),
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const [k, d] of Object.entries(QUANTITIES)) {
    quantities.push(mdRow([
      tick(k), d.answers.replace(/\.$/, ''), d.unit,
      d.direction === 'none' ? 'none (size is not good or bad); if stated, `none`' : `${tick(d.direction)}, stated on every present value`,
      HORIZON_TEXT[d.horizon_rule] + (k === 'market_size' ? '; `as_of` required instead' : ''),
      d.subject_types.map(tick).join(', '),
      d.labels.length ? d.labels.join(' · ') : 'none',
    ]));
  }
  const compare = [mdRow(['Quantity', 'Never compare with']), '| :--- | :--- |'];
  for (const [k, d] of Object.entries(QUANTITIES)) compare.push(mdRow([tick(k), d.must_not_compare_with.map(tick).join(', ')]));
  const inventory = [mdRow(['Id', 'Where', 'Scale', 'Quantity', 'Direction', 'Horizon', 'Conforms', 'Note']), '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'];
  for (const e of LEGACY_INVENTORY) {
    inventory.push(mdRow([
      tick(e.id), e.where, e.scale, tick(e.quantity),
      e.direction === QUANTITIES[e.quantity].direction ? tick(e.direction) : `**${tick(e.direction)}**, not the quantity's ${tick(QUANTITIES[e.quantity].direction)}`,
      e.horizon == null ? '—' : e.horizon,
      e.conforms ? 'yes' : `no — resolved by ${e.resolved_by.join(', ')}`,
      e.note || '',
    ]));
  }
  return { quantities: quantities.join('\n'), compare: compare.join('\n'), inventory: inventory.join('\n') };
}

export const QUANTITY_SCHEMA_ID = 'https://defiscoring.com/docs/data-contracts/schemas/quantity.schema.json';
const HORIZON_PATTERN = '^(point_in_time|' + ISO_DURATION.source.slice(1, -1) + ')$';

/**
 * Rules validateQuantity enforces that JSON Schema cannot express (they relate
 * two fields). The schema accepts a value that breaks one of them; the
 * validator rejects it. The schema file lists them under `x-validator-only`.
 */
export const SCHEMA_VALIDATOR_ONLY = Object.freeze([
  'coverage_needs_numerator_and_denominator: coverage observed <= required',
  'coverage_missing_list_length_mismatch: coverage missing.length = required - observed',
  'coverage_missing_entry_repeated: coverage missing names each input once',
  'coverage_value_contradicts_counts: coverage value is 1 only when all required inputs are observed, and 0 only when none is',
  'market_size_without_as_of: as_of is a day that exists',
]);

/** The JSON Schema (2020-12) for one quantity value, rendered from QUANTITIES. */
export function quantitySchema() {
  const VALUE_KEYS = ['level', 'value', 'amount', 'band'];
  const carriesValue = { anyOf: VALUE_KEYS.map((k) => ({ required: [k], properties: { [k]: { not: { type: 'null' } } } })) };
  const ref = (n) => ({ $ref: `#/$defs/${n}` });
  const defs = {
    subject_type: { type: 'string', enum: [...SUBJECT_TYPES] },
    horizon: { type: 'string', pattern: HORIZON_PATTERN },
    reason_code: { type: 'string', pattern: REASON_CODE.source },
    currency: { type: 'string', pattern: CURRENCY.source },
    as_of: { type: 'string', pattern: ISO_DATETIME.source },
    decimal_string: { type: 'string', pattern: DECIMAL.source },
  };
  const head = (k, state, subjects) => ({ quantity: { const: k }, state: { const: state }, subject_type: { enum: [...subjects] } });
  for (const [k, d] of Object.entries(QUANTITIES)) {
    const required = ['quantity', 'state', 'subject_type'];
    const properties = head(k, 'present', d.subject_types);
    const not = [];
    if (d.direction !== 'none') { required.push('direction'); properties.direction = { const: d.direction }; } else properties.direction = { const: 'none' };
    if (d.horizon_rule === 'required') { required.push('horizon'); properties.horizon = ref('horizon'); } else if (d.horizon_rule === 'point_in_time') properties.horizon = { const: 'point_in_time' }; else not.push({ required: ['horizon'] });
    switch (k) {
      case 'risk_severity':
        required.push('level');
        properties.level = { enum: [...d.labels] };
        properties.value = { type: ['number', 'null'], minimum: 0, maximum: 100 };
        not.push({ required: ['amount'] }, { required: ['currency'] });
        break;
      case 'model_confidence':
        required.push('level');
        properties.level = { enum: [...d.labels] };
        break;
      case 'coverage':
        required.push('value', 'observed', 'required', 'missing');
        properties.value = { type: 'number', minimum: d.range[0], maximum: d.range[1] };
        properties.observed = { type: 'integer', minimum: 0 };
        properties.required = { type: 'integer', minimum: 1 };
        properties.missing = { type: 'array', items: { type: 'string', minLength: 1 } };
        break;
      case 'market_size':
        required.push('amount', 'currency', 'as_of');
        properties.amount = { anyOf: [{ type: 'number', minimum: 0 }, ref('decimal_string')] };
        properties.currency = ref('currency');
        properties.as_of = ref('as_of');
        not.push({ required: ['level'] });
        break;
      case 'wallet_creditworthiness':
        required.push('value');
        properties.value = { type: 'integer', minimum: d.range[0], maximum: d.range[1] };
        properties.band = { enum: [...d.labels] };
        properties.level = { enum: [...d.labels] };
        break;
    }
    defs[`${k}_present`] = { type: 'object', required, properties, ...(not.length ? { not: { anyOf: not } } : {}) };
    defs[`${k}_withheld`] = {
      type: 'object', required: ['quantity', 'state', 'subject_type', 'reason_code'],
      properties: { ...head(k, 'withheld', d.subject_types), reason_code: ref('reason_code') }, not: carriesValue,
    };
  }
  defs.not_applicable = {
    type: 'object', required: ['quantity', 'state', 'subject_type'],
    properties: { quantity: { enum: [...QUANTITY_KEYS] }, state: { const: 'not_applicable' }, subject_type: ref('subject_type') }, not: carriesValue,
  };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: QUANTITY_SCHEMA_ID,
    title: 'Quantity value (#174)',
    description: 'One tagged number: risk_severity, model_confidence, coverage, market_size or wallet_creditworthiness, in state present, withheld or not_applicable. Contract: docs/data-contracts/quantities.md. Generated from worker/lib/quantity.js quantitySchema(); do not edit by hand.',
    version: QUANTITIES_CONTRACT_VERSION,
    'x-validator-only': [...SCHEMA_VALIDATOR_ONLY],
    $defs: defs,
    oneOf: [...QUANTITY_KEYS.flatMap((k) => [ref(`${k}_present`), ref(`${k}_withheld`)]), ref('not_applicable')],
  };
}

/** Common asset risk dimension keys (#177); defined with their features in common-dimensions.js. */
export { COMMON_DIMENSIONS as DIMENSION_KEYS } from './common-dimensions.js';
