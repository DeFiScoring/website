/* Risk lineage (#175): observation → feature → model evaluation → dimension.
 *
 * Library over migrations/0020_risk_lineage.sql. Observations are written only
 * through the #197 contract (applyBatch over observation-store-d1.js); the
 * other tables are written here, INSERT OR IGNORE only, and the schema refuses
 * UPDATE and DELETE. Every id is a content hash of the row's natural key and
 * content, so replaying the same inputs is a no-op and yields byte-identical
 * rows.
 *
 * Decimals travel as exact strings. Arithmetic needed for disagreement checks
 * (spread) is done in floating point for the comparison only; no computed
 * float is ever stored as a value — a stored feature value is always one of
 * its input strings.
 */

import { canonicalJson, paramsHash as hashOf } from './model-registry.js';
import { isHorizon } from './quantity.js';
import { applyBatch, attemptIdFor, contentHash, observationKey, BATCH_STATUS } from './ingest-contract.js';
import { validateEnvelope } from './evidence.js';
import * as D from './decimal.js';
import { d1ObservationStore } from './observation-store-d1.js';

export const OBSERVATION_STATUSES = Object.freeze(['observed', 'observed_zero', 'stale', 'partial', 'unavailable', 'insufficient', 'conflicting', 'superseded']);
export const VALUED = Object.freeze(['observed', 'observed_zero', 'stale']);
export const EVALUATION_STATUSES = Object.freeze(['complete', 'abstained', 'failed']);
const DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/;

export class LineageError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

export function isDecimalString(v) { return typeof v === 'string' && DECIMAL.test(v); }

// ── observations ────────────────────────────────────────────────────────────

/**
 * Record one observation through the #197 ingestion contract: lineage builds
 * a #194 envelope and hands it to applyBatch() over the D1 store
 * (observation-store-d1.js); nothing here writes the observations table.
 *
 * `o.evidence` carries the envelope provenance the lineage fields do not:
 * evidence_type, licence_id, locator, raw_ref (null until #196), sub_kind
 * and the type's required fields. Lineage sets source_id, subject, dataset
 * (= metric_key), unit, status, value and times itself.
 *
 * Contract semantics: the same fact delivered again (any ingestion time) is no
 * new row; a different value under the same key is a restatement, revision
 * n+1, superseding the previous one, both readable as of their ingestion
 * times; two different values at one ingested_at are refused as ambiguous.
 * The envelope's subject_id is `<subject_type>:<subject_id>`, because the
 * contract's key has no subject type.
 */
