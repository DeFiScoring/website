// worker/lib/jobs.js — durable state for scheduled work (#142).
// ----------------------------------------------------------------------------
// Tables from migrations/0016_job_state.sql; contract in
// docs/data-contracts/job-state.md. Every time is unix ms, UTC.
//
//   beginRun / finishRun / withJobRun  — one job_runs row per invocation
//   runStatus / jobSummary             — "ran and failed" vs "never fired"
//   readCheckpoint / advanceCheckpoint — compare-and-set resumable cursors
//   upsertWorkItem / claimDue / completeItem — leased, fair, backed-off queue
//   pruneJobRuns                       — retention
//
// The Worker must keep running for one release where the migration has not
// been applied yet: every function treats "no such table" as
// { available: false } instead of throwing, and logs it once per isolate.
// ----------------------------------------------------------------------------

export const RUN_OUTCOMES = ["ok", "partial", "failed", "skipped", "aborted"];
export const ITEM_STATES = ["due", "in_progress", "succeeded", "failed_retryable", "failed_parked"];

export const DEFAULTS = Object.freeze({
  runLeaseMs: 15 * 60 * 1000,      // a run not finished after this is "unfinished"
  itemLeaseMs: 5 * 60 * 1000,
  backoffBaseMs: 15 * 60 * 1000,   // first retry after ~one re-score tick
  backoffCapMs: 24 * 3600 * 1000,
  backoffJitter: 0.2,              // up to 20% earlier, never later than the cap
  parkAfter: 6,                    // consecutive failures before parking
  runRetentionDays: 30,
});

const missingTableLogged = new Set();
function isMissingTable(e) {
  return /no such table/i.test(String((e && e.message) || e));
}
function unavailable(e, where) {
  if (!isMissingTable(e)) throw e;
  if (!missingTableLogged.has(where)) {
    missingTableLogged.add(where);
    console.error(`[jobs] ${where}: job-state tables missing (migration 0016 not applied):`, e.message);
  }
  return { available: false, reason: "tables_missing" };
}

