/**
 * worker/lib/shared-observation-store-d1.js — D1 persistence and scheduling
 * for shared observation jobs (#848), migration 0059.
 *
 * The rules are in worker/lib/shared-observation.js (groupJobs/jobFor,
 * project, planTick, watchdog). This file stores their inputs and outputs.
 * Membership is read through D1MembershipStore (#844, migration 0056).
 *
 * Not wired: no cron, route or binding calls it yet. A caller supplies the
 * read itself; nothing here fetches from a chain.
 *
 * Rules (each pinned by test/shared-observation-store-d1.mjs):
 *   - A job is public read parameters only. No tenant, book, rule or payer
 *     is stored on a job or an observation (the schema has no such column).
 *   - The subscription index follows current membership: an account that is
 *     monitored in a book subscribes that book; removal or monitor=false
 *     unsubscribes it. A job left with no subscriber is deactivated, never
 *     deleted, so its observations stay as evidence.
 *   - One public observation per (job, kind, height, content): a replay
 *     converges on the same row.
 *   - Projection is per book and re-reads that book's membership, rules and
 *     AI authorization at projection time. A book unlinked during a refresh
 *     gets a `dropped` projection; the other books are unaffected. Projecting
 *     the same observation twice writes nothing more.
 *   - An AI run request names the book's own payer and is a request only
 *     (the reservation is #858). Ingestion assigns no payer.
 *   - The watchdog writes one interruption per missed window and projects it
 *     to every subscribed book, whatever its AI balance or assistant state.
 *   - Owner-scoped reads: another user's projections are never returned.
 */

import { jobFor, project as projectPure, planTick, watchdog as watchdogPure } from "./shared-observation.js";
import { hashOf } from "./pi-hash.js";

export const SHARED_OBSERVATION_STORE_VERSION = "1.0.0";
export const DEFAULT_INTERVAL_MS = 15 * 60e3;
const SYNC_ATTEMPTS = 5;
// Binds: user id, portfolio id.
const HAS_RULE = `EXISTS (SELECT 1 FROM subject_alert_rules r WHERE r.user_id = ? AND r.target_type = 'portfolio' AND r.target_id = ? AND r.status = 'active')`;
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

function defaultRandom() { const b = new Uint8Array(16); crypto.getRandomValues(b); return b; }
function newId(prefix, random) {
  const b = random();
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 0; i < 26; i++) { s = ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return `${prefix}_${s}`;
}
const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });

/** eip155:<chain>:<address> → { network, address } */
function splitAccount(account_id) {
  const m = /^(eip155:\d+):(0x[0-9a-f]{40})$/.exec(account_id);
  return m ? { network: m[1], address: m[2] } : null;
}

export class D1SharedObservationStore {
  /**
   * membership: a D1MembershipStore over the same database.
   * opts.source / opts.filter: the public read every job uses (fixtures: "rpc", "erc20").
   */
  constructor(db, membership, { clock = Date.now, random = defaultRandom, source = "rpc", filter = "erc20", interval_ms = DEFAULT_INTERVAL_MS } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    if (!membership || typeof membership.members !== "function") throw new TypeError("membership store required");
    this.db = db; this.membership = membership; this.clock = clock; this.random = random;
    this.source = source; this.filter = filter; this.interval_ms = interval_ms;
  }

  /* ---------- subscription index ---------- */

  /**
   * Rebuild one book's subscriptions from its current membership.
   * `alerting`: whether the book is in the reserved risk_alert lane. Left out,
   * it is read from the owner's active alert rules on this portfolio (0060), so
   * a book whose reads all stopped for a while finds its lane again.
   * `hold`: a member source whose accounts are left out for now, used while an
   * account over its plan has not chosen which linked wallets to keep.
   * `add: false`: only stop reads that no longer belong, and start none.
   *
   * Every write is conditional on the membership version it was worked out
   * from. A rebuild that a newer change overtook writes nothing and starts
   * again, so it cannot bring back a wallet that was removed meanwhile.
   */
  async syncBook(userId, portfolioId, opts = {}) {
    for (let i = 0; i < SYNC_ATTEMPTS; i++) {
      const r = await this.#syncOnce(userId, portfolioId, opts);
      if (r.ok || r.error !== "stale_version") return r;
    }
    return fail("stale_version", 409);
  }

