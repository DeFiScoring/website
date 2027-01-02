/* DeFiScoring – Admin: platform health
 *
 *   GET /api/admin/health
 *   GET /api/admin/health?view=baseline   the one-week job baseline export (#148)
 *
 * Answers the questions whose failure mode is SILENCE — the ones where
 * everything looks fine until a customer tells you their alerts stopped
 * arriving three weeks ago:
 *
 *   • Is each delivery channel actually configured, and are its recent
 *     sends succeeding?
 *   • Is sanctions screening running on a live feed or on the seed list?
 *   • Are the scheduled jobs producing the rows they should?
 *
 * Everything here is derived, never cached, and reports "unknown" rather than
 * guessing when it cannot tell.
 */

import { feedMonitorStatus } from "../feed-monitor.js";
import { requirePermission } from "../../lib/admin.js";
import { isConfigured as emailConfigured } from "../../lib/email.js";
import { isConfigured as telegramConfigured } from "../../lib/telegram.js";
import { sanctionsStatus } from "../../lib/sanctions.js";
import { allJobLag, parseDisabledJobs, slotReport } from "../../lib/job-lag.js";
import { JOB_SWITCH, disabledJobs, weekBaseline } from "../../lib/health-baseline.js";
import { freshnessReport } from "../../lib/freshness.js";
import { ingestLagQueue } from "../ingest.js";
import { queueMetrics, STATE } from "../../lib/review-queue.js";
import { backfillSummary } from "../../lib/backfill.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const DAY_MS = 86400000;

// Recent delivery outcomes per channel. A channel that is configured but whose
// every recent attempt failed is the case worth shouting about: it looks
// healthy from the settings page and is silently dropping mail.
async function deliveryStats(env, sinceMs) {
  if (!env.HEALTH_DB) return null;
  try {
    // The channel kind lives on alert_channels; alert_deliveries only carries
    // the channel_id. A delivery whose channel row was since deleted still
    // counts — it happened — so this is a LEFT JOIN with an explicit bucket.
    const { results } = await env.HEALTH_DB.prepare(
      `SELECT COALESCE(c.kind, 'deleted_channel') AS channel, d.status, COUNT(*) AS n
         FROM alert_deliveries d
         LEFT JOIN alert_channels c ON c.id = d.channel_id
        WHERE d.fired_at >= ?
        GROUP BY channel, d.status`
    ).bind(sinceMs).all();
    const out = {};
    for (const r of results || []) {
      out[r.channel] = out[r.channel] || { sent: 0, failed: 0, other: 0 };
      if (r.status === "sent") out[r.channel].sent += r.n;
      else if (r.status === "failed") out[r.channel].failed += r.n;
      else out[r.channel].other += r.n;
    }
    return out;
  } catch {
    return null;   // table shape changed or DB unavailable — say so, don't guess
  }
}

function channelHealth(name, configured, stats) {
  const s = stats && stats[name];
  const attempts = s ? s.sent + s.failed + s.other : 0;
  let status, detail;

  if (!configured) {
    status = "not_configured";
    detail = attempts
      ? `${attempts} delivery attempt(s) in the last 7 days with no credentials set — these cannot have been delivered.`
      : "No credentials set. Rules using this channel will never deliver.";
  } else if (!stats) {
    // Not "idle": every send may have failed, and nobody would know.
    status = "unknown";
    detail = "Configured, but the delivery history could not be read.";
  } else if (!s || attempts === 0) {
    status = "idle";
    detail = "Configured, but nothing was sent in the last 7 days.";
  } else if (s.failed && s.sent === 0) {
    status = "failing";
    detail = `All ${s.failed} attempt(s) in the last 7 days failed.`;
  } else if (s.failed) {
    status = "degraded";
    detail = `${s.failed} of ${attempts} attempt(s) failed in the last 7 days.`;
  } else {
    status = "ok";
    detail = `${s.sent} delivered in the last 7 days.`;
  }
  return { channel: name, configured, status, detail, last_7d: stats ? s || { sent: 0, failed: 0, other: 0 } : null };
}

async function count(env, sql, ...binds) {
  try {
    const row = await env.HEALTH_DB.prepare(sql).bind(...binds).first();
    return row ? Number(Object.values(row)[0]) : 0;
  } catch { return null; }
}

