// worker/lib/public-status.js — service health a visitor may read (#820).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/public-status.md.
//
// Built only from stored evidence: scheduled runs (job_runs, #148) and feed
// monitor results (source_probe_results, #201). Nothing is probed here and
// nothing is guessed: a component without evidence is left out, and the reader
// shows it as unknown. No job name, count, reason, source or subject leaves
// this module.
//
//   publicHealth(env, { now, plan })   → { price_feeds?, chain_reads?, scoring? }
//   currentScoreHold(env, { now, plan }) → null | { last_verified_at }
//
// A component is { state: ok | degraded | stopped, last_verified_at (last time
// it was seen working; null when a stop outlived the stored history),
// checked_at (last evidence of any kind), max_age_s }.
// ----------------------------------------------------------------------------

import { jobLag, parseDisabledJobs, JOB_CATALOG, DEFAULT_THRESHOLDS } from "./job-lag.js";
import { feedMonitorStatus, FEED_PLAN } from "../handlers/feed-monitor.js";

export const STATUS_COMPONENTS = Object.freeze(["price_feeds", "chain_reads", "scoring"]);
const SCORING_JOB = "rescore";

export const publicStatusEnabled = (env) => env?.PUBLIC_STATUS_ENABLED === "true";

const ms = (t) => (t == null ? null : typeof t === "number" ? t : Date.parse(t));
const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);

// `unknown` is absent on purpose: no recorded run is no evidence.
const JOB_STATE = { healthy: "ok", idle: "ok", capped: "ok", lagging: "degraded", failing: "degraded", stalled: "stopped", not_firing: "stopped", disabled: "stopped" };

async function scoring(env, now) {
  const lag = await jobLag(env, SCORING_JOB, { now, disabled: parseDisabledJobs(env.DISABLED_JOBS)[SCORING_JOB] || null });
  const max_age_s = (DEFAULT_THRESHOLDS.missed_intervals * JOB_CATALOG[SCORING_JOB].interval_ms) / 1000;
  let state = JOB_STATE[lag.state];
  if (!state) return null;
  // Runs that keep failing past the window a stalled job is given are a stop too.
  if (lag.state === "failing" && !(now - lag.last_success_at <= max_age_s * 1000)) state = "stopped";
  // A run with nothing due ends as "skipped", which is not a success but does show the job working.
  const verified = ms(state === "ok" ? lag.last_finished_at : lag.last_success_at);
  if (verified == null && state !== "stopped") return null;
  // A stop is judged now, against the schedule; other states are as old as the last finished run.
  const checked = state === "stopped" ? now : ms(lag.last_finished_at);
  return { state, last_verified_at: iso(verified), checked_at: iso(checked), max_age_s };
}

// Feed states that mean "this source gives us nothing usable now".
const DOWN = new Set(["failing", "misconfigured", "schema-drift", "rate-limited"]);

async function feeds(env, now, plan) {
  const s = await feedMonitorStatus(env, { plan, now });
  const checked = ms(s.last_run_at);
  if (!s.enabled || checked == null) return {};
  const interval = Math.min(...plan.probes.map((p) => p.interval_ms));
  const out = {};
  for (const component of ["price_feeds", "chain_reads"]) {
    const ids = new Set(plan.sources.filter((x) => x.component === component).map((x) => x.source_id));
    const rows = s.sources.filter((r) => ids.has(r.source_id) && r.state !== "not-configured");
    if (!rows.length || rows.some((r) => r.state === "unknown")) continue;
    const verified = rows.map((r) => ms(r.last_success)).filter(Number.isFinite);
    const down = rows.filter((r) => DOWN.has(r.state)).length;
    if (!verified.length && down < rows.length) continue;
    out[component] = {
      state: down === rows.length ? "stopped" : rows.every((r) => r.state === "ok") ? "ok" : "degraded",
      last_verified_at: !verified.length ? null : iso(down === rows.length ? Math.max(...verified) : Math.min(...verified)),
      checked_at: iso(checked), max_age_s: (3 * interval) / 1000,
    };
  }
  return out;
}

/** Throws nothing: evidence that cannot be read is no evidence. */
export async function publicHealth(env, { now = Date.now(), plan = FEED_PLAN } = {}) {
  if (!env?.HEALTH_DB) return {};
  const [score, feed] = await Promise.all([
    scoring(env, now).catch((e) => { console.warn("[status] scoring evidence unreadable:", e?.message); return null; }),
    feeds(env, now, plan).catch((e) => { console.warn("[status] feed evidence unreadable:", e?.message); return {}; }),
  ]);
  return { ...feed, ...(score ? { scoring: score } : {}) };
}

/**
 * The stop that makes a score "not current", or null. Unknown and degraded are
 * not a stop. `live`: the score was computed for this request, so scheduled
 * scoring being stopped says nothing about it, but a stopped price feed does.
 */
export function holdFrom(health, { live = false } = {}) {
  const stopped = [health.price_feeds, live ? null : health.scoring].filter((c) => c?.state === "stopped");
  return stopped.length ? { last_verified_at: stopped.some((c) => !c.last_verified_at) ? null : stopped.map((c) => c.last_verified_at).sort()[0] } : null;
}

// Badges are cheap and heavily embedded: ask once a minute per isolate.
const HOLD_TTL_MS = 60_000;
const held = new WeakMap();

/** What public score surfaces ask before they draw a stored score as current. Null while the feature is off. */
export async function currentScoreHold(env, { now = Date.now(), plan = FEED_PLAN, live = false } = {}) {
  if (!publicStatusEnabled(env) || !env.HEALTH_DB) return null;
  const hit = held.get(env.HEALTH_DB);
  if (hit && now >= hit.at && now - hit.at < HOLD_TTL_MS) return holdFrom(hit.health, { live });
  const health = await publicHealth(env, { now, plan });
  held.set(env.HEALTH_DB, { at: now, health });
  return holdFrom(health, { live });
}
