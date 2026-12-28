/* Risk overrides (#184, overrides slice). Schema: migrations/0034_risk_overrides.sql.
 *
 * An override can only withhold a rating or hold a dimension's severity at or
 * above a stated level. It never raises favourability, is never silent (every
 * affected snapshot item carries a marker with reason code and expiry), always
 * expires, and applies only when its audit row exists (fail closed). Who may
 * create or approve is #117; until then writes run as a reviewed, logged
 * script. The wallet score is not subject to overrides.
 *
 * Critical conditions (#525): an override may name what happened, as a code
 * from CRITICAL_CONDITIONS, confirmed by a stated evidence type and one of its
 * evidence references. The code travels on the override marker; recording it
 * changes no severity, band or legacy value. Storage is migration 0048;
 * without its columns a condition is refused, never dropped.
 */
import { canonicalJson } from './model-registry.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const OVERRIDE_KINDS = Object.freeze(['withhold', 'cap_dimension']);
export const OVERRIDE_REASON_CODES = Object.freeze([
  'material_incident', 'source_dispute', 'issuer_disclosure_pending',
  'legal_or_regulatory_action', 'data_defect_under_review', 'model_defect_under_review',
]);
export const OVERRIDE_STATES = Object.freeze(['proposed', 'active', 'expiring_soon', 'expired', 'revoked']);

// ── critical conditions (#525) ──────────────────────────────────────────────
// Draft vocabulary, pending review against the class cards' failure modes.
// Spec: docs/models/critical-conditions.md. Confirming evidence types are the
// #194 taxonomy (worker/lib/evidence.js). `derived` (a computation, including
// any model output) and vendor feeds never confirm a condition.
export const CONDITIONS_VERSION = '1-draft';
export const CRITICAL_CONDITIONS = Object.freeze([
  { code: 'confirmed_exploit', definition: 'Funds or positions of the subject were taken or locked through an unintended use of its code or keys.',
    confirming_evidence: ['chain_state', 'curated_research'] },
  { code: 'compromised_oracle', definition: 'A price or data feed the subject depends on reported values that were manipulated or wrong, and the subject acted on them.',
    confirming_evidence: ['chain_state', 'curated_research'] },
  { code: 'broken_backing', definition: 'Assets claimed to back the subject are missing, encumbered or worth materially less than claimed.',
    confirming_evidence: ['issuer_disclosure', 'chain_state'] },
  { code: 'impaired_redemption', definition: 'Holders cannot redeem or withdraw on the stated terms (paused, gated, delayed beyond terms or refused).',
    confirming_evidence: ['issuer_disclosure', 'chain_state'] },
  { code: 'compromised_admin_control', definition: 'Upgrade, mint, pause or treasury authority is held or used by a party outside the stated governance.',
    confirming_evidence: ['chain_state', 'curated_research'] },
  { code: 'bridge_failure', definition: 'A bridge the subject depends on stopped honouring transfers or lost the assets it holds.',
    confirming_evidence: ['chain_state', 'curated_research'] },
  { code: 'settlement_failure', definition: 'Trades, transfers or claims on the subject did not settle on the stated terms.',
    confirming_evidence: ['chain_state', 'issuer_disclosure'] },
  { code: 'insolvency', definition: 'The issuer or operator is in a formal insolvency process, or has stated it cannot meet its obligations.',
    confirming_evidence: ['issuer_disclosure', 'curated_research'] },
].map(Object.freeze));
export const CONDITION_CODES = Object.freeze(CRITICAL_CONDITIONS.map((c) => c.code));
export const CONDITION_STATES = Object.freeze(['none_recorded', 'active', 'review_overdue', 'ended']);
/** Columns migration 0048 adds to risk_overrides. */
export const CONDITION_COLUMNS = Object.freeze(['condition_code', 'condition_evidence_type', 'condition_evidence_ref', 'conditions_version']);

/** The only wording for absence: never "none" or "safe". */
export function conditionAbsentText(as_of) {
  return `no critical condition recorded as of ${String(as_of).slice(0, 10)}`;
}

