// worker/lib/distribution-store-d1.js — keys, connections, quota, batches and
// receipts of the /v2 API in D1 (#797-#800, #867).
// ----------------------------------------------------------------------------
// The rules stay in dev-keys.js, mcp-grants.js, distribution-batch.js and
// distribution-events.js. This module loads the rows one request needs into the
// store those modules take, lets them decide, and writes the result with a
// condition, so two requests at once cannot both win.
//
// - Nothing is cached between requests: an end holds from the next read on.
// - A database that cannot be read or written throws. Callers answer 503.
// - The tables are proposed (docs/data-contracts/distribution-storage.sql).
//   No route uses this module yet.
// ----------------------------------------------------------------------------

import * as K from './dev-keys.js';
import * as G from './mcp-grants.js';
import * as B from './distribution-batch.js';
import * as E from './distribution-events.js';
import { customerQuotaId } from './ratings-v2.js';

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const DAY = 86_400_000;
const dayOf = (now) => new Date(now).toISOString().slice(0, 10);
const changed = (r) => Number(r?.meta?.changes ?? 0);

/* ---------- drafts: what somebody is about to confirm ---------- */

const putDraft = (db, id, user, body, expires_at) => db.prepare('INSERT INTO distribution_drafts (id, user_id, body_json, expires_at) VALUES (?, ?, ?, ?)').bind(id, user, JSON.stringify(body), expires_at).run();
async function getDraft(db, id) {
  const row = await db.prepare('SELECT body_json FROM distribution_drafts WHERE id = ?').bind(id).first();
  return row && JSON.parse(row.body_json);
}
const dropDraft = (db, id) => db.prepare('DELETE FROM distribution_drafts WHERE id = ?').bind(id);
export async function cancelDraft(db, id, user) {
  return { ok: true, cancelled: changed(await db.prepare('DELETE FROM distribution_drafts WHERE id = ? AND user_id = ?').bind(id, user).run()) === 1 };
}

/* ---------- keys (#798) ---------- */

const keyRow = (r) => ({ key_id: r.key_id, label: r.label, env: r.env, tenant: r.tenant, prefix: r.prefix, hash: r.hash, scopes: JSON.parse(r.scopes_json), books: JSON.parse(r.books_json),
  created_by: r.created_by, approval_ref: r.approval_ref, created_at: r.created_at, expires_at: r.expires_at, revoked_at: r.revoked_at, rotated_to: r.rotated_to });
function keyStore(row) {
  const s = K.emptyKeyStore();
  if (row) { s.keys.set(row.key_id, keyRow(row)); s.byHash.set(row.hash, row.key_id); }
  return s;
}
const KEY_COLUMNS = 'key_id, tenant, env, hash, prefix, label, scopes_json, books_json, created_by, approval_ref, created_at, expires_at';
const keyValues = (k) => [k.key_id, k.tenant, k.env, k.hash, k.prefix, k.label, JSON.stringify(k.scopes), JSON.stringify(k.books), k.created_by, k.approval_ref, k.created_at, k.expires_at];
const journalEnd = (db, id, at) => db.prepare('INSERT INTO distribution_revocations (target_id, revoked_at) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM distribution_revocations WHERE target_id = ?1 AND revoked_at IS NOT NULL)').bind(id, at);

export async function draftKey(db, req, { now, random }) {
  const s = K.emptyKeyStore(), r = K.draftKey(s, req, { now, random });
  if (r.ok) await putDraft(db, r.draft_id, req.created_by, s.drafts.get(r.draft_id), now + K.DRAFT_TTL_MS);
  return r;
}

/** Issue the key once: a second confirmation of the same draft finds none. */
export async function confirmKey(db, draft_id, opts) {
  const s = K.emptyKeyStore(), draft = await getDraft(db, draft_id);
  if (draft) s.drafts.set(draft_id, draft);
  const r = K.confirmKey(s, draft_id, opts);
  if (!r.ok) { if (r.code === 'draft_expired') await dropDraft(db, draft_id).run(); return r; }
  const [added] = await db.batch([
    db.prepare(`INSERT INTO distribution_keys (${KEY_COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM distribution_drafts WHERE id = ?)`).bind(...keyValues(s.keys.get(r.key.key_id)), draft_id),
    dropDraft(db, draft_id),
  ]);
  return changed(added) ? r : fail('no_draft');
}

const keyById = (db, id) => db.prepare('SELECT * FROM distribution_keys WHERE key_id = ?').bind(id).first();

