# Data contract: job, run, checkpoint and work-item state

Owner: #142 (parent #109). Migration: `migrations/0016_job_state.sql`. The slot is registered in the #200 ledger; `0015` belongs to #256. Library: `worker/lib/jobs.js`. Tests: `test/jobs.mjs`.

Consumers: #143 (wallet re-score queue), #144 (asset ingestion), #145 (backfill checkpoints), #146 (freshness), #148 (queue lag / admin health), #147 (job failure matrix). Lineage tables in #110, #111 and #112 may reference `job_runs.id`.

All times are **unix milliseconds, UTC**. The migration is additive and forward-only, and alters no existing table.

## Tables

### `jobs` — one row per job kind
| Column | Type | Meaning |
|---|---|---|
| `name` | TEXT PK | job identifier, e.g. `rescore`, `alert-scan`, `retention-prune` |
| `owner_issue` | TEXT | owning issue, e.g. `#143` |
| `schedule` | TEXT | cron expression, or `manual` |
| `enabled` | INTEGER 0/1 | default 1 |
| `budget_subrequests`, `budget_items`, `lease_ms` | INTEGER | configuration; NULL = code default |
| `created_at`, `updated_at` | INTEGER ms | |

### `job_runs` — one row per invocation
| Column | Meaning |
|---|---|
| `id` | INTEGER PK |
| `job` | job name |
| `trigger` | `cron` \| `manual` \| `backfill` \| `replay` |
| `scheduled_at` | the scheduler's time, when given |
| `started_at`, `lease_expires_at` | written by `beginRun` |
| `finished_at`, `outcome` | written once by `finishRun`; NULL while open |
| `items_attempted`, `items_succeeded`, `items_failed`, `subrequests_used` | counters (≥ 0) |
| `error_class` | short class (≤ 80 chars), e.g. `rate_limited`, `TypeError` |
| `detail` | short note (≤ 300 chars). **No secrets, no personal data.** |
| `release` | release SHA, when known |

Indexes: `(job, started_at DESC)` for last invocation, `(job, outcome, finished_at DESC)` for last success, partial `(lease_expires_at) WHERE finished_at IS NULL` for open runs, and `(started_at)` for retention.

### `job_checkpoints` — resumable position per job and partition
| Column | Meaning |
|---|---|
| `job`, `partition_key` | PK. The partition is e.g. `chain:1`, `source:x`, `cohort:2026-12` |
| `cursor` | opaque, non-empty string |
| `as_of` | the data time the cursor represents |
| `version` | compare-and-set token, starting at 1 |
| `run_id` | the `job_runs.id` that advanced it |
| `updated_at` | |

### `work_items` — per-subject queue rows
| Column | Meaning |
|---|---|
| `job`, `subject_type`, `subject_id` | PK |
| `partition_key` | fairness group, e.g. the owning account; default `''` |
| `state` | see below |
| `due_at` | next time the item may be claimed |
| `lease_owner`, `lease_expires_at` | set while `in_progress` |
| `attempts` | **consecutive** failures; reset on success |
| `total_attempts` | every claim; never reset |
| `last_attempt_at`, `last_success_at`, `last_error_class`, `parked_reason` | |
| `created_at`, `updated_at` | |

Indexes: `(job, state, due_at)`, `(job, partition_key, due_at)`, partial `(job, lease_expires_at) WHERE state = 'in_progress'`.

## States

- **Run:** `ok`, `partial`, `failed`, `skipped` (nothing due), `aborted` (budget exhausted). An open row is reported as `running` inside its lease and `unfinished` after it (`runStatus`). An unfinished run is never a success.
- **Work item:** `due` → `in_progress` (leased) → `succeeded` (with the next `due_at`) \| `failed_retryable` (backed off) \| `failed_parked` (needs an operator; `unparkItem`). An `in_progress` item whose lease expired can be claimed again.
- **Checkpoint:** `absent` means start from the job's configured origin, **never** from zero implicitly. `present`. `conflict` is returned when a compare-and-set loses.

## Semantics (library)

| Function | Guarantee |
|---|---|
| `beginRun` / `finishRun` | one row per invocation; `finishRun` closes a run at most once and rejects outcomes outside the list |
| `withJobRun(env, job, fn)` | exactly one row, also when `fn` throws (recorded as `failed` with the error class, then re-thrown). Maps the legacy `{ok, skipped, error}` result shape |
| `jobSummary` | last invocation, last finish, last success, running and unfinished counts. This separates "cron not firing" from "firing, failing" |
| `readCheckpoint` / `advanceCheckpoint` | CAS on `version`; of two advances from the same read, exactly one succeeds |
| `upsertWorkItem` | idempotent seed; keeps an existing item's schedule and history |
| `claimDue` | one `UPDATE … RETURNING` statement, so overlapping invocations lease disjoint items. Items are taken round-robin across `partition_key`, ranked by `due_at` within each, so one partition cannot take every slot. Parked items are never claimed |
| `completeItem` | only the lease holder can complete. Success resets `attempts`; failure sets `due_at = now + min(cap, base·2^(n-1))·(1 − jitter·U)` and parks at `parkAfter` consecutive failures with a reason |
| `pruneJobRuns` | deletes runs older than the retention window (default 30 days) but **keeps each job's latest `ok` run** |

Defaults (`DEFAULTS` in `jobs.js`): run lease 15 min, item lease 5 min, backoff base 15 min, cap 24 h, jitter 20 % (downward only), park after 6, retention 30 days. These are placeholders until #143 records a baseline.

## Compatibility and rollback

- For one release the Worker tolerates the tables being absent. Every function returns `{ available: false, reason: "tables_missing" }`, logs once per isolate at error level, and `withJobRun` still runs the job. Other database errors are not swallowed.
- Old Worker on the new schema: nothing reads the new tables, and existing suites pass with the migration applied.
- Rollback: deploy the previous Worker and leave the tables in place. Dropping them restores the pre-existing behaviour; `test/jobs.mjs` verifies this.
- KV may cache a cursor, but D1 is authoritative once a job adopts `job_checkpoints`.

## Not in this contract

Asset, capitalization, rank and model tables (#110, #111, #112). Queues and R2 (#114, #193). Wiring the three existing crons through `withJobRun` is a follow-up that edits the shared `worker/index.js` `scheduled()` handler. It will be registered in #200 before it is pushed.