export async function recordObservation(db, o) {
  if (!OBSERVATION_STATUSES.includes(o.status) || o.status === 'superseded') throw new LineageError('bad_status', o.status);
  const valued = VALUED.includes(o.status);
  if (valued && !isDecimalString(o.value_text)) throw new LineageError('value_not_decimal_string', String(o.value_text));
  if (!valued && o.value_text != null) throw new LineageError('missing_input_carries_value', o.status);
  if (o.status === 'observed_zero' && Number(o.value_text) !== 0) throw new LineageError('observed_zero_not_zero');
  for (const k of ['subject_type', 'subject_id', 'metric_key', 'unit', 'source_id', 'source_class', 'observed_at', 'ingested_at']) {
    if (!o[k]) throw new LineageError('field_missing', k);
  }
  if (!o.evidence || typeof o.evidence !== 'object') throw new LineageError('evidence_missing');
  const clash = LINEAGE_ENVELOPE_FIELDS.filter((k) => k in o.evidence);
  if (clash.length) throw new LineageError('evidence_overrides_lineage_field', clash.join(','));
  const envelope = {
    ...o.evidence, source_id: o.source_id, source_class: o.source_class, subject_type: o.subject_type,
    subject_id: envelopeSubject(o), dataset: o.metric_key, unit: o.unit, status: o.status, observed_at: o.observed_at,
    ...(o.effective_at ? { effective_at: o.effective_at } : {}), ...(valued ? { value: o.value_text } : {}),
  };
  const v = validateEnvelope({ ...envelope, ingested_at: o.ingested_at });
  if (v.result === 'rejected') throw new LineageError('invalid_envelope', v.reasons.join(','));
  const items = [{ envelope }];
  const key = observationKey(envelope);
  const hash0 = await contentHash(envelope);
  // Order guard (#175, root cause in #197): the contract numbers revisions in
  // processing order, so a delivery older than the stored latest revision
  // would become the newest revision and read as current. Refuse it unless
  // it is a fact already stored (then it is a no-op, like any duplicate).
  const { results: revs } = await db.prepare('SELECT observation_id, content_hash, ingested_at FROM observations WHERE obs_key = ? ORDER BY revision')
    .bind(key).all();
  const latest = revs[revs.length - 1];
  if (latest && o.ingested_at < latest.ingested_at) {
    const known = revs.filter((r) => r.content_hash === hash0).pop();
    if (!known) throw new LineageError('out_of_order_restatement', `${key} ingested_at ${o.ingested_at} < ${latest.ingested_at}`);
    return { observation_id: known.observation_id, inserted: false, supersedes_id: null, out_of_order: true };
  }
  const store = d1ObservationStore(db);
  const res = await applyBatch(store, items, {
    run_id: o.job_run_id || 'lineage', ingested_at: o.ingested_at,
    attempt_id: await attemptIdFor({ source_id: o.source_id, partition: 'lineage', cursor: key, as_of: o.ingested_at }, items),
  });
  if (res.status === BATCH_STATUS.FAILED || res.status === BATCH_STATUS.REFUSED) {
    throw new LineageError(res.status === BATCH_STATUS.REFUSED ? res.reason : 'ambiguous_restatement', key);
  }
  const row = await db.prepare('SELECT observation_id, supersedes_id, ingested_at FROM observations WHERE obs_key = ? AND content_hash = ? ORDER BY revision DESC LIMIT 1')
    .bind(key, hash0).first();
  const inserted = !res.replayed_attempt && (res.counts.new + res.counts.revision) === 1;
  // A redelivery processed after a later-stamped delivery of the same fact keeps the later
  // ingested_at (the contract keeps the first processed); say so instead of hiding it.
  return { observation_id: row.observation_id, inserted, supersedes_id: inserted ? row.supersedes_id : null,
    ...(!inserted && o.ingested_at < row.ingested_at ? { out_of_order: true } : {}) };
}

/** Envelope fields lineage sets itself; `evidence` may not carry them. */
export const LINEAGE_ENVELOPE_FIELDS = Object.freeze(['source_id', 'source_class', 'subject_type', 'subject_id', 'dataset', 'unit', 'status', 'observed_at', 'effective_at', 'ingested_at', 'value']);

function envelopeSubject({ subject_type, subject_id }) { return `${subject_type}:${subject_id}`; }

/**
 * Observations of one metric as known at `as_of` (ingestion time): for each
 * observation key (source, subject, evidence type, sub-kind, metric, observed
 * or effective time) the row with the greatest ingested_at at or before
 * as_of, ties broken by content_hash. The choice depends only on stored
 * ingestion times, never on revision numbers or the supersedes chain, so it
 * does not depend on the order rows were processed in. Orphaned (reorged)
 * rows are never returned, and an orphaned later row still hides an earlier one.
 */
export async function observationsAsOf(db, { subject_type, subject_id, metric_key }, as_of) {
  const { results } = await db.prepare(
    `SELECT * FROM observations o
     WHERE subject_type = ? AND subject_id = ? AND metric_key = ? AND ingested_at <= ? AND state <> 'orphaned'
       AND NOT EXISTS (SELECT 1 FROM observations n WHERE n.obs_key = o.obs_key AND n.ingested_at <= ?
                         AND (n.ingested_at > o.ingested_at OR (n.ingested_at = o.ingested_at AND n.content_hash > o.content_hash)))
     ORDER BY source_id, observed_at, obs_key`,
  ).bind(subject_type, envelopeSubject({ subject_type, subject_id }), metric_key, as_of, as_of).all();
  return results;
}

// ── features ────────────────────────────────────────────────────────────────

