/**
 * First risk snapshot over a mixed-class cohort, and its reconstruction (#183).
 *
 *  - protocolTokenFeatureEvaluator: the #179 evaluator for the protocol-token
 *    family. It reads stored scalar features (lineage, #175), rebuilds the
 *    minimal dossier the class model reads, and calls the #188 evaluator, so
 *    publication and reconstruction run the same code. Parameters come from
 *    the registered version (`params.class_params`), never from constants.
 *  - cohortOutcomes: exactly one outcome per member, counted, with a check that
 *    no member was evaluated by a model for another class.
 *  - evidenceExport / recomputeFromExport: what an independent reviewer gets
 *    (published item, input features, version parameters, card reference) and
 *    a recompute that needs only that export, no database.
 *
 *  - coverageContext: the publication context built from a subject's
 *    coverage record (#182, risk-features.js subjectCoverage), so the job
 *    reads coverage instead of a caller-supplied constant.
 *  - snapshotArchiveDeliveries: the inputs of a published snapshot as #245
 *    archive deliveries, for the point-in-time archive from the first publication.
 *
 * Feature keys are the collector outputs named in docs/models/evidence-manifest.json (#182).
 */
import { applyContradictions } from './evidence.js';
import { evaluateProtocolToken } from './class-protocol-token.js';
import { decide } from './asset-bands.js';
import { canonicalJson, paramsHash } from './model-registry.js';
import { lineageChain } from './lineage.js';
import { applyOverrides, overrideExportFields } from './overrides.js';
import { exclusionFacts } from './class-gate.js';
import { FEATURE_CONTRACTS } from './risk-features.js';
import { withholdingBasis, withholdingReason } from './snapshot.js';

/** Scalar features the protocol-token adapter reads. Absent feature → that input is missing. */
export const PT_FEATURES = Object.freeze({
  'pt.circulating_supply': 'token units',
  'pt.circulating_sources': 'count',
  'pt.circulating_spread': 'fraction',
  'pt.unlock_share_in_horizon': 'fraction of circulating',
  'pt.mint_authority': 'code 0 none, 1 capped, 2 uncapped',
  'pt.controls_immutable': '1 verified immutable, 0 has controls',
  'pt.controls_eoa_upgrade': '1 EOA holds upgrade, 0 not',
  'pt.controls_min_delay_seconds': 'seconds',
  'pt.treasury_own_share': 'fraction',
  'pt.incident_review_age_days': 'days',
  'pt.incidents_in_lookback': 'count',
  'pt.incidents_unremediated': 'count',
  'pt.liq_ref_cost_bps': 'basis points at the reference ladder size',
  'pt.liq_ref_insufficient_depth': '1 reference size not fillable',
  'pt.liq_pol_share': 'fraction',
  'pt.liq_venue_coverage': 'count',
});
const MINT = ['none', 'capped', 'uncapped'];
const DAY = 86400000;

/** Evidence time of a stored feature row (DB row, lineage chain or export shape). */
export const evidenceTime = (r) => r.window_end ?? r.window?.end ?? r.computed_at;

/** Dossier sections each protocol-token factor fills. */
const FACTOR_SECTIONS = Object.freeze({ supply_unlocks: [], governance_controls: ['controls'], treasury: ['treasury'], exploit_history: ['incidents'], realizable_liquidity: ['liquidity'] });

/**
 * Factors with a contracted feature row that carries no usable value, unless a
 * sibling feature makes it not applicable (FEATURE_CONTRACTS required_unless).
 * Reads only feature_key, value_text and status, which every reconstruction path keeps.
 */
export function uncoveredFactors(rows, values = {}) {
  const out = new Set();
  for (const r of rows) {
    const k = FEATURE_CONTRACTS[r.feature_key];
    if (!k || (r.value_text != null && r.status !== 'unavailable')) continue;
    const excused = k.required_unless && Object.entries(k.required_unless).every(([key, v]) => values[key] === Number(v));
    if (!excused) out.add(k.factor);
  }
  return [...out].sort();
}