/** Problems with the condition part of an override (empty when it names no condition). */
export function conditionProblems(o) {
  const p = [];
  const any = o.condition_code != null || o.condition_evidence_type != null || o.condition_evidence_ref != null;
  if (!any) return p;
  const c = CRITICAL_CONDITIONS.find((x) => x.code === o.condition_code);
  if (!c) { p.push(`condition_code_unknown:${o.condition_code}`); return p; }
  if (!c.confirming_evidence.includes(o.condition_evidence_type)) p.push('condition_evidence_type_cannot_confirm');
  if (!o.condition_evidence_ref || !Array.isArray(o.evidence_refs) || !o.evidence_refs.includes(o.condition_evidence_ref)) p.push('condition_evidence_ref_not_cited');
  return p;
}

/** State of the condition an override records, at `now`; null when it records none. */
export function conditionState(o, now) {
  if (!o.condition_code) return null;
  const st = overrideState(o, now);
  if (st === 'expired' || st === 'revoked') return 'ended';
  if (st === 'proposed') return null;
  return o.review_by && ms(now) > ms(o.review_by) ? 'review_overdue' : 'active';
}

/**
 * The critical-condition field for one published item, from its override
 * markers (as stored in the snapshot) and its as-of. Absence is stated with
 * the date, never as safety.
 */
export function conditionSummary(markers, as_of) {
  const withCode = (markers || []).filter((m) => m.condition_code);
  if (!withCode.length) return { state: 'none_recorded', codes: [], as_of, text: conditionAbsentText(as_of) };
  const overdue = withCode.some((m) => m.review_by && ms(as_of) > ms(m.review_by));
  const codes = [...new Set(withCode.map((m) => m.condition_code))];
  return { state: overdue ? 'review_overdue' : 'active', codes, as_of, conditions_version: withCode[0].conditions_version || null,
    override_ids: withCode.map((m) => m.override_id), text: `critical condition recorded: ${codes.join(', ')}` };
}

async function conditionColumnsPresent(db) {
  try {
    const { results } = await db.prepare("SELECT name FROM pragma_table_info('risk_overrides')").all();
    const names = new Set(results.map((r) => r.name));
    return CONDITION_COLUMNS.every((c) => names.has(c));
  } catch { return false; }
}

export class OverrideError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail; }
}
const ms = (t) => Date.parse(t);
// A stored date is an ISO 8601 instant (date, optional time, optional zone);
// both Date.parse and SQLite julianday() read that form alike. Anything else
// ('never', '', 'Dec 1 2026') is unparseable here and fails closed (#184 A1).
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const instant = (t) => (typeof t === 'string' && ISO_INSTANT.test(t.trim()) ? Date.parse(t.trim()) : NaN);
// The instant an override is evaluated at: an ISO string, epoch ms or a Date.
const atInstant = (t) => (typeof t === 'number' ? (Number.isFinite(t) ? t : NaN) : t instanceof Date ? t.getTime() : instant(t));
export const OVERRIDE_DATES_INVALID = 'override_dates_invalid';
/** True when an override's start, expiry or review-by date cannot be parsed (or the term is not positive). Such a row never applies. */
export function overrideDatesInvalid(o) {
  const [s, e, r] = [instant(o.starts_at), instant(o.expires_at), instant(o.review_by)];
  return Number.isNaN(s) || Number.isNaN(e) || Number.isNaN(r) || e <= s;
}
const hex = (s) => bytesToHex(sha256(new TextEncoder().encode(s)));

/** Governance maximum for how long one override may stay in force: 90 days.
 * Owner decision 2026-12-16 (#184, #117). Callers pass it as `max_seconds`;
 * it is never applied implicitly, so a caller that passes nothing stores nothing. */
export const OVERRIDE_MAX_SECONDS = 90 * 24 * 60 * 60;

