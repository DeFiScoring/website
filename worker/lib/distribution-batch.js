// worker/lib/distribution-batch.js — bounded batch ratings (#799).
// ----------------------------------------------------------------------------
// A batch is a list of up to MAX_ROWS subjects read at one pinned as_of
// (the creation time). Each row is resolved by the same getRating as the
// single-subject API, so the response policy is identical.
//
//   createBatch   idempotent by (tenant, environment, idempotency_key); same key with a
//                 different body is a conflict
//   runBatch      resumes from the cursor; a row's outcome and its billing
//                 are committed together, so an interruption or a repeat
//                 never bills a row twice
//   cancelBatch   stops further rows; unprocessed rows are "cancelled",
//                 never billed
//   readResults   paged by cursor; re-checks the reader's current grants so
//                 a row the reader may no longer see comes back "denied",
//                 and current data rights so a field withdrawn after the
//                 run is blanked, for the recipient the job ran for. The purpose
//                 is decided again too, so an ended authorization or a dispute
//                 closes a stored row (#745). During
//                 a source outage it answers "stale", as a single read does.
//                 Each row says whether its revision is still current,
//                 superseded or withdrawn
//   expiry        after expires_at results are gone, not stale-served
// ----------------------------------------------------------------------------

import { authorityFresh, authorizeSubject, getRating, purposeAllows, redactRating, revisionAt, withheldFields } from './ratings-v2.js';
import { hashOf } from './pi-hash.js';

export const MAX_ROWS = 100;
export const DEFAULT_TTL_MS = 24 * 3600_000;
export const OUTCOMES = Object.freeze(['good', 'partial', 'denied', 'unsupported', 'not_found', 'cancelled', 'error']);
const DENIED = new Set(['denied_book', 'missing_scope', 'cross_book_evidence', 'wrong_environment', 'purpose_denied']);
const BILLABLE = new Set(['good', 'partial']);

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

export function emptyBatchStore() {
  return { jobs: new Map(), byKey: new Map(), billing: new Map() };
}

export function createBatch(bs, { tenant, key_id, idempotency_key, rows, now, env = 'sandbox', ttl_ms = DEFAULT_TTL_MS }) {
  if (!tenant || !idempotency_key || !['sandbox', 'production'].includes(env)) return fail('invalid_batch');
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) return fail('batch_size', { max: MAX_ROWS });
  for (const r of rows) if (!r || typeof r.kind !== 'string' || typeof r.subject !== 'string' || Object.keys(r).length !== 2) return fail('invalid_row');
  const request_hash = hashOf(rows);
  const k = JSON.stringify([tenant, env, idempotency_key]);
  const existing = bs.byKey.get(k);
  if (existing) {
    const job = bs.jobs.get(existing);
    if (job.request_hash !== request_hash) return fail('idempotency_conflict');
    return { ok: true, job: summary(job), replayed: true };
  }
  const job_id = 'bat_' + hashOf({ k, now }).slice(7, 23);
  const job = {
    job_id, tenant, key_id, env, request_hash, state: 'queued', as_of: now, created_at: now,
    expires_at: now + Math.min(ttl_ms, DEFAULT_TTL_MS), cursor: 0,
    rows: rows.map((r, i) => ({ i, kind: r.kind, subject: r.subject, outcome: null })),
  };
  bs.jobs.set(job_id, job);
  bs.byKey.set(k, job_id);
  return { ok: true, job: summary(job), replayed: false };
}

export { summary as batchSummary };
function summary(j) {
  const counts = Object.fromEntries(OUTCOMES.map((o) => [o, j.rows.filter((r) => r.outcome === o).length]));
  return { job_id: j.job_id, state: j.state, cursor: j.cursor, total: j.rows.length, as_of: new Date(j.as_of).toISOString(), expires_at: new Date(j.expires_at).toISOString(), counts };
}

function classify(res) {
  if (res.ok) {
    const b = res.body;
    const gaps = b.rating.value === null || b.components.some((c) => c.value === null);
    return { outcome: gaps ? 'partial' : 'good', result: b };
  }
  if (res.code === 'unsupported_kind' || res.code === 'invalid_subject') return { outcome: 'unsupported', code: res.code };
  if (DENIED.has(res.code)) return { outcome: 'denied', code: res.code };
  if (res.code === 'not_found' || res.code === 'no_revision_at_as_of') return { outcome: 'not_found', code: res.code };
  return null;   // stale, quota, counter lost: retryable; the row stays unprocessed
}

/**
 * Process rows from the cursor. `interrupt(i)` (tests) may throw to simulate a
 * crash between rows. Returns the summary plus `paused` when a retryable
 * refusal stopped the run.
 */