/** Build the dossier the #188 evaluator reads from stored features. Missing features stay missing. */
export function dossierFromFeatures(rows, { subject_id, protocol_id, reference_notional }) {
  const f = {}, at = {};
  // Evidence time is the end of the observation window, not when the feature was computed:
  // recomputing a month-old observation today must not make it look fresh (S05-013).
  for (const r of rows) if (r.value_text != null && r.status !== 'unavailable') { f[r.feature_key] = Number(r.value_text); at[r.feature_key] = evidenceTime(r); }
  const times = Object.values(at).sort();
  const as_of = times[times.length - 1] || null;
  const src = (k) => ({ source: `feature:${k}`, as_of: at[k] });
  const has = (...ks) => ks.every((k) => k in f);
  const d = { subject_id, protocol_id, labels: { class: 'protocol_token', design: 'standard' }, supply_verifiable: true, supply: {} };
  if (has('pt.circulating_supply', 'pt.circulating_sources', 'pt.circulating_spread')) {
    const c = f['pt.circulating_supply'];
    d.supply.observations = f['pt.circulating_sources'] >= 2
      ? [{ ...src('pt.circulating_supply'), circulating: c }, { ...src('pt.circulating_supply'), source: 'feature:pt.circulating_supply#2', circulating: c * (1 + f['pt.circulating_spread']) }]
      : [{ ...src('pt.circulating_supply'), circulating: c }];
  }
  if (has('pt.unlock_share_in_horizon', 'pt.circulating_supply')) {
    const share = f['pt.unlock_share_in_horizon'];
    d.supply.unlocks = share > 0
      ? { ...src('pt.unlock_share_in_horizon'), state: 'scheduled', schedule: [{ t: new Date(Date.parse(as_of) + DAY).toISOString(), amount: share * f['pt.circulating_supply'] }] }
      : { ...src('pt.unlock_share_in_horizon'), state: 'none_verified', schedule: [] };
  }
  if (has('pt.mint_authority')) d.supply.mint = { ...src('pt.mint_authority'), authority: MINT[f['pt.mint_authority']] };
  if (has('pt.controls_immutable') && f['pt.controls_immutable'] === 1) d.controls = { ...src('pt.controls_immutable'), state: 'not_applicable' };
  else if (has('pt.controls_immutable', 'pt.controls_eoa_upgrade', 'pt.controls_min_delay_seconds')) {
    d.controls = { ...src('pt.controls_min_delay_seconds'), state: 'assessed', min_change_delay_seconds: f['pt.controls_min_delay_seconds'], eoa_controlled_facets: f['pt.controls_eoa_upgrade'] ? ['upgrade'] : [] };
  }
  if (has('pt.treasury_own_share')) d.treasury = { ...src('pt.treasury_own_share'), disclosed: true, own_token_share: f['pt.treasury_own_share'] };
  if (has('pt.incident_review_age_days', 'pt.incidents_in_lookback', 'pt.incidents_unremediated')) {
    const n = f['pt.incidents_in_lookback'], u = f['pt.incidents_unremediated'];
    d.incidents = { source: 'feature:pt.incidents', reviewed_as_of: new Date(Date.parse(at['pt.incident_review_age_days']) - f['pt.incident_review_age_days'] * DAY).toISOString(),
      items: Array.from({ length: n }, (_, i) => ({ date: new Date(Date.parse(as_of) - DAY).toISOString(), source: 'feature:pt.incidents', remediated: i >= u })) };
  }
  if (has('pt.liq_venue_coverage') && (has('pt.liq_ref_cost_bps') || f['pt.liq_ref_insufficient_depth'] === 1)) {
    const step = f['pt.liq_ref_insufficient_depth'] === 1 ? { notional: reference_notional, state: 'insufficient_depth' } : { notional: reference_notional, state: 'assessed', best_cost_bps: f['pt.liq_ref_cost_bps'] };
    d.liquidity = { source: 'feature:pt.liq', as_of: at['pt.liq_venue_coverage'], state: 'assessed', venue_coverage: f['pt.liq_venue_coverage'], protocol_owned_share: f['pt.liq_pol_share'], steps: [step] };
  }
  // Coverage gate (#182): a contracted feature stored without a value (the coverage
  // rules did not count its input: missing, unavailable, licence_missing, budget_unset,
  // stale, read_unpublished) removes its whole factor, so a partly covered factor is
  // never assessed from the inputs that remain. Absent rows keep the earlier behaviour.
  const uncovered = uncoveredFactors(rows, f);
  for (const factor of uncovered) for (const k of FACTOR_SECTIONS[factor] || []) delete d[k];
  if (uncovered.includes('supply_unlocks')) d.supply = {};
  return { dossier: d, as_of, uncovered_factors: uncovered };
}

/**
 * #179 evaluator for the protocol-token family: (params, features) → dimensions.
 * The evaluation time is the latest feature time, so publication and
 * reconstruction from the same features agree.
 */
export function protocolTokenFeatureEvaluator(params, features) {
  const id = features[0]?.subject_id;
  const { dossier, as_of } = dossierFromFeatures(features, { subject_id: id, protocol_id: `protocol_of:${id}`, reference_notional: params.class_params.liquidity.reference_notional });
  if (!as_of) return params.dimensions.required.map((key) => ({ key, state: 'insufficient' }));
  const ev = evaluateProtocolToken(dossier, params.class_params, { as_of });
  return ev.dimensions.map((x) => ({ key: x.key, state: x.state, severity: x.severity, as_of: x.as_of }));
}