/** Sampling record for a window: expected points at `interval_seconds`, which were present, and the gaps. */
export function samplingFor(window_start, window_end, interval_seconds, presentTimes) {
  const start = Date.parse(window_start), end = Date.parse(window_end), step = interval_seconds * 1000;
  const have = new Set(presentTimes.map((t) => Date.parse(t)));
  const expected = [];
  for (let t = start; t <= end; t += step) expected.push(t);
  const gaps = [];
  let run = null;
  for (const t of expected) {
    if (!have.has(t)) { if (!run) run = { from: new Date(t).toISOString(), to: null }; run.to = new Date(t).toISOString(); }
    else if (run) { gaps.push(run); run = null; }
  }
  if (run) gaps.push(run);
  return { interval_seconds, expected: expected.length, present: expected.filter((t) => have.has(t)).length, gaps };
}

/** The decimal a tolerance was written as (0.29, not the binary number nearest to it), or null when it is not one. */
function toleranceText(t) {
  if (typeof t !== 'number' || !(t >= 0 && t < 1e15)) return null;
  const [, decimals = '', exponent = '0'] = /^\d+(?:\.(\d+))?(?:e-(\d+))?$/.exec(String(t));
  const places = decimals.length + Number(exponent);
  return places > 100 ? null : t.toFixed(places);
}

/**
 * Build a cross-source feature from the observations of one metric.
 *   required_sources: ordered by rank (highest first)
 *   min_sources: how many must be present for a value
 *   tolerance: maximum relative spread (max-min)/|median| before sources disagree, a number of zero or
 *     more; required as soon as two sources are. Compared exactly; a spread equal to it is agreement.
 *   on_disagreement: 'withhold' | 'flag_and_use_higher_rank'
 * An observation dated after computed_at had not happened yet, and one whose date cannot be read may not have:
 * neither is used. Times are compared as times, whatever offset they are written in. A source that gives two
 * different values for its latest time is `conflicting`: neither value is chosen by the order they arrived in.
 * Pure; returns { feature, input_observation_ids }.
 */
export function buildCrossSourceFeature(spec, observations) {
  const { subject_type, subject_id, feature_key, definition_version, unit, window_start, window_end, computed_at,
    required_sources, min_sources = 1, tolerance, on_disagreement = 'withhold', sampling } = spec;
  const limit = toleranceText(tolerance);
  if (required_sources.length > 1 && limit === null) throw new LineageError('tolerance_required', String(tolerance));
  const at = Date.parse(computed_at), time = (o) => Date.parse(o.observed_at);
  if (!Number.isFinite(at)) throw new LineageError('bad_time', `computed_at ${computed_at}`);
  const usable = new Map(); // source -> its observations at its latest time, the ones with a value first
  for (const s of required_sources) {
    const own = observations.filter((o) => o.source_id === s && time(o) <= at);
    if (!own.length) continue;
    const latest = own.reduce((m, o) => Math.max(m, time(o)), -Infinity);
    usable.set(s, own.filter((o) => time(o) === latest).sort((a, b) => VALUED.includes(b.status) - VALUED.includes(a.status) || (a.observation_id < b.observation_id ? -1 : 1)));
  }
  const missingness = [];
  const present = [];
  for (const s of required_sources) {
    const tied = usable.get(s) ?? [], o = tied[0];
    if (tied.some((x) => VALUED.includes(x.status) && D.cmp(x.value_text, o.value_text) !== 0)) missingness.push({ source_id: s, status: 'conflicting' });
    else if (!o || !VALUED.includes(o.status)) missingness.push({ source_id: s, status: o ? o.status : 'unavailable' });
    else present.push(o);
  }
  const ids = [...usable.values()].flat().map((o) => o.observation_id).sort();
  const age_seconds = present.length ? Math.round((at - Math.max(...present.map(time))) / 1000) : 0;
  let status, value_text = null, disagreement = null;
  const anyStale = present.some((o) => o.status === 'stale');
  if (present.length < min_sources) {
    status = 'insufficient';
  } else {
    const byValue = present.slice().sort((a, b) => D.cmp(a.value_text, b.value_text));
    const median = byValue[Math.floor((byValue.length - 1) / 2)].value_text;
    const range = D.sub(byValue[byValue.length - 1].value_text, byValue[0].value_text);
    const base = D.isZero(median) ? '1' : D.cmp(median, '0') < 0 ? D.neg(median) : median;
    const byRank = present.slice().sort((a, b) => required_sources.indexOf(a.source_id) - required_sources.indexOf(b.source_id));
    if (present.length > 1 && D.cmp(range, D.mul(limit, base)) > 0) {
      const resolved = on_disagreement === 'flag_and_use_higher_rank';
      disagreement = {
        values: byRank.map((o) => ({ source_id: o.source_id, value_text: o.value_text })),
        spread: Number(D.div(range, base, 6)), tolerance, rule: on_disagreement, resolution: resolved ? 'resolved' : 'unresolved',
      };
      if (resolved) { value_text = byRank[0].value_text; status = missingness.length ? 'partial' : (anyStale ? 'stale' : 'observed'); }
      else status = 'conflicting';
    } else {
      // Lower median, taken from an input string: never a computed float.
      value_text = median;
      status = missingness.length ? 'partial' : (anyStale ? 'stale' : 'observed');
    }
  }
  const feature = {
    subject_type, subject_id, feature_key, definition_version, value_text, unit, status,
    window_start, window_end, sampling: sampling || { interval_seconds: null, expected: present.length, present: present.length, gaps: [] },
    computed_at, age_seconds, missingness, disagreement,
  };
  return { feature, input_observation_ids: ids };
}

