/* Risk overrides (#184, overrides slice). Schema: migrations/0034_risk_overrides.sql.
 *
 * An override can only withhold a rating or hold a dimension's severity at or
 * above a stated level. It never raises favourability, is never silent (every
 * affected snapshot item carries a marker with reason code and expiry), always
 * expires, and applies only when its audit row exists (fail closed). Who may
 * create or approve is #117; until then writes run as a reviewed, logged
 * script. The wallet score is not subject to overrides.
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

export class OverrideError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail; }
}
const ms = (t) => Date.parse(t);
const hex = (s) => bytesToHex(sha256(new TextEncoder().encode(s)));

/** Problems with a proposed override; empty means storable. `max_seconds` is the governance bound (#117). */
export function overrideProblems(o, { max_seconds }) {
  const p = [];
  if (!Number.isFinite(max_seconds) || max_seconds <= 0) p.push('max_duration_unset');
  if (!o.subject_type || !o.subject_id) p.push('scope_required');
  if (!OVERRIDE_KINDS.includes(o.kind)) p.push(`kind_not_allowed:${o.kind}`);
  if (o.kind === 'cap_dimension' && (!o.dimension_key || !Number.isInteger(o.min_severity) || o.min_severity < 0 || o.min_severity > 100)) p.push('cap_requires_dimension_and_severity');
  if (o.kind === 'withhold' && (o.dimension_key != null || o.min_severity != null)) p.push('withhold_takes_no_dimension');
  if (!OVERRIDE_REASON_CODES.includes(o.reason_code)) p.push('reason_code_required');
  if (!o.reason_text || !String(o.reason_text).trim()) p.push('reason_text_required');
  if (!Array.isArray(o.evidence_refs) || !o.evidence_refs.length || o.evidence_refs.some((r) => !r || typeof r !== 'string')) p.push('evidence_required');
  if (!o.actor_role) p.push('actor_role_required');
  if (!o.approval_ref) p.push('approval_ref_required');
  if (!o.starts_at || Number.isNaN(ms(o.starts_at))) p.push('starts_at_required');
  if (!o.expires_at || Number.isNaN(ms(o.expires_at))) p.push('expiry_required');
  else if (ms(o.expires_at) <= ms(o.starts_at)) p.push('expiry_not_after_start');
  else if (Number.isFinite(max_seconds) && ms(o.expires_at) - ms(o.starts_at) > max_seconds * 1000) p.push('expiry_beyond_maximum');
  if (!o.review_by || ms(o.review_by) < ms(o.starts_at) || ms(o.review_by) > ms(o.expires_at)) p.push('review_by_within_term');
  return p;
}

/**
 * Store an override and its audit row in one batch. If the audit row cannot
 * be written, the override is not applied (application joins on the audit).
 */
export async function createOverride(db, o, { max_seconds, at = new Date().toISOString() }) {
  const problems = overrideProblems(o, { max_seconds });
  if (problems.length) throw new OverrideError('override_invalid', problems.join(', '));
  const record = { subject_type: o.subject_type, subject_id: o.subject_id, kind: o.kind, dimension_key: o.dimension_key ?? null, min_severity: o.min_severity ?? null,
    reason_code: o.reason_code, reason_text: o.reason_text, evidence_refs: o.evidence_refs, actor_role: o.actor_role, approval_ref: o.approval_ref,
    starts_at: o.starts_at, expires_at: o.expires_at, review_by: o.review_by, created_at: at };
  const record_hash = hex(canonicalJson(record));
  const override_id = `ovr_${record_hash.slice(0, 24)}`;
  try {
    await db.batch([
      db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, dimension_key, min_severity, reason_code, reason_text, evidence_refs_json,
        actor_role, approval_ref, starts_at, expires_at, review_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(override_id, record.subject_type, record.subject_id, record.kind, record.dimension_key, record.min_severity, record.reason_code, record.reason_text,
          canonicalJson(record.evidence_refs), record.actor_role, record.approval_ref, record.starts_at, record.expires_at, record.review_by, at),
      db.prepare('INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?,?,?,?)').bind(override_id, record_hash, record.actor_role, at),
    ]);
  } catch (e) {
    throw new OverrideError('override_not_recorded', e.message);
  }
  return { override_id, record_hash };
}

export async function revokeOverride(db, override_id, { actor_role, reason, at = new Date().toISOString() }) {
  await db.prepare("INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES (?, 'revoked', ?, ?, ?)").bind(override_id, actor_role, reason, at).run();
}

