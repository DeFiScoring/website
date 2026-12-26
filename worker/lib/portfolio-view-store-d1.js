/**
 * worker/lib/portfolio-view-store-d1.js — portfolio snapshot jobs and sealed
 * views on D1 (#847), migration 0069.
 *
 * The rules of a view live in portfolio-cutoff.js (sealView). This file fixes
 * the required sources before anything is read, stores what was sealed, and
 * never changes a stored row.
 *
 *   requestView  signed-in owner: creates the job, or finds the same one
 *   sealJob      internal: the collector's reads for one job. No route calls
 *                it, so a client can never supply a balance or a price
 *   loadView     signed-in owner: the job, its versions and one projection
 *
 * No collector exists yet: chain and price sources are not admitted (#785).
 * Until one does, a job stays `pending` and shows no figure.
 */

import { snapshotAt, membersAt } from "./portfolio-membership.js";
import { sealView, requiredPartitions, jobIdFor, clientProjection } from "./portfolio-cutoff.js";
import { CHAINS } from "./chains.js";

export const VIEW_POLICY_REVISION = "portfolio-view-policy/1";
export const MAX_PENDING_JOBS = 10;
const MAX_VIEW_BYTES = 1_500_000;   // D1 refuses a row over 2 MB

const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const notMonitored = (m) => m.source === "imported" || m.flags?.monitor === false;
const NOT_FOUND = Object.freeze({ ok: false, error: "not_found", http: 404 });

/**
 * What a view needs besides each wallet: a price and token facts for every
 * asset the portfolio already records, and a rate when it is not kept in USD.
 * An asset first found by the read itself is not on this list, so it makes the
 * view partial (value_every_holding) rather than silently unpriced.
 */
export function viewPolicy({ asset_ids = [], base_currency = "USD" } = {}) {
  const ids = [...new Set(asset_ids.filter((x) => typeof x === "string" && x))].sort();
  return {
    revision: VIEW_POLICY_REVISION,
    market: ids, token: ids, fx: base_currency === "USD" ? [] : [`USD/${base_currency}`],
    supported_chains: CHAINS.map((c) => `eip155:${c.chainId}`),
    value_every_holding: true,
  };
}

export class D1PortfolioViewStore {
  constructor(db, membership, { clock = Date.now } = {}) {
    if (!db || typeof db.prepare !== "function") throw new TypeError("D1 binding required");
    if (!membership || typeof membership.loadBook !== "function") throw new TypeError("membership store required");
    this.db = db; this.membership = membership; this.clock = clock;
  }

  async requestView(userId, portfolioId, { cutoff } = {}) {
    const loaded = await this.membership.loadBook(userId, portfolioId);
    if (!loaded.ok) return NOT_FOUND;
    const now = this.clock();
    if (!Number.isSafeInteger(cutoff) || cutoff <= 0) return fail("invalid_request", 400, { field: "cutoff" });
    if (cutoff > now) return fail("invalid_request", 400, { field: "cutoff", reason: "in_the_future" });
    // The time of the last recorded change, not of this request: a repeat
    // finds the same membership and so the same job.
    const known = loaded.book.events.reduce((t, e) => Math.max(t, e.known_at), 0);
    const snapshot = snapshotAt(loaded.book, cutoff, known);
    if (!snapshot.members.length) return fail("no_members", 422, { reason: "the portfolio held no wallet at the cutoff" });
    const pf = await this.db.prepare("SELECT base_currency FROM portfolios WHERE id = ? AND user_id = ?").bind(portfolioId, userId).first();
    if (!pf) return NOT_FOUND;
    const { results } = await this.db.prepare("SELECT DISTINCT asset_id FROM portfolio_positions WHERE portfolio_id = ? AND asset_id IS NOT NULL ORDER BY asset_id")
      .bind(portfolioId).all();
    const policy = viewPolicy({ asset_ids: results.map((r) => r.asset_id), base_currency: pf.base_currency });
    // Not read: an imported account, one the owner or the plan paused at the
    // cutoff, and one paused now. The last covers a plan that ended after the
    // cutoff asked for.
    const paused = new Set(membersAt(loaded.book, Infinity).filter(notMonitored).map((m) => m.account_id));
    policy.not_monitored = snapshot.members.filter((m) => notMonitored(m) || paused.has(m.account_id)).map((m) => m.account_id);
    const jobId = jobIdFor({ tenant_id: userId, book_id: portfolioId, membership_version: snapshot.membership_version, cutoff, policy_revision: policy.revision });
    const ins = await this.db.prepare(
      `INSERT INTO portfolio_view_jobs (job_id, user_id, portfolio_id, membership_version, cutoff, policy_revision, policy_json, snapshot_json, required_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM portfolio_view_jobs j WHERE j.user_id = ? AND NOT EXISTS (SELECT 1 FROM portfolio_views v WHERE v.job_id = j.job_id)) < ?
       ON CONFLICT(job_id) DO NOTHING`)
      .bind(jobId, userId, portfolioId, snapshot.membership_version, cutoff, policy.revision, JSON.stringify(policy), JSON.stringify(snapshot),
        JSON.stringify(requiredPartitions(snapshot, policy)), now, userId, MAX_PENDING_JOBS).run();
    const job = await this.#job(userId, portfolioId, jobId);
    if (!job) return fail("too_many_pending", 429, { pending_limit: MAX_PENDING_JOBS });
    return { ok: true, created: ins.meta.changes === 1, job_id: jobId };
  }