/**
 * Record a feature and its input links. Every input must be a stored
 * observation of the same subject, ingested at or before computed_at (no
 * look-ahead). A feature with a value needs at least one input that has one: a
 * value nothing was observed for is a placeholder, and placeholders are never
 * stored; and a feature that lists a missing input is `partial`, never
 * `observed`. A superseded feature must exist and be the same subject and
 * feature key. `predecessors` names further subjects (`type:id`) an input may
 * belong to: the ones a registry edge joined into this feature's subject
 * (a migration or redenomination, #512). Each link keeps its own subject.
 */
export async function recordFeature(db, f, input_observation_ids, { predecessors = [] } = {}) {
  for (const k of ['subject_type', 'subject_id', 'feature_key', 'computed_at']) if (!f[k]) throw new LineageError('field_missing', k);
  if ((['observed', 'stale', 'partial'].includes(f.status)) !== (f.value_text != null)) throw new LineageError('feature_value_status_mismatch', f.status);
  if (f.value_text != null && !isDecimalString(f.value_text)) throw new LineageError('value_not_decimal_string');
  if (!Array.isArray(f.missingness)) throw new LineageError('missingness_required');
  // "Observed" says every input was: a value computed without one of them is `partial`.
  // An entry with a `flag` names a check that was not made, not an input that is missing (return-series.js).
  if (f.status === 'observed' && f.missingness.some((m) => !m.flag)) throw new LineageError('feature_observed_with_missing_inputs', f.feature_key);
  const ids = [...new Set(input_observation_ids)];
  if (f.value_text != null && !ids.length) throw new LineageError('feature_value_without_input', f.feature_key);
  if (ids.length) {
    // One bound JSON list: a return series has more inputs than D1's 100 bound parameters.
    const { results } = await db.prepare('SELECT observation_id, subject_type, subject_id, ingested_at, value_text FROM observations WHERE observation_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(ids)).all();
    const byId = new Map(results.map((r) => [r.observation_id, r]));
    for (const id of ids.sort()) {
      const r = byId.get(id);
      if (!r) throw new LineageError('input_observation_missing', id);
      const own = r.subject_type === f.subject_type && r.subject_id === envelopeSubject(f);
      if (!own && !(r.subject_id.startsWith(`${r.subject_type}:`) && predecessors.includes(r.subject_id))) throw new LineageError('input_subject_mismatch', id);
      if (r.ingested_at > f.computed_at) throw new LineageError('input_after_computation', `${id} ingested ${r.ingested_at} > computed ${f.computed_at}`);
    }
    if (f.value_text != null && !results.some((r) => r.value_text != null)) throw new LineageError('feature_value_without_input', f.feature_key);
  }
  if (f.supersedes_id) {
    const prev = await db.prepare('SELECT subject_type, subject_id, feature_key FROM features WHERE feature_id = ?').bind(f.supersedes_id).first();
    if (!prev) throw new LineageError('superseded_feature_missing', f.supersedes_id);
    if (prev.subject_type !== f.subject_type || prev.subject_id !== f.subject_id || prev.feature_key !== f.feature_key) throw new LineageError('superseded_feature_mismatch', f.supersedes_id);
  }
  const content = { ...f, inputs: [...input_observation_ids].sort() };
  const feature_id = hashOf(content);
  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO features (feature_id, subject_type, subject_id, feature_key, definition_version, value_text, unit, status,
         window_start, window_end, sampling_json, computed_at, age_seconds, missingness_json, disagreement_json, supersedes_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(feature_id, f.subject_type, f.subject_id, f.feature_key, f.definition_version, f.value_text, f.unit, f.status,
      f.window_start, f.window_end, canonicalJson(f.sampling), f.computed_at, f.age_seconds, canonicalJson(f.missingness),
      f.disagreement ? canonicalJson(f.disagreement) : null, f.supersedes_id || null),
    ...(ids.length ? [db.prepare(
      `INSERT OR IGNORE INTO feature_inputs (feature_id, observation_id, subject_type, subject_id, linked_at)
       SELECT ?, observation_id, subject_type, substr(subject_id, length(subject_type) + 2), ? FROM observations
       WHERE observation_id IN (SELECT value FROM json_each(?)) ORDER BY observation_id`,
    ).bind(feature_id, f.computed_at, JSON.stringify(ids))] : []),
  ]);
  return feature_id;
}

