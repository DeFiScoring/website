/* Model change control (#185): reviewed change → shadow run with impact
 * report → canary on a declared subset with guardrails → atomic promotion with
 * changelog and attribution → one-step rollback without a deploy.
 *
 * The database (migrations/0025_model_change_control.sql) enforces the order
 * for a *change* (a new version for a family/class that already had an active
 * version); this module performs the steps and computes the evidence. Numbers
 * (cycles, guardrail limits, canary fraction) are arguments: real values are
 * set after baseline measurement (#118/#247). Roles are role names, never
 * people; role and step-up enforcement is #117.
 */
import { canonicalJson, paramsHash, transition, LIFECYCLE, assertRole, assertPublicReason } from './model-registry.js';
import { monitorPublication } from './model-monitoring.js';
import { gateMissing, gateFor, contextWithExclusion } from './class-gate.js';
import { featuresAsOf, decideFor, runPublicationJob, getSnapshot, evaluationStatus, evaluationCoverage } from './snapshot.js';
import { recordEvaluation, resolvedWeightsFor } from './lineage.js';
import { activationMissing, governanceCutover } from './model-monitoring.js';
import { promotionValidationMissing } from './model-validation.js';
import { deciderStatement, authorMissing } from './model-people.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const CHANGE_CONTROL_VERSION = '0.4.0';
export const CANDIDATE_STATES = Object.freeze(['draft', 'in_review', 'rejected', 'shadow', 'canary', 'halted_by_guardrail', 'promoted', 'rolled_back', 'retired']);

export class ChangeControlError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail; }
}
const nowIso = () => new Date().toISOString();
// Role names only (never people), and public text without contact details: registry errors become typed change-control errors.
function role(r, field) { try { return assertRole(r, field); } catch (e) { throw new ChangeControlError(e.code, e.message); } }
async function decider(...a) { try { return await deciderStatement(...a); } catch (e) { throw new ChangeControlError(e.code || 'person_check_failed'); } }
function publicText(t) { try { return assertPublicReason(t); } catch (e) { throw new ChangeControlError(e.code, e.message); } }
const hex = (s) => bytesToHex(sha256(new TextEncoder().encode(s)));

async function version(db, version_id) {
  const v = await db.prepare('SELECT v.*, f.outside_gate FROM model_versions v JOIN model_families f ON f.family_id = v.family_id WHERE v.version_id = ?').bind(version_id).first();
  if (!v) throw new ChangeControlError('unknown_version', version_id);
  return { ...v, params: JSON.parse(v.params_json) };
}
async function activeFor(db, family_id, class_label) {
  return db.prepare("SELECT version_id FROM model_versions WHERE family_id = ? AND class_label = ? AND state = 'active'").bind(family_id, class_label).first();
}

// ── class suspension ───────────────────────────────────────────────────────
// Only a recorded gate decision (recordGateEvent) ends a suspension (#186).
// Neither a promotion nor a rollback does, and a suspended class is not judged
// by the guardrails: everything it publishes is withheld because of the
// suspension, which says nothing about the version.
async function refuseSuspended(db, class_label) {
  const ev = await db.prepare('SELECT state, at FROM class_gate_events WHERE class_label = ? ORDER BY event_id DESC LIMIT 1').bind(class_label).first();
  if (ev?.state === 'suspended') throw new ChangeControlError('class_suspended', `${class_label} since ${ev.at}`);
}
/** The gate event of a version switch, inside its batch: `passed`, unless the class is suspended at that moment; then the suspension is carried to the new version. */
function switchGateEvent(db, { class_label, version_id, actor_role, reason, at }) {
  return db.prepare(`INSERT INTO class_gate_events (class_label, state, version_id, actor_role, reason, at)
    SELECT ?1, CASE WHEN (SELECT state FROM class_gate_events WHERE class_label = ?1 ORDER BY event_id DESC LIMIT 1) = 'suspended' THEN 'suspended' ELSE 'passed' END, ?2, ?3, ?4, ?5`)
    .bind(class_label, version_id, actor_role, reason, at);
}

