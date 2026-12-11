/* DeFiScoring – Scheduled wallet re-scoring
 *
 * Runs on its own cron (every 15 minutes), separate from the 5-minute alert
 * scan on purpose: a full multi-chain score costs ~30-45 subrequests, which
 * is most of a Workers invocation's budget — sharing a tick with alert
 * evaluation and deliveries would starve one or the other. A dedicated
 * invocation re-scores exactly ONE wallet per run with the whole budget.
 *
 * Why it exists: scores were only ever computed when a user pressed scan.
 * For anyone else, the trend chart never gained points and score_change
 * rules could not fire — the cron compared the last manual scan to itself
 * forever. This closes that loop for wallets that have active alert rules:
 * up to 96 wallets/day refresh at the 15-minute cadence, stalest first,
 * degrading gracefully (staleness grows, nothing breaks) beyond that.
 *
 * The rescore goes through handleWalletScore itself — same compute, same
 * honest-score gate, same persistence (which already refuses to write
 * unscored results) — so a scheduled scan can never diverge from what the
 * user would have seen pressing the button.
 */

import { handleWalletScore } from "./wallet-score.js";
import { claimDue, completeItem, DEFAULTS as JOB_DEFAULTS } from "../lib/jobs.js";

const DEFAULT_MIN_AGE_HOURS = 20; // just under daily, so a 24h cadence never skips

export async function runScheduledRescore(env, ctx, opts = {}) {
  if (!env.HEALTH_DB) return { ok: false, error: "db_unavailable" };
  // Queue selector (#143) unless rolled back with RESCORE_SELECTOR=legacy or
  // the job-state tables (migration 0016) are not there yet.
  if (String(env.RESCORE_SELECTOR || "").toLowerCase() !== "legacy") {
    const queued = await runQueuedRescore(env, opts);
    if (queued !== LEGACY) return queued;
  }
  return runLegacyRescore(env);
}

// The pre-#143 selector: ONE stalest wallet per tick by MAX(computed_at).
// Kept as the rollback path. A wallet whose scan fails never moves its
// last_scored_at, so it is picked again every tick ahead of every other
// wallet (#143); the queue below fixes that.
async function runLegacyRescore(env) {

  const minAgeMs = (Number(env.RESCORE_MIN_AGE_HOURS) || DEFAULT_MIN_AGE_HOURS) * 3600 * 1000;

  // Stalest wallet that is either covered by an active alert rule or on
  // someone's watchlist — the union IS the "watched" set. SQLite sorts NULL
  // first on ASC, so never-scored wallets win, then the oldest scan.
  // Every other failure in this function RETURNS {ok:false,...}; only this one
  // threw. The caller is `ctx.waitUntil(runScheduledRescore(env, ctx))` in the
  // scheduled() handler, so a rejection here is an unhandled rejection that
  // marks the whole invocation `outcome: "exception"` — which is exactly what
  // production did every 15 minutes when watched_wallets was missing from D1
  // (migration 0012 had never been applied). Two log lines, one cause.
  //
  // This is NOT here to make schema drift quiet. A missing table still logs at
  // error level with the D1 message intact; it just reports through the same
  // channel as every other failure instead of taking the invocation down with
  // it, and it no longer hides the alert_rules half of the UNION behind the
  // watched_wallets half.
  let row;
  try {
    row = await env.HEALTH_DB.prepare(
      `SELECT w.wallet AS wallet,
              (SELECT MAX(h.computed_at) FROM health_scores h
                WHERE h.wallet = w.wallet) AS last_scored_at
       FROM (
         SELECT DISTINCT wallet_address AS wallet FROM alert_rules WHERE is_active = 1
         UNION
         SELECT DISTINCT wallet FROM watched_wallets
       ) w
       ORDER BY last_scored_at ASC
       LIMIT 1`
    ).first();
  } catch (e) {
    const detail = (e && e.message) || String(e);
    console.error("[rescore] could not read the watched set:", detail);
    return { ok: false, error: "db_query_failed", detail };
  }

  if (!row) return { ok: true, skipped: "no_watched_wallets" };
  if (row.last_scored_at != null && Date.now() - row.last_scored_at < minAgeMs) {
    return { ok: true, skipped: "all_fresh", wallet: row.wallet };
  }

  // Same path as a user-initiated scan: compute, honest-score gate, persist.
  try {
    const res = await handleWalletScore(
      new Request(`https://internal/api/wallet-score?wallet=${row.wallet}`), env,
    );
    const body = await res.json();
    if (!body.success) {
      console.warn(`[rescore] ${row.wallet} failed:`, body.error);
      return { ok: false, wallet: row.wallet, error: body.error };
    }
    return {
      ok: true, wallet: row.wallet,
      scored: body.scored !== false,
      score: body.score ?? null,
    };
  } catch (e) {
    console.warn(`[rescore] ${row.wallet} threw:`, e.message);
    return { ok: false, wallet: row.wallet, error: String(e.message || e) };
  }
}

