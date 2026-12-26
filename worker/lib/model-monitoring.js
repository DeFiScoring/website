// #526 materiality tiers, review-by dates, retirement conditions and
// post-promotion monitoring indicators. Contract: docs/models/tiers-and-review.md.
//
// Read-only over the registry (model_versions, model_gate_artifacts) and the
// published snapshots and lineage (risk_snapshots, risk_snapshot_items,
// model_evaluations, evaluation_inputs, features). It writes only its own
// tables in migrations/0045_model_monitoring.sql:
// review records and indicator rows. It never writes a snapshot, a rating, a
// band or a registry state. A breach becomes a review-queue request, handed to
// an injected sink; it changes nothing by itself.
//
// No limit, interval or notice period has a value here. Each is "to be set
// after baseline measurement" until the owner records a measured value with its
// source. An unset limit reads "limit not set", never "pass".

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { cmp, isDecimal, mul } from './decimal.js';

export const MODEL_MONITORING_VERSION = '1';

export const PENDING = Object.freeze({ value: null, pending: 'to be set after baseline measurement', source: null });

// ── tiers ──────────────────────────────────────────────────────────────────
// Names are provisional until agreed in review (#526). The rubric asks three
// questions about what is published from the model; nothing else.
export const TIERS = Object.freeze(['tier_1', 'tier_2', 'tier_3']);
export const TIER_RUBRIC = Object.freeze({
  tier_1: 'Its output is published and it is either a calibrated measure (#249) or feeds alerts.',
  tier_2: 'Its output is published as an ordinal band or list and feeds no alerts.',
  tier_3: 'Its output is not published (shadow, internal or research use).',
});
// Artefacts required before promotion, by tier. Gate artefacts are class-gate.js ARTIFACTS.
export const TIER_ARTEFACTS = Object.freeze({
  tier_1: Object.freeze(['gate_artifacts', 'walk_forward_report', 'stability_tests', 'calibration_record_if_calibrated']),
  tier_2: Object.freeze(['gate_artifacts', 'walk_forward_report']),
  tier_3: Object.freeze(['gate_artifacts']),
});
// Review interval per tier: unset until baseline measurement.
export const REVIEW_INTERVALS = Object.freeze({ tier_1: PENDING, tier_2: PENDING, tier_3: PENDING });

/** The tier the rubric gives. Every answer must be a boolean; nothing is assumed. */
export function tierFor({ published, calibrated, feeds_alerts } = {}) {
  for (const [k, v] of Object.entries({ published, calibrated, feeds_alerts })) {
    if (typeof v !== 'boolean') throw new TypeError(`tier rubric: ${k} must be answered true or false`);
  }
  if (!published) return 'tier_3';
  return calibrated || feeds_alerts ? 'tier_1' : 'tier_2';
}

// ── refused words ──────────────────────────────────────────────────────────
// A tier or a review is an internal governance record. Nothing produced here
// may present it as certification, compliance or regulatory approval.
export const REFUSED_WORDS = Object.freeze([
  'certified', 'certification', 'certify', 'compliant', 'compliance', 'accredited', 'accreditation',
  'regulator-approved', 'approved by regulator', 'approved by a regulator', 'audited and approved', 'guaranteed', 'guarantee',
]);
export function refusedWordHits(text) {
  const lower = String(text).toLowerCase();
  return REFUSED_WORDS.filter((w) => new RegExp(`(^|[^a-z])${w.replace(/[\\^$.*+?()[\]{}|-]/g, '\\$&')}([^a-z]|$)`).test(lower));
}

// ── review records ─────────────────────────────────────────────────────────

const ROLE_RE = /^[a-z][a-z0-9_]*$/;
const ms = (t) => Date.parse(t);

/**
 * Problems with a review record; empty means storable.
 * { version_id, tier, rubric: {published, calibrated, feeds_alerts}, review_by, retirement_conditions: [text…],
 *   interval: PENDING | { value, source }, reference_window?: { from, to }, actor_role }
 */
