// worker/lib/corrections.js — corrections intake, steward actions and public log (#158).
// ----------------------------------------------------------------------------
// Tables: migrations/0036_correction_requests.sql. Policy:
// docs/methodology/corrections.md.
//
//   validateRequest / submitRequest     public intake (no account; the router
//                                       rate-limits; see handlers/v1/corrections.js)
//   stewardAction                       triage and decisions; an acceptance
//                                       applies through a #152 lifecycle event
//                                       only, in the same batch
//   prepareStewardAction                the same, for a caller that adds its
//                                       audit row to the batch
//   currentState / subjectMarker        derived from the append-only action log
//   publicLog / requestTrace / metrics  public reads; reporter contact and
//                                       free text never leave this module
//
// Requests are evidence to weigh, never authority: a self-declared issuer's
// request is recorded as such and handled like any other.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from './ids.js';
import { planEvent } from './registry-lifecycle.js';

export const FIELDS = Object.freeze(['identity', 'ticker', 'display_name', 'legal_name', 'issuer', 'class',
  'deployment', 'supply', 'inclusion', 'relationship', 'other']);
export const STATES = Object.freeze(['received', 'needs-evidence', 'under-review', 'accepted', 'rejected', 'duplicate', 'withdrawn']);
export const OPEN_STATES = Object.freeze(['received', 'needs-evidence', 'under-review']);
export const REPORTER_KINDS = Object.freeze(['anonymous', 'self-declared-issuer', 'self-declared-other']);
/** Public reason categories (the steward's own words stay internal). */
export const REASON_CATEGORIES = Object.freeze([
  'evidence-insufficient', 'evidence-contradicted', 'out-of-scope', 'already-correct', 'duplicate-request',
  'applied-as-requested', 'applied-differently', 'reporter-withdrew', 'needs-primary-source',
]);
export const POLICY_URL = '/methodology/corrections/';

// Which steward transitions are allowed from each current state.
const TRANSITIONS = Object.freeze({
  received: ['needs-evidence', 'under-review', 'accepted', 'rejected', 'duplicate'],
  'needs-evidence': ['under-review', 'rejected', 'received'],
  'under-review': ['accepted', 'rejected', 'needs-evidence'],
  accepted: [], rejected: [], duplicate: [], withdrawn: [],
});

/** Registry id kind → the subject_type of a correction (#156, docs/data-contracts/subjects.md). */
export const SUBJECT_TYPE_BY_KIND = { asset: 'asset', collection: 'nft_collection', deployment: 'deployment', entity: 'entity', protocol: 'protocol' };
const TABLE_BY_KIND = { asset: 'registry_assets', collection: 'registry_assets', deployment: 'registry_deployments', entity: 'registry_entities' };
const B32 = '0123456789abcdefghjkmnpqrstvwxyz';

export class CorrectionsUnavailable extends Error {
  constructor(cause) { super('corrections storage unavailable'); this.name = 'CorrectionsUnavailable'; this.cause = cause; }
}

function newRequestId() {
  const b = crypto.getRandomValues(new Uint8Array(26));
  return 'crq_' + [...b].map((x) => B32[x & 31]).join('');
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const str = (v, max) => (v == null ? null : typeof v === 'string' && v.length <= max ? v : undefined);

/**
 * Validate an intake payload. Strings are kept exactly as sent (stored inert);
 * nothing is interpreted as markup. Returns { ok, errors, value }.
 */
export function validateRequest(p) {
  const errors = [];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, errors: ['payload must be an object'] };
  const id = parseId(p.subject_id);
  if (id.status !== PARSE_STATUS.valid) errors.push('subject_id must be a canonical id');
  if (!FIELDS.includes(p.field)) errors.push(`field must be one of ${FIELDS.join(', ')}`);
  const claimed = str(p.claimed_value, 2000);
  if (claimed === undefined) errors.push('claimed_value must be a string of at most 2000 characters');
  const note = str(p.note, 4000);
  if (note === undefined) errors.push('note must be a string of at most 4000 characters');
  const contact = str(p.reporter_contact, 200);
  if (contact === undefined) errors.push('reporter_contact must be a string of at most 200 characters');
  const kind = p.reporter_kind ?? 'anonymous';
  if (!REPORTER_KINDS.includes(kind)) errors.push(`reporter_kind must be one of ${REPORTER_KINDS.join(', ')}`);
  const links = p.evidence_links ?? [];
  if (!Array.isArray(links) || links.length > 10) errors.push('evidence_links must be a list of at most 10 URLs');
  else for (const l of links) {
    let ok = false;
    try { const u = new URL(l); ok = (u.protocol === 'https:' || u.protocol === 'http:') && String(l).length <= 500; } catch { ok = false; }
    if (!ok) { errors.push('every evidence link must be an http(s) URL of at most 500 characters'); break; }
  }
  for (const k of Object.keys(p)) {
    if (!['subject_id', 'field', 'claimed_value', 'note', 'reporter_contact', 'reporter_kind', 'evidence_links'].includes(k)) errors.push(`unknown field ${k}`);
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true, errors: [],
    value: {
      subject_id: id.id, kind: id.kind, subject_type: SUBJECT_TYPE_BY_KIND[id.kind], field: p.field,
      claimed_value: claimed, note, reporter_contact: contact, reporter_kind: kind, evidence_links: links,
    },
  };
}