/** isKeyAdmin(tenant, actor) may be async here; it is asked before the rules run, for the key's own tenant. */
async function managed(db, key_id, opts) {
  const row = await keyById(db, key_id);
  let allowed = false;
  try { allowed = !!row && typeof opts.isKeyAdmin === 'function' && await opts.isKeyAdmin(row.tenant, opts.actor) === true; } catch { /* refused */ }
  return { s: keyStore(row), opts: { ...opts, isKeyAdmin: () => allowed } };
}

export async function rotateKey(db, key_id, options) {
  const { s, opts } = await managed(db, key_id, options);
  const r = K.rotateKey(s, key_id, opts);
  if (!r.ok) return r;
  const next = s.keys.get(r.key.key_id), old = s.keys.get(key_id);
  const won = 'EXISTS (SELECT 1 FROM distribution_keys WHERE key_id = ? AND rotated_to = ?)';
  const [ended] = await db.batch([
    db.prepare('UPDATE distribution_keys SET rotated_to = ?, expires_at = MIN(expires_at, ?) WHERE key_id = ? AND rotated_to IS NULL AND revoked_at IS NULL').bind(next.key_id, old.expires_at, key_id),
    db.prepare(`INSERT INTO distribution_keys (${KEY_COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${won}`).bind(...keyValues(next), key_id, next.key_id),
    db.prepare(`INSERT INTO distribution_revocations (target_id, expires_at, rotated_to) SELECT ?, ?, ? WHERE ${won}`).bind(key_id, old.expires_at, next.key_id, key_id, next.key_id),
  ]);
  if (changed(ended)) return r;
  const now = await keyById(db, key_id); // somebody else ended it first
  return fail(!now || now.revoked_at != null ? 'not_found' : 'already_rotated');
}

export async function revokeKey(db, key_id, options) {
  const { s, opts } = await managed(db, key_id, options);
  const r = K.revokeKey(s, key_id, opts);
  if (!r.ok) return r;
  await db.batch([
    db.prepare('UPDATE distribution_keys SET revoked_at = ? WHERE key_id = ? AND revoked_at IS NULL').bind(opts.now, key_id),
    journalEnd(db, key_id, opts.now),
  ]);
  return { ok: true, key: K.redact(keyRow(await keyById(db, key_id))) };
}

/** Bearer value → authority, or a refusal. isActiveMember(tenant, user) may be async; only `true` passes. */
export async function authenticateKey(db, raw, { now, pepper, isActiveMember }) {
  const hash = K.keyDigest(raw, pepper);
  if (!hash) return fail('unauthenticated');
  const row = await db.prepare('SELECT * FROM distribution_keys WHERE hash = ?').bind(hash).first();
  const member = row ? await isActiveMember(row.tenant, row.created_by) : false;
  return K.authenticate(keyStore(row), raw, { now, pepper, isActiveMember: () => member });
}

export async function listKeys(db, tenant) {
  const { results } = await db.prepare('SELECT * FROM distribution_keys WHERE tenant = ? ORDER BY created_at DESC, key_id LIMIT 100').bind(tenant).all();
  return results.map((r) => K.redact(keyRow(r)));
}

/* ---------- quota: one count per customer and day ---------- */

const COUNT = 'INSERT INTO distribution_usage (quota_id, day, n) SELECT ?1, ?2, ?3 WHERE ?3 <= ?4 ON CONFLICT (quota_id, day) DO UPDATE SET n = n + excluded.n WHERE n + excluded.n <= ?4';

/** consume() counts once or refuses. It throws when the count cannot be written, and never estimates. */
export function quotaIn(db, { limitPerDay, clock = Date.now }) {
  if (!Number.isSafeInteger(limitPerDay) || limitPerDay < 0) throw new TypeError('quotaIn needs a whole daily limit');
  return {
    async consume({ quota_id, now = clock(), units = 1 }) {
      if (typeof quota_id !== 'string' || !quota_id) throw new TypeError('quotaIn needs a quota_id');
      if (!Number.isSafeInteger(units) || units < 1) throw new TypeError('quotaIn needs whole units');
      const day = dayOf(now), row = await db.prepare(COUNT + ' RETURNING n').bind(quota_id, day, units, limitPerDay).first();
      if (!row) return { ok: false, retry_after_s: Math.ceil((Date.parse(day + 'T00:00:00Z') + DAY - now) / 1000) };
      return { ok: true, remaining: limitPerDay - Number(row.n) };
    },
  };
}