export function reviewProblems(r) {
  const p = [];
  if (!r || typeof r !== 'object') return ['not_an_object'];
  if (!r.version_id) p.push('version_id_required');
  if (!TIERS.includes(r.tier)) p.push('tier_required');
  else {
    try { if (tierFor(r.rubric || {}) !== r.tier) p.push('tier_disagrees_with_rubric'); } catch { p.push('rubric_unanswered'); }
  }
  if (!r.review_by || Number.isNaN(ms(r.review_by))) p.push('review_by_required');
  if (!Array.isArray(r.retirement_conditions) || !r.retirement_conditions.length || r.retirement_conditions.some((c) => typeof c !== 'string' || !c.trim())) p.push('retirement_condition_required');
  p.push(...measuredOrPending(r.interval, 'interval'));
  if (r.reference_window != null && (Number.isNaN(ms(r.reference_window.from)) || Number.isNaN(ms(r.reference_window.to)) || ms(r.reference_window.to) < ms(r.reference_window.from))) p.push('reference_window_invalid');
  if (!ROLE_RE.test(String(r.actor_role || ''))) p.push('actor_role_required');
  const text = [...(r.retirement_conditions || [])].join(' ');
  for (const w of refusedWordHits(text)) p.push(`refused_word:${w}`);
  return p;
}

/** A value is either PENDING or measured with a source. */
function measuredOrPending(v, name) {
  if (v && v.value === null && v.pending === PENDING.pending) return [];
  if (v && v.value != null && typeof v.source === 'string' && v.source.trim()) return [];
  if (v && v.value != null) return [`${name}_without_source`];
  return [`${name}_neither_measured_nor_pending`];
}

export class GovernanceError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail; }
}

