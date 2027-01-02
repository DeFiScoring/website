/* Immutable published risk snapshots and the reconstruct path (#179).
 *
 * Library over migrations/0021_risk_snapshots.sql.
 *
 * runPublicationJob(): for each cohort subject, resolve the class's model
 * version (#176), check class readiness (#186), read stored features as of the
 * run (#175), evaluate dimensions with the version's evaluator, apply bands and
 * abstention (#178), record the evaluation, then hand the items to
 * publishCohort().
 *
 * publishCohort(): validates completeness and consistency against the stored
 * evaluations. Only a valid cohort is written: the snapshot row, its items and
 * the pointer event that makes it current go in one batch. An invalid run is
 * recorded as `failed` and the previous snapshot stays current, reported with
 * its age. Ids are content hashes, so rerunning the same inputs yields the
 * same snapshot and no new rows.
 *
 * reconstruct(): re-reads the lineage chain of a published item, recomputes
 * its dimension values with the same evaluator and parameters, re-applies
 * decide(), and compares with what was published. An item withheld before
 * any evaluation has nothing to recompute: it answers equal:null with the
 * withholding reason re-derived from the registry as of the snapshot.
 *
 * Pointer: a new snapshot becomes current only when its as-of is not older
 * than the current snapshot's; the pointer event is a compare-and-swap
 * against the pointer read before the batch. Re-running a published
 * snapshot never moves the pointer. Moving it back (rollback) is
 * repointCurrent(), with a reason and an actor role.
 *
 * Archive (#245): with `archive` ({ admit, storageClassFor, options }), the
 * snapshot's inputs are written to the point-in-time archive in the same
 * batch. Once the archive is open, a run without it is recorded as failed.
 *
 * Readers recompute every item hash and the content hash and compare the
 * item count with the recorded coverage; a mismatch is `integrity_error` and
 * no item is served.
 */

import { canonicalJson, paramsHash as hashOf, resolveForEvaluation, LOOKUP_TO_REASON, INTEGRITY_LOOKUP_STATUSES } from './model-registry.js';
import { classReadiness, exclusionFor } from './class-gate.js';
import { decide, REASON_CODES, ABSENT_LABEL, ABSTENTION_CONTRACT_VERSION } from './asset-bands.js';
import { contradictionsAsOf, applyContradictions } from './evidence.js';
import { recordEvaluation, lineageChain, resolvedWeightsFor } from './lineage.js';
import { assertRevisionKind, revisionKindStatement } from './model-history.js';
import { activeOverrides, applyOverrides, conditionSummary } from './overrides.js';
import { archiveOpening, snapshotArchiveStatements } from './pit-archive-store.js';

export class SnapshotError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const subjKey = (s) => `${s.subject_type}|${s.subject_id}`;
export const itemPath = (snapshot_id, s) => `/api/v1/snapshots/${snapshot_id}/items/${encodeURIComponent(s.subject_type)}/${encodeURIComponent(s.subject_id)}`;

/** Latest non-superseded features for a subject computed at or before as_of. */
export async function featuresAsOf(db, { subject_type, subject_id }, as_of) {
  const { results } = await db.prepare(
    `SELECT * FROM features f
     WHERE subject_type = ? AND subject_id = ? AND computed_at <= ?
       AND NOT EXISTS (SELECT 1 FROM features n WHERE n.supersedes_id = f.feature_id AND n.computed_at <= ?)
       AND NOT EXISTS (SELECT 1 FROM features l WHERE l.subject_type = f.subject_type AND l.subject_id = f.subject_id
                         AND l.feature_key = f.feature_key AND l.computed_at <= ? AND l.computed_at > f.computed_at)
     ORDER BY feature_key`,
  ).bind(subject_type, subject_id, as_of, as_of, as_of).all();
  return results;
}

function coverageSummary(items) {
  const c = { subjects: items.length, rated: 0, partially_assessed: 0, withheld: 0, pending_review: 0, not_applicable: 0, reasons: {} };
  for (const it of items) {
    c[it.state]++;
    const primary = it.item.reasons?.[0];
    if (primary) c.reasons[primary] = (c.reasons[primary] || 0) + 1;
  }
  return c;
}

/**
 * The band an item is held against for hysteresis (#178, #250): the subject's
 * band in the cohort's previous published snapshot. Null, so the band comes
 * from the table alone, when the version has no hysteresis, there is no
 * previous item, it was not rated, or another version rated it (a new version
 * has its own cut-offs, so its first band is never held to the old one's).
 */
export function previousBand(prev, version_id, params) {
  if (!(params?.hysteresis > 0) || !prev || prev.version_id !== version_id || prev.item.state !== 'rated') return null;
  return prev.item.overall?.band ?? null;
}

/** What decide() reads of each dimension. #178: an undated one stays undated; it reads as stale, never as fresh at publication time. */
const dimensionInputs = (dims) => dims.map((d) => ({ key: d.key, state: d.state, severity: d.severity ?? null, as_of: d.as_of || null }));

/**
 * Evaluate one cohort and publish it. `evaluators[family_id](params, features)`
 * returns [{ key, state, severity?, top_features? }]; `contextFor(subject)`
 * returns { class, coverage, sources, history_days, excluded_by?, tombstoned?, override? }.
 */
/**
 * Evaluate one subject under one parameter document without recording it.
 * Shared by the publication job, reconstruction and shadow runs (#185).
 */
export function decideFor({ params, features, evaluator, subject, ctx, class_label, as_of, gate_passed, state, overrides = [], contradictions = [], prev_band = null }) {
  const applied = applyOverrides(evaluator(params, features), overrides);
  const dims = applied.dims;
  // #184: an unresolved material contradiction. Only the published decision is held to it.
  const shown = applyContradictions(dims, contradictions);
  const counterevidence = contradictions.filter((m) => dims.some((d, i) => d.key === m.dimension && shown[i] !== d));
  const model = { subject_types: [subject.subject_type], classes: [class_label], gate_passed, state };
  const decision_inputs = {
    now: as_of, subject: { type: subject.subject_type, class: ctx.class, excluded_by: ctx.excluded_by || null,
      // Only when an exclusion names its reason code (#186), so inputs without one stay byte-identical.
      ...(ctx.exclusion_reason != null ? { exclusion_reason: ctx.exclusion_reason } : {}), tombstoned: !!ctx.tombstoned },
    model, override: ctx.override || applied.decisionOverride, coverage: ctx.coverage, sources: ctx.sources, history_days: ctx.history_days,
    dimensions: dimensionInputs(dims),
    // Only when a band is held against (#250), so inputs without one stay byte-identical.
    ...(prev_band ? { prev_band } : {}),
    // Only when a cap is in force (#525). A snapshot published before this key keeps its arithmetic.
    ...(applied.floor !== null ? { override_floor: applied.floor } : {}),
  };
  // The evaluation is a function of the version and its features alone, so it keeps the band
  // the table gives. Only the published decision is held to the previous band and to contradicting evidence.
  if (counterevidence.length) decision_inputs.dimensions = dimensionInputs(shown);
  const decision = decide(decision_inputs, params);
  const evaluated = prev_band || counterevidence.length ? decide({ ...decision_inputs, dimensions: dimensionInputs(dims), prev_band: null }, params) : decision;
  return { dims, decision, decision_inputs, evaluated, evaluated_overall: evaluated.overall, override_markers: applied.markers, counterevidence };
}

