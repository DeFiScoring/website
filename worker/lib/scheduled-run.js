// worker/lib/scheduled-run.js — one job_runs row and one structured log line
// per scheduled invocation (#142, #148).
//
// scheduled() in worker/index.js wraps each job with runScheduledJob(). The
// job keeps returning its own result shape ({ ok, skipped, outcome, ... });
// withJobRun maps it onto a run outcome, records a throw as `failed` and
// re-throws so the caller's own error logging still sees it. Without
// migration 0016 the job still runs and only the log line is written.
import { withJobRun, outcomeOf } from "./jobs.js";
import { ingestLagQueue } from "../handlers/ingest.js";
import { jobLag, runLogLine } from "./job-lag.js";
import { recordQueueSample } from "./health-baseline.js";

// Queue depth and oldest-due age for the log line (#148). Diagnostics only: a
// failed read leaves both null and never changes the job's own result.
async function lagAfter(env, job, now, queue) {
  try {
    const lag = await jobLag(env, job, { now, queue });
    return lag.available ? lag : null;
  } catch (e) {
    console.warn(`[scheduled] ${job}: queue lag not read:`, (e && e.message) || e);
    return null;
  }
}

// Jobs whose queue is not work_items, as in the admin health view.
const SCHEDULED_QUEUES = { ingest: ingestLagQueue };

export async function runScheduledJob(env, job, fn, { scheduledTime = null, clock = Date.now, queue = SCHEDULED_QUEUES[job] } = {}) {
  const started = clock();
  let run = null;
  let result = null;
  let thrown = null;
  try {
    result = await withJobRun(env, job, async (r) => { run = r; return fn(r); }, {
      trigger: "cron", scheduledAt: scheduledTime, release: env.RELEASE_SHA || null,
    });
    return result;
  } catch (e) {
    thrown = e;
    throw e;
  } finally {
    const r = result || {};
    const outcome = thrown ? "failed" : outcomeOf(r);
    const finished = clock();
    const lag = run && run.available ? await lagAfter(env, job, finished, queue) : null;
    if (lag) await recordQueueSample(env, job, lag, { now: finished, runId: run.id });
    console.log(runLogLine(
      { job, id: run && run.available ? run.id : null, release: env.RELEASE_SHA || null },
      { ...r, outcome, duration_ms: finished - started },
      lag,
    ));
  }
}