export function runBatch(bs, job_id, { ctx, store, maxRows = MAX_ROWS, interrupt = () => {} }) {
  const job = bs.jobs.get(job_id);
  if (!job || job.tenant !== ctx.auth?.tenant) return fail('not_found');
  if (!batchEnvMatches(job, ctx.auth, store)) return fail('wrong_environment');
  if (ctx.now >= job.expires_at) { expire(job); return fail('expired'); }
  if (job.state === 'cancelled' || job.state === 'complete') return { ok: true, job: summary(job) };
  const recipient = ctx.recipient ?? null;
  if (job.recipient !== undefined && job.recipient !== recipient) return fail('recipient_mismatch');
  job.recipient = recipient;
  job.state = 'running';
  let done = 0;
  while (job.cursor < job.rows.length && done < maxRows) {
    const row = job.rows[job.cursor];
    interrupt(row.i);
    const res = getRating({ ...ctx, channel: 'batch', quota: billOnce(bs, job, row, ctx.quota) }, store,
      { kind: row.kind, subject: row.subject, as_of: new Date(job.as_of).toISOString() });
    const c = classify(res);
    if (!c) return { ok: true, job: summary(job), paused: res.code, retry_after_s: res.retry_after_s };
    // Commit outcome and billing together.
    row.outcome = c.outcome;
    row.code = c.code ?? null;
    row.result = c.result ?? null;
    row.evidence = c.result?.evidence ?? null;
    row.revision = c.result?.revision?.id ?? null;
    if (!BILLABLE.has(c.outcome)) bs.billing.delete(`${job.job_id}:${row.i}`);
    else if (bs.billing.get(`${job.job_id}:${row.i}`) === 'pending') bs.billing.set(`${job.job_id}:${row.i}`, 'billed');
    job.cursor++;
    done++;
  }
  if (job.cursor >= job.rows.length) job.state = 'complete';
  return { ok: true, job: summary(job) };
}

/**
 * Quota wrapper: a row already billed (even if the crash came after billing
 * and before the outcome commit) is not billed again.
 */
function billOnce(bs, job, row, quota) {
  const key = `${job.job_id}:${row.i}`;
  return {
    consume(args) {
      const st = bs.billing.get(key);
      if (st === 'billed' || st === 'pending') return { ok: true, remaining: null };
      const r = quota.consume(args);
      if (r && r.ok) bs.billing.set(key, 'pending');
      return r;
    },
  };
}

export function cancelBatch(bs, job_id, { tenant, env = 'sandbox' }) {
  const job = bs.jobs.get(job_id);
  if (!job || job.tenant !== tenant) return fail('not_found');
  if (job.env !== env) return fail('wrong_environment');
  if (job.state !== 'complete') {
    job.state = 'cancelled';
    for (const r of job.rows) if (r.outcome === null) { r.outcome = 'cancelled'; bs.billing.delete(`${job.job_id}:${r.i}`); }
  }
  return { ok: true, job: summary(job) };
}

function expire(job) {
  job.state = 'expired';
  for (const r of job.rows) { r.result = null; }
}

function batchEnvMatches(job, auth, store) {
  const env = job.env || 'sandbox';
  return env === (auth.env || 'sandbox') && env === (store.environment || 'sandbox');
}

/** Whether the row's revision is still the one in force. The stored result never changes. */
function correctionOf(store, row, now) {
  const current = revisionAt(store.ratings.get(row.subject) || [], null, now);
  if (!current) return { status: 'withdrawn', superseded_by: null };
  return current.revision === row.revision ? { status: 'current', superseded_by: null } : { status: 'superseded', superseded_by: current.revision };
}

/** Page of results. Rows the reader may not see now are returned as denied, without content. */
export function readResults(bs, job_id, { auth, store, now, rights = null, cursor = 0, limit = 25 }) {
  const job = bs.jobs.get(job_id);
  if (!job || job.tenant !== auth?.tenant) return fail('not_found');
  if (!batchEnvMatches(job, auth, store)) return fail('wrong_environment');
  if (!auth.scopes?.includes('ratings:read')) return fail('missing_scope');
  if (now >= job.expires_at) { expire(job); return fail('expired'); }
  const fresh = authorityFresh({ now }, store);
  if (!fresh.ok) return fresh;
  if (!Number.isInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1) return fail('invalid_page');
  const lim = Math.min(limit, MAX_ROWS);
  const page = job.rows.slice(cursor, cursor + lim).map((r) => {
    const base = { i: r.i, kind: r.kind, subject: r.subject, outcome: r.outcome };
    if (r.outcome === null) return { ...base, outcome: 'pending' };
    if (r.outcome === 'good' || r.outcome === 'partial') {
      const access = authorizeSubject({ auth }, store, { scope: 'ratings:read', subjectId: r.subject, kind: r.kind });
      if (!access.ok) return { ...base, outcome: 'denied', code: access.code };
      const purpose = purposeAllows({ auth, now, channel: 'batch', recipient: job.recipient }, store, { subject: r.subject, kind: r.kind, book: access.subj.book ?? null, op: 'rating' });
      if (!purpose.ok) return { ...base, outcome: 'denied', code: purpose.code };
      const ev = r.evidence && store.evidence.get(r.evidence.id);
      if (r.evidence && (!ev || (ev.book ?? null) !== (access.subj.book ?? null))) return { ...base, outcome: 'denied', code: 'cross_book_evidence' };
      if (ev && ev.final !== true) return { ...base, outcome: 'error', code: 'not_final' };
      const now_withheld = withheldFields({ rights, channel: 'batch', recipient: job.recipient }, store, { subject: r.subject, kind: r.kind, revision: r.revision });
      if (!now_withheld.ok) return { ...base, outcome: 'denied', code: now_withheld.code };
      const result = redactRating(r.result, now_withheld.withheld);
      return { ...base, revision: r.revision, evidence: result.evidence, correction: correctionOf(store, r, now), result };
    }
    return { ...base, code: r.code ?? null };
  });
  const next = cursor + lim < job.rows.length ? cursor + lim : null;
  return { ok: true, job: summary(job), rows: page, next_cursor: next };
}

export function billedRows(bs, job_id) {
  return [...bs.billing.entries()].filter(([k, v]) => k.startsWith(job_id + ':') && v !== undefined).length;
}