async function subjectKnown(db, v) {
  const table = TABLE_BY_KIND[v.kind];
  if (!table) return false; // protocols are not in the registry tables yet
  // Any row, current or tombstoned: a correction to a retired id attaches to its tombstone.
  return !!(await db.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`).bind(v.subject_id).first());
}

async function latestAction(db, requestId) {
  return db.prepare('SELECT * FROM correction_actions WHERE request_id = ? ORDER BY action_id DESC LIMIT 1').bind(requestId).first();
}

/**
 * Record an intake. Returns
 *   { status: 'accepted', request_id, state, duplicate_of }
 *   { status: 'invalid', errors }
 * and throws CorrectionsUnavailable when storage fails, so the caller can
 * tell the reporter that nothing was recorded.
 */
export async function submitRequest(db, payload, { now = Date.now() } = {}) {
  const v = validateRequest(payload);
  if (!v.ok) return { status: 'invalid', errors: v.errors };
  const r = v.value;
  try {
    if (!(await subjectKnown(db, r))) return { status: 'invalid', errors: ['subject_id is not in the registry'] };
    const hash = await sha256Hex(JSON.stringify([r.subject_id, r.field, (r.claimed_value || '').trim().toLowerCase()]));
    // A request matching an open request on the same subject, field and value is linked, not counted twice.
    const open = await db.prepare(
      `SELECT q.request_id FROM correction_requests q
        WHERE q.payload_hash = ? AND q.duplicate_of IS NULL
          AND (SELECT state FROM correction_actions a WHERE a.request_id = q.request_id ORDER BY action_id DESC LIMIT 1)
              IN ('received', 'needs-evidence', 'under-review')
        ORDER BY q.received_at LIMIT 1`,
    ).bind(hash).first();
    const id = newRequestId();
    const state = open ? 'duplicate' : r.evidence_links.length ? 'received' : 'needs-evidence';
    const reason = open ? 'duplicate-request' : state === 'needs-evidence' ? 'needs-primary-source' : null;
    await db.batch([
      db.prepare(`INSERT INTO correction_requests (request_id, subject_type, subject_id, field, claimed_value, evidence_links, note,
          reporter_kind, reporter_contact, duplicate_of, payload_hash, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, r.subject_type, r.subject_id, r.field, r.claimed_value, JSON.stringify(r.evidence_links), r.note,
          r.reporter_kind, r.reporter_contact, open ? open.request_id : null, hash, now),
      db.prepare(`INSERT INTO correction_actions (request_id, state, actor_kind, actor, reason, recorded_at) VALUES (?, ?, 'intake', 'intake', ?, ?)`)
        .bind(id, state, reason, now),
    ]);
    return { status: 'accepted', request_id: id, state, duplicate_of: open ? open.request_id : null };
  } catch (e) {
    throw new CorrectionsUnavailable(e);
  }
}

/**
 * Check a steward decision and prepare it, without writing. `actor` must be a
 * verified steward ('steward:<id>'); verifying it is the caller's job (#117,
 * worker/handlers/admin/corrections.js). An acceptance must carry `apply`, a
 * #152 lifecycle event ({ eventKey?, op, args, prov, reason }) that names the
 * request's subject. Returns
 *   { status: 'ready', state, from, lifecycle_event_key, statements }
 *   { status: 'rejected' | 'rejected-conflict', code, reason, … }
 *
 * `statements` belong in ONE batch. The first is a guard: the batch aborts
 * with `cas_conflict` unless the request's latest action is still the one this
 * was decided from, so of two concurrent decisions exactly one is recorded,
 * and a registry change is never stored without the decision that made it.
 */