  async #syncOnce(userId, portfolioId, { alerting = null, hold = null, add = true }) {
    const m = await this.membership.members(userId, portfolioId);
    if (!m.ok) return m;
    const now = this.clock();
    const { results: existing } = await this.db.prepare(
      `SELECT job_id FROM shared_observation_subscriptions WHERE portfolio_id = ?`).bind(portfolioId).all();
    const had = new Set(existing.map((r) => r.job_id));
    const wanted = new Map();
    for (const e of m.members) {
      // An imported account comes from a file and is outside the plan's wallet
      // count (#1024), so it is never read from a chain.
      if (e.flags?.monitor === false || e.source === "imported" || e.source === hold) continue;
      const acct = splitAccount(e.account_id);
      if (!acct) continue;
      const job = jobFor({ source: this.source, chain: acct.network, address: acct.address, filter: this.filter });
      if (add || had.has(job.job_id)) wanted.set(job.job_id, { job, account_id: e.account_id });
    }
    const CURRENT = `(SELECT COUNT(*) FROM portfolio_membership_events WHERE portfolio_id = ?) = ?`;
    const current = [portfolioId, m.version];
    const stmts = [];
    for (const { job, account_id } of wanted.values()) {
      stmts.push(this.db.prepare(
        `INSERT INTO shared_observation_jobs (job_id, source, network, address, filter, lane, active, interval_ms, next_due_at, created_at)
         SELECT ?, ?, ?, ?, ?, 'background', 1, ?, ?, ? WHERE ${CURRENT}
         ON CONFLICT(job_id) DO UPDATE SET active = 1`)
        .bind(job.job_id, job.source, job.chain, job.address, job.filter, this.interval_ms, now, now, ...current));
      stmts.push(this.db.prepare(
        `INSERT INTO shared_observation_subscriptions (job_id, portfolio_id, user_id, account_id, membership_version, alerting, created_at)
         SELECT ?, ?, ?, ?, ?, ${alerting === null ? HAS_RULE : "?"}, ? WHERE ${CURRENT}
         ON CONFLICT(job_id, portfolio_id) DO UPDATE SET membership_version = excluded.membership_version, alerting = excluded.alerting`)
        .bind(job.job_id, portfolioId, userId, account_id, m.version, ...(alerting === null ? [userId, portfolioId] : [alerting ? 1 : 0]), now, ...current));
    }
    const gone = [...had].filter((id) => !wanted.has(id));
    for (const id of gone) {
      stmts.push(this.db.prepare(`DELETE FROM shared_observation_subscriptions WHERE job_id = ? AND portfolio_id = ? AND ${CURRENT}`).bind(id, portfolioId, ...current));
    }
    for (const id of new Set([...wanted.keys(), ...gone])) stmts.push(this.#laneAndActive(id));
    if (stmts.length) await this.db.batch(stmts);
    const after = await this.db.prepare(`SELECT ${CURRENT} AS same`).bind(...current).first();
    if (after.same !== 1) return fail("stale_version", 409);
    return { ok: true, version: m.version, subscribed: wanted.size, unsubscribed: gone.length };
  }

  /** After one of the owner's alert rules was created, changed or deleted: put their portfolios' reads in the lane they now need. */
  async refreshAlertLanes(userId) {
    const mine = "SELECT job_id FROM shared_observation_subscriptions WHERE user_id = ?";
    await this.db.batch([
      this.db.prepare(`UPDATE shared_observation_subscriptions SET alerting = EXISTS (SELECT 1 FROM subject_alert_rules r
          WHERE r.user_id = shared_observation_subscriptions.user_id AND r.target_type = 'portfolio'
            AND r.target_id = shared_observation_subscriptions.portfolio_id AND r.status = 'active') WHERE user_id = ?`).bind(userId),
      this.db.prepare(`UPDATE shared_observation_jobs SET lane = CASE WHEN EXISTS (SELECT 1 FROM shared_observation_subscriptions s
          WHERE s.job_id = shared_observation_jobs.job_id AND s.alerting = 1) THEN 'risk_alert' ELSE 'background' END WHERE job_id IN (${mine})`).bind(userId),
    ]);
  }

