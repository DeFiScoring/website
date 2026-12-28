// worker/handlers/ingest.js — scheduled asset ingestion (#144).
//
// A job family separate from wallet re-scoring and alert scanning:
//   - its own cron trigger and scheduled() branch;
//   - its own subrequest budget (INGEST_SUBREQUEST_BUDGET);
//   - its own job_runs rows (job "ingest", written by runScheduledJob);
//   - its own checkpoints (job_checkpoints, job "ingest", partition
//     "<source>:<partition>").
// It shares no mutable budget object with the wallet jobs, and a failure
// here cannot change a re-score tick: scheduled() runs them as separate
// waitUntil promises, each with its own catch.
//
// Each tick serves partitions mid-cycle first, then never-ingested, then
// least-recently-updated. Within a
// partition it pages until the cycle completes or the budget runs out. The
// checkpoint stores the next page, so an aborted tick resumes there. A page
// that fails leaves the cursor where it was. Rows already stored stay
// readable with their original observed_at, and the partition keeps its
// last complete as-of.
//
// Writes are INSERT OR IGNORE on (source, subject, quantity, observed_at,
// value): replaying a tick changes no row counts, and a restated value is
// kept as a new revision rather than overwriting.
//
// Retry is bounded per partition. A failed page sets attempts and
// next_attempt_at (exponential backoff from INGEST_RETRY_BASE_SEC, capped at
// INGEST_RETRY_MAX_SEC, never sooner than a source's Retry-After). Until then
// the partition is not requested at all. After INGEST_MAX_ATTEMPTS
// consecutive failures it is "exhausted": one probe per
// INGEST_EXHAUSTED_COOLDOWN_SEC, and the partition reports exhausted until a
// page succeeds. Exhausted is not empty: it never advances
// last_complete_as_of.
//
// A cycle that completes with zero observations is "verified_empty": the
// source answered, completely, that it has nothing. That IS evidence (it
// advances last_complete_as_of and records observed_empty_at) and it is not
// retried early. Unavailable and exhausted are absence of evidence.
//
// Off by default: INGEST_ENABLED must be "1". It also refuses to run unless
// ENVIRONMENT is exactly "production" (unset is refused), so that a preview
// or branch deployment bound to the production database cannot ingest into
// it (#80). Set INGEST_ALLOW_NON_PRODUCTION=1 only for an isolated database.
import { readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { ADAPTERS } from "../lib/ingest-adapters.js";
import { contractSink } from "../lib/ingest-contract-sink.js";
import { runBackfillTick, addCost } from "../lib/backfill.js";
import { admitCall, settleCall, opId } from "../lib/workload-isolation.js";

export const INGEST_JOB = "ingest";
export const PARTITION_STATES = ["never_ingested", "fresh", "verified_empty", "partial", "unavailable", "exhausted", "disabled"];
const DEFAULT_BUDGET = 30;
const DEFAULT_MAX_PAGES = 50;

export function retryPolicy(env = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    baseSec: num(env.INGEST_RETRY_BASE_SEC, 300),
    maxSec: num(env.INGEST_RETRY_MAX_SEC, 6 * 3600),
    maxAttempts: Math.floor(num(env.INGEST_MAX_ATTEMPTS, 5)),
    exhaustedCooldownSec: num(env.INGEST_EXHAUSTED_COOLDOWN_SEC, 24 * 3600),
  };
}

// The state a failed page leaves behind. Pure, so the schedule is testable.
export function failureState(st, page, now, policy) {
  const attempts = Math.min((st.attempts || 0) + 1, policy.maxAttempts);
  const exhausted = attempts >= policy.maxAttempts;
  let delaySec = exhausted ? policy.exhaustedCooldownSec : Math.min(policy.maxSec, policy.baseSec * 2 ** (attempts - 1));
  const hint = Number(page.retryAfterSec);
  if (Number.isFinite(hint) && hint > delaySec) delaySec = Math.min(hint, policy.exhaustedCooldownSec);
  return {
    ...st, state: exhausted ? "exhausted" : "unavailable", error: page.reason || "unavailable",
    // First failure since the partition last completed a cycle; a completed
    // cycle writes a fresh state without it. job-lag ages a partition that has
    // never completed from here.
    failed_at: now, failing_since: st.failing_since ?? now, attempts, next_attempt_at: now + delaySec * 1000,
  };
}