function rowToPublic(r) {
  return { override_id: r.override_id, subject: { type: r.subject_type, id: r.subject_id }, kind: r.kind, dimension_key: r.dimension_key, min_severity: r.min_severity,
    reason_code: r.reason_code, reason: r.reason_text, evidence_refs: JSON.parse(r.evidence_refs_json), approval_ref: r.approval_ref, actor_role: r.actor_role,
    starts_at: r.starts_at, expires_at: r.expires_at, review_by: r.review_by, audited: !!r.audited, recorded_at: r.recorded_at || null, revoked_at: r.revoked_at || null };
}

export function overrideState(o, now, soon_seconds = 0) {
  if (!o.audited) return 'proposed';
  // Point in time (S05-N42): at an instant before the override was recorded
  // (its audit row), it did not exist yet, whatever its starts_at says. A
  // back-dated start therefore never changes a snapshot already published,
  // nor a re-run or revision of an earlier cutoff.
  if (o.recorded_at && ms(now) < ms(o.recorded_at)) return 'proposed';
  if (o.revoked_at && ms(o.revoked_at) <= ms(now)) return 'revoked';
  if (ms(now) >= ms(o.expires_at)) return 'expired';
  if (ms(now) < ms(o.starts_at)) return 'proposed';
  return ms(o.expires_at) - ms(now) <= soon_seconds * 1000 ? 'expiring_soon' : 'active';
}

const SELECT = `SELECT o.*, a.override_id AS audited, a.at AS recorded_at,
  (SELECT MIN(e.at) FROM risk_override_events e WHERE e.override_id = o.override_id AND e.event = 'revoked') AS revoked_at
  FROM risk_overrides o LEFT JOIN risk_override_audit a ON a.override_id = o.override_id`;

/** Overrides in force for a subject at `as_of`: recorded (audited) by then, started, unexpired, unrevoked. */
export async function activeOverrides(db, { subject_type, subject_id }, as_of) {
  const { results } = await db.prepare(`${SELECT} WHERE o.subject_type = ? AND o.subject_id = ? ORDER BY o.starts_at, o.override_id`).bind(subject_type, subject_id).all();
  return results.map(rowToPublic).filter((o) => ['active', 'expiring_soon'].includes(overrideState(o, as_of)));
}

/** For the console (#117): every override with its state at `now`. */
export async function listOverrides(db, { now, soon_seconds }) {
  const { results } = await db.prepare(`${SELECT} ORDER BY o.expires_at, o.override_id`).all();
  return results.map(rowToPublic).map((o) => ({ ...o, state: overrideState(o, now, soon_seconds) }));
}

/** History for one subject: created, revoked and expired entries, in time order, up to `now`. */
export async function overrideHistory(db, { subject_type, subject_id }, now) {
  const { results } = await db.prepare(`${SELECT} WHERE o.subject_type = ? AND o.subject_id = ?`).bind(subject_type, subject_id).all();
  const out = [];
  for (const o of results.map(rowToPublic)) {
    if (!o.audited) continue;
    out.push({ at: o.starts_at, entry: 'override_started', override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, expires_at: o.expires_at });
    if (o.revoked_at && ms(o.revoked_at) <= ms(now)) out.push({ at: o.revoked_at, entry: 'override_revoked', override_id: o.override_id });
    else if (ms(o.expires_at) <= ms(now)) out.push({ at: o.expires_at, entry: 'override_expired', override_id: o.override_id });
  }
  return out.sort((a, b) => ms(a.at) - ms(b.at) || (a.override_id < b.override_id ? -1 : 1));
}

/**
 * Apply overrides to evaluated dimensions before the band decision.
 * Returns { dims, decisionOverride, markers }. A cap only ever raises severity
 * (less favourable); withholding is passed to decide() as its override input.
 */
export function applyOverrides(dims, overrides) {
  const markers = overrides.map((o) => ({ override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, expires_at: o.expires_at,
    ...(o.kind === 'cap_dimension' ? { dimension_key: o.dimension_key, min_severity: o.min_severity } : {}) }));
  const out = dims.map((d) => {
    const caps = overrides.filter((o) => o.kind === 'cap_dimension' && o.dimension_key === d.key);
    if (!caps.length || d.state !== 'assessed') return d;
    const floor = Math.max(...caps.map((c) => c.min_severity));
    return floor > d.severity ? { ...d, severity: floor, capped_by_override: true } : d;
  });
  const w = overrides.filter((o) => o.kind === 'withhold').sort((a, b) => ms(b.expires_at) - ms(a.expires_at))[0];
  return { dims: out, decisionOverride: w ? { withhold: true, reason: w.reason_code, expires_at: w.expires_at } : null, markers };
}