export async function prepareStewardAction(db, requestId, a, { now = Date.now() } = {}) {
  const no = (code, reason, extra = {}) => ({ status: 'rejected', code, reason, ...extra });
  if (!/^steward:.+/.test(a?.actor || '')) return no('bad_actor', 'actor must be a verified steward (steward:<id>)');
  if (!STATES.includes(a.state)) return no('unknown_state', 'unknown state');
  if (a.reason != null && !REASON_CATEGORIES.includes(a.reason)) return no('unknown_category', 'reason must be a published category');
  const cur = await latestAction(db, requestId);
  if (!cur) return no('request_not_found', 'no such request');
  if (a.base_action_id != null && a.base_action_id !== cur.action_id) {
    return { status: 'rejected-conflict', code: 'stale_request', reason: 'the request changed since it was read; re-read and retry', state: cur.state, action_id: cur.action_id };
  }
  if (!TRANSITIONS[cur.state].includes(a.state)) return no('invalid_transition', `cannot go from ${cur.state} to ${a.state}`, { state: cur.state });
  if (['rejected', 'needs-evidence', 'duplicate'].includes(a.state) && !a.reason) return no('category_required', `${a.state} needs a reason category`);
  let eventKey = null, change = [];
  if (a.state === 'accepted') {
    if (!a.apply || !a.apply.op) return no('apply_required', 'an acceptance must apply one #152 lifecycle event');
    // One event key per request, so an acceptance can never apply twice.
    const apply = { ...a.apply, eventKey: a.apply.eventKey || `corr:${requestId}` };
    const r = await planEvent(db, apply);
    if (r.status === 'rejected-conflict') return { status: 'rejected-conflict', code: 'registry_conflict', reason: r.error, lifecycle_event_key: apply.eventKey };
    if (!['ready', 'no-op'].includes(r.status)) return no('evidence_required', `lifecycle event not applied: ${r.status}`, { detail: r });
    if (r.status === 'ready') {
      const { subject_id } = await db.prepare('SELECT subject_id FROM correction_requests WHERE request_id = ?').bind(requestId).first();
      if (!r.touches.has(subject_id)) return no('unrelated_change', `the lifecycle event does not concern ${subject_id}`);
      change = r.statements;
    }
    eventKey = apply.eventKey;
  }
  const guard = db.prepare('INSERT INTO batch_guards (ok) SELECT (SELECT MAX(action_id) FROM correction_actions WHERE request_id = ?) = ?').bind(requestId, cur.action_id);
  const action = db.prepare(`INSERT INTO correction_actions (request_id, state, actor_kind, actor, reason, evidence, disputed,
      lifecycle_event_key, restatement_ref, recorded_at) VALUES (?, ?, 'steward', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(requestId, a.state, a.actor, a.reason ?? null, a.evidence == null ? null : JSON.stringify(a.evidence),
      a.disputed ? 1 : 0, eventKey, a.restatement_ref ?? null, now);
  return { status: 'ready', state: a.state, from: cur, lifecycle_event_key: eventKey, statements: [guard, ...change, action] };
}

/** Prepare a steward decision and commit it. Returns { status: 'recorded' | 'rejected' | 'rejected-conflict', ... }. */
export async function stewardAction(db, requestId, a, opts = {}) {
  const p = await prepareStewardAction(db, requestId, a, opts);
  if (p.status !== 'ready') return p;
  try { await db.batch(p.statements); } catch (e) {
    if (!/cas_conflict|UNIQUE|constraint/i.test(String(e?.message))) throw e;
    return { status: 'rejected-conflict', code: 'stale_request', reason: 'the request or the registry changed while this action was decided; nothing was recorded; re-read and retry', lifecycle_event_key: p.lifecycle_event_key };
  }
  return { status: 'recorded', state: p.state, lifecycle_event_key: p.lifecycle_event_key };
}

/** The reporter withdraws (authenticated by the request id they were given). */
export async function withdraw(db, requestId, { now = Date.now() } = {}) {
  const cur = await latestAction(db, requestId);
  if (!cur) return { status: 'rejected', reason: 'no such request' };
  if (!OPEN_STATES.includes(cur.state)) return { status: 'rejected', reason: `request is ${cur.state}` };
  const ins = await db.prepare(`INSERT INTO correction_actions (request_id, state, actor_kind, actor, reason, recorded_at)
    SELECT ?, 'withdrawn', 'reporter', 'reporter', 'reporter-withdrew', ?
     WHERE (SELECT MAX(action_id) FROM correction_actions WHERE request_id = ?) = ?`).bind(requestId, now, requestId, cur.action_id).run();
  if (!ins.meta?.changes) return { status: 'rejected-conflict', reason: 'the request changed while this withdrawal was decided; re-read and retry' };
  return { status: 'recorded', state: 'withdrawn' };
}

export async function currentState(db, requestId) {
  const a = await latestAction(db, requestId);
  return a ? a.state : null;
}

/** none | correction-open | disputed, for a subject. */
export async function subjectMarker(db, subjectId, { knownAt = Number.MAX_SAFE_INTEGER } = {}) {
  const { results } = await db.prepare(
    `SELECT a.state, a.disputed FROM correction_requests q
       JOIN correction_actions a ON a.action_id = (SELECT MAX(action_id) FROM correction_actions WHERE request_id = q.request_id AND recorded_at <= ?)
      WHERE q.subject_id = ? AND q.duplicate_of IS NULL`,
  ).bind(knownAt, subjectId).all();
  const open = results.filter((r) => OPEN_STATES.includes(r.state));
  if (open.some((r) => r.disputed)) return 'disputed';
  return open.length ? 'correction-open' : 'none';
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

// The public projection of one decided request. Reporter contact, note and
// claimed value never appear here; old and new values come from the
// registry event that applied the correction.
// Where a subject's public record lives, for as-published links.
const RECORD_BASE = { asset: '/api/v1/assets/', nft_collection: '/api/v1/assets/', entity: '/api/v1/entities/' };

function publicEntry(row, evs) {
  // A lifecycle operation may write several events (key, key#1, …): the old
  // value is the first event's before, the new value the last event's after.
  const ev = evs && evs.length ? evs[0] : null;
  const before = ev?.before_json ? JSON.parse(ev.before_json) : null;
  const lastEv = evs && evs.length ? evs[evs.length - 1] : null;
  const after = lastEv?.after_json ? JSON.parse(lastEv.after_json) : null;
  return {
    request_id: row.request_id,
    // The contract shape (#156). The flat pair stays for existing readers.
    subject: { subject_type: row.subject_type, subject_id: row.subject_id },
    subject_id: row.subject_id, subject_type: row.subject_type, field: row.field,
    state: row.state, reason_category: row.reason ?? null,
    old_value: before, new_value: after,
    effective_at: iso(after?.effective_at ?? after?.valid_from ?? ev?.observed_at ?? null),
    recorded_at: iso(row.recorded_at), received_at: iso(row.received_at),
    lifecycle_event_key: row.lifecycle_event_key ?? null,
    evidence_locator: ev?.evidence_locator ?? null,
    restatement_ref: row.restatement_ref ?? null,
    reporter_kind: row.reporter_kind,
    // When the registry recorded the change: reading the subject with
    // ?known_at= just before / at this time reproduces the record as it was
    // published without / with the correction (S04-035). Null if rejected.
    known_at: iso(lastEv?.recorded_at ?? null),
    links: lastEv?.recorded_at != null && RECORD_BASE[row.subject_type]
      ? { before: `${RECORD_BASE[row.subject_type]}${row.subject_id}?known_at=${lastEv.recorded_at - 1}`,
        after: `${RECORD_BASE[row.subject_type]}${row.subject_id}?known_at=${lastEv.recorded_at}` }
      : null,
  };
}

const DECIDED_SQL = `SELECT q.request_id, q.subject_id, q.subject_type, q.field, q.received_at, q.reporter_kind,
    a.state, a.reason, a.lifecycle_event_key, a.restatement_ref, a.recorded_at, a.action_id
  FROM correction_requests q
  JOIN correction_actions a ON a.action_id = (SELECT MAX(action_id) FROM correction_actions WHERE request_id = q.request_id)
  WHERE a.state IN ('accepted', 'rejected')`;

async function eventsOf(db, key) {
  const { results } = await db.prepare(
    `SELECT event_key, before_json, after_json, evidence_locator, observed_at, recorded_at FROM registry_events
      WHERE event_key = ? OR (substr(event_key, 1, ?) = ? AND substr(event_key, ?) GLOB '[0-9]*') ORDER BY id`,
  ).bind(key, key.length + 1, key + '#', key.length + 2).all();
  return results;
}

/** Public log: decided requests (accepted and rejected), newest first. */
export async function publicLog(db, { subjectId = null, since = 0, limit = 100 } = {}) {
  const { results } = await db.prepare(`${DECIDED_SQL} ${subjectId ? 'AND q.subject_id = ?' : ''} AND a.recorded_at > ?
      ORDER BY a.recorded_at DESC, a.action_id DESC LIMIT ?`).bind(...(subjectId ? [subjectId] : []), since, limit).all();
  const out = [];
  for (const r of results) {
    out.push(publicEntry(r, r.lifecycle_event_key ? await eventsOf(db, r.lifecycle_event_key) : null));
  }
  return out;
}

/** request → decision → lifecycle event → public log entry → restatement, by id. */
export async function requestTrace(db, requestId) {
  const req = await db.prepare('SELECT request_id, subject_id, field, received_at FROM correction_requests WHERE request_id = ?').bind(requestId).first();
  if (!req) return null;
  const { results: actions } = await db.prepare('SELECT state, actor_kind, reason, lifecycle_event_key, restatement_ref, recorded_at FROM correction_actions WHERE request_id = ? ORDER BY action_id').bind(requestId).all();
  const decision = actions[actions.length - 1];
  const event = decision?.lifecycle_event_key
    ? await db.prepare('SELECT event_key, op, subject_id, recorded_at FROM registry_events WHERE event_key = ?').bind(decision.lifecycle_event_key).first()
    : null;
  const log = (await publicLog(db, { subjectId: req.subject_id, limit: 1000 })).find((e) => e.request_id === requestId) || null;
  return { request: req, actions, decision, event, log, restatement_ref: decision?.restatement_ref ?? null };
}

/** Counts and median handling time (ms, received → decision), for #118. */
export async function metrics(db) {
  const { results } = await db.prepare(
    `SELECT q.request_id, q.received_at, q.duplicate_of, a.state, a.recorded_at FROM correction_requests q
       JOIN correction_actions a ON a.action_id = (SELECT MAX(action_id) FROM correction_actions WHERE request_id = q.request_id)`,
  ).all();
  const counts = { open: 0, accepted: 0, rejected: 0, duplicate: 0, withdrawn: 0, total: results.length };
  const durations = [];
  for (const r of results) {
    if (OPEN_STATES.includes(r.state)) counts.open++;
    else if (r.state in counts) counts[r.state]++;
    if (r.state === 'accepted' || r.state === 'rejected') durations.push(r.recorded_at - r.received_at);
  }
  durations.sort((a, b) => a - b);
  const n = durations.length;
  const median = n === 0 ? null : n % 2 ? durations[(n - 1) / 2] : Math.round((durations[n / 2 - 1] + durations[n / 2]) / 2);
  return { counts, median_handling_ms: median, decided: n };
}

/**
 * The steward queue: open requests, oldest first. This is a steward read
 * (#117 authorization): it includes the claimed value, note and reporter
 * kind, and is never routed publicly. Reporter contact is still left out;
 * a steward who must reply reads it from the request row on purpose.
 * `after` is the { received_at, request_id } of the last row already read.
 */
export async function stewardQueue(db, { limit = -1, after = null } = {}) {
  const { results } = await db.prepare(
    `SELECT q.request_id, q.subject_id, q.subject_type, q.field, q.claimed_value, q.note, q.evidence_links,
            q.reporter_kind, q.received_at, a.state, a.disputed, a.action_id
       FROM correction_requests q
       JOIN correction_actions a ON a.action_id = (SELECT MAX(action_id) FROM correction_actions WHERE request_id = q.request_id)
      WHERE a.state IN ('received', 'needs-evidence', 'under-review') AND q.duplicate_of IS NULL
        AND (q.received_at, q.request_id) > (?, ?)
      ORDER BY q.received_at, q.request_id LIMIT ?`,
  ).bind(after?.received_at ?? -1, after?.request_id ?? '', limit).all();
  return results.map((r) => ({ ...r, evidence_links: JSON.parse(r.evidence_links), disputed: !!r.disputed }));
}