const isDue = (st, now) => !(Number.isFinite(st.next_attempt_at) && st.next_attempt_at > now);

function parseSources(env) {
  if (!env.INGEST_SOURCES) return [];
  try {
    const v = JSON.parse(env.INGEST_SOURCES);
    return Array.isArray(v) ? v : [];
  } catch {
    console.warn("[ingest] INGEST_SOURCES is not JSON; nothing to ingest");
    return [];
  }
}

function decodeState(cp) {
  if (!cp || cp.state !== "present") return { cursor: null, state: "never_ingested", last_complete_as_of: null };
  try { return { cursor: null, state: "never_ingested", last_complete_as_of: null, ...JSON.parse(cp.cursor) }; } catch { return { cursor: null, state: "never_ingested", last_complete_as_of: null }; }
}

// Sinks: where a page's observations are written. The scheduler owns the
// trigger, budget, checkpoints, retry and order; a sink owns only the write.
// Contract: async write(env, { source, partition, observations, runId, now, page })
// (page = { cursor, next_cursor, as_of }: the page's identity)
// Optional: async before(env, { source, partition }) runs before each request
// and returns { value, metrics } or null: write() gets the value as `before`,
// and the metrics count even if the request then fails. It must not write.
// → { written: number, dead_letters?: number } and must be idempotent (a
// replayed page writes 0). A page with dead letters is partial (#197).
// It throws only when the page could not be stored; the error's `reason` is
// reported, "sink_failed" without one. The scheduler then leaves the
// checkpoint where it was so the page is read again. A source names its sink
// in INGEST_SOURCES ("sink": "<id>"); the default is the staging table.
// #162 (market ingestion, #354) is expected to register its #160 writer here.
export const SINKS = {
  staging: {
    id: "staging",
    async write(env, { source, partition, observations, runId, now }) {
      return { written: await writeObservations(env, source, partition, observations, runId, now) };
    },
  },
  // #197: envelopes through applyBatch() into the append-only observations table.
  contract: contractSink,
};