/** Usage by day. A day without a row is null with its reason, never 0. */
export async function usageSeries(db, quota_id, days) {
  const rows = new Map((await db.prepare(`SELECT day, n FROM distribution_usage WHERE quota_id = ? AND day IN (${days.map(() => '?')})`).bind(quota_id, ...days).all()).results.map((r) => [r.day, Number(r.n)]));
  return K.usageSeries({ read: (_, day) => rows.get(day) ?? null }, quota_id, days);
}

/* ---------- connections (#800, #867) ---------- */

const grantRow = (r) => ({ ...JSON.parse(r.terms_json), grant_id: r.grant_id, tenant: r.tenant, user: r.user_id, created_at: r.created_at, expires_at: r.expires_at, revoked_at: r.revoked_at });
function grantStore(resource, rows) {
  const s = G.emptyGrantStore();
  s.resource = resource;
  for (const r of rows) { s.grants.set(r.grant_id, grantRow(r)); s.byToken.set(r.token_hash, r.grant_id); }
  return s;
}

export async function proposeGrant(db, req) {
  const s = G.emptyGrantStore(), r = G.proposeGrant(s, req);
  if (r.ok) await putDraft(db, r.proposal_id, req.user, s.proposals.get(r.proposal_id), req.now + G.PROPOSAL_TTL_MS);
  return r;
}

export async function confirmGrant(db, proposal_id, { resource, ...opts }) {
  if (!resource) throw new TypeError('a connection belongs to one MCP resource');
  const s = G.emptyGrantStore(), proposal = await getDraft(db, proposal_id);
  if (proposal) s.proposals.set(proposal_id, proposal);
  const r = G.confirmGrant(s, proposal_id, opts);
  if (!r.ok) { if (r.code === 'proposal_expired') await dropDraft(db, proposal_id).run(); return r; }
  const { grant_id, tenant, user, created_at, expires_at, revoked_at, ...terms } = s.grants.get(r.grant_id);
  const [added] = await db.batch([
    db.prepare(`INSERT INTO distribution_grants (grant_id, tenant, user_id, resource, token_hash, terms_json, created_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM distribution_drafts WHERE id = ?)`).bind(grant_id, tenant, user, resource, G.tokenHash(r.token_for_oauth_layer), JSON.stringify(terms), created_at, expires_at, proposal_id),
    dropDraft(db, proposal_id),
  ]);
  return changed(added) ? r : fail('no_proposal');
}

export async function revokeGrant(db, grant_id, { user, now }) {
  const [ended] = await db.batch([
    db.prepare('UPDATE distribution_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ? AND user_id = ?').bind(now, grant_id, user),
    db.prepare('INSERT INTO distribution_revocations (target_id, revoked_at) SELECT grant_id, revoked_at FROM distribution_grants WHERE grant_id = ?1 AND user_id = ?2 AND NOT EXISTS (SELECT 1 FROM distribution_revocations WHERE target_id = ?1 AND revoked_at IS NOT NULL)').bind(grant_id, user),
  ]);
  return changed(ended) ? { ok: true } : fail('not_found');
}

export async function listGrants(db, user, now) {
  const { results } = await db.prepare('SELECT * FROM distribution_grants WHERE user_id = ? ORDER BY created_at DESC, grant_id LIMIT 100').bind(user).all();
  return G.listGrants(grantStore(null, results), user, now);
}

/** Newest first, and nothing older than 90 days even if the daily delete has not run. */
export async function listActivity(db, user, now, { limit = 100 } = {}) {
  const { results } = await db.prepare(`SELECT a.* FROM distribution_activity a JOIN distribution_grants g ON g.grant_id = a.grant_id
    WHERE g.user_id = ? AND a.at > ? ORDER BY a.at DESC, a.id DESC LIMIT ?`).bind(user, now - G.ACTIVITY_RETENTION_MS, limit).all();
  return results.map(({ id, at, ...e }) => ({ ...e, at: new Date(at).toISOString() }));
}

/**
 * What createMcpServer needs for ONE request: `grants` starts empty, `refresh`
 * reads the presented grant again each time the server asks, and `flush` writes
 * the activity. The answer may be sent only after flush: a read that cannot be
 * recorded is not given.
 */
