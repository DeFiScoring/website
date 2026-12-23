# Historical CI backfill (INT-012, #1080)

Status: **provisional**.

| Part | Where |
|---|---|
| Contract `intel.backfill-checkpoint/1.0.0` | `tools/intel/contracts/backfill-checkpoint.v1.json` |
| Library | `tools/intel/lib/backfill.mjs` |
| Test | `test/intel-backfill.mjs` |

This is part of the internal engineering intelligence system (#1069). It is not customer-facing. The backfill reads the history of one workflow through the GitHub Actions API and collects its artifacts with the INT-011 collector (`collectArtifact`, `docs/intel/collector.md`). Nothing here runs on its own. The caller injects:
- `fetchImpl`;
- the clock and `sleep`;
- the store;
- `onCheckpoint`.

No workflow, schedule, secret or storage is added. The real store is INT-013/014.

## How it walks history

1. **Fixed windows.** `newCheckpoint` takes a range `[from, to)`, which must end at least `settle_hours` (24) before now, so every run in it has finished. The backfill walks the range oldest first in windows of `window_hours` (24). Each window is listed with `GET /repos/{repo}/actions/workflows/{file}/runs?created=<start>..<end>`. A window in the past is a fixed set of runs, so new runs cannot shift its pages.
2. **The list cap.** GitHub returns at most 1000 runs (`list_cap`) for a filtered listing. If a window lists more, it is halved and listed again, down to `min_window_hours` (1). A window still over the cap at the minimum size is read as far as GitHub allows, and a `window-truncated` gap is recorded.
3. **Per run:**
   - one `ci.backfill-run` record;
   - every attempt `1..run_attempt` (`GET …/attempts/{n}`) with its jobs (`GET …/attempts/{n}/jobs`, paginated), giving one `ci.backfill-attempt` record each;
   - then the run's artifacts (`GET …/runs/{id}/artifacts`, paginated). Each artifact whose name is in `expected_artifacts` goes through `collectArtifact`, giving a `ci.artifact-receipt` with the INT-011 envelope, or a gap.
4. **Checkpoint after every run.** The cursor (`window_start`, `window_hours`, `page`, `index`) is advanced and passed to `onCheckpoint` after each run, each page and each window. A crash loses at most the run in progress.

## Idempotent replay

Every record has a deterministic id:

| Kind | Id |
|---|---|
| `ci.backfill-run` | `run:<repo>:<run>:<attempt>` |
| `ci.backfill-attempt` | `attempt:<repo>:<run>:<n>` |
| `ci.artifact-receipt` | `artifact:<repo>:<artifact>` |
| `ci.evidence-gap` | `gap:<repo>:<scope>:<reason>` |

The store compares records by a content hash: SHA-256 of canonical JSON, without the volatile fields `observed_at`, `provenance.fetched_at`, `envelope.collected_at` and `detail`. Writing a record returns one of:

| Result | Meaning |
|---|---|
| `added` | new id |
| `duplicate` | same id, same content; nothing changes |
| `conflict` | same id, different content; the first record is kept and the conflict is recorded in `store.conflicts` and `stats.conflicts` |

On replay, attempts and artifacts already in the store are not fetched again, so every resumed call makes progress. `createMemoryStore` is a reference store for tests and dry runs; INT-013/014 provide the durable one with the same `put` / `has` interface.

## Rate limits, failures and states

| Situation | What happens |
|---|---|
| 403 with `x-ratelimit-remaining: 0`, or 429 | Wait `retry-after`, or until `x-ratelimit-reset`, if that is at most `max_wait_s` (60). Up to 3 times. |
| The wait is longer | Stop: state `paused`, `resume_after` is the reset time. The cursor stays on the run in progress. Calling again before `resume_after` makes no request. |
| Rate limited while downloading an artifact | `paused`, not a gap |
| 5xx or network error on a read or artifact download | Retry reads twice (1 s, 2 s; a download is not retried within the call), then stop: state `failed`, with `last_error` naming the run. The cursor stays on that run, and calling again retries it (CI24-06). |
| 401, or 403 without a rate limit | The same stop: `failed`, cursor unmoved. |
| `max_bytes_per_call` (500 MiB) of artifacts read | Stop: state `running`. Call again (CI24-03). One artifact is always allowed, so every call makes progress. |
| Run listing fails after retries | Stop: state `failed`, with `last_error`. The cursor is kept, and calling again resumes. |
| `maxRequests` budget used | Stop: state `running`. Call again. |
| Range finished | `done`. Calling again does nothing. |

`runBackfill` returns `{state, checkpoint}`. The caller persists the checkpoint (it is also passed to `onCheckpoint` as it advances).

**Budget.** `maxRequests` must allow one listing plus the largest single step: an attempt and its job pages, or an artifact list plus a two-request download. Four is the minimum for this repository's runs. A smaller budget makes no progress.

## Missing evidence is recorded

Nothing is skipped silently. Each case gives a `ci.evidence-gap` with `scope`, `reason`, `cause` (the HTTP class where there is one) and `detail`:

| Reason | When |
|---|---|
| `run-wrong-workflow` | The listing returned a run of another workflow. It is not read. |
| `run-not-completed` | The run was still running. |
| `attempt-unreadable`, `jobs-unreadable`, `artifacts-unreadable` | That read failed. `cause` is `not-found` or `expired`. Other failures stop the backfill. |
| `jobs-truncated`, `artifacts-truncated` | More pages than `max_jobs_pages` / `max_artifact_pages` (10). The attempt is stored with `jobs_complete: false`. |
| `absent` | No artifact with an expected name. |
| `expired`, `not-found` | The artifact is gone. |
| `rejected:<code>` | The collector refused the artifact, for example `rejected:tampered`, `rejected:mismatched` or `rejected:stale`. |
| `window-truncated` | More than `list_cap` runs in a minimum-size window. |

Artifact age: the collector's 30-day freshness limit is meant for live collection. The backfill raises it to `max_artifact_age_days` (90, GitHub's default retention). Older artifacts become `rejected:stale` gaps, and expired ones still become `expired` gaps.