export async function writeObservations(env, sourceId, partition, observations, runId, now) {
  if (!observations.length) return 0;
  const stmt = env.HEALTH_DB.prepare(
    `INSERT OR IGNORE INTO ingest_staging
       (source_id, partition_key, subject_id, quantity, value, value_key, unit, status, observed_at, ingested_at, run_id, locator)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const res = await env.HEALTH_DB.batch(observations.map((o) =>
    stmt.bind(sourceId, partition, o.subject_id, o.quantity, o.value, o.value ?? "", o.unit, o.status, o.observed_at, now, runId, o.locator ?? null)));
  return res.reduce((n, r) => n + Number(r?.meta?.changes || 0), 0);
}

/**
 * One ingestion tick. opts: { adapters, sinks, sources, now, fetch, run }.
 * Returns the job result shape withJobRun records.
 */
export async function runScheduledIngest(env, ctx, opts = {}) {
  if (String(env.INGEST_ENABLED || "0") !== "1") return { ok: true, skipped: "disabled", outcome: "skipped" };
  if (env.ENVIRONMENT !== "production" && env.INGEST_ALLOW_NON_PRODUCTION !== "1") {
    return { ok: true, skipped: "non_production", outcome: "skipped" };
  }
  const adapters = opts.adapters || ADAPTERS;
  const sinks = opts.sinks || SINKS;
  const sources = opts.sources || parseSources(env);
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetch || globalThis.fetch;
  const runId = opts.run && opts.run.available ? opts.run.id : null;
  const budget = Math.max(0, Number(env.INGEST_SUBREQUEST_BUDGET ?? DEFAULT_BUDGET));
  const maxPages = Math.max(1, Number(env.INGEST_MAX_PAGES ?? DEFAULT_MAX_PAGES));

  const work = [];
  const refused = [];
  for (const s of sources) {
    const adapter = adapters[s.adapter];
    if (!adapter || s.enabled === false) continue;
    // An unknown sink is refused, never defaulted: writing a source's rows to
    // the wrong table is worse than not writing them.
    const sink = sinks[s.sink || "staging"];
    if (!sink) { refused.push({ source: s.source_id, reason: "unknown_sink:" + s.sink }); continue; }
    for (const p of s.partitions || [""]) work.push({ source: s.source_id, partition: p, adapter, sink, settings: s, key: `${s.source_id}:${p}` });
  }
  // Backfill (#145) runs after forward ingestion, on what forward left of
  // this tick's budget, so it can never starve the forward schedule.
  //
  // What this run cost (#162, #114), forward work and backfill together, goes
  // in job_runs.detail beside subrequests_used. A sink that counts its reads
  // says so; one that does not leaves rows_read null, never a zero nobody
  // measured. A run that asked nothing has no cost record.
  const clock = opts.clock || Date.now;
  const started = clock();
  const cost = { rows_read: null, raw_stored: null };
  let used = 0, pages = 0, written = 0, aborted = false;
  const withCost = (r, bf = {}) => {
    addCost(cost, bf.cost);
    if (!pages && !bf.pages) return r;
    return { ...r, detail: JSON.stringify({ rows_read: cost.rows_read, rows_written: written + (bf.written || 0), wall_ms: Math.max(0, clock() - started), raw_stored: cost.raw_stored }) };
  };
  const withBackfill = async (fwd) => {
    if (opts.backfill === false) return withCost(fwd);
    const left = Math.max(0, budget - (fwd.subrequests || 0));
    const cap = env.BACKFILL_SUBREQUEST_BUDGET != null ? Math.min(left, Number(env.BACKFILL_SUBREQUEST_BUDGET)) : left;
    if (cap <= 0 || fwd.outcome === "aborted") return withCost({ ...fwd, backfill: { outcome: "skipped", reason: "no_budget_left" } });
    const disabledSources = new Set(sources.filter((s) => s && s.enabled === false).map((s) => s.source_id));
    const configuredSources = new Set(sources.filter((s) => s && s.source_id).map((s) => s.source_id));
    const bf = await runBackfillTick(env, { adapters, budget: cap, now, fetch: fetchImpl, run: opts.run, disabledSources, configuredSources, admission: opts.admission });
    if (bf.outcome === "skipped") return withCost({ ...fwd, backfill: bf });
    const outcome = fwd.outcome === "skipped" ? (bf.outcome === "failed" ? "failed" : bf.outcome) : fwd.outcome;
    return withCost({ ...fwd, ok: outcome !== "failed", skipped: undefined, outcome, errorClass: fwd.errorClass ?? bf.errorClass ?? null, subrequests: (fwd.subrequests || 0) + bf.subrequests, backfill: bf }, bf);
  };

  if (refused.length) console.warn("[ingest] sources refused:", JSON.stringify(refused));
  if (!work.length) return withBackfill({ ok: true, skipped: refused.length ? "all_refused" : "no_sources", outcome: "skipped", refused, subrequests: 0 });

  // Least recently advanced first; never-ingested partitions lead.
  const cps = await Promise.all(work.map((w) => readCheckpoint(env, INGEST_JOB, w.key)));
  if (cps.some((c) => c.available === false)) return { ok: false, outcome: "failed", errorClass: "tables_missing" };
  const policy = retryPolicy(env);
  work.forEach((w, i) => { w.cp = cps[i]; w.st = decodeState(cps[i]); });
  // Order: a cycle in progress resumes first (its saved cursor), then
  // never-ingested partitions, then least recently advanced. Without the
  // first two keys a completed partition could take the whole budget on
  // every tick and starve a half-read one.
  const rank = (w) => (w.st.cursor ? 0 : w.st.state === "never_ingested" ? 1 : 2);
  work.sort((a, b) => rank(a) - rank(b) || (a.cp.updatedAt ?? -1) - (b.cp.updatedAt ?? -1) || a.key.localeCompare(b.key));

  const report = [];
  for (const w of work) {
    let cp = w.cp;
    let st = w.st;
    const r = { partition: w.key, pages: 0, written: 0, state: st.state, reason: null };
    report.push(r);
    // Backing off (or exhausted and not yet at its probe time): no request.
    if (!isDue(st, now)) { r.reason = "backing_off"; r.next_attempt_at = st.next_attempt_at; continue; }
    while (true) {
      if (used + w.adapter.costPerPage > budget || pages >= maxPages) { aborted = true; r.reason = "budget"; break; }
      // Optional lane admission (#144): a refused page is not fetched and is
      // not an attempt (no backoff, cursor kept); retried on the next tick.
      const lane = await admitCall(opts.admission, {
        lane: "ingest", provider: w.source, cost: w.adapter.costPerPage, now,
        op: opId("ingest", w.key, st.cursor ?? "start", now),
      }, { env });
      if (lane && !lane.admitted) { r.reason = "lane:" + lane.reason; break; }
      let page, noted = null;
      try { noted = await w.sink.before?.(env, { source: w.source, partition: w.partition }) ?? null; }
      catch (e) {
        console.warn(`[ingest] ${w.key} sink ${w.sink.id} failed before the request:`, e && e.message);
        await settleCall(opts.admission, lane, { now, used: 0 });
        r.reason = "sink_failed"; r.state = "sink_failed";
        break;
      }
      addCost(cost, noted?.metrics);
      try {
        page = await w.adapter.fetchObservations(w.source, w.partition, st.cursor, { fetch: fetchImpl, now, env, settings: w.settings });
      } catch (e) {
        page = { observations: [], nextCursor: st.cursor, asOf: null, status: "unavailable", reason: "adapter_threw", subrequests: w.adapter.costPerPage };
        console.warn(`[ingest] ${w.key} adapter threw:`, e && e.message);
      }
      await settleCall(opts.admission, lane, { now, used: Number(page.subrequests ?? w.adapter.costPerPage) });
      used += Number(page.subrequests ?? w.adapter.costPerPage);
      pages++; r.pages++;

      let next;
      if (page.status === "disabled") {
        // Refused before any request (e.g. no recorded licence): not an
        // attempt and not an outage. No backoff, no attempts, no
        // failing_since; the last complete as-of and the cursor are kept.
        pages--; r.pages--;
        if (st.state === "disabled" && st.error === (page.reason || "disabled")) { r.state = "disabled"; r.reason = st.error; break; }
        next = { ...st, state: "disabled", error: page.reason || "disabled", attempts: 0, next_attempt_at: null, failed_at: null, failing_since: null };
      } else if (page.status === "unavailable") {
        next = failureState(st, page, now, policy);
      } else {
        let n, spent, dead;
        try {
          ({ written: n, metrics: spent, dead_letters: dead = 0 } = await w.sink.write(env, {
            source: w.source, partition: w.partition, observations: page.observations || [], runId, now, before: noted?.value ?? null,
            // Page identity: stable across a re-read of the same page, so a sink
            // can key an idempotent attempt to it (#197).
            page: { cursor: st.cursor ?? null, next_cursor: page.nextCursor ?? null, as_of: page.asOf ?? null },
          }));
          // A block read now under a new hash replaces the one stored at that height (#197).
          if (w.sink.reconcile) await w.sink.reconcile(env, { source: w.source, observations: page.observations || [], block: page.block, runId, now });
        } catch (e) {
          // Rows stored before the failure were still spent (#162).
          const lost = e?.metrics?.rows_written || 0;
          written += lost; r.written += lost; addCost(cost, e?.metrics);
          // The evidence store refused the body itself (a credential in it, for
          // example). Reading the page again at once gives the same answer, so
          // it backs off like a failed source, and nothing is published.
          if (typeof e?.refused === "string") { n = 0; page = { ...page, status: "unavailable", reason: e.refused }; }
          else {
            // Storage failed after a good page: the source is not at fault, so no
            // backoff; the checkpoint stays put and the page is read again.
            console.warn(`[ingest] ${w.key} sink ${w.sink.id} failed:`, e && e.message);
            r.reason = typeof e?.reason === "string" ? e.reason : "sink_failed"; r.state = "sink_failed";
            break;
          }
        }
        written += n; r.written += n;
        addCost(cost, spent);
        if (dead) r.dead_letters = (r.dead_letters || 0) + dead;
        const partialReason = page.status === "partial" ? page.reason ?? "partial" : dead ? "dead_letters" : null;
        const pagePartial = partialReason !== null || (st.cycle_partial && st.cursor);
        // Rows the source returned this cycle (received, not newly written:
        // a replayed page writes nothing but is still not empty).
        const cycleRows = (st.cursor ? st.cycle_rows || 0 : 0) + (page.observations || []).length;
        if (page.status === "unavailable") {
          next = failureState(st, page, now, policy);
        } else if (page.nextCursor == null) {
          const empty = !pagePartial && cycleRows === 0;
          // A partial cycle is not promoted: its rows are stored, but the
          // partition's complete as-of stays at the last complete cycle, so
          // freshness and job-lag never treat an incomplete set as current.
          const asOf = page.asOf ?? now;
          next = {
            cursor: null, state: pagePartial ? "partial" : empty ? "verified_empty" : "fresh",
            error: pagePartial ? partialReason ?? st.cycle_error ?? null : null,
            last_complete_as_of: pagePartial ? st.last_complete_as_of ?? null : asOf,
            last_partial_as_of: pagePartial ? asOf : null,
            cycle_partial: false, cycle_rows: 0, cycle_error: null,
            attempts: 0, next_attempt_at: null,
            ...(empty ? { observed_empty_at: now } : {}),
          };
        } else {
          next = {
            ...st, cursor: page.nextCursor, cycle_partial: !!pagePartial, cycle_rows: cycleRows,
            cycle_error: partialReason !== null ? partialReason : st.cursor ? st.cycle_error ?? null : null,
            error: null, attempts: 0, next_attempt_at: null,
          };
          if (st.state === "never_ingested" || st.state === "unavailable" || st.state === "exhausted") {
            next.state = st.state === "never_ingested" ? "never_ingested" : "partial";
          }
        }
      }
      const adv = await advanceCheckpoint(env, INGEST_JOB, w.key, {
        expectedVersion: cp.version ?? null, cursor: JSON.stringify(next), asOf: next.last_complete_as_of ?? null, runId, now,
      });
      if (!adv.ok) { r.reason = adv.state || "conflict"; break; }
      cp = { ...cp, version: adv.version };
      st = next;
      r.state = next.state;
      if (page.status === "unavailable" || page.status === "disabled") { r.reason = page.reason || page.status; break; }
      if (next.cursor == null) break;
    }
    if (aborted) break;
  }

  const attempted = report.filter((r) => r.pages > 0);
  const failedParts = attempted.filter((r) => r.state === "unavailable" || r.state === "exhausted" || r.state === "sink_failed");
  const outcome = aborted ? "aborted"
    : !attempted.length ? "skipped"
    : failedParts.length === attempted.length ? "failed"
    : failedParts.length || attempted.some((r) => r.state === "partial") ? "partial"
    : "ok";
  return withBackfill({
    ok: outcome !== "failed", outcome, attempted: attempted.length, succeeded: attempted.length - failedParts.length,
    failed: failedParts.length, subrequests: used, written, partitions: report,
    resume_after: aborted ? report.find((r) => r.reason === "budget")?.partition ?? null : null,
    backing_off: report.filter((r) => r.reason === "backing_off").length,
    exhausted: attempted.filter((r) => r.state === "exhausted").length,
    errorClass: failedParts[0]?.reason ?? null,
    refused,
  });
}

/** Per-partition state for admin views: never_ingested, fresh, partial, unavailable, disabled. */
export async function ingestStatus(env, sources = parseSources(env), adapters = ADAPTERS) {
  const out = [];
  for (const s of sources) {
    for (const p of s.partitions || [""]) {
      const key = `${s.source_id}:${p}`;
      if (s.enabled === false || !adapters[s.adapter]) { out.push({ partition: key, state: "disabled" }); continue; }
      const cp = await readCheckpoint(env, INGEST_JOB, key);
      if (cp.available === false) return { available: false };
      const st = decodeState(cp);
      out.push({
        partition: key, state: st.state, last_complete_as_of: st.last_complete_as_of ?? null, last_partial_as_of: st.last_partial_as_of ?? null, error: st.error ?? null,
        cursor: st.cursor ?? null, attempts: st.attempts || 0, next_attempt_at: st.next_attempt_at ?? null,
        observed_empty_at: st.observed_empty_at ?? null, failing_since: st.failing_since ?? null, updated_at: cp.updatedAt ?? null,
      });
    }
  }
  return out;
}

/**
 * Queue state for operators: how many partitions are in each state, how many
 * are due now, backing off or mid-cycle, and the oldest complete as-of.
 * rows: ingestStatus() output.
 */
export function ingestQueueSummary(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return { available: false };
  const by = Object.fromEntries(PARTITION_STATES.map((s) => [s, 0]));
  let due = 0, backingOff = 0, midCycle = 0, oldest = null, nextAttempt = null;
  for (const r of rows) {
    by[r.state] = (by[r.state] || 0) + 1;
    if (r.state === "disabled") continue;
    if (r.cursor) midCycle++;
    if (Number.isFinite(r.next_attempt_at) && r.next_attempt_at > now) {
      backingOff++;
      nextAttempt = nextAttempt === null ? r.next_attempt_at : Math.min(nextAttempt, r.next_attempt_at);
    } else due++;
    if (r.last_complete_as_of != null) oldest = oldest === null ? r.last_complete_as_of : Math.min(oldest, r.last_complete_as_of);
  }
  return {
    available: true, partitions: rows.length, by_state: by, due, backing_off: backingOff, mid_cycle: midCycle,
    oldest_complete_as_of: oldest, next_attempt_at: nextAttempt,
  };
}

/**
 * Queue reader for job-lag (#148). Ingestion's queue is its partitions, not
 * work_items: a partition is outstanding until its cycle is complete (fresh
 * or verified empty), and its age is counted from its last complete as-of, so
 * a partition that keeps failing while others succeed shows as lagging. An
 * exhausted partition counts as parked, a mid-cycle one as in progress. Null
 * when the checkpoint table is unavailable (job-lag then reads work_items).
 */
export async function ingestLagQueue(env, now = Date.now(), sources = parseSources(env), adapters = ADAPTERS) {
  const rows = await ingestStatus(env, sources, adapters);
  if (!Array.isArray(rows)) return null;
  let depth = 0, inProgress = 0, parked = 0, total = 0, oldest = null, neverAttempted = 0, retrying = 0;
  for (const r of rows) {
    if (r.state === "disabled") continue;
    total++;
    if (r.cursor) inProgress++;
    if (r.state === "exhausted") parked++;
    if (r.state === "never_ingested" && !r.attempts && !r.cursor) neverAttempted++;
    if (r.state === "unavailable") retrying++;
    const settled = (r.state === "fresh" || r.state === "verified_empty") && !r.cursor;
    if (settled) continue;
    depth++;
    const since = r.last_complete_as_of ?? r.failing_since ?? r.updated_at ?? null;
    if (since != null) oldest = oldest === null ? since : Math.min(oldest, since);
  }
  return { depth, oldest_due_at: oldest, in_progress: inProgress, parked, never_attempted: neverAttempted, retrying, total, detail: ingestQueueSummary(rows, now) };
}

/**
 * Local, deterministic drain: run ticks at a fixed clock until nothing is
 * due, a tick completes without hitting the budget, or maxTicks is reached. For replays and operator reruns against an isolated database; the
 * scheduled trigger never calls it. Every tick goes through the same guards.
 */
export async function drainIngest(env, opts = {}) {
  const maxTicks = Math.max(1, Number(opts.maxTicks ?? 20));
  const ticks = [];
  for (let i = 0; i < maxTicks; i++) {
    const r = await runScheduledIngest(env, null, opts);
    ticks.push(r);
    if (r.skipped) break;
    // Nothing was due (everything settled or backing off): done.
    if (!(r.partitions || []).some((p) => p.pages > 0)) break;
    // A tick that was not cut short by the budget gave every due partition
    // its full turn; another tick at the same clock would only repeat it.
    if (r.outcome !== "aborted") break;
  }
  const status = await ingestStatus(env, opts.sources || parseSources(env), opts.adapters || ADAPTERS);
  return { ticks: ticks.length, last: ticks.at(-1), status, summary: ingestQueueSummary(status, opts.now ?? Date.now()) };
}
