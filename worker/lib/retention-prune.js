// Retention job shared by the existing scheduled and manual handlers.
import { pruneJobRuns } from "./jobs.js";
import { TIERS } from "./tiers.js";

/** Saved scenario runs are kept for one year (owner decision, 2026-12-23, #231). */
export const SCENARIO_RUN_RETENTION_DAYS = 365;

/**
 * Days that scores are kept for: the longest history a plan sells as a number of
 * days. "Unlimited" is written as a hundred years in tiers.js and is not one.
 */
export const SOLD_HISTORY_DAYS = Math.max(...Object.values(TIERS).map((t) => t.limits["history.days"]).filter((days) => days < 36500));

export async function runRetentionPrune(env) {
  if (!env.HEALTH_DB) return { ok: false, reason: "no HEALTH_DB binding" };
  const days = parseInt(env.DATA_RETENTION_DAYS || "180", 10);
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const summary = { ok: true, cutoffMs, deleted: {} };
  // intel_events — raw telemetry. Aggregates are NOT touched.
  try {
    const r = await env.HEALTH_DB
      .prepare("DELETE FROM intel_events WHERE created_at < ?")
      .bind(cutoffMs)
      .run();
    summary.deleted.intel_events = (r && r.meta && r.meta.changes) || 0;
  } catch {
    summary.ok = false;
    summary.intel_events_error = "retention_query_failed";
  }
  // health_scores — raw per-computation snapshots, and the score history of the
  // paid plans. Never shorter than a plan shows, whatever the setting says.
  // Keep aggregates path open for a future rollup table.
  try {
    const r = await env.HEALTH_DB
      .prepare("DELETE FROM health_scores WHERE computed_at < ?")
      .bind(Date.now() - Math.max(days, SOLD_HISTORY_DAYS) * 24 * 60 * 60 * 1000)
      .run();
    summary.deleted.health_scores = (r && r.meta && r.meta.changes) || 0;
  } catch {
    summary.ok = false;
    summary.health_scores_error = "retention_query_failed";
  }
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
    try {
      const r = await env.HEALTH_DB
        .prepare("DELETE FROM scenario_runs WHERE created_at < ?")
        .bind(Date.now() - SCENARIO_RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000)
        .run();
      summary.deleted.scenario_runs = (r && r.meta && r.meta.changes) || 0;
    } catch {
      summary.ok = false;
      summary.scenario_runs_error = "retention_query_failed";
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
  try {
    const r = await env.HEALTH_DB
      .prepare("DELETE FROM siwe_nonces WHERE expires_at < ?")
      .bind(nowMs)
      .run();
    summary.deleted.siwe_nonces = (r && r.meta && r.meta.changes) || 0;
  } catch {
    summary.ok = false;
    summary.siwe_nonces_error = "retention_query_failed";
  }
  try {
    const r = await env.HEALTH_DB
      .prepare("DELETE FROM sessions WHERE expires_at < ?")
      .bind(nowMs)
      .run();
    summary.deleted.sessions = (r && r.meta && r.meta.changes) || 0;
  } catch {
    summary.ok = false;
    summary.sessions_error = "retention_query_failed";
  }
  // Authentication codes, OAuth challenges and their rate-limit buckets are ephemeral.
  for (const table of ["auth_email_challenges", "auth_email_throttles", "auth_google_states"]) {
    try {
      const result = await env.HEALTH_DB.prepare("DELETE FROM " + table + " WHERE expires_at <= ?").bind(nowMs).run();
      summary.deleted[table] = result.meta.changes;
    } catch {
      summary.ok = false;
      summary[table + "_error"] = "auth_retention_failed";
    }
  }
  // Stripe webhook ledger (migration 0014). A 'done' row only has to outlive
  // Stripe's retry window (~3 days) to dedupe replays; 90 days matches the TTL
  // the old siwe_nonces "stripe_evt:" markers had. 'processing' rows are never
  // pruned here: an abandoned claim is recovered by the webhook's stale-claim
  // takeover, and deleting a live one would let a duplicate run concurrently.
  try {
    const r = await env.HEALTH_DB
      .prepare("DELETE FROM stripe_events WHERE state = 'done' AND completed_at < ?")
      .bind(nowMs - 90 * 24 * 60 * 60 * 1000)
      .run();
    summary.deleted.stripe_events = (r && r.meta && r.meta.changes) || 0;
  } catch {
    summary.ok = false;
    summary.stripe_events_error = "retention_query_failed";
  }
  return summary;
}