// Aggregate in D1 so the health response never reads item details or history.
async function researchQueueHealth(db, now) {
  if (!db) return null;
  try {
    const { results } = await db.prepare(`
      SELECT type, state, COUNT(*) AS n, MIN(created_at) AS oldest_at,
             SUM(CASE WHEN due_at < ? THEN 1 ELSE 0 END) AS overdue
      FROM review_queue_items
      GROUP BY type, state`).bind(now).all();
    const metrics = queueMetrics([], now);
    for (const row of results) {
      if (!Object.hasOwn(metrics, row.type)) return null;
      const metric = metrics[row.type];
      metric[row.state] = row.n;
      if (row.state === STATE.OPEN || row.state === STATE.CLAIMED) {
        const age = Math.max(0, now - row.oldest_at);
        metric.oldest_active_age_ms = Math.max(metric.oldest_active_age_ms ?? 0, age);
        metric.overdue += row.overdue;
      }
    }
    return metrics;
  } catch {
    return null;
  }
}

// Newest stored value for the datasets kept in D1 (#146): one fresh subject
// makes the dataset read fresh, so rows are labelled `newest_stored`. A row that
// records an outage has no value and does not count. A table that is
// absent or empty leaves its dataset out, which reads as `unknown-age`. The
// request-time datasets (catalog, votes, NFT floors) have no stored as-of.
const STORED_AS_OF = {
  wallet_score: "SELECT MAX(computed_at) AS at FROM health_scores",
  price_observation: "SELECT MAX(observed_at) AS at FROM price_observations WHERE price IS NOT NULL",
  supply_observation: "SELECT MAX(observed_at) AS at FROM supply_observations WHERE amount_base IS NOT NULL",
};
async function datasetAsOf(env) {
  const out = {};
  await Promise.all(Object.entries(STORED_AS_OF).map(async ([dataset, sql]) => {
    try {
      const row = await env.HEALTH_DB.prepare(sql).first();
      if (row?.at != null) out[dataset] = row.at;
    } catch { /* unknown-age */ }
  }));
  return out;
}

// Jobs that are off on purpose: DISABLED_JOBS, and those whose own switch is not "1" (#753, #165).
function jobsOff(env) {
  const off = parseDisabledJobs(env.DISABLED_JOBS);
  for (const job of disabledJobs(env)) off[job] ??= { reason: `${JOB_SWITCH[job]} is not 1` };
  return off;
}