  #job(userId, portfolioId, jobId) {
    return this.db.prepare("SELECT * FROM portfolio_view_jobs WHERE job_id = ? AND portfolio_id = ? AND user_id = ?").bind(jobId, portfolioId, userId).first();
  }

  /**
   * Seal what a collector read for one job. The same reads again change
   * nothing. Different reads need `correction: true` and become the next
   * version; the earlier one stays as it was.
   */
  async sealJob(jobId, reads, { correction = false } = {}) {
    const job = await this.db.prepare("SELECT * FROM portfolio_view_jobs WHERE job_id = ?").bind(jobId).first();
    if (!job) return NOT_FOUND;
    const snapshot = JSON.parse(job.snapshot_json);
    const policy = JSON.parse(job.policy_json);
    // Evidence for a wallet that is not monitored is not accepted: the view
    // says it is missing.
    const paused = new Set(policy.not_monitored);
    const kept = (Array.isArray(reads) ? reads : []).filter((r) => !(r?.kind === "wallet" && paused.has(r.key)));
    const seal = (supersedes) => sealView({ tenant_id: job.user_id, snapshot, membership_version: job.membership_version, cutoff: job.cutoff,
      policy, reads: kept, supersedes });
    const last = await this.#latest(jobId);
    const same = seal(last?.supersedes ?? null);
    if (same.ok === false) return fail(same.code, 409);
    if (last && same.view_hash === last.view_hash) return { ok: true, already_sealed: true, seq: last.seq, view_hash: last.view_hash, status: last.status };
    if (last && !correction) return fail("already_sealed", 409, { view_hash: last.view_hash });
    const view = last ? seal(last.view_hash) : same;
    const text = JSON.stringify(view);
    if (new TextEncoder().encode(text).length > MAX_VIEW_BYTES) return fail("view_too_large", 413);
    const seq = (last?.seq ?? 0) + 1;
    try {
      await this.db.prepare("INSERT INTO portfolio_views (job_id, seq, view_hash, status, supersedes, view_json, sealed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(jobId, seq, view.view_hash, view.status, view.supersedes, text, this.clock()).run();
    } catch (e) {
      if (!/portfolio_view_stale|UNIQUE|PRIMARY KEY/i.test(String(e?.message || e))) throw e;
      // Another writer sealed first. The same evidence is the same view.
      const now = await this.#latest(jobId);
      return now?.view_hash === view.view_hash ? { ok: true, already_sealed: true, seq: now.seq, view_hash: now.view_hash, status: now.status }
        : fail("already_sealed", 409, { view_hash: now?.view_hash ?? null });
    }
    return { ok: true, already_sealed: false, seq, view_hash: view.view_hash, status: view.status };
  }

  #latest(jobId) {
    return this.db.prepare("SELECT seq, view_hash, status, supersedes FROM portfolio_views WHERE job_id = ? ORDER BY seq DESC LIMIT 1").bind(jobId).first();
  }

  /** The job, every version's hash, and the newest view (or the one named). */
  async loadView(userId, portfolioId, jobId, { view_hash = null, audience = "browser" } = {}) {
    const job = await this.#job(userId, portfolioId, jobId);
    if (!job) return NOT_FOUND;
    const { results: versions } = await this.db.prepare("SELECT seq, view_hash, status, supersedes, sealed_at FROM portfolio_views WHERE job_id = ? ORDER BY seq").bind(jobId).all();
    const pick = view_hash === null ? versions[versions.length - 1] : versions.find((v) => v.view_hash === view_hash);
    if (view_hash !== null && !pick) return NOT_FOUND;
    const snapshot = JSON.parse(job.snapshot_json);
    const required = JSON.parse(job.required_json);
    let view = null;
    if (pick) {
      const row = await this.db.prepare("SELECT view_json FROM portfolio_views WHERE job_id = ? AND seq = ?").bind(jobId, pick.seq).first();
      view = clientProjection(JSON.parse(row.view_json), audience);
      if (view.error) return fail("invalid_request", 400, { field: "audience" });
    }
    const cur = await this.db.prepare("SELECT COUNT(*) AS n FROM portfolio_membership_events WHERE portfolio_id = ?").bind(portfolioId).first();
    return {
      ok: true,
      job: {
        job_id: jobId, portfolio_id: portfolioId, state: versions.length ? "sealed" : "pending",
        cutoff: new Date(job.cutoff).toISOString(), membership_version: job.membership_version, policy_revision: job.policy_revision,
        snapshot_hash: snapshot.snapshot_hash, required, not_monitored: JSON.parse(job.policy_json).not_monitored,
        requested_at: new Date(job.created_at).toISOString(),
        membership_changed_since: Number(cur.n) !== job.membership_version,
      },
      view,
      superseded: !!pick && pick.seq !== versions.length,
      versions: versions.map((v) => ({ seq: v.seq, view_hash: v.view_hash, status: v.status, supersedes: v.supersedes, sealed_at: new Date(v.sealed_at).toISOString() })),
    };
  }

  async listJobs(userId, portfolioId, { limit = 50 } = {}) {
    if (!(await this.db.prepare("SELECT 1 AS x FROM portfolios WHERE id = ? AND user_id = ?").bind(portfolioId, userId).first())) return NOT_FOUND;
    const { results } = await this.db.prepare(
      `SELECT j.job_id, j.cutoff, j.membership_version, j.created_at,
         (SELECT v.status FROM portfolio_views v WHERE v.job_id = j.job_id ORDER BY v.seq DESC LIMIT 1) AS status
       FROM portfolio_view_jobs j WHERE j.portfolio_id = ? AND j.user_id = ? ORDER BY j.cutoff DESC, j.job_id LIMIT ?`).bind(portfolioId, userId, limit).all();
    return { ok: true, jobs: results.map((r) => ({ job_id: r.job_id, state: r.status ? "sealed" : "pending", status: r.status ?? null,
      cutoff: new Date(r.cutoff).toISOString(), membership_version: r.membership_version, requested_at: new Date(r.created_at).toISOString() })) };
  }
}