/**
 * `canary` (#185): { version_id, subject_ids } — those subjects are evaluated
 * with the canary version and marked `model_role: 'canary'`; the rest stay on
 * the active version. After a promotion or a rollback (#185), an item whose
 * label under the active version differs from the label the replaced version
 * gives on the same features carries `attribution: { kind: 'model_change',
 * cause, previous_version_id, previous_label, comparable }`. `cause` is
 * `promotion` or `rollback` (then previous_version_id is the withdrawn version);
 * `comparable` is false when either side is not rated (no band to compare),
 * so a model-caused withholding or first rating is attributed but never read
 * as a band move.
 *
 * Otherwise (S05-088) the item is compared with the cohort's latest snapshot before this as-of,
 * under the same model version: a band move with both sides rated is `input_change`; a change into or
 * out of a data-availability withholding (below_onboarding_threshold, required_dimension_insufficient,
 * sources_in_conflict, input_stale) is `coverage_change`. Both name previous_snapshot_id and
 * previous_label; only `input_change` is comparable. A model attribution takes precedence.
 *
 * Mixed-class cohorts (#183): pass `familyFor(class_label)` instead of a single
 * family. Each subject is then evaluated only by its own class's family, and a
 * class without a ready version is withheld with `class_model_not_ready`,
 * never rated by another class's model. Without `familyFor` the behaviour is
 * unchanged.
 *
 * A revision (`revision_of`) also needs `revision_reason` and `revision`, see publishRevision.
 */