// ---------------------------------------------------------------------------
// Queue selector (#143)
// ---------------------------------------------------------------------------
//
// Every watched wallet is a `work_items` row (job 'rescore', partitioned by
// the owning account). Each tick:
//   1. syncs the queue with the watched set in two statements: new wallets
//      are added, unwatched ones removed, and a wallet whose latest score is
//      in health_scores (from this job OR a manual scan) is due at
//      last score + min age. Failure back-off is never shortened by the sync.
//   2. claims due wallets ONE at a time under a lease (claimDue: atomic,
//      round-robin across accounts, least-recently-served account first),
//      while the subrequest budget still covers one more scan;
//   3. records each attempt: a scored result reschedules at now + min age; a
//      failure or a withheld (unscored) result backs off exponentially and
//      parks after RESCORE_PARK_AFTER consecutive failures.
// So a permanently failing wallet costs one slot per back-off interval
// instead of every tick, and cannot starve the others.

const LEGACY = Symbol("legacy");
const JOB = "rescore";
// A full multi-chain score costs ~30-45 subrequests (header comment); the
// default budget therefore allows one scan per tick, as before. Both are
// configuration until a recorded baseline sets them (#143, #203).
const DEFAULT_SUBREQUEST_BUDGET = 45;
const DEFAULT_SCAN_COST = 45;

const intEnv = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);

export function rescoreConfig(env) {
  return {
    minAgeMs: (Number(env.RESCORE_MIN_AGE_HOURS) || DEFAULT_MIN_AGE_HOURS) * 3600 * 1000,
    budget: intEnv(env.RESCORE_SUBREQUEST_BUDGET, DEFAULT_SUBREQUEST_BUDGET),
    scanCost: intEnv(env.RESCORE_SCAN_COST, DEFAULT_SCAN_COST),
    maxBatch: intEnv(env.RESCORE_BATCH_SIZE, 10),
    parkAfter: intEnv(env.RESCORE_PARK_AFTER, JOB_DEFAULTS.parkAfter),
    backoff: {
      baseMs: intEnv(env.RESCORE_BACKOFF_BASE_MINUTES, 15) * 60_000,
      capMs: intEnv(env.RESCORE_BACKOFF_CAP_HOURS, 24) * 3600_000,
      jitter: JOB_DEFAULTS.backoffJitter,
    },
  };
}

// The watched set with one owning account per wallet (the lowest user id
// when several accounts watch it) and its latest score time.
const WATCHED_SQL = `
  SELECT w.wallet AS wallet, MIN(w.user_id) AS user_id,
         (SELECT MAX(h.computed_at) FROM health_scores h WHERE h.wallet = w.wallet) AS last_scored_at
    FROM (
      SELECT wallet_address AS wallet, user_id FROM alert_rules WHERE is_active = 1
      UNION
      SELECT wallet, user_id FROM watched_wallets
    ) w
   GROUP BY w.wallet`;