/** Append a review record. Records are never updated; a new review is a new row. */
export async function recordVersionReview(db, r, { at }) {
  const problems = reviewProblems(r);
  if (problems.length) throw new GovernanceError('review_invalid', problems.join(', '));
  const v = await db.prepare('SELECT version_id FROM model_versions WHERE version_id = ?').bind(r.version_id).first();
  if (!v) throw new GovernanceError('version_not_found', r.version_id);
  await db.prepare(`INSERT INTO model_version_reviews (version_id, tier, rubric_json, review_by, retirement_conditions_json, interval_value, interval_source,
      reference_window_json, actor_role, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(r.version_id, r.tier, JSON.stringify({ published: r.rubric.published, calibrated: r.rubric.calibrated, feeds_alerts: r.rubric.feeds_alerts }),
      r.review_by, JSON.stringify(r.retirement_conditions), r.interval.value == null ? null : String(r.interval.value), r.interval.source ?? null,
      r.reference_window ? JSON.stringify({ from: r.reference_window.from, to: r.reference_window.to }) : null, r.actor_role, at).run();
}

/** The latest review record of a version, or null (also null when the table is not there yet). */
export async function latestReview(db, version_id) {
  let row;
  try {
    row = await db.prepare('SELECT * FROM model_version_reviews WHERE version_id = ? ORDER BY review_row_id DESC LIMIT 1').bind(version_id).first();
  } catch (e) {
    if (/no such table/i.test(String(e?.message))) return null;
    throw e;
  }
  if (!row) return null;
  return {
    version_id: row.version_id, tier: row.tier, rubric: JSON.parse(row.rubric_json), review_by: row.review_by,
    retirement_conditions: JSON.parse(row.retirement_conditions_json),
    interval: row.interval_value == null ? PENDING : { value: row.interval_value, source: row.interval_source },
    reference_window: row.reference_window_json ? JSON.parse(row.reference_window_json) : null,
    actor_role: row.actor_role, recorded_at: row.recorded_at,
  };
}

/**
 * current · due_soon · overdue · retired. `notice_ms` is a parameter set after
 * baseline measurement; while it is unset no version is reported due_soon.
 */
export function versionReviewState(review, version_state, now, { notice_ms = null } = {}) {
  if (version_state === 'retired' || version_state === 'rolled_back') return 'retired';
  if (!review) return 'no_review_record';
  const t = typeof now === 'number' ? now : ms(now);
  if (t > ms(review.review_by)) return 'overdue';
  if (Number.isFinite(notice_ms) && ms(review.review_by) - t <= notice_ms) return 'due_soon';
  return 'current';
}

/** The card's "Monitoring and review" section: present and not empty. */
export function monitoringSectionProblems(markdown) {
  if (typeof markdown !== 'string') return ['card_markdown_missing'];
  const m = markdown.match(/^##\s+Monitoring and review\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  if (!m) return ['card_heading_missing:Monitoring and review'];
  const body = m[1].trim();
  if (!body || /^(TODO|TBD|_?to be written_?)\.?$/i.test(body)) return ['card_section_empty:Monitoring and review'];
  return refusedWordHits(body).map((w) => `refused_word:${w}`);
}

/**
 * What a version still lacks before it may become active. Versions created
 * before `cutover_at` (the recorded governance cutover) are exempt: legacy
 * versions get a tier and review-by through the reviewed back-fill script.
 * Without a cutover every version is checked (fail closed).
 */
export async function activationMissing(db, version_id, { cutover_at = null } = {}) {
  const v = await db.prepare('SELECT version_id, created_at FROM model_versions WHERE version_id = ?').bind(version_id).first();
  if (!v) return ['version_not_found'];
  if (cutover_at && ms(v.created_at) < ms(cutover_at)) return [];
  const out = [];
  const review = await latestReview(db, version_id);
  if (!review) out.push('governance_review_missing (tier, review-by, retirement conditions)');
  else {
    const p = reviewProblems({ ...review, actor_role: review.actor_role });
    if (p.length) out.push(`governance_review_invalid (${p.join(', ')})`);
  }
  const card = await db.prepare("SELECT content_json FROM model_gate_artifacts WHERE version_id = ? AND artifact = 'model_card' ORDER BY artifact_row_id DESC LIMIT 1").bind(version_id).first();
  const cp = monitoringSectionProblems(card ? JSON.parse(card.content_json).markdown : null);
  if (cp.length) out.push(`model_card (${cp.join(', ')})`);
  return out;
}

/**
 * A gate for model-registry transition(): the base gate's findings, plus the
 * governance findings when the version is leaving canary (the only edge into
 * active in ALLOWED_EDGES). model-change.js promote() calls activationMissing
 * itself once a governance cutover is recorded.
 */
export function reviewGateFor(db, baseGate, opts = {}) {
  return async (row) => {
    const base = baseGate ? await baseGate(row) : [];
    if (row.state !== 'canary') return base;
    return [...base, ...(await activationMissing(db, row.version_id, opts))];
  };
}

// ── indicators ─────────────────────────────────────────────────────────────

export const INDICATOR_STATUS = Object.freeze({
  within_limits: 'within limits', breached: 'breached', limit_not_set: 'limit not set', insufficient_history: 'insufficient history',
});
export const INDICATOR_KINDS = Object.freeze([
  'band_distribution_shift', 'band_change_share', 'abstention_rate', 'coverage', 'stale_or_conflicting_input_share', 'feature_shift',
]);

const gcd = (a, b) => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a || 1; };
function ratio(num, den) {
  if (!den) return { value: null, numerator: null, denominator: null };
  const g = gcd(num, den);
  return { value: (num / den).toFixed(6), numerator: num / g, denominator: den / g };
}
const day = (iso) => String(iso).slice(0, 10);

async function snapshotRow(db, snapshot_id) {
  const s = await db.prepare("SELECT snapshot_id, cohort_id, as_of, published_at, state FROM risk_snapshots WHERE snapshot_id = ?").bind(snapshot_id).first();
  if (!s || s.state !== 'published') throw new GovernanceError('snapshot_not_published', snapshot_id);
  return s;
}

/** The newest published snapshot of the cohort for the latest as-of date before this one. */
async function previousSnapshot(db, s) {
  return db.prepare(`SELECT snapshot_id, as_of FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND as_of < ?
     ORDER BY as_of DESC, published_at DESC, rowid DESC LIMIT 1`).bind(s.cohort_id, s.as_of).first();
}

async function itemsOf(db, snapshot_id) {
  const { results } = await db.prepare(`SELECT i.subject_type, i.subject_id, i.state, i.version_id, i.evaluation_id, i.item_json, v.class_label AS version_class
     FROM risk_snapshot_items i LEFT JOIN model_versions v ON v.version_id = i.version_id WHERE i.snapshot_id = ? ORDER BY i.subject_type, i.subject_id`).bind(snapshot_id).all();
  return results.map((r) => { const it = JSON.parse(r.item_json); return { ...r, key: `${r.subject_type}:${r.subject_id}`, label: it.label, reason: it.reasons?.[0] || null }; });
}

function labelCounts(items) {
  const c = {};
  for (const i of items) if (i.state === 'rated') c[i.label] = (c[i.label] || 0) + 1;
  return c;
}

/** Kolmogorov–Smirnov two-sample statistic of decimal strings, exact: max |c1·n2 − c2·n1| / (n1·n2). Parameter-free. */
function ksExact(a, b) {
  const xs = [...a, ...b].sort(cmp);
  const sa = [...a].sort(cmp), sb = [...b].sort(cmp);
  let i = 0, j = 0, best = 0;
  for (const x of xs) {
    while (i < sa.length && cmp(sa[i], x) <= 0) i++;
    while (j < sb.length && cmp(sb[j], x) <= 0) j++;
    best = Math.max(best, Math.abs(i * sb.length - j * sa.length));
  }
  return ratio(best, sa.length * sb.length);
}

/**
 * Indicators for one version in one published snapshot, from stored rows only.
 * Values are exact fractions (numerator / denominator) with a 6-decimal string.
 *   - band_distribution_shift: total variation distance between the rated
 *     band distributions of this snapshot and the previous one, for the
 *     version's own class;
 *   - band_change_share: subjects rated in both whose band changed;
 *   - abstention_rate:<reason>: non-rated items whose first reason is <reason>;
 *   - coverage: rated items / items;
 *   - stale_or_conflicting_input_share: features linked to the snapshot's
 *     evaluations whose status is stale or conflicting;
 *   - feature_shift:<key>: KS statistic between the feature's values in the
 *     reference window recorded at promotion and those linked to this snapshot.
 *     The reference is what was known when the window closed: a later correction
 *     does not change it.
 * The window string names what was compared.
 */
export async function computeIndicators(db, { snapshot_id, version_id, previous_snapshot_id = null, reference_window = null, feature_keys = [] }) {
  const s = await snapshotRow(db, snapshot_id);
  const prev = previous_snapshot_id ? await snapshotRow(db, previous_snapshot_id) : await previousSnapshot(db, s);
  const cur = (await itemsOf(db, snapshot_id)).filter((i) => i.version_id === version_id);
  // One snapshot can hold several classes, each with its own model. The previous side is this
  // version's class, under whichever version served it then, so other classes cannot look like a shift.
  const cls = (await db.prepare('SELECT class_label FROM model_versions WHERE version_id = ?').bind(version_id).first())?.class_label ?? null;
  const before = prev ? (await itemsOf(db, prev.snapshot_id)).filter((i) => i.version_class === cls) : null;
  const pairWindow = `${prev ? day(prev.as_of) : 'none'}..${day(s.as_of)}`;
  const out = [];
  const push = (indicator, window, r, detail = {}) => out.push({ snapshot_id, version_id, indicator, window, ...r, detail });

  // band distribution and band changes against the previous snapshot
  if (!before || !cur.length) {
    push('band_distribution_shift', pairWindow, ratio(0, 0), { reason: before ? 'no_items_for_version' : 'no_previous_snapshot' });
    push('band_change_share', pairWindow, ratio(0, 0), { reason: before ? 'no_items_for_version' : 'no_previous_snapshot' });
  } else {
    const p = labelCounts(cur), q = labelCounts(before);
    const n = Object.values(p).reduce((a, b) => a + b, 0), m = Object.values(q).reduce((a, b) => a + b, 0);
    let sum = 0;
    for (const k of new Set([...Object.keys(p), ...Object.keys(q)])) sum += Math.abs((p[k] || 0) * m - (q[k] || 0) * n);
    push('band_distribution_shift', pairWindow, n && m ? ratio(sum, 2 * n * m) : ratio(0, 0), { current: p, previous: q });
    const prevBy = new Map(before.map((i) => [i.key, i]));
    let both = 0, changed = 0;
    for (const i of cur) {
      const b = prevBy.get(i.key);
      if (i.state !== 'rated' || !b || b.state !== 'rated') continue;
      both++;
      if (b.label !== i.label) changed++;
    }
    push('band_change_share', pairWindow, ratio(changed, both), { compared: both, changed });
  }

  // abstention by reason, and coverage, in this snapshot
  const nowWindow = day(s.as_of);
  const reasons = new Set([...cur, ...(before || []).filter((i) => i.version_id === version_id)].filter((i) => i.state !== 'rated' && i.reason).map((i) => i.reason));
  for (const r of [...reasons].sort()) {
    const k = cur.filter((i) => i.state !== 'rated' && i.reason === r).length;
    push(`abstention_rate:${r}`, nowWindow, ratio(k, cur.length), { count: k, items: cur.length });
  }
  push('coverage', nowWindow, ratio(cur.filter((i) => i.state === 'rated').length, cur.length), { items: cur.length });

  // inputs: features linked to this snapshot's evaluations
  const evals = cur.map((i) => i.evaluation_id).filter(Boolean);
  const linked = [];
  for (const e of evals) {
    const { results } = await db.prepare(
      'SELECT f.feature_key, f.status, f.value_text FROM evaluation_inputs ei JOIN features f ON f.feature_id = ei.feature_id WHERE ei.evaluation_id = ? ORDER BY f.feature_key',
    ).bind(e).all();
    linked.push(...results);
  }
  const bad = linked.filter((f) => f.status === 'stale' || f.status === 'conflicting').length;
  push('stale_or_conflicting_input_share', nowWindow, ratio(bad, linked.length), { linked: linked.length, stale_or_conflicting: bad });

  // feature distribution shift against the reference window recorded at promotion
  for (const key of feature_keys) {
    const window = reference_window ? `${day(reference_window.from)}..${day(reference_window.to)}|${nowWindow}` : `none|${nowWindow}`;
    const current = linked.filter((f) => f.feature_key === key && f.value_text != null).map((f) => f.value_text);
    let reference = [];
    if (reference_window) {
      const subjects = cur.map((i) => [i.subject_type, i.subject_id]);
      for (const [t, id] of subjects) {
        const { results } = await db.prepare(
          `SELECT value_text FROM features WHERE subject_type = ? AND subject_id = ? AND feature_key = ? AND value_text IS NOT NULL
             AND computed_at >= ? AND computed_at <= ?
             AND feature_id NOT IN (SELECT supersedes_id FROM features WHERE supersedes_id IS NOT NULL AND computed_at <= ?) ORDER BY computed_at`,
        ).bind(t, id, key, reference_window.from, reference_window.to, reference_window.to).all();
        reference.push(...results.map((r) => r.value_text));
      }
    }
    const comparable = [...reference, ...current].every(isDecimal);
    const r = comparable && reference.length && current.length ? ksExact(reference, current) : ratio(0, 0);
    push(`feature_shift:${key}`, window, r, { reference_n: reference.length, current_n: current.length, ...(!reference_window ? { reason: 'no_reference_window' } : comparable ? {} : { reason: 'value_not_decimal' }) });
  }
  return out;
}

/** A limit as an exact decimal string of zero or more, or null. */
const limitText = (l) => { const s = String(l); return isDecimal(s) && !s.startsWith('-') ? s : null; };

/**
 * Status of each indicator against its limit. limits: { <indicator>: PENDING | { max | min, source } }.
 * A missing, pending or sourceless limit is "limit not set"; no value is "insufficient history".
 * There is no "pass".
 */
export function evaluateIndicators(indicators, limits = {}) {
  return indicators.map((ind) => {
    const lim = limits[ind.indicator];
    const problems = lim ? measuredLimitProblems(lim) : [];
    let status;
    if (ind.value === null) status = 'insufficient_history';
    else if (!lim || (lim.value === null && lim.pending) || problems.length) status = 'limit_not_set';
    else {
      // value against limit without rounding: numerator against limit × denominator
      const side = cmp(String(ind.numerator), mul(limitText(lim.max ?? lim.min), String(ind.denominator)));
      status = (lim.max != null ? side > 0 : side < 0) ? 'breached' : 'within_limits';
    }
    const limit_text = status === 'limit_not_set' || !lim || lim.value === null ? null : (lim.max != null ? `max ${lim.max}` : `min ${lim.min}`);
    return { ...ind, status, status_text: INDICATOR_STATUS[status], limit_text, limit_source: limit_text ? lim.source : null, limit_problems: problems };
  });
}

function measuredLimitProblems(l) {
  if (l.value === null && l.pending === PENDING.pending) return [];
  const p = [];
  if ((l.max == null) === (l.min == null)) p.push('limit_needs_exactly_one_of_max_min');
  else if (!limitText(l.max ?? l.min)) p.push('limit_not_a_decimal');
  if (typeof l.source !== 'string' || !l.source.trim()) p.push('limit_without_source');
  return p;
}

// ── review-queue hand-off (S14, worker/lib/review-queue.js) ─────────────────
// Requests use the review queue's create-request shape:
//   { type, subject_id, cause_ref, reason, due_at, source, links }
// A breach has type "model_monitoring_breach". The cause is the indicator and the version, so a
// breach that persists across publications stays one open item; the item
// names the first breached window. Review-by overdue uses the existing
// "model_card_review_due" type.

export const BREACH_ITEM_TYPE = 'model_monitoring_breach';
export const REVIEW_DUE_ITEM_TYPE = 'model_card_review_due';

export function breachRequests(evaluated) {
  return evaluated.filter((i) => i.status === 'breached').map((i) => ({
    type: BREACH_ITEM_TYPE, subject_id: `model:${i.version_id}`, cause_ref: `${i.indicator}@${i.version_id}`,
    reason: `${i.indicator} is ${i.value} in window ${i.window}, outside its limit (${i.limit_text})`,
    due_at: null, source: 'model_monitoring',
    links: { version_id: i.version_id, indicator: i.indicator, window: i.window, snapshot_id: i.snapshot_id },
  }));
}

/** Versions past their review-by date: one request per (version, review-by). */
export function reviewDueRequests(reviews, now) {
  const t = typeof now === 'number' ? now : ms(now);
  return reviews.filter((r) => r && t > ms(r.review_by)).map((r) => ({
    type: REVIEW_DUE_ITEM_TYPE, subject_id: `model:${r.version_id}`, cause_ref: `${r.version_id}@${r.review_by}`,
    reason: 'model version is past its review-by date', due_at: ms(r.review_by), source: 'model_monitoring',
    links: { version_id: r.version_id, review_by: r.review_by },
  }));
}

/**
 * Hand requests to a sink: { submit(request) → { created: boolean, item } }.
 * Requests repeated within one call are sent once. Returns what the sink did.
 */
export async function submitReviewRequests(requests, sink) {
  const seen = new Set();
  const out = [];
  for (const r of requests) {
    const k = `${r.type}|${r.subject_id}|${r.cause_ref}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const res = await sink.submit(r);
    out.push({ cause_key: k, created: !!res.created, item_id: res.item?.id ?? null });
  }
  return out;
}

