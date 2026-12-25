// Scheduled part of the read-only feed monitor (#201): which probes are due,
// how many requests they may spend, where results go, and which incidents
// opened or closed. The probe and status rules are in lib/source-monitor.js.
//
// Off unless FEED_MONITOR_ENABLED is exactly "1", and nothing calls it yet:
// the trigger, the credentials and who is notified are owner decisions. The
// built-in plan is empty, so switching the flag on alone sends no request.
//
// It reads upstreams and writes one table, source_probe_results. It uses only
// credentials named FEED_MONITOR_*, never an ingestion or product key, so
// either side can be revoked alone.
//
// Contract: docs/data-contracts/source-monitor.md.

import { probeOnce, aggregate, incidentUpdates } from "../lib/source-monitor.js";
import { recordProbeResults, readProbeResults, pruneProbeResults } from "../lib/source-probe-results-d1.js";

const DAY = 86_400_000;
const FAIL_AFTER = 3;
const RETENTION_DAYS = 30;

/**
 * { sources: [{ source_id, daily_budget, credential?, licence_class?, corroborated_by?, component? }],
 *   probes:  [{ source_id, probe_id, interval_ms, retries?, request, shape, … }] }
 * `request` may be a function of the source's credential. The other probe
 * fields are probeOnce()'s. Empty until the source registers (#195, #204) set it.
 */
export const FEED_PLAN = Object.freeze({ sources: [], probes: [] });

const iso = (ms) => new Date(ms).toISOString();

/** The source's own credential: { ok, value } or { ok: false, reason }. */
function credentialOf(env, source) {
  if (!source.credential) return { ok: true, value: null };
  if (!/^FEED_MONITOR_[A-Z0-9_]+$/.test(source.credential)) return { ok: false, reason: "credential_not_monitor_owned" };
  const value = env[source.credential];
  return value ? { ok: true, value } : { ok: false, reason: "credential_missing" };
}

function windowMs(plan) {
  const longest = Math.max(0, ...plan.probes.map((p) => p.interval_ms));
  return Math.max(DAY, (FAIL_AFTER + 1) * longest);
}

function statusRows(env, plan, results, at, lastRunAt, freshness) {
  const sources = plan.sources.map((s) => ({ ...s, configured: credentialOf(env, s).ok }));
  // Every tick writes at least the most frequent probe, so that interval says when the monitor itself is late.
  const intervalMs = Math.min(DAY, ...plan.probes.map((p) => p.interval_ms));
  return aggregate(sources, results, { now: at, monitorLastRunAt: lastRunAt, intervalMs, failAfter: FAIL_AFTER, freshness });
}

/**
 * Incidents open after a set of stored results. They are derived, not stored,
 * so a tick that runs twice over the same results reports nothing twice.
 */
function openIncidents(env, plan, results) {
  if (!results.length) return {};
  const at = results[results.length - 1].at;
  const seen = new Set(results.map((r) => r.source_id));
  const rows = statusRows(env, plan, results, at, at, null).filter((r) => seen.has(r.source_id));
  return incidentUpdates({}, rows, { now: at }).incidents;
}

/** Status per source from stored results, for the admin health view. */
export async function feedMonitorStatus(env, { plan = FEED_PLAN, now = Date.now(), freshness = null } = {}) {
  const enabled = env.FEED_MONITOR_ENABLED === "1";
  if (!plan.sources.length) return { enabled, last_run_at: null, sources: [] };
  const results = await readProbeResults(env.HEALTH_DB, { since: iso(now - windowMs(plan)), source_ids: plan.sources.map((s) => s.source_id) });
  const last = results.length ? results[results.length - 1].at : null;
  return { enabled, last_run_at: last, sources: statusRows(env, plan, results, iso(now), last, freshness) };
}

/**
 * One tick. Returns { outcome, reason?, probed, requests, skipped, notify }.
 * `notify` holds one notice per incident opened or resolved by this tick.
 * If results cannot be read, nothing is requested. If they cannot be stored,
 * the tick fails and gives no notice, because the next tick could not know it.
 */