/** Problems with a proposed override; empty means storable. `max_seconds` is the governance bound (#117); the owner's value is OVERRIDE_MAX_SECONDS. */
export function overrideProblems(o, { max_seconds }) {
  const p = [];
  if (!Number.isFinite(max_seconds) || max_seconds <= 0) p.push('max_duration_unset');
  if (!o.subject_type || !o.subject_id) p.push('scope_required');
  if (!OVERRIDE_KINDS.includes(o.kind)) p.push(`kind_not_allowed:${o.kind}`);
  if (o.kind === 'cap_dimension' && (!o.dimension_key || !Number.isInteger(o.min_severity) || o.min_severity < 0 || o.min_severity > 100)) p.push('cap_requires_dimension_and_severity');
  if (o.kind === 'withhold' && (o.dimension_key != null || o.min_severity != null)) p.push('withhold_takes_no_dimension');
  if (!OVERRIDE_REASON_CODES.includes(o.reason_code)) p.push('reason_code_required');
  if (typeof o.reason_text !== 'string' || !o.reason_text.trim()) p.push('reason_text_required');
  if (!Array.isArray(o.evidence_refs) || !o.evidence_refs.length || o.evidence_refs.some((r) => !r || typeof r !== 'string')) p.push('evidence_required');
  if (!o.actor_role) p.push('actor_role_required');
  if (!o.approval_ref) p.push('approval_ref_required');
  const [start, expiry, review] = [instant(o.starts_at), instant(o.expires_at), instant(o.review_by)];
  if (Number.isNaN(start)) p.push('starts_at_required');
  if (Number.isNaN(expiry)) p.push('expiry_required');
  else if (!Number.isNaN(start) && expiry <= start) p.push('expiry_not_after_start');
  else if (!Number.isNaN(start) && Number.isFinite(max_seconds) && expiry - start > max_seconds * 1000) p.push('expiry_beyond_maximum');
  if (Number.isNaN(review)) p.push('review_by_required');
  else if (Number.isNaN(start) || Number.isNaN(expiry) || review < start || review > expiry) p.push('review_by_within_term');
  p.push(...conditionProblems(o));
  return p;
}

// ── audit store (swappable) ─────────────────────────────────────────────────
//
// The override row and its audit record are written in ONE db.batch, so a
// failed audit write leaves no override (D1 runs a batch as one transaction).
// The store only contributes prepared statements to that batch, so a durable
// audit chain (S12) can replace the default without changing this module:
//
//   { name, statements(db, entry) -> D1PreparedStatement[] }
//   entry = { action: 'create' | 'revoke', override_id, record_hash, actor_role, reason?, at }
//
// Application joins on risk_override_audit, so a replacement store is composed
// with the default (composeAudit) until application reads the durable chain.
// The default writes risk_override_audit (migration 0034). That table holds
// one row per override, so it has no revocation record: revocations are
// audited only by a store that supplies one (see docs/models/overrides.md).
export const RISK_OVERRIDE_AUDIT = Object.freeze({
  name: 'risk_override_audit',
  statements(db, e) {
    if (e.action === 'create') return [db.prepare('INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?,?,?,?)').bind(e.override_id, e.record_hash, e.actor_role, e.at)];
    return [];
  },
});

/** Several stores contributing to the same batch, e.g. the default plus a durable chain. */
export function composeAudit(...stores) {
  return Object.freeze({ name: stores.map((x) => x.name).join('+'), statements: (db, e) => stores.flatMap((x) => x.statements(db, e)) });
}

// ── evidence check ──────────────────────────────────────────────────────────
//
// Every evidence reference must resolve before an override is stored. The
// resolver is swappable (evidence items, #184 relationships, may add their
// own ids); the default resolves against the evidence store manifest
// (evidence_objects, migration 0032, read only): a ref must exist and be in
// state 'stored'. Returns a list of problems, empty when every ref resolves.
export async function storedEvidence(db, refs) {
  const p = [];
  for (const ref of refs) {
    let row = null;
    try { row = await db.prepare('SELECT state FROM evidence_objects WHERE ref = ?').bind(ref).first(); } catch { return ['evidence_store_unavailable']; }
    if (!row) p.push(`evidence_not_found:${ref}`);
    else if (row.state !== 'stored') p.push(`evidence_expired:${ref}`);
  }
  return p;
}

/**
 * The type a condition's evidence was stored with must be the type the override
 * declares (#525): a stored computation declared as `chain_state` would confirm
 * a condition that nothing confirms. A reference held outside the evidence store
 * (a resolver's own ids) has no stored type here; its resolver answers for it.
 */