export async function runPublicationJob(db, { cohort_id, family_id, class_label, familyFor = null, subjects, as_of, published_at, evaluators, contextFor, revision_of = null, revision_reason = null, revision = null, canary = null, archive = null }) {
  // Readiness and the promoted-from version, per class (one class unless familyFor is given).
  const perClass = new Map();
  const classState = async (cls) => {
    if (perClass.has(cls)) return perClass.get(cls);
    const readiness = await classReadiness(db, cls);
    // The change that made this version active: its latest restoring rollback, else its promotion.
    const rolledBack = readiness.version_id
      ? await db.prepare('SELECT withdrawn_version_id FROM model_rollbacks WHERE restored_version_id = ? ORDER BY rollback_id DESC LIMIT 1').bind(readiness.version_id).first()
      : null;
    const promotion = readiness.version_id && !rolledBack
      ? await db.prepare('SELECT previous_version_id FROM model_promotions WHERE version_id = ?').bind(readiness.version_id).first()
      : null;
    const replaced = rolledBack ? { id: rolledBack.withdrawn_version_id, cause: 'rollback' }
      : promotion?.previous_version_id ? { id: promotion.previous_version_id, cause: 'promotion' } : null;
    let previous = null;
    if (replaced) {
      const pv = await db.prepare('SELECT params_json FROM model_versions WHERE version_id = ?').bind(replaced.id).first();
      previous = { version_id: replaced.id, cause: replaced.cause, params: JSON.parse(pv.params_json) };
    }
    perClass.set(cls, { readiness, previous });
    return perClass.get(cls);
  };
  // #179: a snapshot states what was known at its as-of, so both times must be readable and in that order.
  if (!Number.isFinite(Date.parse(as_of)) || !/^\d{4}-\d{2}-\d{2}T/.test(String(as_of))) throw new SnapshotError('as_of_invalid', String(as_of));
  if (!(Date.parse(published_at) >= Date.parse(as_of))) throw new SnapshotError('published_before_as_of', `${published_at} < ${as_of}`);
  // #185: a canary publication evaluates exactly the recorded plan's subjects, all of them in this cohort run.
  if (canary) {
    const plan = await db.prepare('SELECT subjects_json FROM model_canary_plans WHERE version_id = ? ORDER BY plan_id DESC LIMIT 1').bind(canary.version_id).first();
    const planned = plan ? JSON.parse(plan.subjects_json).slice().sort() : null;
    const given = [...new Set(canary.subject_ids || [])].sort();
    const inRun = new Set(subjects.map((s) => s.subject_id));
    if (!planned || canonicalJson(planned) !== canonicalJson(given) || planned.some((id) => !inRun.has(id))) {
      throw new SnapshotError('canary_plan_mismatch', plan ? `${canary.version_id}: subjects differ from the recorded canary plan` : `${canary.version_id}: no canary plan recorded`);
    }
  }
  const canaryIds = new Set(canary ? canary.subject_ids : []);
  // The cohort's latest published snapshot strictly before this as-of (a revision of it wins), for input and
  // coverage attribution (S05-088). Not the current pointer: a re-run at an earlier cutoff must not see later snapshots.
  // A revision compares with the same prior as its original (same as-of), so an unchanged input keeps its attribution (S05-N43).
  const priorPtr = cohort_id
    ? await db.prepare("SELECT snapshot_id FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND as_of < ? ORDER BY as_of DESC, published_at DESC, rowid DESC LIMIT 1").bind(cohort_id, as_of).first()
    : null;
  const prior = new Map();
  if (priorPtr) {
    const { results } = await db.prepare('SELECT subject_type, subject_id, version_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(priorPtr.snapshot_id).all();
    for (const r of results) prior.set(`${r.subject_type}|${r.subject_id}`, { version_id: r.version_id, item: JSON.parse(r.item_json) });
  }
  const items = [];
  const integrity_alerts = [];
  for (const s of subjects) {
    const ctx0 = await contextFor(s);
    const fam = familyFor ? familyFor(ctx0.class) : family_id;
    const cls = familyFor ? ctx0.class : class_label;
    if (!fam) throw new SnapshotError('class_has_no_family', ctx0.class);
    const { readiness, previous } = await classState(cls);
    const onCanary = canaryIds.has(s.subject_id);
    const lookup = await resolveForEvaluation(db, onCanary
      ? { version_id: canary.version_id, class_label: ctx0.class, subject_type: s.subject_type }
      : readiness.version_id
        ? { version_id: readiness.version_id, class_label: ctx0.class, subject_type: s.subject_type }
        : { family_id: fam, class_label: ctx0.class, subject_type: s.subject_type });
    // No usable version: the item is withheld against the newest registered version of the family.
    if (lookup.status !== 'found') {
      const latest = await db.prepare('SELECT version_id FROM model_versions WHERE family_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').bind(fam).first();
      if (!latest) throw new SnapshotError('family_has_no_versions', fam);
      const reason = LOOKUP_TO_REASON[lookup.status] || 'class_model_not_ready';
      if (INTEGRITY_LOOKUP_STATUSES.includes(lookup.status)) {
        integrity_alerts.push({ kind: lookup.status, subject_type: s.subject_type, subject_id: s.subject_id, version_id: lookup.version_id ?? null, withheld_as: reason });
      }
      items.push({ ...s, class_label: cls, version_id: latest.version_id, evaluation_id: null, model_role: 'active',
        decision: { state: 'withheld', reasons: [reason], overall: null, dimensions: [], label: ABSENT_LABEL }, decision_inputs: null });
      continue;
    }
    // #186: the evaluated version's stored exclusions artifact, matched on the subject's facts. It fails
    // closed (a missing fact excludes). An exclusion named by the caller's context takes precedence.
    const excl = ctx0.excluded_by ? null : await exclusionFor(db, lookup.version_id, ctx0.facts || {});
    const ctx = excl ? { ...ctx0, excluded_by: excl.excluded_by, exclusion_reason: excl.exclusion_reason } : ctx0;
    const params = lookup.params;
    const features = await featuresAsOf(db, s, as_of);
    // A canary version is evaluated as live for its subset only; it passed the gate to reach canary.
    const live = onCanary ? lookup.state === 'canary' && readiness.ready : readiness.ready;
    const overrides = await activeOverrides(db, s, as_of);
    const contradictions = await contradictionsAsOf(db, s, as_of);
    const priorItem = prior.get(`${s.subject_type}|${s.subject_id}`);
    const { dims, decision, decision_inputs, evaluated, evaluated_overall, override_markers, counterevidence } = decideFor({ params, features, evaluator: evaluators[fam], subject: s, ctx, class_label: cls, as_of,
      gate_passed: live, state: live ? 'active' : lookup.state, overrides, contradictions, prev_band: previousBand(priorItem, lookup.version_id, params) });
    let attribution = null;
    if (!onCanary && previous) {
      const before = decideFor({ params: previous.params, features, evaluator: evaluators[fam], subject: s, ctx, class_label: cls, as_of, gate_passed: true, state: 'active', overrides, contradictions,
        prev_band: previousBand(priorItem, previous.version_id, previous.params) });
      if (before.decision.label !== decision.label) {
        attribution = { kind: 'model_change', cause: previous.cause, previous_version_id: previous.version_id, previous_label: before.decision.label,
          comparable: before.decision.state === 'rated' && decision.state === 'rated' };
      }
    }
    if (!attribution && !onCanary) attribution = dataAttribution(priorItem, lookup.version_id, decision, priorPtr?.snapshot_id);
    const status = evaluationStatus(evaluated);
    const ev = await recordEvaluation(db, {
      subject_type: s.subject_type, subject_id: s.subject_id, version_id: lookup.version_id, params_hash: lookup.params_hash, as_of,
      status, abstention_reason: status === 'abstained' ? evaluated.reasons[0] : null,
      resolved_weights: resolvedWeightsFor(params),
      evaluated_at: published_at,
      confidence_level: ctx.confidence_level || null,
      coverage: evaluationCoverage(ctx),
      feature_ids: features.map((f) => f.feature_id),
      dimensions: dims.map((d) => ({ key: d.key, state: d.state, severity: d.state === 'assessed' ? d.severity : null,
        direction: 'higher_is_more_risk', horizon: params.horizon, top_features: d.top_features || [] })),
      overall: evaluated_overall,
    });
    items.push({ ...s, class_label: cls, version_id: lookup.version_id, evaluation_id: ev.evaluation_id, decision, decision_inputs,
      model_role: onCanary ? 'canary' : 'active', attribution, overrides: override_markers, counterevidence });
  }
  const result = revision_of
    ? await publishRevision(db, { revision_of, revision_reason, revision, as_of, published_at, subjects, items, archive })
    : await publishCohort(db, { cohort_id, as_of, published_at, subjects, items, archive });
  // #176: a stored version whose parameters no longer match their hash is refused (withheld) and reported.
  return integrity_alerts.length ? { ...result, integrity_alerts } : result;
}

/**
 * Evaluation status for lineage (#175/#178). A rated or pending-review
 * decision completed its evaluation (pending_review is a publication hold,
 * not an abstention code); anything else abstained under its primary code.
 */
export function evaluationStatus(decision) {
  return decision.state === 'rated' || decision.state === 'pending_review' ? 'complete' : 'abstained';
}

/**
 * Evaluation coverage (#174/#175): the value and source count, plus the
 * observed / required / missing factor lists from the coverage record when
 * the context carries one, so missingness survives the evaluation stage.
 */
export function evaluationCoverage(ctx) {
  const out = { value: ctx.coverage, sources: ctx.sources };
  const f = ctx.coverage_record?.factors;
  if (f && typeof f === 'object') {
    const keys = Object.keys(f).sort();
    out.required = keys;
    out.observed = keys.filter((k) => f[k] === 'present');
    out.missing = keys.filter((k) => f[k] !== 'present').map((k) => ({ factor: k, state: f[k] }));
  }
  return out;
}

/** Reasons that mean the data, not the model, kept an item from a rating. */
export const DATA_REASONS = Object.freeze(['below_onboarding_threshold', 'required_dimension_insufficient', 'sources_in_conflict', 'input_stale']);

/** Input or coverage attribution against the prior item under the same version (S05-088); null when none applies. */
export function dataAttribution(prev, version_id, decision, previous_snapshot_id) {
  if (!prev || prev.version_id !== version_id || prev.item.label === decision.label) return null;
  const was = prev.item.state === 'rated', is = decision.state === 'rated';
  const base = { previous_snapshot_id: previous_snapshot_id ?? null, previous_label: prev.item.label };
  if (was && is) return { kind: 'input_change', ...base, comparable: true };
  const dataReason = (r) => DATA_REASONS.includes(r?.[0]);
  if ((!was && dataReason(prev.item.reasons)) || (!is && dataReason(decision.reasons))) return { kind: 'coverage_change', ...base, comparable: false };
  return null;
}

function buildItem(it) {
  return {
    state: it.decision.state,
    reasons: it.decision.reasons,
    overall: it.decision.overall,
    dimensions: it.decision.dimensions,
    label: it.decision.label,
    ...(it.class_label ? { class_label: it.class_label } : {}),
    decision_inputs: it.decision_inputs,
    ...(it.model_role === 'canary' ? { model_role: 'canary' } : {}),
    ...(it.attribution ? { attribution: it.attribution } : {}),
    ...(it.overrides && it.overrides.length ? { overrides: it.overrides } : {}),
    ...(it.counterevidence?.length ? { counterevidence: it.counterevidence } : {}),
    // #178: the abstention vocabulary this item was decided under. Recorded on
    // newly built items only; stored items keep their item_json and item_hash.
    abstention_contract: ABSTENTION_CONTRACT_VERSION,
  };
}

/** Validate prepared items; returns a list of problems (empty = publishable). */
export async function validateCohort(db, { subjects, items, as_of }) {
  const problems = [];
  const want = new Set(subjects.map(subjKey));
  const seen = new Set();
  for (const it of items) {
    const k = subjKey(it);
    if (!want.has(k)) problems.push(`item_not_in_cohort:${k}`);
    if (seen.has(k)) problems.push(`duplicate_item:${k}`);
    seen.add(k);
    const d = it.decision;
    if (!d || !['rated', 'partially_assessed', 'withheld', 'pending_review', 'not_applicable'].includes(d.state)) { problems.push(`bad_state:${k}`); continue; }
    if (d.state === 'rated' && (!d.overall || d.overall.direction !== 'higher_is_more_risk' || !d.overall.horizon)) problems.push(`rated_without_direction_or_horizon:${k}`);
    if (['withheld', 'partially_assessed'].includes(d.state) && !REASON_CODES.includes(d.reasons?.[0])) problems.push(`withheld_without_reason:${k}`);
    if (['rated', 'partially_assessed'].includes(d.state) && !it.evaluation_id) problems.push(`rating_without_evaluation:${k}`);
    if (!it.version_id) problems.push(`no_model_version:${k}`);
    if (it.evaluation_id) {
      const ev = await db.prepare('SELECT * FROM model_evaluations WHERE evaluation_id = ?').bind(it.evaluation_id).first();
      if (!ev) { problems.push(`evaluation_missing:${k}`); continue; }
      if (ev.subject_type !== it.subject_type || ev.subject_id !== it.subject_id || ev.version_id !== it.version_id || ev.as_of !== as_of) problems.push(`evaluation_mismatch:${k}`);
      // #179: a rating names what it was computed from. An evaluation with no stored input cannot be traced or recomputed.
      if (d.state === 'rated' && !(await db.prepare('SELECT 1 FROM evaluation_inputs WHERE evaluation_id = ? LIMIT 1').bind(it.evaluation_id).first())) problems.push(`rating_without_inputs:${k}`);
      const out = JSON.parse(ev.output_json);
      const stored = Object.fromEntries(out.dimensions.map((x) => [x.key, x.severity]));
      for (const dim of d.dimensions || []) {
        if (dim.state === 'assessed' && stored[dim.key] !== dim.severity) problems.push(`dimension_disagrees_with_evaluation:${k}:${dim.key}`);
      }
    }
  }
  for (const k of want) if (!seen.has(k)) problems.push(`subject_missing:${k}`);
  return problems;
}

export async function currentPointer(db, cohort_id) {
  return db.prepare('SELECT * FROM risk_snapshot_pointer_events WHERE cohort_id = ? ORDER BY event_id DESC LIMIT 1').bind(cohort_id).first();
}

/** Validate and publish. Returns { state: 'published'|'failed', snapshot_id, created, problems? }. */
export async function publishCohort(db, { cohort_id, as_of, published_at, subjects, items, revision_of = null, revision_reason = null, revision = null, archive = null }) {
  if (revision_of) {
    if (!revision) throw new SnapshotError('revision_kind_required');
    await assertRevisionKind(db, revision);
  }
  const problems = await validateCohort(db, { subjects, items, as_of });
  if (!archive && await archiveOpening(db)) problems.push('archive_required');
  const versions = [...new Set(items.map((i) => i.version_id).filter(Boolean))].sort();
  const recordFailed = async () => {
    const failId = hashOf({ cohort_id, as_of, published_at, failed: problems });
    await db.prepare(
      `INSERT OR IGNORE INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, predecessor_id,
         revision_of, revision_reason, coverage_json, failure_json) VALUES (?,?,?,?, 'failed', ?, ?, NULL, NULL, NULL, ?, ?)`,
    ).bind(failId, cohort_id, as_of, published_at, canonicalJson(versions), hashOf(problems), canonicalJson({ subjects: subjects.length }), canonicalJson(problems)).run();
    return { state: 'failed', snapshot_id: failId, created: true, problems };
  };
  if (problems.length) return recordFailed();
  const ordered = items.slice().sort((a, b) => (subjKey(a) < subjKey(b) ? -1 : 1)).map((it) => {
    const item = buildItem(it);
    return { ...it, item, state: it.decision.state, item_hash: hashOf({ s: subjKey(it), version_id: it.version_id, evaluation_id: it.evaluation_id, item }) };
  });
  const content_hash = hashOf(ordered.map((o) => o.item_hash));
  if (revision_of) {
    // A revision must change something (S05-N43): one equal to the original
    // would mark it superseded and move the pointer without correcting anything.
    const orig = await db.prepare('SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?').bind(revision_of).first();
    if (orig && orig.content_hash === content_hash) throw new SnapshotError('revision_without_change', revision_of);
  }
  const snapshot_id = hashOf({ cohort_id, as_of, content_hash, revision_of });
  const existing = await db.prepare('SELECT * FROM risk_snapshots WHERE snapshot_id = ?').bind(snapshot_id).first();
  const cur = await currentPointer(db, cohort_id);
  // A re-run of a published snapshot is a no-op: it never moves the pointer
  // (moving it back to an older snapshot is repointCurrent, with a reason).
  if (existing) return { state: 'published', snapshot_id, created: false, content_hash, current: cur?.snapshot_id === snapshot_id };
  const curRow = cur ? await db.prepare('SELECT as_of FROM risk_snapshots WHERE snapshot_id = ?').bind(cur.snapshot_id).first() : null;
  // An older as-of (a late re-run, or a revision of a snapshot that is no
  // longer current) is published and readable but does not become current.
  const becomesCurrent = !curRow || as_of >= curRow.as_of;
  const coverage = coverageSummary(ordered);
  const evidence = new Map();
  for (const o of ordered) evidence.set(subjKey(o), await evidenceLinks(db, snapshot_id, o));
  // #245: an input the archive cannot take blocks the publication; the last complete cohort stays current.
  let archived = { entries: [], links: [] };
  if (archive) {
    try {
      archived = await snapshotArchiveStatements(db, { ...archive, snapshot_id, evaluation_ids: [...new Set(ordered.map((o) => o.evaluation_id).filter(Boolean))], recorded_at: published_at });
    } catch (e) {
      problems.push(`archive_write_failed:${e.code || 'error'}`);
      return recordFailed();
    }
  }
  const stmts = [
    ...archived.entries,
    db.prepare(
      `INSERT INTO risk_snapshots (snapshot_id, cohort_id, as_of, published_at, state, model_versions_json, content_hash, predecessor_id,
         revision_of, revision_reason, coverage_json, failure_json) VALUES (?,?,?,?, 'published', ?,?,?,?,?,?, NULL)`,
    ).bind(snapshot_id, cohort_id, as_of, published_at, canonicalJson(versions), content_hash, cur ? cur.snapshot_id : null,
      revision_of, revision_reason, canonicalJson(coverage)),
    ...ordered.map((o) => db.prepare(
      `INSERT INTO risk_snapshot_items (snapshot_id, subject_type, subject_id, evaluation_id, version_id, as_of, state, item_json, evidence_json, item_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).bind(snapshot_id, o.subject_type, o.subject_id, o.evaluation_id, o.version_id, as_of, o.state, canonicalJson(o.item),
      canonicalJson(evidence.get(subjKey(o))), o.item_hash)),
    ...archived.links,
    ...(revision ? [revisionKindStatement(db, { ...revision, snapshot_id, at: published_at })] : []),
    ...(becomesCurrent ? [pointerSwap(db, cohort_id, snapshot_id, published_at, cur ? cur.snapshot_id : null)] : []),
  ];
  await commitSwap(db, cohort_id, cur, () => db.batch(stmts));
  return { state: 'published', snapshot_id, created: true, content_hash, coverage, current: becomesCurrent };
}

/**
 * Pointer event as a compare-and-swap: it names the snapshot only if the
 * cohort's latest pointer is still `expected` (null: none yet); otherwise it
 * names NULL, the insert is refused, and the whole batch rolls back.
 */
function pointerSwap(db, cohort_id, snapshot_id, at, expected, why = null) {
  return db.prepare(
    `INSERT INTO risk_snapshot_pointer_events (cohort_id, snapshot_id, at${why ? ', kind, reason, actor_role' : ''})
     VALUES (?, CASE WHEN (SELECT snapshot_id FROM risk_snapshot_pointer_events WHERE cohort_id = ? ORDER BY event_id DESC LIMIT 1) IS ? THEN ? ELSE NULL END, ?${why ? ', ?, ?, ?' : ''})`,
  ).bind(cohort_id, cohort_id, expected, snapshot_id, at, ...(why ? [why.kind, why.reason, why.actor_role] : []));
}

/** Whether migration 0047's reason columns exist; false on a database that has not applied it. */
async function pointerReasonColumns(db) {
  const { results } = await db.prepare("SELECT name FROM pragma_table_info('risk_snapshot_pointer_events')").all();
  const names = new Set(results.map((r) => r.name));
  return ['kind', 'reason', 'actor_role'].every((c) => names.has(c));
}

async function commitSwap(db, cohort_id, cur, run) {
  try {
    return await run();
  } catch (e) {
    const now = await currentPointer(db, cohort_id);
    if ((now?.event_id ?? null) !== (cur?.event_id ?? null)) throw new SnapshotError('pointer_moved_concurrently', cohort_id);
    throw e;
  }
}

/**
 * Evidence links for one item: reconstruct, evaluation and model, plus one
 * `observation` link per input observation from the lineage chain (source,
 * times, raw pointer and raw reference, and the #196 evidence object when
 * one is stored under that reference). An observation without a raw
 * reference says `raw_ref_pending: true` (#196). Not part of item_hash, so
 * the content hash does not depend on it.
 */
async function evidenceLinks(db, snapshot_id, o) {
  const links = [
    { rel: 'reconstruct', href: itemPath(snapshot_id, o) + '/reconstruct' },
    ...(o.evaluation_id ? [{ rel: 'evaluation', id: o.evaluation_id }] : []),
    { rel: 'model', href: `/api/v1/models/${o.version_id}` },
  ];
  if (!o.evaluation_id) return links;
  const chain = await lineageChain(db, o.evaluation_id);
  const seen = new Set();
  const obs = [];
  for (const f of chain?.features || []) {
    for (const x of f.observations) {
      if (seen.has(x.observation_id)) continue;
      seen.add(x.observation_id);
      obs.push({ x, feature_key: f.feature_key });
    }
  }
  const refs = [...new Set(obs.map(({ x }) => x.raw_hash).filter(Boolean))];
  const stored = new Map();
  if (refs.length) {
    const { results } = await db.prepare(`SELECT ref, state FROM evidence_objects WHERE ref IN (${refs.map(() => '?').join(',')})`).bind(...refs).all();
    for (const r of results) stored.set(r.ref, r.state);
  }
  obs.sort((a, b) => (a.x.observation_id < b.x.observation_id ? -1 : 1));
  for (const { x, feature_key } of obs) {
    links.push({
      rel: 'observation', observation_id: x.observation_id, feature_key, source_id: x.source_id, source_class: x.source_class,
      observed_at: x.observed_at, ingested_at: x.ingested_at, raw_pointer: x.raw_pointer ?? null, raw_ref: x.raw_hash ?? null,
      ...(x.raw_hash ? { evidence_object: stored.has(x.raw_hash) ? { ref: x.raw_hash, state: stored.get(x.raw_hash) } : null } : { raw_ref_pending: true }),
    });
  }
  return links;
}

/**
 * Move a cohort's current pointer to an earlier published snapshot of the
 * same cohort (rollback of a bad publication, #179). Requires a reason and
 * an actor role; refused for a failed, unknown or other-cohort snapshot, and
 * for the snapshot that is already current. The pointer event is a
 * compare-and-swap. `commit(statements, record)` defaults to db.batch; pass
 * one that writes a durable audit row in the same batch. The pointer row
 * carries the reason and actor role; where migration 0047 is not applied
 * they are only in the returned record and that audit row.
 */
export async function repointCurrent(db, cohort_id, snapshot_id, { reason, actor_role, at, commit = null } = {}) {
  if (!reason) throw new SnapshotError('reason_required');
  if (!actor_role) throw new SnapshotError('actor_role_required');
  if (!at) throw new SnapshotError('at_required');
  const row = await db.prepare('SELECT snapshot_id, cohort_id, state FROM risk_snapshots WHERE snapshot_id = ?').bind(snapshot_id).first();
  if (!row) throw new SnapshotError('unknown_snapshot', snapshot_id);
  if (row.state !== 'published') throw new SnapshotError('snapshot_not_published', snapshot_id);
  if (row.cohort_id !== cohort_id) throw new SnapshotError('snapshot_of_other_cohort', snapshot_id);
  const integrity = await verifySnapshot(db, snapshot_id);
  if (!integrity.ok) throw new SnapshotError('integrity_error', integrity.problems.join(','));
  const cur = await currentPointer(db, cohort_id);
  if (cur && cur.snapshot_id === snapshot_id) throw new SnapshotError('already_current', snapshot_id);
  const record = { kind: 'repoint', cohort_id, from_snapshot_id: cur ? cur.snapshot_id : null, to_snapshot_id: snapshot_id, reason, actor_role, at };
  const stmts = [pointerSwap(db, cohort_id, snapshot_id, at, cur ? cur.snapshot_id : null, (await pointerReasonColumns(db)) ? record : null)];
  await commitSwap(db, cohort_id, cur, () => (commit ? commit(stmts, record) : db.batch(stmts)));
  return record;
}

/**
 * Publish a correction of an earlier snapshot. The original stays readable, marked superseded.
 *   revision: { revision_kind, actor_role, rolled_back_version_id? } — why it was
 *   published, as a code (#252). Stored in the same batch as the snapshot, so a
 *   revision is never published without its reason. Needs migration 0050.
 */
export async function publishRevision(db, { revision_of, revision_reason, revision, ...rest }) {
  if (!revision_reason) throw new SnapshotError('revision_reason_required');
  const orig = await db.prepare("SELECT * FROM risk_snapshots WHERE snapshot_id = ? AND state = 'published'").bind(revision_of).first();
  if (!orig) throw new SnapshotError('unknown_snapshot', revision_of);
  return publishCohort(db, { ...rest, cohort_id: orig.cohort_id, revision_of, revision_reason, revision });
}

// ── readers ─────────────────────────────────────────────────────────────────

function publicSnapshot(row, superseded_by) {
  return {
    snapshot_id: row.snapshot_id, cohort_id: row.cohort_id, as_of: row.as_of, published_at: row.published_at,
    model_versions: JSON.parse(row.model_versions_json), content_hash: row.content_hash, predecessor_id: row.predecessor_id,
    revision_of: row.revision_of, revision_reason: row.revision_reason, coverage: JSON.parse(row.coverage_json),
    superseded: superseded_by.length > 0, superseded_by,
  };
}

async function supersededBy(db, snapshot_id) {
  const { results } = await db.prepare('SELECT snapshot_id FROM risk_snapshots WHERE revision_of = ? ORDER BY published_at').bind(snapshot_id).all();
  return results.map((r) => r.snapshot_id);
}

/**
 * Current snapshot for a cohort. `current_but_aged` when a later run failed
 * or the snapshot is older than max_age_seconds; age is always reported.
 * `withdrawn` when every model version in it was rolled back;
 * `withdrawn_versions` names them, also when only some were.
 */
export async function currentSnapshot(db, cohort_id, now, max_age_seconds = Infinity) {
  const ptr = await currentPointer(db, cohort_id);
  if (!ptr) return { status: 'no_snapshot_yet', cohort_id };
  const row = await db.prepare('SELECT * FROM risk_snapshots WHERE snapshot_id = ?').bind(ptr.snapshot_id).first();
  const integrity = await verifySnapshot(db, ptr.snapshot_id, { row });
  if (!integrity.ok) return { status: 'integrity_error', cohort_id, snapshot_id: ptr.snapshot_id, problems: integrity.problems };
  const failed = await db.prepare("SELECT published_at, failure_json FROM risk_snapshots WHERE cohort_id = ? AND state = 'failed' AND published_at > ? ORDER BY published_at DESC LIMIT 1")
    .bind(cohort_id, row.published_at).first();
  const age_seconds = Math.max(0, Math.round((Date.parse(now) - Date.parse(row.published_at)) / 1000));
  const aged = !!failed || age_seconds > max_age_seconds;
  // #754: a rollback does not move the pointer, so the current cohort can hold
  // ratings of a withdrawn model until the next publication.
  const versions = JSON.parse(row.model_versions_json), withdrawn = await withdrawnVersions(db);
  const withdrawn_versions = versions.filter((v) => withdrawn.has(v));
  return {
    status: versions.length && withdrawn_versions.length === versions.length ? 'withdrawn' : aged ? 'current_but_aged' : 'current', age_seconds,
    ...(withdrawn_versions.length ? { withdrawn_versions } : {}),
    last_failed_run: failed ? { at: failed.published_at, problems: JSON.parse(failed.failure_json) } : null,
    snapshot: publicSnapshot(row, await supersededBy(db, row.snapshot_id)),
  };
}

/** Versions withdrawn by rollback or guardrail (#185): their snapshots stay readable and are marked. */
async function withdrawnVersions(db) {
  const { results } = await db.prepare("SELECT version_id FROM model_versions WHERE state = 'rolled_back'").all();
  return new Set(results.map((r) => r.version_id));
}

/** Hash of one stored item row, as publishCohort computed it. */
export function rowItemHash(r) {
  return hashOf({ s: subjKey(r), version_id: r.version_id, evaluation_id: r.evaluation_id, item: JSON.parse(r.item_json) });
}

/**
 * Integrity of a published snapshot as stored: every item_hash recomputes
 * from its item_json (when `rows` carry it), the content hash recomputes from
 * the item hashes in publication order, and the item count equals the
 * recorded coverage.subjects. Returns { ok, problems }.
 */
export async function verifySnapshot(db, snapshot_id, { row = null, rows = null } = {}) {
  const snap = row || await db.prepare('SELECT * FROM risk_snapshots WHERE snapshot_id = ?').bind(snapshot_id).first();
  if (!snap) return { ok: false, problems: ['unknown_snapshot'] };
  const items = rows || (await db.prepare('SELECT subject_type, subject_id, version_id, evaluation_id, item_hash FROM risk_snapshot_items WHERE snapshot_id = ?').bind(snapshot_id).all()).results;
  const problems = [];
  const subjects = JSON.parse(snap.coverage_json).subjects;
  if (items.length !== subjects) problems.push(`item_count:${items.length}!=${subjects}`);
  for (const r of items) if (r.item_json !== undefined && rowItemHash(r) !== r.item_hash) problems.push(`item_hash:${subjKey(r)}`);
  const ordered = items.slice().sort((a, b) => (subjKey(a) < subjKey(b) ? -1 : 1)).map((r) => r.item_hash);
  if (hashOf(ordered) !== snap.content_hash) problems.push('content_hash');
  return { ok: problems.length === 0, problems };
}

export async function getSnapshot(db, snapshot_id) {
  const row = await db.prepare("SELECT * FROM risk_snapshots WHERE snapshot_id = ? AND state = 'published'").bind(snapshot_id).first();
  if (!row) return { status: 'unknown_id' };
  const { results } = await db.prepare('SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? ORDER BY subject_type, subject_id').bind(snapshot_id).all();
  const integrity = await verifySnapshot(db, snapshot_id, { row, rows: results });
  if (!integrity.ok) return { status: 'integrity_error', snapshot_id, problems: integrity.problems };
  const withdrawn = await withdrawnVersions(db);
  return { status: 'ok', snapshot: publicSnapshot(row, await supersededBy(db, snapshot_id)), items: results.map((r) => publicItem(row, r, withdrawn)) };
}

/**
 * Quantity tag for risk values (#174), added at the HTTP read boundary
 * (handlers/snapshots.js): never part of item_json or item_hash, and not on
 * the library read model, whose overall and dimensions are compared byte for
 * byte with independent recomputations (risk-cohort.js recomputeFromExport).
 */
export const RISK_QUANTITY = 'risk_severity';
const tagQuantity = (v) => (v && typeof v === 'object' ? { ...v, quantity: RISK_QUANTITY } : v);
/** `overall` and each of `dimensions` tagged with quantity: 'risk_severity'; other keys unchanged. */
export function tagValues(o) {
  if (!o || typeof o !== 'object') return o;
  const out = { ...o };
  if ('overall' in o) out.overall = tagQuantity(o.overall);
  if (Array.isArray(o.dimensions)) out.dimensions = o.dimensions.map(tagQuantity);
  return out;
}
/** Public subject: `type`/`id` (kept for existing readers) plus `subject_type`/`subject_id`. */
export const publicSubject = (subject_type, subject_id) => ({ type: subject_type, id: subject_id, subject_type, subject_id });

function publicItem(snap, r, withdrawn = null) {
  const item = JSON.parse(r.item_json);
  return {
    snapshot_id: r.snapshot_id, as_of: r.as_of, published_at: snap.published_at, model_version: r.version_id,
    subject: publicSubject(r.subject_type, r.subject_id), state: r.state,
    overall: item.overall, dimensions: item.dimensions, reasons: item.reasons, label: item.label,
    evidence: JSON.parse(r.evidence_json), url: itemPath(r.snapshot_id, r), item_hash: r.item_hash,
    model_role: item.model_role || 'active', attribution: item.attribution || null, overrides: item.overrides || [],
    // #525: the critical-condition summary, derived at read time from the stored override markers (not hashed).
    // An item without markers reads 'no critical condition recorded as of <date>', never "none" or "safe".
    critical_condition: conditionSummary(item.overrides || [], r.as_of),
    // #184: the contradictions that withhold a dimension. Absent when there are none.
    ...(item.counterevidence ? { counterevidence: item.counterevidence } : {}),
    // S05-068: class, model and coverage stay visible on every public item, rated or withheld.
    class_label: item.class_label ?? item.decision_inputs?.subject?.class ?? null,
    coverage: item.decision_inputs ? { value: item.decision_inputs.coverage ?? null, sources: item.decision_inputs.sources ?? null, history_days: item.decision_inputs.history_days ?? null } : null,
    // #250: the band this item was held against, so a severity just past a cut-off is explained. Absent when none applied.
    ...(item.decision_inputs?.prev_band ? { previous_band: item.decision_inputs.prev_band } : {}),
    ...(withdrawn && withdrawn.has(r.version_id) ? { model_withdrawn: true } : {}),
  };
}

export async function getItem(db, snapshot_id, subject_type, subject_id) {
  const snap = await db.prepare("SELECT * FROM risk_snapshots WHERE snapshot_id = ? AND state = 'published'").bind(snapshot_id).first();
  if (!snap) return { status: 'unknown_id' };
  const r = await db.prepare('SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = ? AND subject_id = ?').bind(snapshot_id, subject_type, subject_id).first();
  const integrity = await verifySnapshot(db, snapshot_id, { row: snap });
  if (!integrity.ok || (r && rowItemHash(r) !== r.item_hash)) {
    return { status: 'integrity_error', snapshot_id, problems: integrity.ok ? [`item_hash:${subjKey(r)}`] : integrity.problems };
  }
  if (!r) return { status: 'subject_not_in_cohort' };
  const sb = await supersededBy(db, snapshot_id);
  return { status: ['withheld', 'partially_assessed', 'pending_review'].includes(r.state) ? 'item_withheld' : 'ok', superseded: sb.length > 0, superseded_by: sb, item: publicItem(snap, r, await withdrawnVersions(db)) };
}

/**
 * Items of several snapshots for several subjects, in three reads however many
 * there are. Returns Map(`snapshot_id|subject_id` → { status: "ok", item, superseded }
 * or { status: "integrity_error" }); an item that a snapshot does not hold is
 * absent. The same checks as getItem: item hash, content hash and item count.
 */
export async function getItems(db, snapshot_ids, subject_type, subject_ids) {
  const out = new Map(), snaps = JSON.stringify(snapshot_ids);
  if (!snapshot_ids.length || !subject_ids.length) return out;
  const { results: rows } = await db.prepare(`SELECT * FROM risk_snapshot_items WHERE snapshot_id IN (SELECT value FROM json_each(?)) AND subject_type = ? AND subject_id IN (SELECT value FROM json_each(?))`)
    .bind(snaps, subject_type, JSON.stringify(subject_ids)).all();
  if (!rows.length) return out;
  const { results: heads } = await db.prepare(`SELECT s.*, EXISTS (SELECT 1 FROM risk_snapshots r WHERE r.revision_of = s.snapshot_id AND r.state = 'published') AS superseded
    FROM risk_snapshots s WHERE s.state = 'published' AND s.snapshot_id IN (SELECT value FROM json_each(?))`).bind(snaps).all();
  const { results: hashes } = await db.prepare('SELECT snapshot_id, subject_type, subject_id, item_hash FROM risk_snapshot_items WHERE snapshot_id IN (SELECT value FROM json_each(?))').bind(snaps).all();
  const bySnapshot = new Map(heads.map((h) => [h.snapshot_id, { head: h, items: [] }]));
  for (const h of hashes) bySnapshot.get(h.snapshot_id)?.items.push(h);
  for (const s of bySnapshot.values()) s.ok = (await verifySnapshot(db, s.head.snapshot_id, { row: s.head, rows: s.items })).ok;
  const withdrawn = await withdrawnVersions(db);
  for (const r of rows) {
    const s = bySnapshot.get(r.snapshot_id);
    if (!s) continue;
    out.set(`${r.snapshot_id}|${r.subject_id}`, s.ok && rowItemHash(r) === r.item_hash
      ? { status: 'ok', item: publicItem(s.head, r, withdrawn), superseded: s.head.superseded === 1 } : { status: 'integrity_error' });
  }
  return out;
}

/**
 * Recompute a published item from its stored inputs and compare (#179).
 *
 * `equal` compares the values (state, overall, dimensions, reasons). The
 * response also ties the recomputation to the published hashes: it echoes the
 * stored `item_hash` and the snapshot's `content_hash` (both verified by
 * getItem before anything is recomputed, `integrity: 'verified'`), rebuilds
 * the stored item with the recomputed values in place of the published ones,
 * hashes it as publication did (`recomputed_item_hash`) and reports
 * `hash_equal`. A family with no evaluator in `evaluators` answers
 * `evaluator_unavailable`, never a thrown TypeError.
 */
export async function reconstruct(db, snapshot_id, subject_type, subject_id, evaluators = {}) {
  const got = await getItem(db, snapshot_id, subject_type, subject_id);
  if (got.status === 'unknown_id' || got.status === 'subject_not_in_cohort') return { status: got.status };
  if (got.status === 'integrity_error') return got;
  const row = await db.prepare('SELECT * FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = ? AND subject_id = ?').bind(snapshot_id, subject_type, subject_id).first();
  const snap = await db.prepare('SELECT content_hash FROM risk_snapshots WHERE snapshot_id = ?').bind(snapshot_id).first();
  const stored = JSON.parse(row.item_json);
  // #754: a reconstruction repeats the published rating, so it carries that rating's markers.
  const marks = { superseded: got.superseded, ...(got.item.model_withdrawn ? { model_withdrawn: true } : {}) };
  const hashes = (rec) => {
    const recomputed_item_hash = rec ? hashOf({ s: subjKey(row), version_id: row.version_id, evaluation_id: row.evaluation_id, item: { ...stored, ...rec } }) : null;
    return { ...marks, item_hash: row.item_hash, content_hash: snap.content_hash, integrity: 'verified', recomputed_item_hash, hash_equal: recomputed_item_hash === row.item_hash };
  };
  if (!row.evaluation_id) {
    // Nothing was evaluated, so no value is recomputed. What is recomputed is the withholding
    // itself, from the registry as of the as-of; equal says whether its reason matches the published one.
    const rederived = await rederiveWithholding(db, row, stored);
    const pub = { state: stored.state, reasons: stored.reasons };
    const rec = rederived.reason ? { state: 'withheld', reasons: [rederived.reason] } : null;
    const recItem = rec ? { ...rec, overall: null, dimensions: [], label: ABSENT_LABEL } : null;
    return { status: 'ok', as_of: row.as_of, equal: rederived.consistent && stored.state === 'withheld', reason: 'withheld_before_evaluation', basis: 'registry_as_of',
      published: pub, recomputed: rec, rederived, chain: null, ...hashes(recItem) };
  }
  const chain = await lineageChain(db, row.evaluation_id, { published_only: true });
  const v = await db.prepare('SELECT family_id, params_json, params_hash FROM model_versions WHERE version_id = ?').bind(row.version_id).first();
  const params = JSON.parse(v.params_json);
  if (hashOf(params) !== chain.params_hash) return { status: 'ok', as_of: row.as_of, equal: false, reason: 'params_hash_changed', chain, ...hashes(null) };
  const evaluator = evaluators?.[v.family_id];
  if (typeof evaluator !== 'function') return { status: 'evaluator_unavailable', family_id: v.family_id, model_version: row.version_id };
  const features = chain.features.map((f) => ({ feature_id: f.feature_id, feature_key: f.feature_key, value_text: f.value_text, status: f.status, computed_at: f.computed_at, window_end: f.window.end, subject_type, subject_id }));
  // Overrides in force at publication are recorded on the item; re-apply them from the markers.
  const dims = applyContradictions(applyOverrides(evaluator(params, features), (stored.overrides || []).filter((m) => m.kind === 'cap_dimension')).dims, stored.counterevidence);
  const inputs = { ...stored.decision_inputs, dimensions: dimensionInputs(dims) };
  const recomputed = decide(inputs, params);
  const pub = { state: stored.state, overall: stored.overall, dimensions: stored.dimensions, reasons: stored.reasons };
  const rec = { state: recomputed.state, overall: recomputed.overall, dimensions: recomputed.dimensions, reasons: recomputed.reasons };
  return { status: 'ok', as_of: row.as_of, equal: canonicalJson(pub) === canonicalJson(rec), published: pub, recomputed: rec, chain, ...hashes({ ...rec, label: recomputed.label }) };
}

/**
 * Why an item was withheld before evaluation, re-derived from the registry as
 * of the item's as-of: the version's subject types, whether the family had an
 * active version for the class then (model_transitions at or before as_of),
 * and the class gate state then (class_gate_events at or before as_of).
 * `reason` is null when neither explains the withholding; `consistent` says
 * whether it equals the published primary reason.
 */
async function rederiveWithholding(db, row, stored) {
  const basis = await withholdingBasis(db, row, stored);
  const reason = withholdingReason(basis);
  return { as_of: basis.as_of, class_label: basis.class_label, active_version_id: basis.active_version_id, gate_state: basis.gate_state, reason,
    consistent: reason !== null && reason === (stored.reasons?.[0] ?? null) };
}

/**
 * The registry facts a withheld-before-evaluation item was decided on, as of
 * its as-of (#183). Carried in the reviewer export so the withholding reason
 * is re-derived from facts, not copied from the published item.
 */
export async function withholdingBasis(db, row, stored) {
  const as_of = row.as_of;
  const v = await db.prepare('SELECT family_id, class_label, subject_types FROM model_versions WHERE version_id = ?').bind(row.version_id).first();
  const class_label = stored.class_label ?? v?.class_label ?? null;
  const { results: versions } = await db.prepare('SELECT version_id FROM model_versions WHERE family_id = ? AND class_label = ?').bind(v?.family_id ?? null, class_label).all();
  let active_version_id = null;
  for (const x of versions) {
    const t = await db.prepare('SELECT to_state FROM model_transitions WHERE version_id = ? AND at <= ? ORDER BY at DESC, transition_id DESC LIMIT 1').bind(x.version_id, as_of).first();
    if (t?.to_state === 'active') active_version_id = x.version_id;
  }
  const gate = await db.prepare('SELECT state, version_id FROM class_gate_events WHERE class_label = ? AND at <= ? ORDER BY at DESC, event_id DESC LIMIT 1').bind(class_label, as_of).first();
  return { as_of, class_label, subject_type: row.subject_type, version_id: row.version_id, version_subject_types: v ? JSON.parse(v.subject_types) : [],
    active_version_id, gate_state: gate?.state ?? 'not_started' };
}

/** Withholding reason from a basis: subject type outside the version, else no active version for the class, else none. */
export function withholdingReason(basis) {
  if (!basis.version_subject_types.includes(basis.subject_type)) return 'subject_model_mismatch';
  return basis.active_version_id ? null : 'class_model_not_ready';
}