// ── evaluations and dimension values ────────────────────────────────────────

/** Dimension keys a parameter document registers: dimensions.required ∪ dimensions.optional. */
export function registeredDimensions(params) {
  const d = params?.dimensions;
  if (Array.isArray(d)) return [...d];
  if (d && typeof d === 'object') return [...(d.required || []), ...(d.optional || [])];
  return [];
}

/**
 * The resolved weights a publication records for a parameter document: the
 * registered per-dimension weights when the aggregation has them, otherwise
 * the aggregation method itself ({ method }), which uses no weights.
 */
export function resolvedWeightsFor(params) {
  return params?.aggregation?.weights || { method: params?.aggregation?.method || 'worst_of' };
}

/**
 * resolved_weights must be what the registered version can apply: either
 * per-dimension weights whose keys are registered dimensions with a
 * registered weight (a subset, after dropping unassessed dimensions), or
 * { method } naming the registered weightless method (optionally with the
 * `dimensions` it combined, all registered). A complete evaluation needs a
 * non-empty value. The version row is read here; an unregistered version is
 * left to the schema trigger, which refuses it.
 */
async function checkResolvedWeights(db, e) {
  const w = e.resolved_weights;
  if (!w || typeof w !== 'object' || Array.isArray(w)) throw new LineageError('resolved_weights_required');
  const empty = Object.keys(w).length === 0;
  if (empty) {
    if (e.status === 'complete') throw new LineageError('resolved_weights_required', 'complete');
    return;
  }
  const v = await db.prepare('SELECT params_json FROM model_versions WHERE version_id = ?').bind(e.version_id).first();
  if (!v) return;
  const params = JSON.parse(v.params_json);
  const dims = new Set(registeredDimensions(params));
  const agg = params.aggregation || {};
  if ('method' in w) {
    const extra = Object.keys(w).filter((k) => k !== 'method' && k !== 'dimensions');
    if (extra.length || agg.weights || w.method !== (agg.method || 'worst_of')) throw new LineageError('resolved_weights_not_registered', canonicalJson(w));
    if (w.dimensions !== undefined && (!Array.isArray(w.dimensions) || w.dimensions.some((k) => !dims.has(k)))) throw new LineageError('resolved_weights_not_registered', canonicalJson(w));
    return;
  }
  const reg = agg.weights || {};
  const bad = Object.entries(w).filter(([k, x]) => !dims.has(k) || !(k in reg) || !(typeof x === 'number' ? Number.isFinite(x) : isDecimalString(x)));
  if (bad.length) throw new LineageError('resolved_weights_not_registered', bad.map(([k]) => k).join(','));
}

/**
 * Record a model evaluation and its dimension values. The id is a hash of
 * (subject, version, params hash, as_of, input feature ids); a replay with the
 * same inputs must produce the same output, or it is refused as
 * nondeterministic.
 */