async function conditionEvidenceProblem(db, o) {
  let row = null;
  try { row = await db.prepare('SELECT evidence_type FROM evidence_objects WHERE ref = ?').bind(o.condition_evidence_ref).first(); } catch { return null; }
  if (!row || row.evidence_type === o.condition_evidence_type) return null;
  return `condition_evidence_type_mismatch: declared ${o.condition_evidence_type}, stored as ${row.evidence_type ?? 'no type'}`;
}

/**
 * Store an override and its audit record in one batch. A failed audit write
 * rolls the override back, and application additionally joins on the audit
 * row (fail closed twice).
 *
 * opts: { max_seconds, at, audit = RISK_OVERRIDE_AUDIT, evidence = storedEvidence }
 */
export async function createOverride(db, o, { max_seconds, at = new Date().toISOString(), audit = RISK_OVERRIDE_AUDIT, evidence = storedEvidence }) {
  const problems = overrideProblems(o, { max_seconds });
  if (!audit || typeof audit.statements !== 'function') problems.push('audit_store_required');
  if (problems.length) throw new OverrideError('override_invalid', problems.join(', '));
  if (typeof evidence !== 'function') throw new OverrideError('evidence_check_required');
  const missing = await evidence(db, o.evidence_refs);
  if (missing.length) throw new OverrideError('evidence_unresolved', missing.join(', '));
  const record = { subject_type: o.subject_type, subject_id: o.subject_id, kind: o.kind, dimension_key: o.dimension_key ?? null, min_severity: o.min_severity ?? null,
    reason_code: o.reason_code, reason_text: o.reason_text, evidence_refs: o.evidence_refs, actor_role: o.actor_role, approval_ref: o.approval_ref,
    starts_at: o.starts_at, expires_at: o.expires_at, review_by: o.review_by, created_at: at };
  // A condition joins the hashed record only when named, so ids and hashes of
  // overrides without one are exactly what they were before #525.
  const condition = o.condition_code != null;
  if (condition) {
    const mismatch = await conditionEvidenceProblem(db, o);
    if (mismatch) throw new OverrideError('override_invalid', mismatch);
    if (!(await conditionColumnsPresent(db))) throw new OverrideError('condition_storage_unavailable', 'risk_overrides has no condition columns yet (migration 0048 not applied)');
    Object.assign(record, { condition_code: o.condition_code, condition_evidence_type: o.condition_evidence_type, condition_evidence_ref: o.condition_evidence_ref, conditions_version: CONDITIONS_VERSION });
  }
  const record_hash = hex(canonicalJson(record));
  const override_id = `ovr_${record_hash.slice(0, 24)}`;
  const cols = ['override_id', 'subject_type', 'subject_id', 'kind', 'dimension_key', 'min_severity', 'reason_code', 'reason_text', 'evidence_refs_json',
    'actor_role', 'approval_ref', 'starts_at', 'expires_at', 'review_by', 'created_at', ...(condition ? CONDITION_COLUMNS : [])];
  const vals = [override_id, record.subject_type, record.subject_id, record.kind, record.dimension_key, record.min_severity, record.reason_code, record.reason_text,
    canonicalJson(record.evidence_refs), record.actor_role, record.approval_ref, record.starts_at, record.expires_at, record.review_by, at,
    ...(condition ? CONDITION_COLUMNS.map((c) => record[c]) : [])];
  try {
    await db.batch([
      db.prepare(`INSERT INTO risk_overrides (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals),
      ...audit.statements(db, { action: 'create', override_id, record_hash, actor_role: record.actor_role, at }),
    ]);
  } catch (e) {
    throw new OverrideError('override_not_recorded', e.message);
  }
  return { override_id, record_hash, audit_store: audit.name };
}

/** Revoke: the event and any audit record the store supplies are one batch; a failed audit write leaves no revocation. */
export async function revokeOverride(db, override_id, { actor_role, reason, at = new Date().toISOString(), audit = RISK_OVERRIDE_AUDIT }) {
  try {
    await db.batch([
      db.prepare("INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES (?, 'revoked', ?, ?, ?)").bind(override_id, actor_role, reason, at),
      ...audit.statements(db, { action: 'revoke', override_id, record_hash: null, actor_role, reason, at }),
    ]);
  } catch (e) {
    throw new OverrideError('revocation_not_recorded', e.message);
  }
}

function rowToPublic(r) {
  return { override_id: r.override_id, subject: { type: r.subject_type, id: r.subject_id }, kind: r.kind, dimension_key: r.dimension_key, min_severity: r.min_severity,
    reason_code: r.reason_code, reason: r.reason_text, evidence_refs: JSON.parse(r.evidence_refs_json), approval_ref: r.approval_ref, actor_role: r.actor_role,
    starts_at: r.starts_at, expires_at: r.expires_at, review_by: r.review_by, audited: !!r.audited, recorded_at: r.recorded_at || null, revoked_at: r.revoked_at || null,
    ...(r.condition_code ? { condition_code: r.condition_code, condition_evidence_type: r.condition_evidence_type, condition_evidence_ref: r.condition_evidence_ref,
      conditions_version: r.conditions_version } : {}) };
}

export function overrideState(o, now, soon_seconds = 0) {
  if (!o.audited) return 'proposed';
  // Fail closed (#184 A1): a row whose dates cannot be read (D1's julianday
  // CHECKs pass on NULL, so 'never' or '' can be stored by hand) is never in
  // force; NaN comparisons would otherwise keep it active forever. An
  // unreadable instant to evaluate at is treated the same way.
  const t = atInstant(now);
  if (overrideDatesInvalid(o) || Number.isNaN(t)) return 'expired';
  // Point in time (S05-N42): at an instant before the override was recorded
  // (its audit row), it did not exist yet, whatever its starts_at says. A
  // back-dated start therefore never changes a snapshot already published,
  // nor a re-run or revision of an earlier cutoff.
  if (o.recorded_at && t < ms(o.recorded_at)) return 'proposed';
  if (o.revoked_at && ms(o.revoked_at) <= t) return 'revoked';
  if (t >= instant(o.expires_at)) return 'expired';
  if (t < instant(o.starts_at)) return 'proposed';
  return instant(o.expires_at) - t <= soon_seconds * 1000 ? 'expiring_soon' : 'active';
}

const SELECT = `SELECT o.*, a.override_id AS audited, a.at AS recorded_at,
  (SELECT MIN(e.at) FROM risk_override_events e WHERE e.override_id = o.override_id AND e.event = 'revoked') AS revoked_at
  FROM risk_overrides o LEFT JOIN risk_override_audit a ON a.override_id = o.override_id`;

/** Overrides in force for a subject at `as_of`: recorded (audited) by then, started, unexpired, unrevoked. */
export async function activeOverrides(db, { subject_type, subject_id }, as_of) {
  const { results } = await db.prepare(`${SELECT} WHERE o.subject_type = ? AND o.subject_id = ? ORDER BY o.starts_at, o.override_id`).bind(subject_type, subject_id).all();
  return results.map(rowToPublic).filter((o) => ['active', 'expiring_soon'].includes(overrideState(o, as_of)));
}

/**
 * The critical-condition field for a live subject at `now` (#525), from the
 * overrides in force. For a payload that is computed on request rather than
 * published in a snapshot. Throws when the overrides cannot be read: the
 * caller then omits the field, because "none recorded" would be a claim.
 */
export async function currentCondition(db, subject, now) {
  return conditionSummary(applyOverrides([], await activeOverrides(db, subject, now)).markers, now);
}

/** For the console (#117): every override with its state at `now`. */
export async function listOverrides(db, { now, soon_seconds }) {
  const { results } = await db.prepare(`${SELECT} ORDER BY o.expires_at, o.override_id`).all();
  return results.map(rowToPublic).map((o) => ({ ...o, state: overrideState(o, now, soon_seconds),
    ...(overrideDatesInvalid(o) ? { state_reason: OVERRIDE_DATES_INVALID } : {}) }));
}

/** History for one subject: created, revoked and expired entries, in time order, up to `now`. */
export async function overrideHistory(db, { subject_type, subject_id }, now) {
  const { results } = await db.prepare(`${SELECT} WHERE o.subject_type = ? AND o.subject_id = ?`).bind(subject_type, subject_id).all();
  const out = [];
  for (const o of results.map(rowToPublic)) {
    if (!o.audited) continue;
    if (overrideDatesInvalid(o)) { out.push({ at: o.recorded_at, entry: 'override_dates_invalid', override_id: o.override_id, reason: OVERRIDE_DATES_INVALID }); continue; }
    out.push({ at: o.starts_at, entry: 'override_started', override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, expires_at: o.expires_at,
      ...(o.condition_code ? { condition_code: o.condition_code } : {}) });
    const cond = o.condition_code ? { condition_code: o.condition_code } : {};
    if (o.revoked_at && ms(o.revoked_at) <= ms(now)) out.push({ at: o.revoked_at, entry: 'override_revoked', override_id: o.override_id, ...cond });
    else if (ms(o.expires_at) <= ms(now)) out.push({ at: o.expires_at, entry: 'override_expired', override_id: o.override_id, ...cond });
  }
  return out.sort((a, b) => ms(a.at) - ms(b.at) || (a.override_id < b.override_id ? -1 : 1));
}

/**
 * Apply overrides to evaluated dimensions before the band decision.
 * Returns { dims, decisionOverride, floor, markers }. A cap only ever raises
 * severity (less favourable); withholding is passed to decide() as its override
 * input. `floor` is the highest cap in force, or null. decide() holds the
 * overall rating to it, because a cap on a dimension that is not assessed, that
 * the version does not declare, or that a weighted mean compensates would
 * otherwise leave no trace in the rating (#525).
 */
export function applyOverrides(dims, overrides) {
  // A marker gains condition keys only when the override names a condition, so
  // items touched by overrides without one hash exactly as before (#525).
  const markers = overrides.map((o) => ({ override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, expires_at: o.expires_at,
    ...(o.kind === 'cap_dimension' ? { dimension_key: o.dimension_key, min_severity: o.min_severity } : {}),
    ...(o.condition_code ? { condition_code: o.condition_code, conditions_version: o.conditions_version, review_by: o.review_by } : {}) }));
  const out = dims.map((d) => {
    const caps = overrides.filter((o) => o.kind === 'cap_dimension' && o.dimension_key === d.key);
    if (!caps.length || d.state !== 'assessed') return d;
    const floor = Math.max(...caps.map((c) => c.min_severity));
    return floor > d.severity ? { ...d, severity: floor, capped_by_override: true } : d;
  });
  const w = overrides.filter((o) => o.kind === 'withhold').sort((a, b) => ms(b.expires_at) - ms(a.expires_at))[0];
  const allCaps = overrides.filter((o) => o.kind === 'cap_dimension').map((o) => o.min_severity);
  return { dims: out, floor: allCaps.length ? Math.max(...allCaps) : null, decisionOverride: w ? { withhold: true, reason: w.reason_code, expires_at: w.expires_at } : null, markers };
}

/**
 * Override and condition fields for one published item in an export row (JSON
 * or CSV), from the item as the snapshot stores or serves it ({ as_of,
 * overrides }). Exports call this so every affected row carries the marker,
 * reason code, expiry and condition the item API shows (#184, #525).
 */
export function overrideExportFields(item) {
  const m = item?.overrides || [];
  const c = conditionSummary(m, item?.as_of);
  return {
    overridden: m.length > 0,
    override_ids: m.map((x) => x.override_id).join(';'),
    override_kinds: m.map((x) => x.kind).join(';'),
    override_reason_codes: m.map((x) => x.reason_code).join(';'),
    override_expires_at: m.map((x) => x.expires_at).join(';'),
    critical_condition_state: c.state,
    critical_condition_codes: c.codes.join(';'),
    critical_condition_text: c.text,
  };
}

/**
 * Adapter for the review queue (S14, worker/lib/review-queue.js
 * overrideExpiryRequests), which reads { id, subject_id, active, expires_at:
 * epoch ms }. Input: listOverrides() output.
 */
export function toReviewQueueOverrides(list) {
  // `active` here means "recorded and not revoked": an expired override stays
  // in the feed so the queue can report that it expired without renewal.
  return list.map((o) => ({ id: o.override_id, subject_id: o.subject.id, subject_type: o.subject.type,
    active: ['active', 'expiring_soon', 'expired'].includes(o.state), expires_at: ms(o.expires_at), state: o.state }));
}
