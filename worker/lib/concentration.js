/**
 * Shared concentration library (#513). Pure: no I/O, no clock, no network.
 *
 * Contract: docs/data-contracts/attribution.md.
 *
 *  - Every measurement names its level (`address`, `operator` or `entity`) and its
 *    unattributed share. Weight whose attribution is missing, not valid at `as_of`,
 *    below the confidence floor, of an excluded method, not `current`, or conflicting
 *    is kept as its own bucket: never merged into the largest holder, never dropped.
 *  - Unattributed weight is reported as both bounds: each unattributed participant
 *    independent, and all unattributed participants one entity.
 *  - Attribution records are dated: one applies only when valid_from <= as_of < valid_to
 *    (valid_to null = open).
 *  - Participants are keyed with holderKey (worker/lib/common-dimensions.js), so address
 *    case is folded exactly as topNShare folds it, and never on a chain that does not.
 *  - Deterministic and order-independent: participants, groups and sums are taken in a
 *    fixed sorted order, so permuting the inputs does not change a byte of the output.
 *  - No threshold lives here. n, q, the confidence floor and any unattributed limit are
 *    parameters supplied by a model version; nothing defaults to a calibrated value.
 */
import { holderKey } from './common-dimensions.js';

export const LEVELS = Object.freeze(['address', 'operator', 'entity']);
export const ATTRIBUTION_METHODS = Object.freeze(['self_declared', 'source_declared', 'steward_reviewed', 'inferred']);
/** Ordered from weakest to strongest. */
export const CONFIDENCE_CLASSES = Object.freeze(['low', 'medium', 'high']);
export const ATTRIBUTION_STATUSES = Object.freeze(['current', 'superseded', 'disputed', 'withdrawn']);
export const MEASUREMENT_STATES = Object.freeze(['assessed', 'partial', 'insufficient', 'conflicting', 'stale']);
/** Why a participant's weight is unattributed. */
export const UNATTRIBUTED_REASONS = Object.freeze([
  'no_attribution', 'not_valid_at_as_of', 'status_not_current', 'method_excluded', 'below_confidence_floor', 'conflicting_attribution',
]);
/** What identifies a participant on its network. Never a customer wallet (#513). */
export const PARTICIPANT_KINDS = Object.freeze(['validator_key', 'pool_tag', 'operator_address', 'sequencer_address']);
/** Network roles a registry entity can hold (registry_entity_roles, migration 0068). */
export const NETWORK_ENTITY_ROLES = Object.freeze(['staking_operator', 'mining_pool', 'sequencer_operator']);
export const SCENARIOS = Object.freeze(['unattributed_independent', 'unattributed_one_entity']);
export const FORMULAS = Object.freeze({
  top_n_share: 'sum of the n largest unit weights / total weight',
  hhi: 'sum over units of (unit weight / total weight)^2',
  effective_number: '1 / hhi',
  threshold_count: 'smallest k such that the k largest units together exceed share q of total weight',
  gini: '(2 * sum_i i * w_(i)) / (m * sum w) - (m + 1) / m, units sorted ascending, i from 1, m units',
  normalized_entropy: '-sum p ln p / ln m over units (null when m = 1)',
});

const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const round = (x, dp = 12) => Math.round(x * 10 ** dp) / 10 ** dp;
const r12 = (x) => (x === null ? null : round(x, 12));
const ms = (t) => (typeof t === 'string' && t ? Date.parse(t) : NaN);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ── primitives over a plain list of weights ─────────────────────────────────

/** Non-negative finite weights, largest first. */
export function sortedWeights(weights) {
  return (weights || []).filter((x) => fin(x) && x >= 0).sort((a, b) => b - a);
}

/** Sum of the n largest weights (no normalization); null for an empty list. */
export function topNSum(weights, n) {
  const xs = sortedWeights(weights);
  if (!xs.length) return null;
  return xs.slice(0, n).reduce((s, x) => s + x, 0);
}

/** Largest weight over the total; null when the total is not positive. Sums in sorted order. */
export function largestShare(weights) {
  const xs = sortedWeights(weights);
  const tot = xs.reduce((s, x) => s + x, 0);
  if (!xs.length || !(tot > 0)) return null;
  return xs[0] / tot;
}