export async function runFeedMonitor(env, { fetch: fetchFn = globalThis.fetch, plan = FEED_PLAN, clock = Date.now, timeoutMs = 10_000 } = {}) {
  const none = { probed: 0, requests: 0, skipped: [], notify: [] };
  if (env.FEED_MONITOR_ENABLED !== "1") return { outcome: "skipped", reason: "disabled", ...none };
  if (!plan.probes.length) return { outcome: "skipped", reason: "no_probes", ...none };
  if (!env.HEALTH_DB) return { outcome: "failed", reason: "no_database", ...none };

  const now = clock();
  const ids = plan.sources.map((s) => s.source_id);
  let before;
  try {
    before = await readProbeResults(env.HEALTH_DB, { since: iso(now - windowMs(plan)), source_ids: ids });
  } catch {
    return { outcome: "failed", reason: "results_unreadable", ...none };
  }

  const spent = new Map();
  for (const r of before) if (Date.parse(r.at) > now - DAY) spent.set(r.source_id, (spent.get(r.source_id) || 0) + r.attempts);

  const skipped = [], fresh = [];
  for (const p of plan.probes) {
    const skip = (reason) => skipped.push({ source_id: p.source_id, probe_id: p.probe_id, reason });
    const source = plan.sources.find((s) => s.source_id === p.source_id);
    if (!source) { skip("unknown_source"); continue; }
    const credential = credentialOf(env, source);
    if (!credential.ok) { skip(credential.reason); continue; }
    if (!(source.daily_budget > 0)) { skip("no_budget"); continue; }

    const last = before.findLast((r) => r.source_id === p.source_id && r.probe_id === p.probe_id);
    // Triggers fire a little early or late; without slack a probe would miss every second tick.
    const slack = Math.min(60_000, p.interval_ms / 10);
    if (last && now < Date.parse(last.at) + p.interval_ms - slack) { skip("not_due"); continue; }
    const waits = before.filter((r) => r.source_id === p.source_id && r.retry_after_s).map((r) => Date.parse(r.at) + r.retry_after_s * 1000);
    if (waits.some((until) => now < until)) { skip("retry_after"); continue; }

    const left = source.daily_budget - (spent.get(p.source_id) || 0);
    if (left < 1) { skip("budget_spent"); continue; }
    const request = typeof p.request === "function" ? p.request(credential.value) : p.request;
    const r = await probeOnce(fetchFn, { ...p, request }, { clock, timeoutMs, retries: Math.min(p.retries || 0, left - 1) });
    spent.set(p.source_id, (spent.get(p.source_id) || 0) + r.attempts);
    fresh.push(r);
  }

  const requests = fresh.reduce((n, r) => n + r.attempts, 0);
  const done = { probed: fresh.length, requests, skipped };
  if (!fresh.length) return { outcome: "ok", ...done, notify: [] };

  const saved = await recordProbeResults(env.HEALTH_DB, fresh);
  if (saved.error) return { outcome: "failed", reason: saved.error, ...done, notify: [] };

  // Only stored results count: the next tick must reach the same incidents.
  const refused = new Set(saved.refused.map((x) => x.index));
  const after = [...before, ...fresh.filter((_, i) => !refused.has(i))];
  const at = iso(clock());
  const seen = new Set(after.map((r) => r.source_id));
  const rows = statusRows(env, plan, after, at, at, null).filter((r) => seen.has(r.source_id));
  const { notify } = incidentUpdates(openIncidents(env, plan, before), rows, { now: at });

  // Old rows are harmless, so a failed clean-up does not fail the tick.
  await pruneProbeResults(env.HEALTH_DB, { before: iso(now - Math.max(RETENTION_DAYS * DAY, windowMs(plan))) }).catch(() => {});
  return refused.size ? { outcome: "partial", reason: "results_refused", ...done, notify } : { outcome: "ok", ...done, notify };
}