async function syncQueue(env, minAgeMs, now) {
  const db = env.HEALTH_DB;
  // Remove wallets nobody watches any more (never one that is mid-scan).
  await db.prepare(
    `DELETE FROM work_items
      WHERE job = ? AND subject_type = 'wallet' AND state <> 'in_progress'
        AND subject_id NOT IN (
          SELECT wallet_address FROM alert_rules WHERE is_active = 1
          UNION SELECT wallet FROM watched_wallets)`,
  ).bind(JOB).run();
  // Add new wallets; re-derive the schedule of healthy ones from the score
  // history, so a manual scan postpones the next scheduled one and an
  // externally aged score makes the wallet due. Back-off and parking stand.
  const r = await db.prepare(
    `INSERT INTO work_items (job, subject_type, subject_id, partition_key, state, due_at, last_success_at, created_at, updated_at)
     SELECT ?, 'wallet', wallet, 'user:' || COALESCE(user_id, ''), 'due',
            COALESCE(last_scored_at + ?, 0), last_scored_at, ?, ?
       FROM (${WATCHED_SQL}) WHERE true
     ON CONFLICT (job, subject_type, subject_id) DO UPDATE SET
       partition_key = excluded.partition_key,
       due_at = CASE WHEN work_items.state IN ('due', 'succeeded') THEN excluded.due_at ELSE work_items.due_at END,
       last_success_at = COALESCE(excluded.last_success_at, work_items.last_success_at)`,
  ).bind(JOB, minAgeMs, now, now).run();
  const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM work_items WHERE job = ?`).bind(JOB).first();
  return { synced: r.meta.changes, queued: Number(n) };
}

// Counts outbound requests made while `fn` runs. Scans are sequential
// within an invocation, so attributing every fetch in the window to the
// scan is exact here.
async function countingFetches(fn) {
  const real = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (...a) => { n++; return real(...a); };
  try { return { value: await fn(), fetches: () => n }; }
  finally { globalThis.fetch = real; }
}

function errorClassOf(e) {
  const s = String(e || "").toLowerCase();
  if (/429|rate.?limit/.test(s)) return "rate_limited";
  if (/timeout|timed out/.test(s)) return "timeout";
  if (/5\d\d|unavailable/.test(s)) return "upstream_unavailable";
  return s.replace(/[^a-z0-9_:-]+/g, "_").slice(0, 60) || "error";
}

async function runQueuedRescore(env, opts) {
  const now = opts.now ?? Date.now();
  const cfg = rescoreConfig(env);
  const owner = opts.owner || `rescore:${crypto.randomUUID()}`;

  let sync;
  try {
    sync = await syncQueue(env, cfg.minAgeMs, now);
  } catch (e) {
    const detail = (e && e.message) || String(e);
    if (/no such table: (work_items|job_)/i.test(detail)) {
      console.error("[rescore] job-state tables missing (migration 0016); using the legacy selector:", detail);
      return LEGACY;
    }
    console.error("[rescore] could not read the watched set:", detail);
    return { ok: false, outcome: "failed", error: "db_query_failed", detail };
  }
  if (sync.queued === 0) return { ok: true, outcome: "skipped", skipped: "no_watched_wallets" };

  const attempts = [];
  let subrequests = 0;
  while (attempts.length < cfg.maxBatch && cfg.budget - subrequests >= cfg.scanCost) {
    const claim = await claimDue(env, JOB, { limit: 1, owner, now, subjectType: "wallet" });
    if (!claim.available) return LEGACY;
    const item = claim.items[0];
    if (!item) break;

    let ok = false, errorClass = null, body = null;
    const counted = await countingFetches(async () => {
      try {
        const res = await handleWalletScore(new Request(`https://internal/api/wallet-score?wallet=${item.subject_id}`), env);
        body = await res.json();
      } catch (e) {
        body = { success: false, error: String((e && e.message) || e) };
      }
    });
    const used = counted.fetches();
    subrequests += used;
    if (!body.success) {
      errorClass = errorClassOf(body.error);
      console.warn(`[rescore] ${item.subject_id} failed (${errorClass}):`, body.error);
    } else if (body.scored === false) {
      // The honest-score gate withheld it: nothing was written, so this is
      // not a refresh. Back off like a failure, keeping the gate's reason
      // (data_unavailable = every source failed; no_onchain_history).
      errorClass = `withheld:${body.reason || "unknown"}`;
    } else {
      ok = true;
    }
    const done = await completeItem(env, item, {
      ok, errorClass, now, nextDueAt: now + cfg.minAgeMs, parkAfter: cfg.parkAfter, backoff: cfg.backoff,
    });
    attempts.push({
      wallet: item.subject_id, ok, scored: ok, score: ok ? body.score ?? null : null,
      error: ok ? undefined : errorClass, subrequests: used, recorded: !!done.completed,
      parked: !ok && item.attempts + 1 >= cfg.parkAfter,
    });
  }

  const succeeded = attempts.filter((a) => a.ok).length;
  const failed = attempts.length - succeeded;
  console.log(`[rescore] tick: attempted=${attempts.length} ok=${succeeded} failed=${failed} subrequests=${subrequests}/${cfg.budget}`);
  if (!attempts.length) {
    return { ok: true, outcome: "skipped", skipped: "all_fresh", attempted: 0, subrequests };
  }
  const last = attempts[attempts.length - 1];
  return {
    ok: failed === 0,
    outcome: failed === 0 ? "ok" : succeeded > 0 ? "partial" : "failed",
    attempted: attempts.length, succeeded, failed, subrequests, budget: cfg.budget,
    // Single-wallet fields, kept for existing callers and the admin view.
    wallet: last.wallet, scored: last.scored, score: last.score,
    ...(failed && !succeeded ? { error: last.error } : {}),
    attempts,
  };
}