/** Sink over S14's pure createItem and an item list (the queue's own dedupe applies). */
export function reviewQueueSink(items, createItem, now) {
  return { submit: (r) => { const res = createItem(items, r, now); if (res.created) items.push(res.item); return res; } };
}

/**
 * The monitoring step after one publication: for every model version in the
 * snapshot, compute the indicators from stored rows, store them, and hand each
 * breach to the review queue. Rows are stored before anything is queued, and a
 * rerun adds neither rows nor items, so a run that stopped half-way is simply
 * run again. It reads the snapshot and never changes it.
 *   limits: { <indicator>: { max | min, source } } — with none, every value reads "limit not set".
 */
export async function monitorPublication(db, { snapshot_id, limits = {}, sink, at }) {
  if (typeof sink?.submit !== 'function') throw new GovernanceError('review_sink_required');
  if (!at) throw new GovernanceError('at_required');
  await snapshotRow(db, snapshot_id);
  const { results } = await db.prepare('SELECT DISTINCT version_id FROM risk_snapshot_items WHERE snapshot_id = ? AND version_id IS NOT NULL ORDER BY version_id').bind(snapshot_id).all();
  const versions = [];
  for (const { version_id } of results) {
    const review = await latestReview(db, version_id);
    const keys = await db.prepare(`SELECT DISTINCT f.feature_key FROM risk_snapshot_items i JOIN evaluation_inputs ei ON ei.evaluation_id = i.evaluation_id
       JOIN features f ON f.feature_id = ei.feature_id WHERE i.snapshot_id = ? AND i.version_id = ? ORDER BY f.feature_key`).bind(snapshot_id, version_id).all();
    const evaluated = evaluateIndicators(await computeIndicators(db, { snapshot_id, version_id, reference_window: review?.reference_window ?? null, feature_keys: keys.results.map((r) => r.feature_key) }), limits);
    await recordIndicators(db, evaluated, { at });
    versions.push({ version_id, indicators: evaluated, items: await submitReviewRequests(breachRequests(evaluated), sink) });
  }
  return { snapshot_id, versions };
}