const clampInt = (n) => Math.max(0, Math.floor(Number(n) || 0));
const short = (s, n = 300) => (s == null ? null : String(s).slice(0, n));

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export async function beginRun(env, job, opts = {}) {
  const now = opts.now ?? Date.now();
  const leaseMs = opts.leaseMs ?? DEFAULTS.runLeaseMs;
  try {
    const row = await env.HEALTH_DB.prepare(
      `INSERT INTO job_runs (job, trigger, scheduled_at, started_at, lease_expires_at, release)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(job, opts.trigger || "cron", opts.scheduledAt ?? null, now, now + leaseMs, opts.release ?? null).first();
    return { available: true, id: row.id, job, startedAt: now };
  } catch (e) {
    return unavailable(e, "beginRun");
  }
}

// Closes a run once. A second finish (or a finish after another process
// closed it) changes nothing and returns { closed: false }.
export async function finishRun(env, run, result = {}) {
  if (!run || !run.available) return { closed: false, available: false };
  const now = result.now ?? Date.now();
  const outcome = result.outcome;
  if (!RUN_OUTCOMES.includes(outcome)) throw new Error(`finishRun: invalid outcome ${outcome}`);
  try {
    const r = await env.HEALTH_DB.prepare(
      `UPDATE job_runs SET finished_at = ?, outcome = ?, items_attempted = ?, items_succeeded = ?,
              items_failed = ?, subrequests_used = ?, error_class = ?, detail = ?
       WHERE id = ? AND finished_at IS NULL`,
    ).bind(
      now, outcome, clampInt(result.attempted), clampInt(result.succeeded), clampInt(result.failed),
      clampInt(result.subrequests), short(result.errorClass, 80), short(result.detail), run.id,
    ).run();
    return { closed: r.meta.changes === 1 };
  } catch (e) {
    return unavailable(e, "finishRun");
  }
}

// A run row's state at `now`: its outcome, or 'running' inside its lease, or
// 'unfinished' after it.
export function runStatus(row, now = Date.now()) {
  if (!row) return null;
  if (row.finished_at != null) return row.outcome;
  return now < row.lease_expires_at ? "running" : "unfinished";
}

// Skips that mean "looked, and there was nothing to do" or "switched off on
// purpose". Every other reason, or none, means the job could not do its work:
// the run ended, but it is no evidence that the job is well (#753).
export const COMPLETED_SKIPS = Object.freeze(["all_fresh", "no_watched_wallets", "disabled", "feature_disabled", "non_production"]);

// Maps the { ok, skipped, error } shape the existing jobs return onto a run
// outcome, unless the job states one itself.
// `skipped` wins over ok:false: jobs report "nothing to do / not configured"
// as { ok: false, skipped: reason } (e.g. the sanctions refresh without a
// feed URL), which is not a failure of the run.
export function outcomeOf(result) {
  if (result && RUN_OUTCOMES.includes(result.outcome)) return result.outcome;
  if (result && result.skipped) return "skipped";
  if (!result || result.ok === false) return "failed";
  return "ok";
}

// Wraps one invocation so it writes exactly one job_runs row, also when `fn`
// throws (the error is recorded and re-thrown). Without the tables, `fn`
// still runs.
export async function withJobRun(env, job, fn, opts = {}) {
  const run = await beginRun(env, job, opts);
  let result;
  try {
    result = await fn(run);
  } catch (e) {
    await finishRun(env, run, {
      outcome: "failed", errorClass: (e && e.name) || "Error", detail: (e && e.message) || String(e), now: opts.clock?.(),
    });
    throw e;
  }
  const r = result || {};
  await finishRun(env, run, {
    outcome: outcomeOf(r),
    attempted: r.attempted, succeeded: r.succeeded, failed: r.failed, subrequests: r.subrequests,
    errorClass: r.errorClass ?? (r.ok === false ? short(r.error, 80) : null),
    // Some jobs say `skipped: true` and give the reason beside it.
    detail: r.detail ?? (r.skipped === true ? r.reason ?? null : r.skipped) ?? null,
    now: opts.clock?.(),
  });
  return result;
}

// Last invocation, last finish, last success and open/unfinished counts for
// one job — the data #148's lag view and the admin health warning need.
export async function jobSummary(env, job, now = Date.now()) {
  try {
    const db = env.HEALTH_DB;
    const [last, lastFinished, lastOk, open] = await Promise.all([
      db.prepare(`SELECT * FROM job_runs WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT 1`).bind(job).first(),
      db.prepare(`SELECT * FROM job_runs WHERE job = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(job).first(),
      db.prepare(`SELECT * FROM job_runs WHERE job = ? AND outcome = 'ok' ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(job).first(),
      db.prepare(
        `SELECT SUM(CASE WHEN lease_expires_at > ? THEN 1 ELSE 0 END) AS running,
                SUM(CASE WHEN lease_expires_at <= ? THEN 1 ELSE 0 END) AS unfinished
         FROM job_runs WHERE job = ? AND finished_at IS NULL`,
      ).bind(now, now, job).first(),
    ]);
    return {
      available: true,
      job,
      last_invocation_at: last ? last.started_at : null,
      last_status: last ? runStatus(last, now) : null,
      last_finished_at: lastFinished ? lastFinished.finished_at : null,
      last_success_at: lastOk ? lastOk.finished_at : null,
      running: Number(open?.running || 0),
      unfinished: Number(open?.unfinished || 0),
    };
  } catch (e) {
    return unavailable(e, "jobSummary");
  }
}

export async function pruneJobRuns(env, { now = Date.now(), retentionDays = DEFAULTS.runRetentionDays } = {}) {
  const cutoff = now - retentionDays * 86400 * 1000;
  try {
    // Never prune a job's latest success: "last successful completion" must
    // survive retention even for a job that has been failing for a month.
    const r = await env.HEALTH_DB.prepare(
      `DELETE FROM job_runs WHERE started_at < ?
         AND id NOT IN (SELECT MAX(id) FROM job_runs WHERE outcome = 'ok' GROUP BY job)`,
    ).bind(cutoff).run();
    // The daily queue samples of the baseline (worker/lib/health-baseline.js) go with the runs they describe.
    await env.HEALTH_DB.prepare(`DELETE FROM job_checkpoints WHERE job = 'queue-samples' AND as_of < ?`).bind(cutoff).run();
    return { available: true, deleted: r.meta.changes };
  } catch (e) {
    return unavailable(e, "pruneJobRuns");
  }
}

// ---------------------------------------------------------------------------
// Checkpoints (compare-and-set)
// ---------------------------------------------------------------------------

// { state: 'absent' } means "start from the job's configured origin" — the
// caller must never read it as cursor zero.
export async function readCheckpoint(env, job, partition) {
  try {
    const row = await env.HEALTH_DB.prepare(
      `SELECT cursor, as_of, version, run_id, updated_at FROM job_checkpoints WHERE job = ? AND partition_key = ?`,
    ).bind(job, partition).first();
    if (!row) return { available: true, state: "absent", version: null };
    return {
      available: true, state: "present", cursor: row.cursor, asOf: row.as_of,
      version: row.version, runId: row.run_id, updatedAt: row.updated_at,
    };
  } catch (e) {
    return unavailable(e, "readCheckpoint");
  }
}

// Advances only if the checkpoint is still at `expectedVersion` (null =
// expected absent). Exactly one of two concurrent advances from the same
// read wins; the loser gets { ok: false, state: 'conflict' } and the current
// checkpoint.
export async function advanceCheckpoint(env, job, partition, { expectedVersion, cursor, asOf = null, runId = null, now = Date.now() }) {
  if (typeof cursor !== "string" || !cursor) throw new Error("advanceCheckpoint: cursor must be a non-empty string");
  try {
    const r = await checkpointStatement(env.HEALTH_DB, job, partition, { expectedVersion, cursor, asOf, runId, now }).run();
    if (r.meta.changes === 1) {
      return { available: true, ok: true, version: expectedVersion == null ? 1 : expectedVersion + 1 };
    }
    return { available: true, ok: false, state: "conflict", current: await readCheckpoint(env, job, partition) };
  } catch (e) {
    return unavailable(e, "advanceCheckpoint");
  }
}

// The write advanceCheckpoint runs, for a caller that commits it in a batch.
function checkpointStatement(db, job, partition, { expectedVersion, cursor, asOf = null, runId = null, now }) {
  return expectedVersion == null
    ? db.prepare(
      `INSERT INTO job_checkpoints (job, partition_key, cursor, as_of, version, run_id, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT (job, partition_key) DO NOTHING`,
    ).bind(job, partition, cursor, asOf, runId, now)
    : db.prepare(
      `UPDATE job_checkpoints SET cursor = ?, as_of = ?, version = version + 1, run_id = ?, updated_at = ?
         WHERE job = ? AND partition_key = ? AND version = ?`,
    ).bind(cursor, asOf, runId, now, job, partition, expectedVersion);
}

/**
 * advanceCheckpoint as batch statements: the first aborts the whole batch with
 * `cas_conflict` (batch_guards, migration 0035) unless the checkpoint is still
 * at expectedVersion (null: absent), so nothing beside it commits either.
 */
export function guardedCheckpointStatements(db, job, partition, opts) {
  const absent = opts.expectedVersion == null;
  return [
    db.prepare(`INSERT INTO batch_guards (ok) SELECT ${absent ? "NOT " : ""}EXISTS (SELECT 1 FROM job_checkpoints WHERE job = ? AND partition_key = ?${absent ? "" : " AND version = ?"})`)
      .bind(...(absent ? [job, partition] : [job, partition, opts.expectedVersion])),
    checkpointStatement(db, job, partition, opts),
  ];
}

// ---------------------------------------------------------------------------
// Work items
// ---------------------------------------------------------------------------

/** The write upsertWorkItem runs, for a caller that commits it in a batch. */
export function workItemStatement(db, job, subjectType, subjectId, { partition = "", dueAt, now }) {
  return db.prepare(
    `INSERT INTO work_items (job, subject_type, subject_id, partition_key, state, due_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'due', ?, ?, ?)
       ON CONFLICT (job, subject_type, subject_id) DO UPDATE SET partition_key = excluded.partition_key
         WHERE work_items.partition_key <> excluded.partition_key`,
  ).bind(job, subjectType, subjectId, partition, dueAt ?? now, now, now);
}

// Idempotent seed: inserts a due item, or only refreshes the fairness
// partition of an existing one (its schedule and history are kept).
export async function upsertWorkItem(env, job, subjectType, subjectId, { partition = "", dueAt, now = Date.now() } = {}) {
  try {
    const r = await workItemStatement(env.HEALTH_DB, job, subjectType, subjectId, { partition, dueAt, now }).run();
    return { available: true, changed: r.meta.changes === 1 };
  } catch (e) {
    return unavailable(e, "upsertWorkItem");
  }
}

// Leases up to `limit` due items in ONE statement, so two overlapping
// invocations can never lease the same item. Fairness: items are ranked
// within their partition by due time and taken round-robin across
// partitions (rank 1 of every partition before rank 2 of any); among
// partitions at the same rank, the one served least recently goes first.
// So one partition with many due items cannot take consecutive slots while
// another partition has one due, even when claims are one per tick.
// Parked items are never claimed; an expired lease is.
export async function claimDue(env, job, { limit = 1, owner, leaseMs = DEFAULTS.itemLeaseMs, now = Date.now(), subjectType = null } = {}) {
  if (!owner) throw new Error("claimDue: owner is required");
  try {
    const { results } = await env.HEALTH_DB.prepare(
      `UPDATE work_items
          SET state = 'in_progress', lease_owner = ?, lease_expires_at = ?, last_attempt_at = ?,
              total_attempts = total_attempts + 1, updated_at = ?
        WHERE rowid IN (
          SELECT rowid FROM (
            SELECT w.rowid AS rowid, w.due_at AS due_at,
                   ROW_NUMBER() OVER (PARTITION BY w.partition_key ORDER BY w.due_at, w.subject_id) AS rk,
                   (SELECT MAX(p.last_attempt_at) FROM work_items p
                     WHERE p.job = w.job AND p.partition_key = w.partition_key) AS served_at
              FROM work_items w
             WHERE w.job = ? AND (? IS NULL OR w.subject_type = ?)
               AND ( (w.state IN ('due', 'succeeded', 'failed_retryable') AND w.due_at <= ?)
                  OR (w.state = 'in_progress' AND w.lease_expires_at <= ?) )
          )
          ORDER BY rk, COALESCE(served_at, 0), due_at, rowid
          LIMIT ?
        )
       RETURNING job, subject_type, subject_id, partition_key, state, due_at, lease_owner,
                 lease_expires_at, attempts, total_attempts, last_success_at, last_error_class`,
    ).bind(owner, now + leaseMs, now, now, job, subjectType, subjectType, now, now, Math.max(0, limit)).all();
    return { available: true, items: results };
  } catch (e) {
    return unavailable(e, "claimDue");
  }
}

// Capped exponential backoff with downward jitter: attempt n (1-based)
// waits base * 2^(n-1), capped, minus up to `jitter` of itself. `rand` is
// injectable so tests are deterministic.
export function backoffMs(attempts, { baseMs = DEFAULTS.backoffBaseMs, capMs = DEFAULTS.backoffCapMs, jitter = DEFAULTS.backoffJitter } = {}, rand = Math.random) {
  const n = Math.max(1, attempts);
  const raw = Math.min(capMs, baseMs * 2 ** Math.min(n - 1, 40));
  return Math.round(raw * (1 - jitter * rand()));
}

// Records one attempt's result. Only the current lease holder can complete
// an item; a holder whose lease was taken over gets { completed: false }.
// Success resets the failure streak and schedules the next run at
// `nextDueAt`; failure backs off and parks after `parkAfter` in a row.
export async function completeItem(env, item, {
  ok, errorClass = null, nextDueAt, now = Date.now(), parkAfter = DEFAULTS.parkAfter, backoff = {}, rand = Math.random,
} = {}) {
  try {
    const db = env.HEALTH_DB;
    let r;
    if (ok) {
      r = await db.prepare(
        `UPDATE work_items SET state = 'succeeded', attempts = 0, last_success_at = ?, last_error_class = NULL,
                parked_reason = NULL, due_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE job = ? AND subject_type = ? AND subject_id = ? AND state = 'in_progress' AND lease_owner = ?`,
      ).bind(now, nextDueAt ?? now, now, item.job, item.subject_type, item.subject_id, item.lease_owner).run();
    } else {
      const attempts = (item.attempts || 0) + 1;
      const parked = attempts >= parkAfter;
      const due = now + backoffMs(attempts, backoff, rand);
      r = await db.prepare(
        `UPDATE work_items SET state = ?, attempts = ?, last_error_class = ?, parked_reason = ?, due_at = ?,
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE job = ? AND subject_type = ? AND subject_id = ? AND state = 'in_progress' AND lease_owner = ?`,
      ).bind(
        parked ? "failed_parked" : "failed_retryable", attempts, short(errorClass, 80),
        parked ? `${attempts} consecutive failures; last: ${short(errorClass, 80) || "unknown"}` : null,
        due, now, item.job, item.subject_type, item.subject_id, item.lease_owner,
      ).run();
    }
    return { available: true, completed: r.meta.changes === 1 };
  } catch (e) {
    return unavailable(e, "completeItem");
  }
}

// Operator action: return a parked item to the queue.
export async function unparkItem(env, job, subjectType, subjectId, { now = Date.now() } = {}) {
  try {
    const r = await env.HEALTH_DB.prepare(
      `UPDATE work_items SET state = 'due', attempts = 0, parked_reason = NULL, due_at = ?, updated_at = ?
       WHERE job = ? AND subject_type = ? AND subject_id = ? AND state = 'failed_parked'`,
    ).bind(now, now, job, subjectType, subjectId).run();
    return { available: true, changed: r.meta.changes === 1 };
  } catch (e) {
    return unavailable(e, "unparkItem");
  }
}