/** Share of the n largest weights in `total` (default: the sum of the weights). */
export function topNShareOf(weights, n, total = null) {
  const xs = sortedWeights(weights);
  const tot = total ?? xs.reduce((s, x) => s + x, 0);
  if (!xs.length || !(tot > 0) || !Number.isInteger(n) || n < 1 || xs.length < n) return null;
  return xs.slice(0, n).reduce((s, x) => s + x, 0) / tot;
}

/** Herfindahl-Hirschman index of the weights in `total` (default: their sum). */
export function hhi(weights, total = null) {
  const xs = sortedWeights(weights);
  const tot = total ?? xs.reduce((s, x) => s + x, 0);
  if (!xs.length || !(tot > 0)) return null;
  return xs.reduce((s, x) => s + (x / tot) * (x / tot), 0);
}

export function effectiveNumber(h) {
  return fin(h) && h > 0 ? 1 / h : null;
}

/** Smallest number of largest units whose combined share strictly exceeds q; null if none does or q is not given. */
export function thresholdCount(weights, q, total = null) {
  if (!(fin(q) && q > 0 && q < 1)) return null;
  const xs = sortedWeights(weights);
  const tot = total ?? xs.reduce((s, x) => s + x, 0);
  if (!xs.length || !(tot > 0)) return null;
  let acc = 0;
  for (let i = 0; i < xs.length; i++) { acc += xs[i]; if (r12(acc / tot) > r12(q)) return i + 1; }   // rounded: ten weights of 0.1 are not above 0.3 after three
  return null;
}

/** Gini coefficient of the units (0 = equal); 0 for a single unit. */
export function gini(weights) {
  const xs = sortedWeights(weights).reverse();
  const m = xs.length, tot = xs.reduce((s, x) => s + x, 0);
  if (!m || !(tot > 0)) return null;
  const w = xs.reduce((s, x, i) => s + (i + 1) * x, 0);
  return (2 * w) / (m * tot) - (m + 1) / m;
}

/** Shannon entropy over units normalized by ln(m); null for a single unit. */
export function normalizedEntropy(weights, total = null) {
  const xs = sortedWeights(weights).filter((x) => x > 0);
  const tot = total ?? xs.reduce((s, x) => s + x, 0);
  if (xs.length < 2 || !(tot > 0)) return null;
  return -xs.reduce((s, x) => s + (x / tot) * Math.log(x / tot), 0) / Math.log(xs.length);
}

// ── attribution records ─────────────────────────────────────────────────────

/** Problems with one attribution record; [] when it satisfies the contract. */
export function attributionProblems(a) {
  const p = [];
  if (!a || typeof a !== 'object') return ['attribution_not_an_object'];
  if (!a.attribution_id) p.push('attribution_id_missing');
  if (!a.participant) p.push('participant_missing');
  if (!a.network) p.push('network_missing');
  if (!a.entity_id) p.push('entity_id_missing');
  if (!['operator', 'entity'].includes(a.level)) p.push('level_invalid');
  if (!ATTRIBUTION_METHODS.includes(a.method)) p.push('method_invalid');
  if (!CONFIDENCE_CLASSES.includes(a.confidence)) p.push('confidence_invalid');
  if (!a.source) p.push('source_missing');
  if (Number.isNaN(ms(a.valid_from))) p.push('valid_from_invalid');
  if (a.valid_to != null && !(ms(a.valid_to) > ms(a.valid_from))) p.push('valid_to_invalid');
  if (!ATTRIBUTION_STATUSES.includes(a.status)) p.push('status_invalid');
  if ((a.status === 'superseded') !== !!a.superseded_by) p.push('superseded_by_mismatch');
  return p;
}

/** Display label for an attribution: method and confidence, always together. */
export function attributionLabel(a) {
  return `${a.method.replace(/_/g, '-')} (${a.confidence} confidence)`;
}

// ── measurement ─────────────────────────────────────────────────────────────

function metricsOf(units, total, n, q) {
  const ws = units.map((u) => u.weight);
  const h = hhi(ws, total);
  return {
    units: units.length,
    top_n_share: r12(topNShareOf(ws, n, total)),
    hhi: r12(h),
    effective_number: r12(effectiveNumber(h)),
    threshold_count: thresholdCount(ws, q, total),
    gini: r12(gini(ws)),
    normalized_entropy: r12(normalizedEntropy(ws, total)),
  };
}