/**
 * Default evaluator registry for snapshot reconstruction (#179), keyed by
 * model family id. The snapshot read handler uses it when no registry is
 * passed. A family absent here answers `evaluator_unavailable` (HTTP 503),
 * never a thrown error. Only families whose evaluator reads stored features
 * are listed; the protocol-token family is the only one today.
 */
export const SNAPSHOT_EVALUATORS = Object.freeze({ 'protocol-token-risk': protocolTokenFeatureEvaluator });

/**
 * One outcome per member; counts; members rated by another class's model are reported.
 * `versionClass` maps the public `model_version` ("family@version") to its class label.
 */
export function cohortOutcomes(snapshot, classOf, versionClass) {
  const counts = {};
  const outcomes = snapshot.items.map((it) => {
    const outcome = it.state === 'rated' ? 'rated' : `withheld:${it.reasons?.[0] || 'unknown'}`;
    counts[outcome] = (counts[outcome] || 0) + 1;
    return { subject_id: it.subject?.id ?? it.subject_id, outcome, version_class: versionClass[it.model_version] };
  });
  const crossClass = outcomes.filter((o) => o.outcome === 'rated' && o.version_class !== classOf[o.subject_id]);
  return { outcomes, counts, members: outcomes.length, distinct_members: new Set(outcomes.map((o) => o.subject_id)).size, cross_class_ratings: crossClass };
}

/**
 * Content digest of an input feature set: sha256 over the canonical, key-sorted
 * (feature_key, value_text, status, computed_at) rows. The database path and the
 * export path hash the same rows, so a reviewer can tell they rebuilt the same input.
 * An unavailable input is part of the digest, so it is distinct from an absent one.
 */
export function inputDigest(features) {
  const rows = features.map((f) => ({ feature_key: f.feature_key, value_text: f.value_text ?? null, status: f.status, computed_at: f.computed_at, window_end: evidenceTime(f) }))
    .sort((a, b) => (a.feature_key < b.feature_key ? -1 : a.feature_key > b.feature_key ? 1 : a.computed_at < b.computed_at ? -1 : 1));
  return paramsHash(rows);
}

/** The export a reviewer receives for one item: published item, input features, parameters, card. */
export async function evidenceExport(db, snapshot_id, subject_type, subject_id) {
  const row = await db.prepare('SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = ? AND subject_id = ?').bind(snapshot_id, subject_type, subject_id).first();
  if (!row) return null;
  const stored = JSON.parse(row.item_json);
  const v = await db.prepare('SELECT family_id, version, class_label, params_json, card_ref FROM model_versions WHERE version_id = ?').bind(row.version_id).first();
  const chain = row.evaluation_id ? await lineageChain(db, row.evaluation_id, { published_only: true }) : null;
  const overrides = stored.overrides || [];
  // Withheld before evaluation (#183): the registry facts as of the as-of, so the
  // recompute re-derives the reason instead of copying the published one.
  const withholding = row.evaluation_id ? null : await withholdingBasis(db, row, stored);
  return {
    snapshot_id, subject_type, subject_id,
    ...(withholding ? { withholding } : {}),
    published: { state: stored.state, reasons: stored.reasons, overall: stored.overall, dimensions: stored.dimensions },
    decision_inputs: stored.decision_inputs,
    // Overrides in force at publication (#184, #525): the stored markers, which the recompute re-applies,
    // and the marker, reason code, expiry and condition fields every export row carries.
    overrides, ...overrideExportFields({ as_of: row.as_of, overrides }),
    ...(stored.counterevidence ? { counterevidence: stored.counterevidence } : {}),
    model: { family_id: v.family_id, version: v.version, class_label: v.class_label, card_ref: v.card_ref, params: JSON.parse(v.params_json) },
    features: chain ? chain.features.map((f) => ({ feature_key: f.feature_key, value_text: f.value_text, status: f.status, computed_at: f.computed_at, window_end: f.window.end, subject_id,
      // Evidence behind each value (#183): which observations, from which source, when, and why an input did not count.
      feature_id: f.feature_id, unit: f.unit, definition_version: f.definition_version, window_start: f.window.start, missingness: f.missingness,
      observations: f.observations.map((o) => ({ observation_id: o.observation_id, metric_key: o.metric_key, value_text: o.value_text, status: o.status, source_id: o.source_id,
        source_class: o.source_class, observed_at: o.observed_at, ingested_at: o.ingested_at, raw_pointer: o.raw_pointer, raw_hash: o.raw_hash })) })) : [],
  };
}

