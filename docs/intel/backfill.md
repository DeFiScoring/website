# Historical CI backfill (INT-012, #1080)

Status: **provisional**.

| Part | Where |
|---|---|
| Contract `intel.backfill-checkpoint/1.3.0` | `tools/intel/contracts/backfill-checkpoint.v1.json` |
| Library | `tools/intel/lib/backfill.mjs` |
| Command | `tools/intel/local/backfill.mjs` ([below](#the-backfill-command)) |
| Record store as a file | `tools/intel/local/records.mjs` |
| Tests | `test/intel-backfill.mjs`, `test/intel-local-backfill.mjs` (the command) |

This is part of the internal engineering intelligence system (#1069). It is not customer-facing. The backfill reads the history of one workflow through the GitHub Actions API and collects its artifacts with the INT-011 collector (`collectArtifact`, `docs/intel/collector.md`). Nothing here runs on its own. The caller injects:
- `fetchImpl`;
- the clock and `sleep`;
- the store;
- `onCheckpoint`.

No workflow, schedule, secret or hosted storage is added.

## The backfill command

```bash
node --no-warnings tools/intel/local/backfill.mjs --repo OWNER/NAME \
  --workflow .github/workflows/tests.yml --artifact 'ci-intel-{attempt}' \
  --from 2026-12-01T00:00:00Z --to 2026-12-15T00:00:00Z \
  --workspace DIR [--deliver]
```

It runs or resumes one range on a local workspace ([local.md](local.md)). The
workspace must exist. The token is read from `GH_TOKEN` (Actions: read) and goes
to `api.github.com` only.

- **Resume.** Run the same command line again. The checkpoint is kept per
  repository, workflow, set of artifacts and range.
- **Records** are in `backfill.sqlite` in the workspace, written one by one. With
  `--deliver` they are in `backfill-delivered.sqlite`: an artifact with a receipt is
  never handed over again, so a store filled without delivery would hide it.
- **`--deliver`** sends each trusted artifact through the local pipeline until it
  is staged evidence ([collector.md](collector.md#delivering-to-a-workspace)). One
  that ends otherwise is a `not-ingested:<state>` gap (`refused`, `held`,
  `waiting` or `dead`), and the backfill goes on.
- **The report** has the state, `done_until`, the counts, `resume_after` when it
  has to wait, and the recorded gaps by reason. The gaps are those of the whole
  store for that repository, not only of this range. The first 200 are listed.

| Exit code | State |
|---|---|
| 0 | `done`. Look at the gaps: missing evidence does not stop a backfill |
| 1 | `paused`: run it again after `resume_after`. `failed`: run it again, after `resume_after` if there is one. `refused`: the saved checkpoint is not valid |
| 2 | wrong usage, for example a range that ends less than 24 hours ago |

`resume_after` comes from GitHub's rate limit, or from INT-006's quota of the
pipeline: 600 batches an hour.

**Hosted.** There is no hosted backfill. It would need the collector's identity,
secret and network ([collector.md](collector.md#hosted-contract)) and a durable
place for the store and the checkpoint. The command therefore offers no
`--ingest-url`.

## How it walks history

1. **Fixed windows.** `newCheckpoint` takes a range `[from, to)`, which must end at least `settle_hours` (24) before now, so every run in it has finished. The backfill walks the range oldest first in windows of `window_hours` (24). Each window is listed with `GET /repos/{repo}/actions/workflows/{file}/runs?created=<start>..<end>`. A window in the past is a fixed set of runs, so new runs cannot shift its pages.
2. **The list cap.** GitHub returns at most 1000 runs (`list_cap`) for a filtered listing. If a window lists more, it is halved and listed again, down to `min_window_hours` (1). A window still over the cap at the minimum size is read as far as GitHub allows, and a `window-truncated` gap is recorded.
3. **Per run:**
   - one `ci.backfill-run` record;
   - every attempt `1..run_attempt` (`GET …/attempts/{n}`) with its jobs (`GET …/attempts/{n}/jobs`, paginated), giving one `ci.backfill-attempt` record each;
   - then the run's artifacts (`GET …/runs/{id}/artifacts`, paginated). Each artifact whose name is in `expected_artifacts` goes through `collectArtifact`, giving a `ci.artifact-receipt` with the INT-011 envelope, or a gap. In an expected name, `{attempt}` stands for the attempt number: `tests.yml` uploads `ci-intel-<attempt>`, so use `ci-intel-{attempt}`. One artifact is then expected from every attempt. An attempt that uploaded none (for example a partial re-run without that job) gives an `absent` gap.
4. **Checkpoint after every run.** The cursor (`window_start`, `window_hours`, `page`, `index`) is advanced and passed to `onCheckpoint` after each run, each page and each window. A crash loses at most the run in progress.

**Which attempt an artifact belongs to.** The API does not say. An artifact belongs to the last attempt that had started when the artifact was created. With `{attempt}` the name must agree with that, otherwise the artifact is refused as `mismatched`. The receipt, and the batch made from it, carry that attempt.

## Handing records to ingestion

`runBackfill` takes an optional `ingest(batches, envelope)`. For each trusted artifact it gets the INT-013 request bodies from `buildIngestBatches`. The batch ids are `backfill-<run>-<attempt>-<artifact>.<n>of<total>` (without the last part for a single batch).

- It is called before the receipt is stored. After a crash in between, the same bytes come again under the same ids, so the receiver must store by batch id.
- If it throws, the backfill stops as `failed` on that run, and the next call hands the artifact over again.
- An artifact whose records are refused gives a `not-ingested:<code>` gap. An untrusted artifact is never handed over; its receipt says so.
- An artifact that already has a receipt is not handed over again. A store filled without `ingest` must be backfilled into a new store.

Signing and sending stay with the caller (`signIngestRequest`). The library sends nothing.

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

On replay, attempts and artifacts already in the store are not fetched again, so every resumed call makes progress. `createMemoryStore` is a reference store for tests. `openRecordStore` (`tools/intel/local/records.mjs`) is the same store as a file.

## Rate limits, failures and states

| Situation | What happens |
|---|---|
| 403 with `x-ratelimit-remaining: 0`, or 429 | Wait `retry-after`, or until `x-ratelimit-reset`, if that is at most `max_wait_s` (60). Up to 3 times. |
| The wait is longer | Stop: state `paused`, `resume_after` is the reset time, at most `max_pause_s` (one day) away. The cursor stays on the run in progress. Calling again before `resume_after` makes no request. |
| Rate limited while downloading an artifact | `paused` for as long as the server asks (60 s if it names no time), not a gap |
| No answer within `request_timeout_ms` (30 s) | Treated as a network error |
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
| `jobs-incomplete`, `artifacts-incomplete`, `window-incomplete` | The listing ended before its own `total_count`. For jobs, the attempt is stored with `jobs_complete: false`. |
| `absent` | No artifact with an expected name. |
| `not-ingested:<code>` | The artifact was collected, but its records were refused for ingestion, or the local pipeline did not make evidence of them. |
| `expired`, `not-found` | The artifact is gone. |
| `rejected:<code>` | The collector refused the artifact, for example `rejected:tampered`, `rejected:mismatched` or `rejected:stale`. |
| `window-truncated` | More than `list_cap` runs in a minimum-size window. |

Artifact age: the collector's 30-day freshness limit is meant for live collection. The backfill raises it to `max_artifact_age_days` (90, GitHub's default retention). Older artifacts become `rejected:stale` gaps, and expired ones still become `expired` gaps.

## Checkpoint refusals

`checkpointProblems` refuses a checkpoint, before any request, when:
- it is for another repository, workflow, set of expected artifacts or range than the caller expects (`expect`);
- it has another schema version, an unknown or missing field, or an unknown state;
- its cursor is outside the range, not on a minute boundary, has a page below 1 or a negative index, or a window larger than configured;
- its state is `done` but its cursor is not at the end of the range, or a window size is not a positive number;
- its stats are not counts.

A cursor whose page or index lies past the end of the listing cannot be recognised before the listing is read. The window is then read again from its first run, which adds nothing twice.

Branch names, job names and gap details are free text. They are stored redacted ([failures.md](failures.md#redaction)).

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-backfill.mjs
```

Result on this branch: **129/129 passed**, offline. The fake API serves a synthetic three-day history of `example-org/example-repo`:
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
- **Attempts:** an artifact per attempt, one created in another attempt than its name says, one that is absent.
- **Incomplete listings:** jobs, artifacts and runs that end before their total, and listings without a total.
- **Hand-over:** once per artifact, the same after interruptions, repeated with the same bytes after a failure.
- **Refusals:** 16 checkpoint refusals, all with zero requests.
- **Store:** duplicate, conflict and key-order semantics.
- **Artifact age:** 40-day-old artifacts are collected; 100-day-old ones become `rejected:stale` gaps.

The test is listed in `test/manifest.json` in lane `deferred`. Adding it to `test/run.mjs` is requested from Session 03 (#200).

## Limits and open points

- **One item can hold up the range.** An item that keeps failing blocks everything after it, by design (CI24-06). There is no skip: an operator has to fix the cause.
- **`failed` still saves the checkpoint.** The cursor does not move, but `state`, `last_error`, `stats` and `updated_at` do. CI24-06 asks for the prior checkpoint to stay byte-identical.
- **Provisional contract, 1.3.0.** A checkpoint of an earlier version is refused; none exists outside tests. `ci.backfill-run` carries `ci_run` and `ci.backfill-attempt` carries `ci_attempt`: the ids of the matching INT-007 (#1075) `run` and `attempt` records (`tools/intel/lib/ci-join.mjs`). The backfill's records are raw API facts; turning them into failure records is INT-010 (#1078, `captureRun`).
- **Stacked on INT-011.** This branch is based on #1159 (the collector) and needs it merged first.
- **Runs that change after listing.** A run re-run after its window was read gets a new attempt. That attempt is not seen unless the window is backfilled again. A second pass adds only the new records (new ids), and the earlier ones are duplicates.
- **Deleted runs.** If runs are deleted between page reads, a page can shift and a run can be missed. The store prevents duplicates but cannot detect such a miss.
- **Not tried against the live API.** The fake follows the documented shapes of the endpoints above. Real secondary rate limits may need a lower request rate than the default.
- **The programme's Google documents were not read.** They are not reachable from the session that wrote this. The design follows the issue text and #1141.
