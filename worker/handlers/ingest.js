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
// Each tick serves partitions least-recently-updated first. Within a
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
// Off by default: INGEST_ENABLED must be "1". It also refuses to run when
// ENVIRONMENT is set to anything other than "production", so that a preview
// or branch deployment bound to the production database cannot ingest into
// it (#80). Set INGEST_ALLOW_NON_PRODUCTION=1 only for an isolated database.
import { readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { ADAPTERS } from "../lib/ingest-adapters.js";
import { runBackfillTick } from "../lib/backfill.js";

export const INGEST_JOB = "ingest";
export const PARTITION_STATES = ["never_ingested", "fresh", "partial", "unavailable", "disabled"];
const DEFAULT_BUDGET = 30;
const DEFAULT_MAX_PAGES = 50;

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
 * One ingestion tick. opts: { adapters, sources, now, fetch, run }.
 * Returns the job result shape withJobRun records.
 */
export async function runScheduledIngest(env, ctx, opts = {}) {
  if (String(env.INGEST_ENABLED || "0") !== "1") return { ok: true, skipped: "disabled", outcome: "skipped" };
  if (env.ENVIRONMENT && env.ENVIRONMENT !== "production" && env.INGEST_ALLOW_NON_PRODUCTION !== "1") {
    return { ok: true, skipped: "non_production", outcome: "skipped" };
  }
  const adapters = opts.adapters || ADAPTERS;
  const sources = opts.sources || parseSources(env);
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetch || globalThis.fetch;
  const runId = opts.run && opts.run.available ? opts.run.id : null;
  const budget = Math.max(0, Number(env.INGEST_SUBREQUEST_BUDGET ?? DEFAULT_BUDGET));
  const maxPages = Math.max(1, Number(env.INGEST_MAX_PAGES ?? DEFAULT_MAX_PAGES));

  const work = [];
  for (const s of sources) {
    const adapter = adapters[s.adapter];
    if (!adapter || s.enabled === false) continue;
    for (const p of s.partitions || [""]) work.push({ source: s.source_id, partition: p, adapter, key: `${s.source_id}:${p}` });
  }
  // Backfill (#145) runs after forward ingestion, on what forward left of
  // this tick's budget, so it can never starve the forward schedule.
  const withBackfill = async (fwd) => {
    if (opts.backfill === false) return fwd;
    const left = Math.max(0, budget - (fwd.subrequests || 0));
    const cap = env.BACKFILL_SUBREQUEST_BUDGET != null ? Math.min(left, Number(env.BACKFILL_SUBREQUEST_BUDGET)) : left;
    if (cap <= 0 || fwd.outcome === "aborted") return { ...fwd, backfill: { outcome: "skipped", reason: "no_budget_left" } };
    const bf = await runBackfillTick(env, { adapters, budget: cap, now, fetch: fetchImpl, run: opts.run });
    if (bf.outcome === "skipped") return { ...fwd, backfill: bf };
    const outcome = fwd.outcome === "skipped" ? (bf.outcome === "failed" ? "failed" : bf.outcome) : fwd.outcome;
    return { ...fwd, ok: outcome !== "failed", skipped: undefined, outcome, subrequests: (fwd.subrequests || 0) + bf.subrequests, backfill: bf };
  };

  if (!work.length) return withBackfill({ ok: true, skipped: "no_sources", outcome: "skipped", subrequests: 0 });

  // Least recently advanced first; never-ingested partitions lead.
  const cps = await Promise.all(work.map((w) => readCheckpoint(env, INGEST_JOB, w.key)));
  if (cps.some((c) => c.available === false)) return { ok: false, outcome: "failed", errorClass: "tables_missing" };
  work.forEach((w, i) => { w.cp = cps[i]; });
  work.sort((a, b) => (a.cp.updatedAt ?? -1) - (b.cp.updatedAt ?? -1) || a.key.localeCompare(b.key));

  let used = 0, pages = 0, written = 0, aborted = false;
  const report = [];
  for (const w of work) {
    let cp = w.cp;
    let st = decodeState(cp);
    const r = { partition: w.key, pages: 0, written: 0, state: st.state, reason: null };
    report.push(r);
    while (true) {
      if (used + w.adapter.costPerPage > budget || pages >= maxPages) { aborted = true; r.reason = "budget"; break; }
      let page;
      try {
        page = await w.adapter.fetchObservations(w.source, w.partition, st.cursor, { fetch: fetchImpl, now });
      } catch (e) {
        page = { observations: [], nextCursor: st.cursor, asOf: null, status: "unavailable", reason: "adapter_threw", subrequests: w.adapter.costPerPage };
        console.warn(`[ingest] ${w.key} adapter threw:`, e && e.message);
      }
      used += Number(page.subrequests ?? w.adapter.costPerPage);
      pages++; r.pages++;

      let next;
      if (page.status === "unavailable") {
        next = { ...st, state: "unavailable", error: page.reason || "unavailable", failed_at: now };
      } else {
        const n = await writeObservations(env, w.source, w.partition, page.observations || [], runId, now);
        written += n; r.written += n;
        const pagePartial = page.status === "partial" || (st.cycle_partial && st.cursor);
        if (page.nextCursor == null) {
          next = {
            cursor: null, state: pagePartial ? "partial" : "fresh", error: page.status === "partial" ? page.reason : null,
            last_complete_as_of: page.asOf ?? now, cycle_partial: false,
          };
        } else {
          next = { ...st, cursor: page.nextCursor, cycle_partial: !!pagePartial, error: null };
          if (st.state === "never_ingested" || st.state === "unavailable") next.state = st.state === "unavailable" ? "partial" : "never_ingested";
        }
      }
      const adv = await advanceCheckpoint(env, INGEST_JOB, w.key, {
        expectedVersion: cp.version ?? null, cursor: JSON.stringify(next), asOf: next.last_complete_as_of ?? null, runId, now,
      });
      if (!adv.ok) { r.reason = adv.state || "conflict"; break; }
      cp = { ...cp, version: adv.version };
      st = next;
      r.state = next.state;
      if (page.status === "unavailable") { r.reason = page.reason || "unavailable"; break; }
      if (next.cursor == null) break;
    }
    if (aborted) break;
  }

  const attempted = report.filter((r) => r.pages > 0);
  const failedParts = attempted.filter((r) => r.state === "unavailable");
  const outcome = aborted ? "aborted"
    : !attempted.length ? "skipped"
    : failedParts.length === attempted.length ? "failed"
    : failedParts.length || attempted.some((r) => r.state === "partial") ? "partial"
    : "ok";
  return withBackfill({
    ok: outcome !== "failed", outcome, attempted: attempted.length, succeeded: attempted.length - failedParts.length,
    failed: failedParts.length, subrequests: used, written, partitions: report,
    resume_after: aborted ? report.find((r) => r.reason === "budget")?.partition ?? null : null,
    errorClass: failedParts[0]?.reason ?? null,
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
      out.push({ partition: key, state: st.state, last_complete_as_of: st.last_complete_as_of ?? null, error: st.error ?? null, cursor: st.cursor ?? null });
    }
  }
  return out;
}
