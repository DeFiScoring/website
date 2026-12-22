// Join keys from the GitHub Actions API view to INT-007 records (#1075).
//
// INT-010 failure records and INT-012 backfill records are read from the
// GitHub API, outside the job. INT-007 records (tools/intel/ci/schema.mjs)
// are written by the test runner, inside the job. Both describe the same run
// and attempt, so each API-side record carries the id the matching INT-007
// `run` and `attempt` record has, derived by INT-007's own deriveId().
//
// Jobs are not joined: INT-007 names a job by its workflow key
// (GITHUB_JOB, e.g. "worker"), and the API gives only the display name
// ("Tests / Worker integration suite"). Neither can be derived from the other.
import { deriveId, schemaName } from "../ci/schema.mjs";

/** The id of the INT-007 `run` record for this repository and run. */
export function ciRunId(repo, runId) {
  return deriveId("run", { schema: schemaName("run"), repository: String(repo), run_id: String(runId) });
}

/** The id of the INT-007 `attempt` record for this run attempt. */
export function ciAttemptId(repo, runId, attempt) {
  return deriveId("attempt", { schema: schemaName("attempt"), run: ciRunId(repo, runId), attempt: Number(attempt) });
}
