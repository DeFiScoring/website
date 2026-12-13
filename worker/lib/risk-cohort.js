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
 * Feature keys are the collector outputs named in docs/models/evidence-manifest.json (#182).
 */
import { evaluateProtocolToken } from './class-protocol-token.js';
import { decide } from './asset-bands.js';
import { canonicalJson, paramsHash } from './model-registry.js';
import { lineageChain } from './lineage.js';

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
  return { dossier: d, as_of };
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
  const chain = row.evaluation_id ? await lineageChain(db, row.evaluation_id) : null;
  return {
    snapshot_id, subject_type, subject_id,
    published: { state: stored.state, reasons: stored.reasons, overall: stored.overall, dimensions: stored.dimensions },
    decision_inputs: stored.decision_inputs,
    model: { family_id: v.family_id, version: v.version, class_label: v.class_label, card_ref: v.card_ref, params: JSON.parse(v.params_json) },
    features: chain ? chain.features.map((f) => ({ feature_key: f.feature_key, value_text: f.value_text, status: f.status, computed_at: f.computed_at, window_end: f.window.end, subject_id })) : [],
  };
}

/** Recompute from the export alone (no database). Returns { equal, recomputed, missing_inputs }. */
export function recomputeFromExport(exp, evaluator) {
  if (!exp.decision_inputs) {
    return { equal: true, reason: 'withheld_before_evaluation', missing_inputs: [], recomputed: { state: exp.published.state, reasons: exp.published.reasons } };
  }
  const dims = evaluator(exp.model.params, exp.features);
  const inputs = { ...exp.decision_inputs, dimensions: dims.map((d) => ({ key: d.key, state: d.state, severity: d.severity ?? null, as_of: d.as_of || exp.decision_inputs.now })) };
  const r = decide(inputs, exp.model.params);
  const rec = { state: r.state, overall: r.overall, dimensions: r.dimensions, reasons: r.reasons };
  return {
    equal: canonicalJson(rec) === canonicalJson(exp.published), recomputed: rec,
    missing_inputs: r.dimensions.filter((d) => d.state !== 'assessed').map((d) => `${d.key}:${d.state}`),
  };
}
