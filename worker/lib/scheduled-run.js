// worker/lib/scheduled-run.js — one job_runs row and one structured log line
// per scheduled invocation (#142, #148).
//
// scheduled() in worker/index.js wraps each job with runScheduledJob(). The
// job keeps returning its own result shape ({ ok, skipped, outcome, ... });
// withJobRun maps it onto a run outcome, records a throw as `failed` and
// re-throws so the caller's own error logging still sees it. Without
// migration 0016 the job still runs and only the log line is written.
import { withJobRun, outcomeOf } from "./jobs.js";
import { runLogLine } from "./job-lag.js";

export async function runScheduledJob(env, job, fn, { scheduledTime = null, clock = Date.now } = {}) {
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
    console.log(runLogLine(
      { job, id: run && run.available ? run.id : null, release: env.RELEASE_SHA || null },
      { ...r, outcome, duration_ms: clock() - started },
    ));
  }
}
