// Retention job shared by the existing scheduled and manual handlers.
import { pruneJobRuns } from "./jobs.js";
import { TIERS } from "./tiers.js";

/** Saved scenario runs are kept for one year (owner decision, 2026-12-23, #231). */
export const SCENARIO_RUN_RETENTION_DAYS = 365;

/** After a decision, the copy of a challenged answer and the member's note are kept this long (owner decision, 2026-12-26, #806). */
export const ANSWER_REVIEW_COPY_DAYS = 180;
/** Days after which a request that nobody decided ends and its copy is erased. null: the owner has not chosen, so none ends (#806). */
export const ANSWER_REVIEW_UNDECIDED_DAYS = null;

/** End and erase undecided requests older than `days`, in blocks. The end and the erasure are one transaction. { ended, more, error? } */
async function endUndecidedReviews(db, days, { block = PRUNE_BLOCK, cap = PRUNE_CAP } = {}) {
  const now = Date.now(), cut = now - days * 24 * 60 * 60 * 1000;
  let ended = 0;
  try {
    while (ended < cap) {
      const size = Math.min(block, cap - ended);
      const [r] = await db.batch([
        db.prepare("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) SELECT c.id, (SELECT MAX(seq) + 1 FROM answer_challenge_events WHERE challenge_id = c.id), 'expired', 'system', 'retention', ? FROM answer_challenges c WHERE c.content_json IS NOT NULL AND c.created_at < ? AND NOT EXISTS (SELECT 1 FROM answer_challenge_events e WHERE e.challenge_id = c.id AND e.state IN ('decided','withdrawn','expired')) LIMIT ?").bind(now, cut, size),
        db.prepare("UPDATE answer_challenges SET content_json = NULL WHERE content_json IS NOT NULL AND created_at < ? AND EXISTS (SELECT 1 FROM answer_challenge_events e WHERE e.challenge_id = answer_challenges.id AND e.state = 'expired')").bind(cut),
      ]);
      const n = r?.meta?.changes || 0;
      ended += n;
      if (n < size) return { ended, more: false };
    }
    return { ended, more: true };
  } catch (error) { return { ended, more: true, error }; }
}

/**
 * Days that scores are kept for: the longest history a plan sells as a number of
 * days. "Unlimited" is written as a hundred years in tiers.js and is not one.
 */
export const SOLD_HISTORY_DAYS = Math.max(...Object.values(TIERS).map((t) => t.limits["history.days"]).filter((days) => days < 36500));

/** Rows one statement deletes, and the most one run deletes per table (#1732). */
export const PRUNE_BLOCK = 5000, PRUNE_CAP = 100000;

/**
 * Run one "DELETE … LIMIT ?" in blocks, so that no statement deletes without a bound.
 * The statements are written out in full: test/query-plans.mjs reads them.
 * { deleted, more, error? }: `more` when the cap stopped the run, so that rows may
 * be left for the next one. A failed block keeps the count of those before it.
 */
export async function pruneInBlocks(db, sql, binds, { block = PRUNE_BLOCK, cap = PRUNE_CAP } = {}) {
  let deleted = 0;
  try {
    while (deleted < cap) {
      const size = Math.min(block, cap - deleted);
      const r = await db.prepare(sql).bind(...binds, size).run();
      const n = r?.meta?.changes || 0;
      deleted += n;
      if (n < size) return { deleted, more: false };
    }
    return { deleted, more: true };
  } catch (error) { return { deleted, more: true, error }; }
}