export async function recordEvaluation(db, e) {
  if (!EVALUATION_STATUSES.includes(e.status)) throw new LineageError('bad_status', e.status);
  for (const k of ['subject_type', 'subject_id', 'version_id', 'params_hash', 'as_of']) if (!e[k]) throw new LineageError('field_missing', k);
  if ((e.status === 'abstained') !== !!e.abstention_reason) throw new LineageError('abstention_reason_mismatch');
  for (const d of e.dimensions || []) {
    if (d.direction !== 'higher_is_more_risk' || !isHorizon(d.horizon)) throw new LineageError('dimension_needs_direction_and_horizon', d.key);
    if ((d.state === 'assessed') !== Number.isInteger(d.severity)) throw new LineageError('dimension_value_state_mismatch', d.key);
  }
  if (e.status === 'complete' && !(e.dimensions || []).length) throw new LineageError('complete_without_dimensions');
  await checkResolvedWeights(db, e);
  const feature_ids = [...new Set(e.feature_ids || [])].sort();
  if (feature_ids.length) {
    const { results } = await db.prepare(`SELECT feature_id, subject_type, subject_id, computed_at FROM features WHERE feature_id IN (${feature_ids.map(() => '?').join(',')})`)
      .bind(...feature_ids).all();
    const byId = new Map(results.map((r) => [r.feature_id, r]));
    for (const id of feature_ids) {
      const r = byId.get(id);
      if (!r) throw new LineageError('input_feature_missing', id);
      if (r.subject_type !== e.subject_type || r.subject_id !== e.subject_id) throw new LineageError('input_subject_mismatch', id);
      if (r.computed_at > e.as_of) throw new LineageError('input_after_as_of', `${id} computed ${r.computed_at} > as_of ${e.as_of}`);
    }
  }
  const evaluation_id = hashOf({ subject_type: e.subject_type, subject_id: e.subject_id, version_id: e.version_id, params_hash: e.params_hash, as_of: e.as_of, feature_ids });
  const output = { status: e.status, abstention_reason: e.abstention_reason || null, confidence_level: e.confidence_level || null,
    coverage: e.coverage, resolved_weights: e.resolved_weights, dimensions: e.dimensions || [], overall: e.overall || null };
  const output_json = canonicalJson(output);
  const output_hash = hashOf(output);
  const prior = await db.prepare('SELECT output_hash FROM model_evaluations WHERE evaluation_id = ?').bind(evaluation_id).first();
  if (prior) {
    if (prior.output_hash !== output_hash) throw new LineageError('nondeterministic_evaluation', evaluation_id);
    return { evaluation_id, output_hash, inserted: false };
  }
  await db.batch([
    db.prepare(
      `INSERT INTO model_evaluations (evaluation_id, subject_type, subject_id, version_id, params_hash, as_of, evaluated_at, status,
         resolved_weights_json, confidence_level, coverage_json, abstention_reason, output_json, output_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(evaluation_id, e.subject_type, e.subject_id, e.version_id, e.params_hash, e.as_of, e.evaluated_at || e.as_of, e.status,
      canonicalJson(e.resolved_weights), e.confidence_level || null, canonicalJson(e.coverage), e.abstention_reason || null, output_json, output_hash),
    ...feature_ids.map((fid) => db.prepare(
      'INSERT INTO evaluation_inputs (evaluation_id, feature_id, subject_type, subject_id, linked_at) VALUES (?,?,?,?,?)',
    ).bind(evaluation_id, fid, e.subject_type, e.subject_id, e.as_of)),
    ...(e.dimensions || []).map((d) => db.prepare(
      `INSERT INTO dimension_values (dimension_value_id, evaluation_id, subject_type, subject_id, dimension_key, state, severity, direction, horizon, top_features_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(hashOf({ evaluation_id, key: d.key }), evaluation_id, e.subject_type, e.subject_id, d.key, d.state,
      Number.isInteger(d.severity) ? d.severity : null, d.direction, d.horizon, canonicalJson(d.top_features || []), e.as_of)),
  ]);
  return { evaluation_id, output_hash, inserted: true };
}

/**
 * The full chain for one evaluation, in one query: features with their
 * windows, ages, missingness and disagreement; each feature's observations
 * with sources and timestamps; the resolved weights; the dimension values.
 *
 * `published_only` (#185): refuse (evaluation_not_published) an evaluation
 * that no published snapshot item names, such as a shadow evaluation. Any
 * reader that serves a chain by evaluation id passes it. It is off by default
 * because publication builds each item's evidence links from the chain before
 * the item is written.
 */
export async function lineageChain(db, evaluation_id, { published_only = false } = {}) {
  if (published_only) {
    const pub = await db.prepare(
      "SELECT 1 FROM risk_snapshot_items i JOIN risk_snapshots s ON s.snapshot_id = i.snapshot_id WHERE i.evaluation_id = ? AND s.state = 'published' LIMIT 1",
    ).bind(evaluation_id).first();
    if (!pub) throw new LineageError('evaluation_not_published', evaluation_id);
  }
  const { results } = await db.prepare(
    `SELECT e.evaluation_id, e.version_id, e.params_hash, e.as_of, e.status AS evaluation_status, e.resolved_weights_json,
            e.coverage_json, e.abstention_reason, e.output_json,
            f.feature_id, f.feature_key, f.definition_version, f.value_text AS feature_value, f.unit AS feature_unit, f.status AS feature_status,
            f.window_start, f.window_end, f.sampling_json, f.age_seconds, f.computed_at AS feature_computed_at, f.missingness_json, f.disagreement_json,
            o.observation_id, o.metric_key, o.value_text AS observation_value, o.status AS observation_status,
            o.source_id, o.source_class, o.observed_at, o.ingested_at, o.raw_pointer, o.raw_hash
     FROM model_evaluations e
     LEFT JOIN evaluation_inputs ei ON ei.evaluation_id = e.evaluation_id
     LEFT JOIN features f ON f.feature_id = ei.feature_id
     LEFT JOIN feature_inputs fi ON fi.feature_id = f.feature_id
     LEFT JOIN observations o ON o.observation_id = fi.observation_id
     WHERE e.evaluation_id = ?
     ORDER BY f.feature_key, o.source_id, o.observed_at`,
  ).bind(evaluation_id).all();
  if (!results.length) return null;
  const r0 = results[0];
  const features = new Map();
  for (const r of results) {
    if (!r.feature_id) continue;
    if (!features.has(r.feature_id)) {
      features.set(r.feature_id, {
        feature_id: r.feature_id, feature_key: r.feature_key, definition_version: r.definition_version,
        value_text: r.feature_value, unit: r.feature_unit, status: r.feature_status,
        window: { start: r.window_start, end: r.window_end, sampling: JSON.parse(r.sampling_json) },
        age_seconds: r.age_seconds, computed_at: r.feature_computed_at, missingness: JSON.parse(r.missingness_json),
        disagreement: r.disagreement_json ? JSON.parse(r.disagreement_json) : null, observations: [],
      });
    }
    if (r.observation_id) {
      features.get(r.feature_id).observations.push({
        observation_id: r.observation_id, metric_key: r.metric_key, value_text: r.observation_value, status: r.observation_status,
        source_id: r.source_id, source_class: r.source_class, observed_at: r.observed_at, ingested_at: r.ingested_at,
        raw_pointer: r.raw_pointer, raw_hash: r.raw_hash,
      });
    }
  }
  const { results: dims } = await db.prepare(
    'SELECT dimension_key, state, severity, direction, horizon, top_features_json FROM dimension_values WHERE evaluation_id = ? ORDER BY dimension_key',
  ).bind(evaluation_id).all();
  return {
    evaluation_id: r0.evaluation_id, version_id: r0.version_id, params_hash: r0.params_hash, as_of: r0.as_of,
    status: r0.evaluation_status, resolved_weights: JSON.parse(r0.resolved_weights_json), coverage: JSON.parse(r0.coverage_json),
    abstention_reason: r0.abstention_reason, output: JSON.parse(r0.output_json),
    features: [...features.values()],
    dimensions: dims.map(({ top_features_json, ...d }) => ({ ...d, top_features: JSON.parse(top_features_json) })),
  };
}