const insufficient = (level, reason, extra = {}) => ({ state: 'insufficient', reason, level: LEVELS.includes(level) ? level : null, unattributed_share: null, ...extra });

/**
 * Concentration of weighted holdings at a stated level.
 *
 * holdings:     [{ participant, weight }] (address, validator key, pool tag; weight = stake, hash, balance)
 * level:        'address' | 'operator' | 'entity'
 * attributions: records per docs/data-contracts/attribution.md (ignored at level 'address')
 * as_of:        ISO time the attributions are read at (required above address level)
 * min_confidence: lowest confidence class accepted (required above address level)
 * allowed_methods: methods the consumer accepts (default: all four; a consumer may exclude 'inferred')
 * n, q:         top-n size and threshold share; model parameters, never defaulted
 * max_unattributed_share: unattributed share above which the state is `partial` (null: never partial)
 */
export function measureConcentration(holdings, {
  level, n, q = null, as_of = null, network = null, attributions = [], min_confidence = null,
  allowed_methods = ATTRIBUTION_METHODS, max_unattributed_share = null, chain_namespace = null, checksum = null,
} = {}) {
  if (!LEVELS.includes(level)) return insufficient(level, 'level_not_stated');
  if (!Number.isInteger(n) || n < 1 || !Array.isArray(holdings)) return insufficient(level, 'bad_parameters');
  if (q !== null && !(fin(q) && q > 0 && q < 1)) return insufficient(level, 'bad_parameters');
  const key = (x) => holderKey(x, chain_namespace, checksum);
  const badKeys = holdings.map((h) => h?.participant).filter((a) => key(a) === null || !String(a ?? '').trim());
  if (badKeys.length) return insufficient(level, 'address_not_valid_for_chain', { chain_namespace, bad: badKeys });

  const weights = new Map();
  for (const h of holdings) {
    const k = key(h.participant);
    // The participant with the unreadable weight may be the largest one: skipping it would understate every figure.
    if (!fin(h.weight) || h.weight < 0) return insufficient(level, 'weight_unreadable', { participant: k });
    if (h.weight === 0) continue;
    if (weights.has(k) && weights.get(k) !== h.weight) return insufficient(level, 'conflicting_weights_for_one_participant', { participant: k });
    weights.set(k, h.weight);
  }
  const participants = [...weights.keys()].sort(cmp);
  if (!participants.length) return insufficient(level, 'no_weight');
  if (!fin([...weights.values()].reduce((s, x) => s + x, 0))) return insufficient(level, 'weight_not_computable');

  const groups = new Map(); // unit -> { weight, members, attributions }
  const unattributed = [];
  let conflicted = false;
  const addTo = (unit, k, atts = []) => {
    const g = groups.get(unit) || { unit, weight: 0, members: [], attributions: [] };
    // One participant contributes its holding once, regardless of how many sources agree.
    g.weight += weights.get(k); g.members.push(k); g.attributions.push(...atts);
    groups.set(unit, g);
  };

  if (level === 'address') {
    for (const k of participants) addTo(k, k);
  } else {
    if (Number.isNaN(ms(as_of))) return insufficient(level, 'as_of_not_stated');
    if (!CONFIDENCE_CLASSES.includes(min_confidence)) return insufficient(level, 'confidence_floor_not_stated');
    if (!Array.isArray(allowed_methods) || !allowed_methods.length || allowed_methods.some((m) => !ATTRIBUTION_METHODS.includes(m))) return insufficient(level, 'bad_parameters');
    const bad = (attributions || []).map((a) => ({ id: a?.attribution_id ?? null, problems: attributionProblems(a) })).filter((x) => x.problems.length);
    if (bad.length) return insufficient(level, 'attribution_invalid', { bad });
    if ((attributions || []).some((a) => key(a.participant) === null)) return insufficient(level, 'address_not_valid_for_chain', { chain_namespace });
    const t = ms(as_of), floor = CONFIDENCE_CLASSES.indexOf(min_confidence);
    const byKey = new Map();
    for (const a of attributions || []) {
      if (a.level !== level || (network && a.network !== network)) continue;
      const k = key(a.participant);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(a);
    }
    for (const k of participants) {
      const recs = (byKey.get(k) || []).slice().sort((x, y) => cmp(x.attribution_id, y.attribution_id));
      // Filters are applied in a fixed order; the reason reported is the last filter that removed the final candidates.
      let reason = 'no_attribution', c = recs;
      const step = (pred, why) => { if (!c.length) return; const next = c.filter(pred); if (!next.length) reason = why; c = next; };
      step((a) => ms(a.valid_from) <= t && (a.valid_to == null || t < ms(a.valid_to)), 'not_valid_at_as_of');
      step((a) => a.status === 'current', 'status_not_current');
      step((a) => allowed_methods.includes(a.method), 'method_excluded');
      step((a) => CONFIDENCE_CLASSES.indexOf(a.confidence) >= floor, 'below_confidence_floor');
      const entities = [...new Set(c.map((a) => a.entity_id))].sort(cmp);
      if (entities.length === 1) {
        addTo(entities[0], k, c.map((a) => ({
          attribution_id: a.attribution_id, participant: k, method: a.method, confidence: a.confidence, label: attributionLabel(a),
          source: a.source, valid_from: a.valid_from, valid_to: a.valid_to ?? null,
        })));
        continue;
      }
      if (entities.length > 1) { conflicted = true; reason = 'conflicting_attribution'; }
      unattributed.push({ participant: k, weight: weights.get(k), reason, ...(entities.length > 1 ? { candidate_entities: entities } : {}) });
    }
  }

  const sum = (xs) => xs.slice().sort((a, b) => b - a).reduce((s, x) => s + x, 0);
  const total = sum(participants.map((k) => weights.get(k)));
  const uWeight = sum(unattributed.map((u) => u.weight));
  const unattributed_share = r12(uWeight / total);
  const attributedUnits = [...groups.values()];
  const independent = [...attributedUnits, ...unattributed.map((u) => ({ weight: u.weight }))];
  const oneEntity = [...attributedUnits, ...(uWeight > 0 ? [{ weight: uWeight }] : [])];
  const state = conflicted ? 'conflicting'
    : fin(max_unattributed_share) && unattributed_share > max_unattributed_share ? 'partial' : 'assessed';

  return {
    state, level, unattributed_share,
    address_policy: chain_namespace || 'exact_unspecified_chain',
    denominator: { total_weight: total, participants: participants.length, attributed_units: attributedUnits.length, unattributed_participants: unattributed.length },
    groups: attributedUnits
      .map((g) => ({ unit: g.unit, weight: g.weight, share: r12(g.weight / total), members: g.members.slice().sort(cmp), attributions: g.attributions.slice().sort((a, b) => cmp(a.participant, b.participant) || cmp(a.attribution_id, b.attribution_id)) }))
      .sort((a, b) => b.weight - a.weight || cmp(a.unit, b.unit)),
    unattributed: unattributed.slice().sort((a, b) => b.weight - a.weight || cmp(a.participant, b.participant)),
    metrics: { unattributed_independent: metricsOf(independent, total, n, q), unattributed_one_entity: metricsOf(oneEntity, total, n, q) },
    formulas: FORMULAS,
    parameters: { n, q, as_of: level === 'address' ? null : as_of, network, min_confidence: level === 'address' ? null : min_confidence,
      allowed_methods: level === 'address' ? null : [...allowed_methods].sort(cmp), max_unattributed_share },
  };
}

/** Problems with a concentration output: every measured figure must name its level and unattributed share. */
export function concentrationOutputProblems(o) {
  const p = [];
  if (!o || typeof o !== 'object') return ['output_not_an_object'];
  if (!MEASUREMENT_STATES.includes(o.state)) p.push('state_invalid');
  if (o.state === 'insufficient') { if (!o.reason) p.push('reason_missing'); return p; }
  if (!LEVELS.includes(o.level)) p.push('level_missing');
  if (!(fin(o.unattributed_share) && o.unattributed_share >= 0 && o.unattributed_share <= 1)) p.push('unattributed_share_missing');
  if (!o.metrics || SCENARIOS.some((s) => !o.metrics[s])) p.push('bounds_missing');
  for (const g of o.groups || []) for (const a of g.attributions || []) if (!a.method || !a.label || !a.label.includes(a.method.replace(/_/g, '-'))) p.push(`attribution_label_missing:${g.unit}`);
  return p;
}