/**
 * Publication context from a coverage record (risk-features.js subjectCoverage):
 * coverage is the share of the class's card factors whose inputs are all
 * counted; sources is the number of distinct sources counted. `history_days`
 * is not derived from evidence yet and must be supplied; null never passes the
 * onboarding threshold. The record travels with the context for the packet.
 * `evaluation` is the class module's result for the subject: it says whether an
 * exclusion on the card applies (#186). Without it the subject is excluded.
 */
export function coverageContext(record, { class_label, history_days = null, evaluation = null }) {
  const states = Object.values(record?.factors || {});
  const present = states.filter((x) => x === 'present').length;
  return { class: class_label, coverage: states.length ? present / states.length : 0, sources: (record?.counted_sources || []).length, history_days,
    facts: exclusionFacts(evaluation), coverage_record: record || null };
}

/**
 * #245 deliveries for the inputs of one published snapshot: every observation
 * behind every evaluated item, with its storage class from the licence class
 * of its envelope (licenceClassFor(licence_id) → synthetic | … | unknown).
 * Not-counted observations are delivered too (status and reason kept), so the
 * archive shows what the run saw. Shape: validation/lib/pit-archive.js admitObservation.
 */
export async function snapshotArchiveDeliveries(db, snapshot_id, { storageClassFor }) {
  const { results } = await db.prepare('SELECT evaluation_id FROM risk_snapshot_items WHERE snapshot_id = ? AND evaluation_id IS NOT NULL ORDER BY subject_type, subject_id').bind(snapshot_id).all();
  const seen = new Set(), out = [];
  for (const { evaluation_id } of results) {
    const chain = await lineageChain(db, evaluation_id);
    for (const f of chain?.features || []) for (const o of f.observations) {
      if (seen.has(o.observation_id)) continue;
      seen.add(o.observation_id);
      const row = await db.prepare('SELECT subject_id, unit, envelope_json FROM observations WHERE observation_id = ?').bind(o.observation_id).first();
      const env = JSON.parse(row.envelope_json);
      const status = o.status === 'stale' ? 'observed' : o.status;
      out.push({ kind: 'observation', subject_id: row.subject_id.replace(/^[a-z_]+:/, ''), source: o.source_id, dataset: o.metric_key, observed_at: o.observed_at,
        effective_date: o.observed_at.slice(0, 10), unit: row.unit, value: o.value_text, status,
        ...(status === 'observed' || status === 'observed_zero' ? {} : { reason: `collector_${status}` }),
        storage_class: storageClassFor(env.licence_id), ingested_at: o.ingested_at });
    }
  }
  return out.sort((a, b) => (a.subject_id + a.dataset + a.source + a.observed_at + a.ingested_at < b.subject_id + b.dataset + b.source + b.observed_at + b.ingested_at ? -1 : 1));
}

/**
 * Recompute from the export alone (no database). Returns { equal, recomputed, missing_inputs }.
 * An item withheld before evaluation is re-derived from the export's `withholding`
 * basis (version subject types, active version and gate state as of the as-of).
 * An export without that basis is not reconstructed: `equal` is false and the
 * reason is `withholding_basis_missing`. Echoing the published outcome would
 * accept any content (#183).
 */
export function recomputeFromExport(exp, evaluator) {
  if (!exp.decision_inputs) {
    if (!exp.withholding) return { equal: false, reason: 'withholding_basis_missing', missing_inputs: [], recomputed: null };
    const reason = withholdingReason(exp.withholding);
    const rec = reason ? { state: 'withheld', reasons: [reason] } : null;
    return { equal: !!rec && exp.published.state === 'withheld' && reason === (exp.published.reasons?.[0] ?? null),
      reason: 'withheld_before_evaluation', basis: 'export_withholding', missing_inputs: [], recomputed: rec };
  }
  // A cap_dimension override in force at publication is re-applied from its marker, as reconstruct() does.
  const dims = applyContradictions(applyOverrides(evaluator(exp.model.params, exp.features), (exp.overrides || []).filter((m) => m.kind === 'cap_dimension')).dims, exp.counterevidence);
  const inputs = { ...exp.decision_inputs, dimensions: dims.map((d) => ({ key: d.key, state: d.state, severity: d.severity ?? null, as_of: d.as_of || null })) };
  const r = decide(inputs, exp.model.params);
  const rec = { state: r.state, overall: r.overall, dimensions: r.dimensions, reasons: r.reasons };
  return {
    equal: canonicalJson(rec) === canonicalJson(exp.published), recomputed: rec,
    missing_inputs: r.dimensions.filter((d) => d.state !== 'assessed').map((d) => `${d.key}:${d.state}`),
  };
}