export function grantSession(db, resource) {
  const grants = G.emptyGrantStore();
  grants.resource = resource;
  return {
    grants,
    async refresh(token) {
      const row = typeof token === 'string' ? await db.prepare('SELECT * FROM distribution_grants WHERE token_hash = ? AND resource = ?').bind(G.tokenHash(token), resource).first() : null;
      const next = grantStore(resource, row ? [row] : []);
      grants.grants = next.grants;
      grants.byToken = next.byToken;
    },
    async flush() {
      const entries = grants.log.splice(0).filter((e) => e.grant_id);
      if (entries.length) await db.batch(entries.map((e) => db.prepare('INSERT INTO distribution_activity (grant_id, at, host, method, tool, outcome, fields, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(e.grant_id, Date.parse(e.at), e.host, e.method ?? null, e.tool ?? null, e.outcome, e.fields ?? 0, e.ref ?? null)));
    },
  };
}

/* ---------- after a restore ---------- */

/**
 * Apply a journal kept outside this database to it. Returns how many ends it
 * put back. Without a journal it refuses: an old backup alone would bring
 * ended keys and connections back.
 */
export async function reapplyRevocations(db, journal) {
  if (!Array.isArray(journal)) return fail('revocations_unavailable');
  let reapplied = 0;
  for (const r of journal) {
    const end = r.target_id.startsWith('key_')
      ? 'UPDATE distribution_keys SET revoked_at = ?1 WHERE key_id = ?2 AND (revoked_at IS NULL OR revoked_at > ?1)'
      : 'UPDATE distribution_grants SET revoked_at = ?1 WHERE grant_id = ?2 AND (revoked_at IS NULL OR revoked_at > ?1)';
    const [ended] = await db.batch(r.revoked_at != null ? [
      db.prepare(end).bind(r.revoked_at, r.target_id),
      journalEnd(db, r.target_id, r.revoked_at),
    ] : [
      db.prepare('UPDATE distribution_keys SET expires_at = MIN(expires_at, ?1), rotated_to = COALESCE(rotated_to, ?2) WHERE key_id = ?3 AND (expires_at > ?1 OR rotated_to IS NULL)').bind(r.expires_at, r.rotated_to, r.target_id),
      db.prepare('INSERT INTO distribution_revocations (target_id, expires_at, rotated_to) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM distribution_revocations WHERE target_id = ?1 AND rotated_to IS ?3)').bind(r.target_id, r.expires_at, r.rotated_to),
    ]);
    reapplied += changed(ended);
  }
  return { ok: true, reapplied };
}
export const readRevocations = async (db, after = 0, limit = 1000) => (await db.prepare('SELECT seq, target_id, revoked_at, expires_at, rotated_to FROM distribution_revocations WHERE seq > ? ORDER BY seq LIMIT ?').bind(after, limit).all()).results;

/* ---------- batches (#799) ---------- */

async function loadBatch(db, job_id) {
  const j = await db.prepare('SELECT * FROM distribution_batches WHERE job_id = ?').bind(job_id).first();
  const s = B.emptyBatchStore();
  if (!j) return s;
  const { results } = await db.prepare('SELECT * FROM distribution_batch_rows WHERE job_id = ? ORDER BY i').bind(job_id).all();
  s.jobs.set(job_id, { job_id, tenant: j.tenant, key_id: j.key_id, env: j.env, request_hash: j.request_hash, state: j.state, as_of: j.as_of, created_at: j.as_of, expires_at: j.expires_at, cursor: j.cursor,
    ...(j.state === 'queued' ? {} : { recipient: j.recipient }),
    rows: results.map((r) => { const result = r.result_json ? JSON.parse(r.result_json) : null; return { i: r.i, kind: r.kind, subject: r.subject, outcome: r.outcome, code: r.code, result, evidence: result?.evidence ?? null, revision: result?.revision?.id ?? null }; }) });
  return s;
}

export async function createBatch(db, { user, ...req }) {
  const find = () => db.prepare('SELECT job_id FROM distribution_batches WHERE tenant = ? AND env = ? AND idempotency_key = ?').bind(req.tenant, req.env ?? 'sandbox', req.idempotency_key ?? '').first();
  const replay = async (row) => {
    const s = await loadBatch(db, row.job_id);
    s.byKey.set(JSON.stringify([req.tenant, req.env ?? 'sandbox', req.idempotency_key]), row.job_id);
    return B.createBatch(s, req);
  };
  const before = await find();
  if (before) return replay(before);
  const s = B.emptyBatchStore(), r = B.createBatch(s, req);
  if (!r.ok) return r;
  const j = s.jobs.get(r.job.job_id);
  try {
    await db.batch([
      db.prepare("INSERT INTO distribution_batches (job_id, tenant, user_id, key_id, env, idempotency_key, request_hash, state, total, as_of, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)")
        .bind(j.job_id, j.tenant, user, j.key_id, j.env, req.idempotency_key, j.request_hash, j.rows.length, j.as_of, j.expires_at),
      db.prepare("INSERT INTO distribution_batch_rows (job_id, i, kind, subject) SELECT ?1, key, json_extract(value, '$.kind'), json_extract(value, '$.subject') FROM json_each(?2)").bind(j.job_id, JSON.stringify(j.rows)),
    ]);
  } catch (e) {
    const first = /UNIQUE/i.test(String(e?.message)) && await find(); // the same request sent twice at once
    if (first) return replay(first);
    throw e;
  }
  return r;
}

/**
 * Run rows from the cursor. Each row is one transaction: its outcome, its
 * charge and the cursor. It commits only while the job is running and the
 * cursor is still at this row, so a second runner, a crash or a cancellation
 * can neither bill a row twice nor bill one that was not stored.
 */
export async function runBatch(db, job_id, { ctx, store, limitPerDay, maxRows = B.MAX_ROWS, commitId, interrupt = () => {} }) {
  if (!Number.isSafeInteger(limitPerDay) || limitPerDay < 0) throw new TypeError('runBatch needs a whole daily limit');
  let s = await loadBatch(db, job_id), last = null;
  for (let done = 0; done < maxRows; done++) {
    const job = s.jobs.get(job_id), i = job?.cursor;
    let charged = false;
    const free = { consume() { charged = true; return { ok: true, remaining: null }; } };
    last = B.runBatch(s, job_id, { ctx: { ...ctx, quota: free }, store, maxRows: 1 });
    if (!last.ok || last.paused || job.cursor === i) break;
    const row = job.rows[i], bill = charged && ['good', 'partial'].includes(row.outcome) ? 1 : 0, id = commitId(), quota_id = customerQuotaId(ctx.auth), day = dayOf(ctx.now);
    if (bill && limitPerDay < 1) return { ok: true, job: (await summaryOf(db, job_id)), paused: 'quota_exhausted', retry_after_s: untilTomorrow(ctx.now) };
    if (i === 0) await db.prepare("UPDATE distribution_batches SET state = 'running', recipient = ? WHERE job_id = ? AND state = 'queued'").bind(ctx.recipient ?? null, job_id).run();
    await interrupt(i);
    const mine = 'EXISTS (SELECT 1 FROM distribution_batch_rows WHERE job_id = ? AND i = ? AND commit_id = ?)';
    const [stored] = await db.batch([
      db.prepare(`UPDATE distribution_batch_rows SET outcome = ?1, code = ?2, result_json = ?3, billed = ?4, commit_id = ?5 WHERE job_id = ?6 AND i = ?7 AND outcome IS NULL
        AND EXISTS (SELECT 1 FROM distribution_batches WHERE job_id = ?6 AND cursor = ?7 AND state = 'running' AND recipient IS ?8)
        AND (?4 = 0 OR COALESCE((SELECT n FROM distribution_usage WHERE quota_id = ?9 AND day = ?10), 0) < ?11)`)
        .bind(row.outcome, row.code ?? null, row.result ? JSON.stringify(row.result) : null, bill, id, job_id, i, ctx.recipient ?? null, quota_id, day, limitPerDay),
      db.prepare(`INSERT INTO distribution_usage (quota_id, day, n) SELECT ?, ?, 1 WHERE ? = 1 AND ${mine} ON CONFLICT (quota_id, day) DO UPDATE SET n = n + 1`).bind(quota_id, day, bill, job_id, i, id),
      db.prepare(`UPDATE distribution_batches SET cursor = cursor + 1, state = CASE WHEN cursor + 1 >= total THEN 'complete' ELSE state END WHERE job_id = ? AND ${mine}`).bind(job_id, job_id, i, id),
    ]);
    if (!changed(stored)) { // out of quota, cancelled, or another runner is ahead: say which, from the database
      s = await loadBatch(db, job_id);
      const now = s.jobs.get(job_id);
      if (now && now.state === 'running' && now.cursor === i) return { ok: true, job: await summaryOf(db, job_id), paused: now.recipient === (ctx.recipient ?? null) ? 'quota_exhausted' : 'recipient_mismatch', retry_after_s: untilTomorrow(ctx.now) };
    }
  }
  if (!last) return s.jobs.has(job_id) ? { ok: true, job: await summaryOf(db, job_id) } : fail('not_found');
  return last.ok ? { ...last, job: await summaryOf(db, job_id) } : last;
}
const untilTomorrow = (now) => Math.ceil((Date.parse(dayOf(now) + 'T00:00:00Z') + DAY - now) / 1000);
async function summaryOf(db, job_id) {
  const s = await loadBatch(db, job_id), job = s.jobs.get(job_id);
  return B.batchSummary(job);
}

export async function cancelBatch(db, job_id, { tenant, env = 'sandbox' }) {
  const s = await loadBatch(db, job_id), r = B.cancelBatch(s, job_id, { tenant, env });
  if (!r.ok) return r;
  await db.batch([
    db.prepare("UPDATE distribution_batches SET state = 'cancelled' WHERE job_id = ? AND state IN ('queued','running')").bind(job_id),
    db.prepare("UPDATE distribution_batch_rows SET outcome = 'cancelled' WHERE job_id = ?1 AND outcome IS NULL AND EXISTS (SELECT 1 FROM distribution_batches WHERE job_id = ?1 AND state = 'cancelled')").bind(job_id),
  ]);
  return { ok: true, job: await summaryOf(db, job_id) };
}

export const readBatch = async (db, job_id, opts) => B.readResults(await loadBatch(db, job_id), job_id, opts);

/* ---------- event receipts (#799) ---------- */

export const LEASE_MS = 60_000;

/** One delivery attempt. Only the caller that takes the lease may call the receiver. */
export async function deliverEvent(db, { tenant, event, now, ...rest }) {
  await db.prepare('INSERT INTO distribution_deliveries (tenant, event_id, next_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').bind(tenant.id, event.id, now).run();
  const got = await db.prepare(`UPDATE distribution_deliveries SET lease_until = ?1 WHERE tenant = ?2 AND event_id = ?3 AND (lease_until IS NULL OR lease_until <= ?4) AND next_at <= ?4
    AND (disposition IS NULL OR disposition = 'retry_scheduled')`).bind(now + LEASE_MS, tenant.id, event.id, now).run();
  const before = await receiptOf(db, tenant.id, event.id);
  if (!changed(got)) return before;
  const outbox = E.emptyOutbox();
  outbox.records.set(JSON.stringify([tenant.id, event.id]), before);
  const rec = await E.deliver(outbox, { tenant, event, now, ...rest });
  await db.prepare('UPDATE distribution_deliveries SET attempts = ?, disposition = ?, next_at = ?, history_json = ?, lease_until = NULL WHERE tenant = ? AND event_id = ? AND lease_until = ?')
    .bind(rec.attempts, rec.disposition, rec.next_at, JSON.stringify(rec.history), tenant.id, event.id, now + LEASE_MS).run();
  return rec;
}
export async function receiptOf(db, tenant, event_id) {
  const r = await db.prepare('SELECT * FROM distribution_deliveries WHERE tenant = ? AND event_id = ?').bind(tenant, event_id).first();
  return r ? { event_id, attempts: r.attempts, disposition: r.disposition, next_at: r.next_at, history: JSON.parse(r.history_json) } : null;
}

/* ---------- daily clean-up ---------- */

/** Bounded deletes for the retention job: old activity, unconfirmed drafts, expired batches. Ends are never deleted. */
export async function pruneDistribution(db, now, { limit = 5000 } = {}) {
  // Counted from the rows themselves: D1's "changes" also counts what a cascade removes.
  const run = async (sql, before) => (await db.prepare(sql + ' RETURNING 1 AS x').bind(before, limit).all()).results.length;
  return {
    activity: await run('DELETE FROM distribution_activity WHERE id IN (SELECT id FROM distribution_activity WHERE at <= ? LIMIT ?)', now - G.ACTIVITY_RETENTION_MS),
    drafts: await run('DELETE FROM distribution_drafts WHERE id IN (SELECT id FROM distribution_drafts WHERE expires_at <= ? LIMIT ?)', now),
    batches: await run('DELETE FROM distribution_batches WHERE job_id IN (SELECT job_id FROM distribution_batches WHERE expires_at <= ? LIMIT ?)', now),
  };
}