## Checkpoint refusals

`checkpointProblems` refuses a checkpoint, before any request, when:
- it is for another repository, workflow, set of expected artifacts or range than the caller expects (`expect`);
- it has another schema version, an unknown or missing field, or an unknown state;
- its cursor is outside the range, not on a minute boundary, has a page below 1 or a negative index, or a window larger than configured;
- its stats are not counts.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-backfill.mjs
```

Result on this branch: **102/102 passed**, offline. The fake API serves a synthetic three-day history of `example-org/example-repo`:
- an ordinary day with a retried run and a run with five jobs (two pages at `per_page` 3);
- a day of evidence problems: expired, absent and tampered artifacts, a fork pull request, a run still in progress, a run of another workflow, an unrelated artifact;
- a dense hour over the list cap (test limits: `per_page` 3, `list_cap` 6).

The clock and `sleep` are fake.

What the test covers:
- **Reference run:**
  - every run is recorded;
  - both attempts and all job pages are read;
  - each expected gap is recorded and no other;
  - windows cover the range exactly once;
  - the token goes only to the API;
  - every record has exactly its contract fields.
- **Replay:** running the whole backfill again adds nothing.
- **Interruption:** request budgets of 4, 5, 7, 11 and 16, and crashes after 1, 9, 23 and 40 store writes, all resume to the reference store. There are no duplicates or conflicts, and a crash re-reads at most the run in progress.
- **Rate limits:** waited out; paused with `resume_after`; no request before `resume_after`; pausing on an artifact download.
- **Failures:** transient errors are retried; a 404 becomes a gap with its cause; a failed listing resumes.
- **CI24-06:** a persistent 503, 500, 401 or 403 on a read or download stops as `failed` with the cursor unmoved, and resumes to the reference records once it recovers.
- **CI24-03:** the byte cap per call.
- **Refusals:** 14 checkpoint refusals, all with zero requests.
- **Store:** duplicate, conflict and key-order semantics.
- **Artifact age:** 40-day-old artifacts are collected; 100-day-old ones become `rejected:stale` gaps.

The test is listed in `test/manifest.json` in lane `deferred`. Adding it to `test/run.mjs` is requested from Session 03 (#200).

## Limits and open points

- **One item can hold up the range.** An item that keeps failing blocks everything after it, by design (CI24-06). There is no skip: an operator has to fix the cause.
- **`failed` still saves the checkpoint.** The cursor does not move, but `state`, `last_error`, `stats` and `updated_at` do. CI24-06 asks for the prior checkpoint to stay byte-identical.
- **Provisional contract, 1.2.0.** A 1.1.0 checkpoint is refused; none exists outside tests. `ci.backfill-run` carries `ci_run` and `ci.backfill-attempt` carries `ci_attempt`: the ids of the matching INT-007 (#1075) `run` and `attempt` records (`tools/intel/lib/ci-join.mjs`). The backfill's records are raw API facts; turning them into failure records is INT-010 (#1078, `captureRun`).
- **Stacked on INT-011.** This branch is based on #1159 (the collector) and needs it merged first.
- **Runs that change after listing.** A run re-run after its window was read gets a new attempt. That attempt is not seen unless the window is backfilled again. A second pass adds only the new records (new ids), and the earlier ones are duplicates.
- **Deleted runs.** If runs are deleted between page reads, a page can shift and a run can be missed. The store prevents duplicates but cannot detect such a miss.
- **Not tried against the live API.** The fake follows the documented shapes of the endpoints above. Real secondary rate limits may need a lower request rate than the default.
- **The programme's Google documents were not read.** They are not reachable from the session that wrote this. The design follows the issue text and #1141.