export async function runRetentionPrune(env, limits, { undecidedDays = ANSWER_REVIEW_UNDECIDED_DAYS } = {}) {
  if (!env.HEALTH_DB) return { ok: false, reason: "no HEALTH_DB binding" };
  const days = parseInt(env.DATA_RETENTION_DAYS || "180", 10);
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  // `remaining` names the tables where the cap left work for the next run.
  const summary = { ok: true, cutoffMs, deleted: {}, remaining: [] };
  const prune = async (table, sql, binds, failure = "retention_query_failed") => {
    const r = await pruneInBlocks(env.HEALTH_DB, sql, binds, limits);
    if (!r.error || r.deleted) summary.deleted[table] = r.deleted;
    if (r.error) { summary.ok = false; summary[table + "_error"] = failure; }
    else if (r.more) summary.remaining.push(table);
  };
  // intel_events — raw telemetry. Aggregates are NOT touched.
  await prune("intel_events", "DELETE FROM intel_events WHERE rowid IN (SELECT rowid FROM intel_events WHERE created_at < ? LIMIT ?)", [cutoffMs]);
  // health_scores — raw per-computation snapshots, and the score history of the
  // paid plans. Never shorter than a plan shows, whatever the setting says.
  // Keep aggregates path open for a future rollup table.
  await prune("health_scores", "DELETE FROM health_scores WHERE rowid IN (SELECT rowid FROM health_scores WHERE computed_at < ? LIMIT ?)", [Date.now() - Math.max(days, SOLD_HISTORY_DAYS) * 24 * 60 * 60 * 1000]);
  // job_runs (#142): keeps each job's latest success whatever its age.
  try {
    const r = await pruneJobRuns(env, { retentionDays: parseInt(env.JOB_RUN_RETENTION_DAYS || "30", 10) });
    if (r.available) summary.deleted.job_runs = r.deleted || 0;
  } catch {
    summary.ok = false;
    summary.job_runs_error = "retention_query_failed";
  }
  // scenario_runs (#231, migration 0066). Off until the owner turns it on.
  if (env.SCENARIO_RUN_PRUNE_ENABLED === "true") {
    await prune("scenario_runs", "DELETE FROM scenario_runs WHERE rowid IN (SELECT rowid FROM scenario_runs WHERE created_at < ? LIMIT ?)", [Date.now() - SCENARIO_RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000]);
  }
  // Challenged answers (#806, migration 0087): the copy and the note go, the decision stays, because
  // the page needs it to keep a withdrawn answer hidden. No switch: turning reviews off must not
  // keep the copies. Before 0087 is applied there is no table, and that is not a failure.
  {
    const r = await pruneInBlocks(env.HEALTH_DB, "UPDATE answer_challenges SET content_json = NULL WHERE id IN (SELECT c.id FROM answer_challenge_events e JOIN answer_challenges c ON c.id = e.challenge_id WHERE e.state = 'decided' AND e.at < ? AND c.content_json IS NOT NULL LIMIT ?)", [Date.now() - ANSWER_REVIEW_COPY_DAYS * 24 * 60 * 60 * 1000], limits);
    if (!/no such table: (?:main\.)?answer_challenge/.test(String(r.error?.message ?? ""))) {
      if (!r.error || r.deleted) summary.deleted.answer_review_copies = r.deleted;
      if (r.error) { summary.ok = false; summary.answer_review_copies_error = "retention_query_failed"; }
      else if (r.more) summary.remaining.push("answer_review_copies");
    }
    if (Number.isInteger(undecidedDays) && undecidedDays > 0) {
      const u = await endUndecidedReviews(env.HEALTH_DB, undecidedDays, limits);
      if (!/no such table: (?:main\.)?answer_challenge/.test(String(u.error?.message ?? ""))) {
        if (!u.error || u.ended) summary.deleted.answer_reviews_undecided = u.ended;
        if (u.error) { summary.ok = false; summary.answer_reviews_undecided_error = "retention_query_failed"; }
        else if (u.more) summary.remaining.push("answer_reviews_undecided");
      }
    }
  }
  // Auth garbage collection. Neither table was ever pruned: siwe_nonces grows
  // by one row per wallet-connect click that the user then abandons (the row
  // is only deleted when a signature actually lands), and sessions keep rows
  // for 30 days past expiry with no reaper at all. Both are pure garbage once
  // `expires_at` has passed, and both are on the hot path of every signed-in
  // request, so letting them grow unbounded is a slow leak into wallet
  // sign-in latency.
  const nowMs = Date.now();
  await prune("siwe_nonces", "DELETE FROM siwe_nonces WHERE rowid IN (SELECT rowid FROM siwe_nonces WHERE expires_at < ? LIMIT ?)", [nowMs]);
  await prune("sessions", "DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE expires_at < ? LIMIT ?)", [nowMs]);
  // Authentication codes, OAuth challenges and their rate-limit buckets are ephemeral.
  await prune("auth_email_challenges", "DELETE FROM auth_email_challenges WHERE rowid IN (SELECT rowid FROM auth_email_challenges WHERE expires_at <= ? LIMIT ?)", [nowMs], "auth_retention_failed");
  await prune("auth_email_throttles", "DELETE FROM auth_email_throttles WHERE rowid IN (SELECT rowid FROM auth_email_throttles WHERE expires_at <= ? LIMIT ?)", [nowMs], "auth_retention_failed");
  await prune("auth_google_states", "DELETE FROM auth_google_states WHERE rowid IN (SELECT rowid FROM auth_google_states WHERE expires_at <= ? LIMIT ?)", [nowMs], "auth_retention_failed");
  // Stripe webhook ledger (migration 0014). A 'done' row only has to outlive
  // Stripe's retry window (~3 days) to dedupe replays; 90 days matches the TTL
  // the old siwe_nonces "stripe_evt:" markers had. 'processing' rows are never
  // pruned here: an abandoned claim is recovered by the webhook's stale-claim
  // takeover, and deleting a live one would let a duplicate run concurrently.
  await prune("stripe_events", "DELETE FROM stripe_events WHERE rowid IN (SELECT rowid FROM stripe_events WHERE state = 'done' AND completed_at < ? LIMIT ?)", [nowMs - 90 * 24 * 60 * 60 * 1000]);
  return summary;
}