/** Leaf-level parameter diff: [{ path, from, to }], sorted by path. */
export function paramDiff(a, b) {
  const out = [];
  const walk = (x, y, p) => {
    const obj = (v) => v && typeof v === 'object';
    if (obj(x) && obj(y) && Array.isArray(x) === Array.isArray(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) walk(x[k], y[k], p ? `${p}.${k}` : k);
    } else if (canonicalJson(x ?? null) !== canonicalJson(y ?? null)) {
      out.push({ path: p, from: x ?? null, to: y ?? null });
    }
  };
  walk(a, b, '');
  return out.sort((m, n) => (m.path < n.path ? -1 : m.path > n.path ? 1 : 0));
}

/** Derived candidate state for display: the registry state plus the change-control records. */
export async function candidateState(db, version_id) {
  const v = await version(db, version_id);
  const review = await db.prepare('SELECT decision FROM model_change_reviews WHERE version_id = ? ORDER BY review_id DESC LIMIT 1').bind(version_id).first();
  const halted = await db.prepare('SELECT 1 FROM model_guardrail_events WHERE version_id = ? LIMIT 1').bind(version_id).first();
  const promoted = await db.prepare('SELECT 1 FROM model_promotions WHERE version_id = ?').bind(version_id).first();
  if (v.state === 'draft') return review ? (review.decision === 'rejected' ? 'rejected' : 'in_review') : 'draft';
  if (v.state === 'rolled_back') return halted ? 'halted_by_guardrail' : 'rolled_back';
  if (v.state === 'active') return promoted ? 'promoted' : 'active';
  if (v.state === 'retired' && review?.decision === 'rejected') return 'rejected';
  return v.state;
}

// ── 1. reviewed change ─────────────────────────────────────────────────────

/**
 * Record the review of a candidate against the version it would replace.
 * Self-approval is rejected (also by the database): by role, and by person when
 * the version has a recorded author (`reviewer_ref`, see model-people.js).
 */
export async function reviewChange(db, { version_id, previous_version_id, fixtures, decision, reviewer_role, reviewer_ref, reason, at = nowIso() }) {
  role(reviewer_role, 'reviewer_role');
  publicText(reason);
  const v = await version(db, version_id);
  const prev = await version(db, previous_version_id);
  if (v.family_id !== prev.family_id || v.class_label !== prev.class_label) throw new ChangeControlError('different_family_or_class');
  if (reviewer_role === v.author_role) throw new ChangeControlError('self_approval', reviewer_role);
  const person = await decider(db, version_id, 'review', reviewer_ref, at);
  if (!v.card_ref) throw new ChangeControlError('card_required', 'an updated model card (#186) is part of the change');
  // "Updated" is checked, not assumed: the candidate's latest card artifact must exist and differ from the replaced version's.
  const cardHash = async (id) => (await db.prepare("SELECT content_hash FROM model_gate_artifacts WHERE version_id = ? AND artifact = 'model_card' ORDER BY artifact_row_id DESC LIMIT 1").bind(id).first())?.content_hash || null;
  const [candCard, prevCard] = [await cardHash(version_id), await cardHash(previous_version_id)];
  if (!candCard) throw new ChangeControlError('card_required', 'the candidate has no model card artifact');
  if (candCard === prevCard) throw new ChangeControlError('card_not_updated', 'the candidate card is identical to the replaced version\'s');
  if (!fixtures || typeof fixtures !== 'object') throw new ChangeControlError('fixture_results_required');
  const diff = paramDiff(prev.params, v.params);
  if (!diff.length) throw new ChangeControlError('no_parameter_change');
  await db.batch([...person, db.prepare(`INSERT INTO model_change_reviews (version_id, previous_version_id, param_diff_json, card_ref, fixtures_hash, decision, reviewer_role, reason, at)
    VALUES (?,?,?,?,?,?,?,?,?)`).bind(version_id, previous_version_id, canonicalJson(diff), v.card_ref, paramsHash(fixtures).replace(/^sha256:/, ''), decision, reviewer_role, reason, at)]);
  if (decision === 'rejected') await transition(db, version_id, 'retired', { actor_role: reviewer_role, reason: `rejected in review: ${reason}`, at });
  return { version_id, decision, diff };
}

// ── 2. shadow evaluation and impact report ────────────────────────────────

/**
 * Evaluate the candidate beside the active version on the same stored
 * features for each cycle. Candidate evaluations are recorded (lineage) but
 * never published. Returns and stores the impact report.
 */