export async function handleAdminHealth(request, env) {
  const auth = await requirePermission(request, env, "health.read");
  if (auth instanceof Response) return auth;

  const now = Date.now();
  if (new URL(request.url).searchParams.get("view") === "baseline") {
    return json({ success: true, baseline: await weekBaseline(env, { now }) });
  }
  const since = now - 7 * DAY_MS;
  const stats = await deliveryStats(env, since);

  const channels = [
    channelHealth("email", emailConfigured(env), stats),
    channelHealth("telegram", telegramConfigured(env), stats),
    // Webhooks carry their own per-rule URL and secret, so there is nothing
    // global to configure — only the outcomes matter.
    channelHealth("webhook", true, stats),
  ];

  const sanctions = await sanctionsStatus(env, now);

  const jobs = {
    // Scores written in the last 24h evidence that the */15 re-scorer ran.
    scores_last_24h: await count(env,
      "SELECT COUNT(*) FROM health_scores WHERE computed_at >= ?", now - DAY_MS),
    active_alert_rules: await count(env,
      "SELECT COUNT(*) FROM alert_rules WHERE is_active = 1"),
    deliveries_last_24h: await count(env,
      "SELECT COUNT(*) FROM alert_deliveries WHERE fired_at >= ?", now - DAY_MS),
  };

  // Surface only what a human should act on today.
  const warnings = [];
  for (const c of channels) {
    if (c.status === "not_configured" && c.last_7d && c.last_7d.sent + c.last_7d.failed > 0) {
      warnings.push(`${c.channel}: attempts are being made but no credentials are configured.`);
    } else if (c.status === "failing") {
      warnings.push(`${c.channel}: every delivery in the last 7 days failed.`);
    }
  }
  // A check that could not run must not read as a check that passed.
  const unread = [[stats, "delivery history"], [jobs.active_alert_rules, "active alert rules"],
    [jobs.scores_last_24h, "scores of the last 24h"], [jobs.deliveries_last_24h, "deliveries of the last 24h"]].filter(([v]) => v === null).map(([, name]) => name);
  if (unread.length) warnings.push(`health: could not be read, so not checked: ${unread.join(", ")}.`);
  if (sanctions.feed_configured && sanctions.stale) {
    warnings.push("sanctions: feed is configured but has not refreshed within its 48h freshness budget — screening is running on the seed list.");
  }
  if (!sanctions.feed_configured) {
    warnings.push("sanctions: no SANCTIONS_FEED_URL configured — screening covers the built-in seed list only.");
  }
  if (jobs.active_alert_rules > 0 && jobs.scores_last_24h === 0) {
    warnings.push("rescore: alert rules exist but no score has been computed in 24h — the */15 cron may not be firing.");
  }

  // Per-job queue lag from job_runs / work_items (#148). Additive: `jobs`
  // above keeps its meaning. Null when migration 0016 is not applied.
  let job_queues = null;
  try {
    const configured = parseDisabledJobs(env.DISABLED_JOBS), off = jobsOff(env);
    job_queues = await allJobLag(env, { now, queues: { ingest: ingestLagQueue }, disabled: off });
    if (job_queues.every((j) => j.available === false)) job_queues = null;
    const slots = job_queues && await slotReport(env, { now });
    for (const j of job_queues || []) {
      // Expected runs of the last 24 h; null for a job that is off, whose empty slots are not missed.
      j.slots = j.state === "disabled" ? null : slots?.[j.job] ?? null;
      // The shipped default (ingestion off, nothing due) needs no action today.
      const byDefault = j.state === "disabled" && !configured[j.job] && !j.depth;
      if (j.warning && j.state !== "unknown" && !byDefault) warnings.push(j.warning);
      // Two intervals without a completed run: the state is no longer confirmed (#753).
      else if (j.monitoring?.state === "uncertain" && j.state !== "unknown") warnings.push(`${j.job}: no completed run for two scheduled intervals — its state is not confirmed since ${j.monitoring.last_good_at?.replace("T", " ").slice(0, 16) ?? "(no completed run)"}${j.monitoring.last_good_at ? "Z" : ""}.`);
    }
  } catch (e) {
    console.error("[admin/health] job lag unavailable:", (e && e.message) || e);
  }

  // Per-dataset freshness against the #146 registry, worst first. Additive
  // and fed with the sanctions feed's updated_at and the newest as-of stored
  // in D1. Any other dataset reports `unknown-age`. Null if the report throws
  // — health must never fail because of it.
  let freshnessRows = null;
  try {
    const stored = await datasetAsOf(env);
    freshnessRows = freshnessReport({ ...stored, sanctions_list: sanctions.updated_at ?? undefined }, now)
      .map((r) => (Object.hasOwn(stored, r.dataset) ? { ...r, basis: "newest_stored" } : r));
  } catch (e) {
    console.error("[admin/health] freshness report unavailable:", (e && e.message) || e);
  }

  // Backfill progress (#148 item 7, #145): the 20 most recent plans with
  // status, partitions done/total and gap count. Additive and read-only;
  // null on an old schema (no job_checkpoints) or if the read throws.
  let backfills = null;
  try {
    backfills = await backfillSummary(env, { limit: 20 });
  } catch (e) {
    console.error("[admin/health] backfill progress unavailable:", (e && e.message) || e);
  }

  // Read-only source monitor (#201): on or off, and the state of each source in
  // the plan. The plan is empty today, so the list is empty and nothing is read.
  let feed_monitor = null;
  try {
    feed_monitor = await feedMonitorStatus(env, { now });
  } catch (e) {
    console.error("[admin/health] feed monitor unavailable:", (e && e.message) || e);
  }

  return json({
    success: true,
    checked_at: now,
    warnings,
    channels,
    sanctions,
    jobs,
    job_queues,
    freshness: freshnessRows,
    backfills,
    feed_monitor,
    review_queue: await researchQueueHealth(env.HEALTH_DB, now),
  });
}