  // A job is active while it has a subscriber, and in the alert lane while
  // any subscriber is alerting. Never deleted.
  #laneAndActive(jobId) {
    return this.db.prepare(
      `UPDATE shared_observation_jobs SET
         active = EXISTS (SELECT 1 FROM shared_observation_subscriptions s WHERE s.job_id = shared_observation_jobs.job_id),
         lane = CASE WHEN EXISTS (SELECT 1 FROM shared_observation_subscriptions s WHERE s.job_id = shared_observation_jobs.job_id AND s.alerting = 1)
                     THEN 'risk_alert' ELSE 'background' END
       WHERE job_id = ?`).bind(jobId);
  }

  /** After a book is deleted (its subscriptions cascade), deactivate jobs nobody watches. */
  async sweepJobs() {
    const r = await this.db.prepare(
      `UPDATE shared_observation_jobs SET active = 0
        WHERE active = 1 AND NOT EXISTS (SELECT 1 FROM shared_observation_subscriptions s WHERE s.job_id = shared_observation_jobs.job_id)`).run();
    return { ok: true, deactivated: r.meta?.changes ?? 0 };
  }

  async job(jobId) {
    return this.db.prepare(`SELECT * FROM shared_observation_jobs WHERE job_id = ?`).bind(jobId).first();
  }

  /* ---------- scheduling ---------- */

  /**
   * Lease the jobs that run this tick. The lease is conditional, so two
   * schedulers racing on one tick never both run a job.
   */
  async leaseTick({ capacity, alert_reserve = 0, lease_ms = 5 * 60e3 } = {}) {
    const now = this.clock();
    const { results } = await this.db.prepare(
      `SELECT job_id, lane, next_due_at, lease_until FROM shared_observation_jobs WHERE active = 1 AND next_due_at <= ?`).bind(now).all();
    const plan = planTick(results, { now, capacity, alert_reserve });
    if (!plan.ok) return fail(plan.code, 400);
    const leased = [];
    for (const j of plan.run) {
      const r = await this.db.prepare(
        `UPDATE shared_observation_jobs SET lease_until = ?, last_attempt_at = ?
          WHERE job_id = ? AND active = 1 AND (lease_until IS NULL OR lease_until <= ?)`)
        .bind(now + lease_ms, now, j.job_id, now).run();
      if (r.meta?.changes === 1) leased.push(await this.job(j.job_id));
    }
    return { ok: true, leased, deferred: plan.deferred };
  }

  /**
   * Record one public observation for a job and release its lease.
   * obs: { kind: 'chain_read'|'community', height, observed_at, value, partial? }
   * A partial read keeps the job due now (its range is incomplete).
   */
  async recordObservation(jobId, obs) {
    if (!["chain_read", "community"].includes(obs?.kind)) return fail("invalid_kind", 400);
    const job = await this.job(jobId);
    if (!job) return fail("unknown_job", 404);
    const now = this.clock();
    const content_hash = hashOf({ value: obs.value ?? null, partial: !!obs.partial });
    const obs_id = newId("sob", this.random);
    const height = Number.isInteger(obs.height) ? obs.height : null;
    const dedupe_key = `${obs.kind}|${height ?? "-"}|${content_hash}`;
    const stmts = [this.db.prepare(
      `INSERT INTO shared_observations (obs_id, job_id, kind, height, observed_at, value_json, content_hash, partial, dedupe_key, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, dedupe_key) DO NOTHING`)
      .bind(obs_id, jobId, obs.kind, height, obs.observed_at ?? now, JSON.stringify(obs.value ?? null), content_hash, obs.partial ? 1 : 0, dedupe_key, now)];
    if (obs.kind === "chain_read") {
      stmts.push(obs.partial
        ? this.db.prepare(`UPDATE shared_observation_jobs SET lease_until = NULL, attempts = attempts + 1, next_due_at = ? WHERE job_id = ?`).bind(now, jobId)
        : this.db.prepare(`UPDATE shared_observation_jobs SET lease_until = NULL, attempts = 0, last_success_at = ?, last_height = COALESCE(?, last_height), next_due_at = ? + interval_ms WHERE job_id = ?`)
          .bind(now, height, now, jobId));
    }
    await this.db.batch(stmts);
    const row = await this.db.prepare(
      `SELECT obs_id FROM shared_observations WHERE job_id = ? AND dedupe_key = ?`).bind(jobId, dedupe_key).first();
    return { ok: true, obs_id: row.obs_id, replay: row.obs_id !== obs_id };
  }

  /** A failed read: release the lease and back off (doubling, capped at the interval). */
  async recordFailure(jobId) {
    const now = this.clock();
    const job = await this.job(jobId);
    if (!job) return fail("unknown_job", 404);
    const backoff = Math.min(job.interval_ms, 30e3 * 2 ** Math.min(job.attempts, 16));
    await this.db.prepare(`UPDATE shared_observation_jobs SET lease_until = NULL, attempts = attempts + 1, next_due_at = ? WHERE job_id = ?`)
      .bind(now + backoff, jobId).run();
    return { ok: true, next_due_at: now + backoff };
  }

  /* ---------- projection ---------- */

  /**
   * Project one observation to every book subscribed to its job, each from
   * its own current state. contextFor(userId, portfolioId) returns
   * { rules: [{ rule_id, permitted, fires(obs) }], ai: { authorized, payer_id, balance_nano } }.
   */
  async projectObservation(obsId, contextFor) {
    const o = await this.db.prepare(`SELECT * FROM shared_observations WHERE obs_id = ?`).bind(obsId).first();
    if (!o) return fail("unknown_observation", 404);
    const job = await this.job(o.job_id);
    const { results: subs } = await this.db.prepare(
      `SELECT portfolio_id, user_id FROM shared_observation_subscriptions WHERE job_id = ? ORDER BY portfolio_id`).bind(o.job_id).all();
    const observation = { job_id: o.job_id, kind: o.kind, value: JSON.parse(o.value_json), at: o.observed_at, height: o.height, partial: o.partial === 1 };
    const now = this.clock();
    const stmts = [];
    const outcomes = [];
    for (const s of subs) {
      // Re-read this book now: a book unlinked during the refresh is dropped here.
      const m = await this.membership.members(s.user_id, s.portfolio_id);
      const members = new Set(), monitored = new Set();
      for (const e of m.ok ? m.members : []) {
        const a = splitAccount(e.account_id);
        if (!a || a.network !== job.network) continue;
        members.add(a.address);
        if (e.flags?.monitor !== false) monitored.add(a.address);
      }
      const ctx = (await contextFor(s.user_id, s.portfolio_id)) || {};
      const book = { book_id: s.portfolio_id, members, monitored: monitored.has(job.address), rules: ctx.rules || [], ai: ctx.ai };
      const res = projectPure({ job_id: job.job_id, address: job.address }, observation, [book]);
      const out = res.outcomes[0];
      outcomes.push(out);
      stmts.push(this.db.prepare(
        `INSERT INTO shared_observation_projections (obs_id, portfolio_id, user_id, membership_version, outcome, dropped_reason, alerts_json, ai_run_json, ai_skipped, projected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(obs_id, portfolio_id) DO NOTHING`)
        .bind(obsId, s.portfolio_id, s.user_id, m.ok ? m.version : 0, out.dropped ? "dropped" : "projected", out.dropped ?? null,
          JSON.stringify(out.alerts), out.ai_run ? JSON.stringify(out.ai_run) : null, out.ai_skipped ?? null, now));
    }
    if (stmts.length) await this.db.batch(stmts);
    return { ok: true, obs_id: obsId, evidence: { job_id: o.job_id, kept: true }, outcomes };
  }

  /** One book's projections, newest first; another user's book returns nothing. */
  async projectionsFor(userId, portfolioId) {
    const { results } = await this.db.prepare(
      `SELECT p.obs_id, o.kind, o.observed_at, o.partial, p.membership_version, p.outcome, p.dropped_reason, p.alerts_json, p.ai_run_json, p.ai_skipped, p.projected_at
         FROM shared_observation_projections p JOIN shared_observations o ON o.obs_id = p.obs_id
        WHERE p.user_id = ? AND p.portfolio_id = ? ORDER BY p.projected_at DESC, p.obs_id`).bind(userId, portfolioId).all();
    return results.map(({ alerts_json, ai_run_json, partial, ...r }) => ({ ...r, partial: partial === 1, alerts: JSON.parse(alerts_json), ai_run: ai_run_json ? JSON.parse(ai_run_json) : null }));
  }

  /* ---------- watchdog ---------- */

  /**
   * Compare expected work with what happened. Each overdue job gets one
   * interruption observation per missed window, projected to every
   * subscribed book. contextFor is passed through to projection.
   */
  async watchdogTick(contextFor, { grace_ms = 0 } = {}) {
    const now = this.clock();
    const { results } = await this.db.prepare(
      `SELECT j.job_id, j.active, j.interval_ms, j.last_success_at, j.created_at,
              (SELECT COUNT(*) FROM shared_observation_subscriptions s WHERE s.job_id = j.job_id) AS subscribers
         FROM shared_observation_jobs j WHERE j.active = 1`).all();
    const missed = watchdogPure(results, { now, grace_ms });
    const written = [];
    for (const w of missed) {
      const value = { since: w.since, window: w.window };
      const content_hash = hashOf({ interruption: value });
      const obs_id = newId("sob", this.random);
      const dedupe_key = `interruption|-|${content_hash}`;
      await this.db.prepare(
        `INSERT INTO shared_observations (obs_id, job_id, kind, height, observed_at, value_json, content_hash, partial, dedupe_key, recorded_at)
         VALUES (?, ?, 'interruption', NULL, ?, ?, ?, 0, ?, ?) ON CONFLICT(job_id, dedupe_key) DO NOTHING`)
        .bind(obs_id, w.job_id, now, JSON.stringify(value), content_hash, dedupe_key, now).run();
      const row = await this.db.prepare(
        `SELECT obs_id FROM shared_observations WHERE job_id = ? AND dedupe_key = ?`).bind(w.job_id, dedupe_key).first();
      const p = await this.projectObservation(row.obs_id, contextFor);
      written.push({ job_id: w.job_id, obs_id: row.obs_id, new: row.obs_id === obs_id, outcomes: p.outcomes });
    }
    return { ok: true, interruptions: written };
  }
}