/** Stand-in sink with the queue's dedupe rule (type|subject|cause while open), for tests that need no queue. */
export function memorySink() {
  const items = [];
  return {
    items,
    submit(r) {
      const cause_key = `${r.type}|${r.subject_id}|${r.cause_ref}`;
      const existing = items.find((i) => i.cause_key === cause_key && i.state === 'open');
      if (existing) return { created: false, item: existing };
      const item = { id: 'mon_' + bytesToHex(sha256(new TextEncoder().encode(cause_key))).slice(0, 24), cause_key, ...r, state: 'open' };
      items.push(item);
      return { created: true, item };
    },
  };
}

// ── stored indicator rows ──────────────────────────────────────────────────

/** Store evaluated indicators (append-only; re-running a snapshot stores nothing new). */
export async function recordIndicators(db, evaluated, { at }) {
  const stmts = evaluated.map((i) => db.prepare(`INSERT OR IGNORE INTO model_monitoring_indicators
      (snapshot_id, version_id, indicator, window, value_text, numerator, denominator, limit_text, limit_source, status, detail_json, computed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(i.snapshot_id, i.version_id, i.indicator, i.window, i.value, i.numerator, i.denominator, i.limit_text, i.limit_source, i.status, JSON.stringify(i.detail), at));
  if (stmts.length) await db.batch(stmts);
}

export async function storedIndicators(db, snapshot_id) {
  const { results } = await db.prepare('SELECT * FROM model_monitoring_indicators WHERE snapshot_id = ? ORDER BY indicator, window').bind(snapshot_id).all();
  return results;
}

/** Governance fields for the public model history (#252): tier, review-by, review state, retirement conditions. */
export async function governanceFor(db, version_id, version_state, now) {
  const r = await latestReview(db, version_id);
  if (!r) return { tier: null, review_by: null, review_state: versionReviewState(null, version_state, now), retirement_conditions: [], governance_status: 'not_recorded' };
  return {
    tier: r.tier, review_by: r.review_by, review_state: versionReviewState(r, version_state, now),
    retirement_conditions: r.retirement_conditions, review_interval: r.interval.value == null ? PENDING.pending : r.interval.value, governance_status: 'recorded',
  };
}

/** The recorded governance cutover, or null when none is recorded (then every version is checked). */
export async function governanceCutover(db) {
  return (await cutoverRecord(db))?.cutover_at ?? null;
}

/** The cutover with the time it was recorded: { cutover_at, recorded_at }, or null. */
export async function cutoverRecord(db) {
  try {
    return await db.prepare('SELECT cutover_at, recorded_at FROM model_governance_cutover WHERE cutover_id = 1').first() ?? null;
  } catch (e) {
    if (/no such table/i.test(String(e?.message))) return null;
    throw e;
  }
}

/**
 * Back-fill plan for legacy versions (#526: "legacy models get a tier and a
 * review-by date"). `answers` is the owner-reviewed input:
 *   { <version_id>: { rubric: {published, calibrated, feeds_alerts}, review_by, retirement_conditions, actor_role } }
 * A version without reviewed answers is listed as pending, never filled with
 * a default. Nothing is written: the plan is printed for a reviewed, logged run
 * (scripts/backfill-model-reviews.mjs).
 */
export function backfillPlan(versions, answers = {}) {
  return versions.map((v) => {
    const a = answers[v.version_id];
    if (!a) return { version_id: v.version_id, status: 'pending_owner_answers', record: null, problems: [] };
    let tier = null;
    try { tier = tierFor(a.rubric || {}); } catch { /* reported below */ }
    const record = { version_id: v.version_id, tier, rubric: a.rubric, review_by: a.review_by, retirement_conditions: a.retirement_conditions,
      interval: PENDING, reference_window: null, actor_role: a.actor_role };
    const problems = reviewProblems(record);
    return { version_id: v.version_id, status: problems.length ? 'invalid' : 'ready', record: problems.length ? null : record, problems };
  });
}