export async function runShadow(db, { version_id, cycles, subjects, contextFor, evaluators, replay_ref = 'pending', at = nowIso() }) {
  const cand = await version(db, version_id);
  // A canary may be run again against a version that became active meanwhile; nothing here is published.
  if (!['shadow', 'canary'].includes(cand.state)) throw new ChangeControlError('not_in_shadow', cand.state);
  if (!cycles?.length || !subjects?.length) throw new ChangeControlError('shadow_set_empty', `${cycles?.length || 0} cycles, ${subjects?.length || 0} subjects`);
  if (new Set(cycles.map((c) => Date.parse(c))).size !== cycles.length) throw new ChangeControlError('shadow_cycle_repeated');
  for (const c of cycles) if (!(Date.parse(c) <= Date.parse(at))) throw new ChangeControlError('shadow_cycle_not_past', c);
  const act = await activeFor(db, cand.family_id, cand.class_label);
  if (!act) throw new ChangeControlError('no_active_version');
  const active = await version(db, act.version_id);
  const ev = evaluators[cand.family_id];
  const rows = [];
  for (const as_of of cycles) {
    for (const s of subjects) {
      const ctx = await contextFor(s);
      const features = await featuresAsOf(db, s, as_of);
      const common = { features, evaluator: ev, subject: s, class_label: cand.class_label, as_of, gate_passed: true, state: 'active' };
      // Each version applies its own stored exclusions, as publication does (#186): a shadow run that rated a subject
      // the candidate excludes would report an impact nobody will see.
      const a = decideFor({ ...common, params: active.params, ctx: await contextWithExclusion(db, active.version_id, ctx) });
      const c = decideFor({ ...common, params: cand.params, ctx: await contextWithExclusion(db, version_id, ctx) });
      await recordEvaluation(db, {
        subject_type: s.subject_type, subject_id: s.subject_id, version_id, params_hash: cand.params_hash, as_of,
        status: evaluationStatus(c.decision),
        abstention_reason: evaluationStatus(c.decision) === 'abstained' ? c.decision.reasons[0] : null,
        // The same helper the publication job uses, so a shadow and a canary evaluation of one input agree.
        resolved_weights: resolvedWeightsFor(cand.params), evaluated_at: at,
        confidence_level: ctx.confidence_level || null, coverage: evaluationCoverage(ctx),
        feature_ids: features.map((f) => f.feature_id),
        dimensions: c.dims.map((d) => ({ key: d.key, state: d.state, severity: d.state === 'assessed' ? d.severity : null,
          direction: 'higher_is_more_risk', horizon: cand.params.horizon, top_features: d.top_features || [] })),
        overall: c.decision.overall,
      });
      rows.push({ as_of, subject: s, a, c });
    }
  }
  const impact = impactReport(rows, { active: active.version_id, candidate: version_id });
  const impact_json = canonicalJson(impact);
  await db.prepare(`INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind(version_id, active.version_id, canonicalJson(cycles), cycles.length, replay_ref, impact_json, hex(impact_json), at).run();
  return impact;
}

const assessed = (dec) => dec.dimensions.filter((d) => d.state === 'assessed').length;

export function impactReport(rows, { active, candidate, top = 5 }) {
  const band_changes = [], abstention_changes = [], coverage_changes = [], moves = [];
  for (const { as_of, subject, a, c } of rows) {
    const id = { as_of, subject_type: subject.subject_type, subject_id: subject.subject_id };
    if (a.decision.label !== c.decision.label) band_changes.push({ ...id, from: a.decision.label, to: c.decision.label });
    const ab = a.decision.state !== 'rated', cb = c.decision.state !== 'rated';
    if (ab !== cb) abstention_changes.push({ ...id, from: a.decision.state, to: c.decision.state, reasons: c.decision.reasons });
    if (assessed(a.decision) !== assessed(c.decision)) coverage_changes.push({ ...id, from: assessed(a.decision), to: assessed(c.decision) });
    const ad = Object.fromEntries(a.dims.map((d) => [d.key, d]));
    for (const d of c.dims) {
      const o = ad[d.key];
      if (o && o.state === 'assessed' && d.state === 'assessed' && o.severity !== d.severity) moves.push({ ...id, dimension: d.key, from: o.severity, to: d.severity, delta: d.severity - o.severity });
    }
  }
  const key = (x) => `${x.as_of}|${x.subject_type}|${x.subject_id}|${x.dimension || ''}`;
  const sort = (xs) => xs.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  const decisions = rows.length;
  return {
    format: 'model-impact/1', change_control_version: CHANGE_CONTROL_VERSION, active_version_id: active, candidate_version_id: candidate,
    decisions, cycles: [...new Set(rows.map((r) => r.as_of))].sort(),
    band_changes: sort(band_changes), abstention_changes: sort(abstention_changes), coverage_changes: sort(coverage_changes),
    largest_dimension_moves: moves.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || (key(x) < key(y) ? -1 : 1)).slice(0, top),
    shares: {
      band_change: decisions ? band_changes.length / decisions : 0,
      abstention_rate_active: decisions ? rows.filter((r) => r.a.decision.state !== 'rated').length / decisions : 0,
      abstention_rate_candidate: decisions ? rows.filter((r) => r.c.decision.state !== 'rated').length / decisions : 0,
    },
  };
}

// ── 3. canary ──────────────────────────────────────────────────────────────

/** Deterministic subset: sha256(version_id|subject_id) as a fraction below `fraction`. */
export function canarySubset(version_id, subjects, fraction) {
  if (!(fraction > 0 && fraction < 1)) throw new ChangeControlError('canary_fraction_out_of_range', fraction);
  return subjects.filter((s) => parseInt(hex(`${version_id}|${s.subject_id}`).slice(0, 8), 16) / 0x100000000 < fraction).map((s) => s.subject_id).sort();
}

const GUARDRAIL_METRICS = ['max_band_change_share', 'max_abstention_rate', 'max_evaluation_failures'];

/** Write the canary plan (subset, criteria, guardrails) before the canary starts, then transition shadow → canary. */
export async function startCanary(db, { version_id, subjects, fraction, entry_criteria, exit_criteria, guardrails, actor_role, at = nowIso() }) {
  role(actor_role, 'actor_role');
  const v = await version(db, version_id);
  for (const k of GUARDRAIL_METRICS) if (!Number.isFinite(guardrails?.[k])) throw new ChangeControlError('guardrail_undeclared', k);
  if (!entry_criteria || !exit_criteria) throw new ChangeControlError('criteria_required');
  const subset = canarySubset(version_id, subjects, fraction);
  if (!subset.length) throw new ChangeControlError('empty_canary_subset');
  await db.prepare(`INSERT INTO model_canary_plans (version_id, selection_rule, subjects_json, entry_criteria_json, exit_criteria_json, guardrails_json, actor_role, at)
    VALUES (?,?,?,?,?,?,?,?)`).bind(version_id, `sha256(version_id|subject_id) < ${fraction}`, canonicalJson(subset), canonicalJson(entry_criteria),
    canonicalJson(exit_criteria), canonicalJson(guardrails), actor_role, at).run();
  await transition(db, version_id, 'canary', { actor_role, reason: `canary on ${subset.length} subjects`, at, gate: gateFor(db) });
  return { version_id, subject_ids: subset, family_id: v.family_id };
}

export async function canaryPlan(db, version_id) {
  const p = await db.prepare('SELECT * FROM model_canary_plans WHERE version_id = ? ORDER BY plan_id DESC LIMIT 1').bind(version_id).first();
  return p && { version_id, subject_ids: JSON.parse(p.subjects_json), guardrails: JSON.parse(p.guardrails_json),
    entry_criteria: JSON.parse(p.entry_criteria_json), exit_criteria: JSON.parse(p.exit_criteria_json), selection_rule: p.selection_rule };
}

/**
 * Published canary snapshots of this version that could be judged: an earlier
 * published snapshot of the same cohort exists, so a band change could be seen.
 */
export async function judgedCanaryCycles(db, version_id) {
  return db.prepare(`SELECT COUNT(*) n FROM risk_snapshots s WHERE s.state = 'published'
      AND EXISTS (SELECT 1 FROM risk_snapshot_items i WHERE i.snapshot_id = s.snapshot_id AND json_extract(i.item_json, '$.model_role') = 'canary' AND i.version_id = ?)
      AND EXISTS (SELECT 1 FROM risk_snapshots p WHERE p.cohort_id = s.cohort_id AND p.state = 'published' AND p.as_of < s.as_of)`).bind(version_id).first('n');
}

/**
 * Check declared limits against observed values; any breach records a
 * guardrail event and halts (canary → rolled_back). Returns { halted, breaches }.
 * A metric that is null must be named in `unmeasured`; it is then not judged.
 */
export async function checkGuardrails(db, { version_id, stage, observed, unmeasured = [], snapshot_id = null, actor_role = 'guardrail', basis = 'declared', at = nowIso() }) {
  role(actor_role, 'actor_role');
  const plan = await canaryPlan(db, version_id);
  if (!plan) throw new ChangeControlError('no_canary_plan', version_id);
  const breaches = [];
  for (const k of GUARDRAIL_METRICS) {
    const metric = k.replace(/^max_/, '');
    if (unmeasured.includes(metric) && observed[metric] === null) continue;
    if (!Number.isFinite(observed[metric])) throw new ChangeControlError('guardrail_metric_missing', metric);
    if (observed[metric] > plan.guardrails[k]) breaches.push({ metric, observed: observed[metric], limit: plan.guardrails[k] });
  }
  for (const b of breaches) {
    await db.prepare('INSERT INTO model_guardrail_events (version_id, stage, metric, observed, limit_value, snapshot_id, at) VALUES (?,?,?,?,?,?,?)')
      .bind(version_id, stage, b.metric, b.observed, b.limit, snapshot_id, at).run();
  }
  if (breaches.length) {
    const v = await version(db, version_id);
    if (v.state === 'canary') await transition(db, version_id, 'rolled_back', { actor_role, reason: `halted by guardrail (${basis}): ${breaches.map((b) => `${b.metric} ${b.observed} > ${b.limit}`).join('; ')}`, at });
  }
  return { halted: breaches.length > 0, breaches };
}

/** Observed canary metrics from a published snapshot's canary items, against the active items of the same snapshot. */
export function canaryObservations(items, previousLabels) {
  const canary = items.filter((i) => i.model_role === 'canary');
  const n = canary.length || 1;
  // Over the items that had a label before: with none, a change could not be seen, and that is not "no change".
  const known = canary.filter((i) => previousLabels.has(i.subject.id));
  return {
    band_change_share: known.length ? known.filter((i) => previousLabels.get(i.subject.id) !== i.label).length / known.length : null,
    abstention_rate: canary.filter((i) => i.state !== 'rated').length / n,
    evaluation_failures: canary.filter((i) => i.state === 'withheld' && (i.reasons || []).includes('class_model_not_ready')).length,
  };
}

/**
 * Canary against an eligible control (S05-083): the active-served items of the same snapshot,
 * same class, that had a previous label. A market move shifts both groups; only the canary's
 * excess over the control is attributable to the candidate. Eligible = has a previous label.
 */
export function canaryVsControl(items, previousLabels, { class_label = null } = {}) {
  const eligible = (i) => previousLabels.has(i.subject.id) && (!class_label || i.class_label === undefined || i.class_label === class_label);
  const group = (role) => {
    const g = items.filter((i) => i.model_role === role && eligible(i));
    const moved = g.filter((i) => previousLabels.get(i.subject.id) !== i.label).length;
    const withheld = g.filter((i) => i.state !== 'rated').length;
    return { n: g.length, band_change_share: g.length ? moved / g.length : null, abstention_rate: g.length ? withheld / g.length : null };
  };
  const canary = group('canary'), control = group('active');
  const comparable = canary.n > 0 && control.n > 0;
  return {
    canary, control, comparable,
    excess_band_change_share: comparable ? canary.band_change_share - control.band_change_share : null,
    excess_abstention_rate: comparable ? canary.abstention_rate - control.abstention_rate : null,
    ineligible: items.filter((i) => !eligible(i)).map((i) => i.subject.id).sort(),
  };
}

// ── 4. promotion ───────────────────────────────────────────────────────────

/**
 * Everything the gates still need before this version may become active: the
 * class readiness gate and, once the owner has recorded the governance cutover
 * (migration 0045), the #526 governance review (tier, review-by, retirement
 * conditions, 'Monitoring and review' card section) and the #527 independent
 * validation. With no cutover recorded those two rules are not yet in force,
 * so legacy and earlier versions promote as before. The admin view lists the
 * same findings as promotion blockers.
 */
export async function promotionGateMissing(db, version_id, { now = nowIso() } = {}) {
  const missing = await gateMissing(db, version_id);
  const cutover_at = await governanceCutover(db);
  if (cutover_at) {
    missing.push(...await activationMissing(db, version_id, { cutover_at }));
    missing.push(...await promotionValidationMissing(db, version_id, { cutover_at, now }));
    if (await authorMissing(db, version_id)) missing.push('author_unrecorded (registered without author_ref)');
  }
  return missing;
}

/**
 * Atomic switch: previous active → retired and candidate canary → active in
 * one batch, with a changelog row and a class-gate event naming the new version.
 */
export async function promote(db, { version_id, changelog, actor_role, actor_ref, at = nowIso() }) {
  role(actor_role, 'actor_role');
  const v = await version(db, version_id);
  if (v.state !== 'canary') throw new ChangeControlError('not_in_canary', v.state);
  for (const k of ['what', 'why', 'expected_effect']) if (!changelog?.[k]) throw new ChangeControlError('changelog_incomplete', k);
  for (const k of ['what', 'why', 'expected_effect']) publicText(changelog[k]);
  // The role that authored the parameters does not promote them (the reviewer check covers review; this covers the switch).
  if (actor_role === v.author_role) throw new ChangeControlError('self_promotion', actor_role);
  const person = await decider(db, version_id, 'promote', actor_ref, at);
  const halted = await db.prepare('SELECT 1 FROM model_guardrail_events WHERE version_id = ? LIMIT 1').bind(version_id).first();
  if (halted) throw new ChangeControlError('halted_by_guardrail');
  await refuseSuspended(db, v.class_label);
  const missing = await promotionGateMissing(db, version_id, { now: at });
  if (missing.length) throw new ChangeControlError('gate_not_passed', missing.join('; '));
  const prev = await activeFor(db, v.family_id, v.class_label);
  // S05-081: the approval is bound to this revision. It must replace the version that is active now,
  // and the candidate's card must be the one the reviewer read (nothing recorded after the review).
  if (prev) {
    const review = await db.prepare("SELECT * FROM model_change_reviews WHERE version_id = ? AND decision = 'approved' ORDER BY review_id DESC LIMIT 1").bind(version_id).first();
    if (!review) throw new ChangeControlError('review_required');
    if (review.previous_version_id !== prev.version_id) throw new ChangeControlError('review_base_changed', `approved against ${review.previous_version_id}, active is ${prev.version_id}`);
    const later = await db.prepare("SELECT 1 FROM model_gate_artifacts WHERE version_id = ? AND artifact = 'model_card' AND recorded_at > ? LIMIT 1").bind(version_id, review.at).first();
    if (later) throw new ChangeControlError('card_changed_after_review');
    // The impact the reviewer relies on is measured against the version being replaced.
    const shadow = await db.prepare('SELECT 1 FROM model_shadow_runs WHERE version_id = ? AND active_version_id = ? LIMIT 1').bind(version_id, prev.version_id).first();
    if (!shadow) throw new ChangeControlError('shadow_base_changed', `no shadow run against ${prev.version_id}`);
    const need = (await canaryPlan(db, version_id))?.exit_criteria?.canary_cycles;
    if (need !== undefined) {
      const done = await judgedCanaryCycles(db, version_id);
      if (!(done >= need)) throw new ChangeControlError('exit_criteria_not_met', `canary_cycles ${done} of ${need}`);
    }
  }
  const stmts = [
    ...person,
    db.prepare('INSERT INTO model_promotions (version_id, previous_version_id, changelog_json, actor_role, at) VALUES (?,?,?,?,?)')
      .bind(version_id, prev?.version_id || null, canonicalJson(changelog), actor_role, at),
  ];
  if (prev) {
    stmts.push(db.prepare('INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
      .bind(prev.version_id, 'active', 'retired', actor_role, `superseded by ${version_id}`, at));
    stmts.push(db.prepare("UPDATE model_versions SET state = 'retired' WHERE version_id = ?").bind(prev.version_id));
  }
  stmts.push(db.prepare('INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
    .bind(version_id, 'canary', 'active', actor_role, `promoted: ${changelog.what}`, at));
  stmts.push(db.prepare("UPDATE model_versions SET state = 'active' WHERE version_id = ?").bind(version_id));
  stmts.push(switchGateEvent(db, { class_label: v.class_label, version_id, actor_role, reason: `promotion of ${version_id}`, at }));
  await db.batch(stmts);
  return { version_id, previous_version_id: prev?.version_id || null };
}

// ── 5. rollback ────────────────────────────────────────────────────────────

/** Restore the version the active one replaced. One recorded rollback; no code deploy. A suspended class stays suspended. */
export async function rollback(db, { family_id, class_label, actor_role, reason, at = nowIso() }) {
  role(actor_role, 'actor_role');
  publicText(reason);
  const cur = await activeFor(db, family_id, class_label);
  if (!cur) throw new ChangeControlError('no_active_version');
  const p = await db.prepare('SELECT previous_version_id FROM model_promotions WHERE version_id = ?').bind(cur.version_id).first();
  if (!p?.previous_version_id) throw new ChangeControlError('nothing_to_restore', cur.version_id);
  const missing = await gateMissing(db, p.previous_version_id);
  if (missing.length) throw new ChangeControlError('gate_not_passed', missing.join('; '));
  await db.batch([
    db.prepare('INSERT INTO model_rollbacks (withdrawn_version_id, restored_version_id, actor_role, reason, at) VALUES (?,?,?,?,?)')
      .bind(cur.version_id, p.previous_version_id, actor_role, reason, at),
    db.prepare('INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
      .bind(cur.version_id, 'active', 'rolled_back', actor_role, `rollback: ${reason}`, at),
    db.prepare("UPDATE model_versions SET state = 'rolled_back' WHERE version_id = ?").bind(cur.version_id),
    db.prepare('INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
      .bind(p.previous_version_id, 'retired', 'active', actor_role, `restored by rollback of ${cur.version_id}`, at),
    db.prepare("UPDATE model_versions SET state = 'active' WHERE version_id = ?").bind(p.previous_version_id),
    switchGateEvent(db, { class_label, version_id: p.previous_version_id, actor_role, reason: `restored by rollback of ${cur.version_id}`, at }),
  ]);
  return { withdrawn_version_id: cur.version_id, restored_version_id: p.previous_version_id };
}

// ── 6. guarded publication cycles ─────────────────────────────────────────

async function priorLabels(db, cohort_id, as_of) {
  const prior = await db.prepare("SELECT snapshot_id FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND as_of < ? ORDER BY as_of DESC, published_at DESC, rowid DESC LIMIT 1")
    .bind(cohort_id, as_of).first();
  const out = new Map();
  if (!prior) return out;
  const { results } = await db.prepare('SELECT subject_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(prior.snapshot_id).all();
  for (const r of results) out.set(r.subject_id, JSON.parse(r.item_json).label);
  return out;
}

/**
 * One canary publication from the recorded plan, then the guardrail check.
 * The subset is the plan's (never the caller's), the version must be in canary,
 * and guardrails are judged on the canary's excess over the eligible control
 * (S05-083). Only when no control is comparable does it fall back to the canary's
 * own shares; the basis used is returned and written into any halt reason.
 * `publish` holds the runPublicationJob arguments other than `canary`.
 */
export async function publishCanaryCycle(db, { version_id, publish, actor_role = 'guardrail', at = nowIso() }) {
  role(actor_role, 'actor_role');
  const v = await version(db, version_id);
  if (v.state !== 'canary') throw new ChangeControlError('not_in_canary', v.state);
  const plan = await canaryPlan(db, version_id);
  if (!plan) throw new ChangeControlError('no_canary_plan', version_id);
  if ('canary' in (publish || {})) throw new ChangeControlError('canary_subset_from_plan_only');
  await refuseSuspended(db, v.class_label);
  const previous = await priorLabels(db, publish.cohort_id, publish.as_of);
  const { snapshot_id } = await runPublicationJob(db, { ...publish, canary: { version_id, subject_ids: plan.subject_ids } });
  const snap = await getSnapshot(db, snapshot_id);
  const comparison = canaryVsControl(snap.items, previous, { class_label: v.class_label });
  const raw = canaryObservations(snap.items, previous);
  const basis = comparison.comparable ? 'excess_over_control' : 'canary_only';
  const observed = comparison.comparable
    ? { band_change_share: Math.max(0, comparison.excess_band_change_share), abstention_rate: Math.max(0, comparison.excess_abstention_rate), evaluation_failures: raw.evaluation_failures }
    : raw;
  // A first cycle has nothing to compare with. It is not judged on band changes, and it does not count towards the exit criteria.
  const unmeasured = observed.band_change_share === null ? ['band_change_share'] : [];
  const g = await checkGuardrails(db, { version_id, stage: 'canary', observed, unmeasured, snapshot_id, actor_role, basis, at });
  return { snapshot_id, basis, observed, unmeasured, raw, comparison, ...g };
}

/**
 * Model-caused shares in a publication served by a promoted version: an item
 * counts only if it carries model_change attribution (the previous version on
 * the same features gives another label), so a market move does not count.
 */
export function promotionObservations(items) {
  const n = items.length || 1;
  const model = items.filter((i) => i.attribution?.kind === 'model_change');
  return {
    band_change_share: model.filter((i) => i.attribution.comparable).length / n,
    abstention_rate: model.filter((i) => !i.attribution.comparable && i.state !== 'rated').length / n,
    evaluation_failures: items.filter((i) => i.state === 'withheld' && (i.reasons || []).includes('class_model_not_ready')).length,
  };
}

/**
 * Publish, then monitor what was published (#526). The snapshot stands whatever
 * the monitoring step does: a failure there is returned as `monitoring_error`,
 * never hidden and never a reason to unpublish. Run monitorPublication again to
 * complete it.
 */
export async function publishMonitored(db, { publish, limits = {}, sink, at = nowIso() }) {
  const published = await runPublicationJob(db, publish);
  try {
    return { ...published, monitoring: await monitorPublication(db, { snapshot_id: published.snapshot_id, limits, sink, at }), monitoring_error: null };
  } catch (e) {
    return { ...published, monitoring: null, monitoring_error: String(e?.code || e?.message || e) };
  }
}

/**
 * A publication under a freshly promoted version, then the promotion-stage
 * guardrail with the limits declared in its canary plan. A breach records a
 * guardrail event and rolls back in the same step (no deploy); the published
 * snapshot stays readable and is marked withdrawn, and the next publication
 * uses the restored version.
 */
export async function publishAfterPromotion(db, { version_id, publish, actor_role = 'guardrail', at = nowIso() }) {
  role(actor_role, 'actor_role');
  const v = await version(db, version_id);
  if (v.state !== 'active') throw new ChangeControlError('not_active', v.state);
  const promo = await db.prepare('SELECT previous_version_id FROM model_promotions WHERE version_id = ?').bind(version_id).first();
  if (!promo?.previous_version_id) throw new ChangeControlError('no_promotion_record', version_id);
  if ('canary' in (publish || {})) throw new ChangeControlError('canary_subset_from_plan_only');
  await refuseSuspended(db, v.class_label);
  const { snapshot_id } = await runPublicationJob(db, publish);
  const snap = await getSnapshot(db, snapshot_id);
  const observed = promotionObservations(snap.items);
  const g = await checkGuardrails(db, { version_id, stage: 'promotion', observed, snapshot_id, actor_role, basis: 'model_attributed', at });
  let rolled_back = null;
  if (g.halted) {
    rolled_back = await rollback(db, { family_id: v.family_id, class_label: v.class_label, actor_role,
      reason: `promotion-stage guardrail: ${g.breaches.map((b) => `${b.metric} ${b.observed} > ${b.limit}`).join('; ')}`, at });
  }
  return { snapshot_id, observed, ...g, rolled_back };
}

// ── public reads ───────────────────────────────────────────────────────────

/** Transitions for GET /api/v1/models/{id}/transitions (routing deferred to #200): roles and reasons, no people. */
export async function listTransitionsPublic(db, version_id) {
  const { results } = await db.prepare('SELECT from_state, to_state, actor_role, reason, at FROM model_transitions WHERE version_id = ? ORDER BY transition_id').bind(version_id).all();
  return results;
}

/** Public changelog: one entry per promoted version, newest first. */
export async function changelog(db, family_id) {
  const { results } = await db.prepare(`SELECT p.version_id, p.previous_version_id, p.changelog_json, p.at, v.card_ref, v.state
    FROM model_promotions p JOIN model_versions v ON v.version_id = p.version_id WHERE v.family_id = ? ORDER BY p.promotion_id DESC`).bind(family_id).all();
  return results.map((r) => ({ version_id: r.version_id, previous_version_id: r.previous_version_id, promoted_at: r.at, card_ref: r.card_ref,
    withdrawn: r.state === 'rolled_back', ...JSON.parse(r.changelog_json) }));
}

export { LIFECYCLE };
