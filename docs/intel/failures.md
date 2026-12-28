# Failure records (INT-010, #1078)

Status: **provisional**. Contract `intel.failure-records/1.2.0` in `tools/intel/contracts/failure-records.v1.json`. Library `tools/intel/lib/failures.mjs`. Tests `test/intel-failures.mjs` and, for the command, `test/intel-local-failures.mjs`.

This is part of the internal engineering intelligence system (architecture: `docs/intel/architecture.md`, #1069). Nothing here is customer-facing, and nothing here changes CI. The library reads what the GitHub Actions API already says about a run and turns it into records. It does not call the API itself: [the capture command](#the-capture-command) supplies the inputs.

## The capture command

```bash
node --no-warnings tools/intel/local/failures.mjs --repo OWNER/NAME --run RUN_ID \
  --artifact 'ci-intel-{attempt}' --out DIR
```

It captures one completed run. It reads the run, every attempt, their jobs and the artifact list, and writes the records to `DIR/failures.jsonl`. `--artifact` names what the workflow should have uploaded, as for [the collector command](collector.md#the-collector-command).

- **Refused**, as in the collector: a workflow that is not listed, a run that is not trusted (pull requests, forks, other branches) or has not completed. In GitHub Actions the collector's context is checked first. The token is read from `GH_TOKEN` and goes to `api.github.com` only.
- **Not captured, therefore:** failures of pull request runs.
- **Job logs are not read.** Every failure is `conclusion-only`: no message and no fingerprint.
- **Interrupted.** `DIR` must be new or empty, and is made once everything was read. Run the same command again. Only if the write itself broke off can `DIR` hold a `failures.jsonl.part`; then name another one.
- **Repeated.** The same run gives the same records, apart from `fetched_at`. A later attempt gives a new capture, in another directory.
- **The report** has codes and counts, no names from the run. The records hold redacted names, so keep the file private.

| Exit code | Meaning |
|---|---|
| 0 | captured |
| 1 | refused or failed, with a `reason` and nothing captured. Or `incomplete`: captured, but `problems` counts what is unknown, such as an attempt GitHub no longer has |
| 2 | wrong usage |

## What is recorded

| Kind | One per | Says |
|---|---|---|
| `ci.run-outcome` | run | Outcome across all attempts, whether it was retried, each attempt's conclusion, missing or expired artifacts |
| `ci.attempt` | attempt | Normalised conclusion, `retry_of`, start and end time, job counts by conclusion |
| `ci.job` | job and attempt | Normalised conclusion, the raw GitHub value, the failed step. Skipped and cancelled jobs are included |
| `ci.failure` | failing suite or failing job | Redacted message, where it came from, fingerprint, `root_cause: null` |

### Example

One line of the JSONL output, taken from the `retry` fixture and wrapped here for reading:

```json
{"kind":"ci.failure","schema_version":"intel.failure-records/1.2.0",
 "id":"ci.failure:example-org/example-repo:9001:1:501:0",
 "repo":"example-org/example-repo","run_id":9001,"ci_attempt":"att_…","attempt":1,
 "job_id":501,"job_name":"Worker integration suite",
 "step_name":"Run npm test","conclusion":"failed",
 "failure_kind":"test-suite","suite":"changelog",
 "message":"_changelog/ on this checkout validates (took 412ms)",
 "message_source":"suite-summary","redactions":0,
 "fingerprint":"fp1:…","fingerprint_version":"fp1",
 "fingerprint_basis":{…},"root_cause":null,
 "provenance":{"source":"github-actions-api","repo":"example-org/example-repo","fetched_at":"2026-12-19T09:00:00Z"}}
```

Ids are stable and readable: `ci.<kind>:<repo>:<run>[:<attempt>[:<job>[:<index>]]]`.

## Conclusions

GitHub's conclusions are mapped through one table in the contract:

| GitHub | Recorded |
|---|---|
| `success` | `passed` |
| `failure` | `failed` |
| `cancelled` | `cancelled` |
| `skipped` | `skipped` |
| `timed_out` | `timed_out` |
| `action_required` | `blocked` |
| `neutral` | `neutral` |
| `stale` | `stale` |
| `startup_failure` | `infrastructure` |

Three cases fall outside the table:
- **Not completed:** a run or job whose status is not `completed` is `incomplete`.
- **Completed with no conclusion, or an unrecognised value:** recorded as `unknown`, and listed in `problems`.
- **Never `passed`:** none of these is ever coerced to `passed`.

Only `failed`, `timed_out` and `infrastructure` jobs produce `ci.failure` records. Cancelled and skipped jobs are recorded as `ci.job` only. A run that fails at startup and has no jobs produces only its `ci.run-outcome` (`infrastructure`).

### Outcome across attempts

The last attempt decides the outcome:
- `passed` on attempt 1 is `passed_first_attempt`;
- `passed` on a later attempt is `passed_after_retry`;
- otherwise the outcome is the last attempt's conclusion.

An attempt the input does not supply is recorded `unknown` and listed in `problems`. So is an attempt whose jobs are not supplied: its `jobs_total` is `null`, not 0. "Passed after retry" is a fact about the attempts, not a flakiness verdict.

## Missing artifacts

`expectedArtifacts` lists the artifact names a workflow should upload. Each one is recorded as one of three states:

| State | When |
|---|---|
| `absent` | not listed for the run |
| `expired` | every listing for that name is expired |
| `unknown` | the listing was not read; a reason is given |

An artifact that is present is not listed.

## Messages and root causes

A failure's message comes only from the job log, in this order:
1. **Run-summary block:** each `FAILED` or `INCOMPLETE` line of the run summary (`test/lib/run-summary.mjs`), with or without a count, a signal or a timeout, and the `first failing check:` or `reason:` line after it. Each failing suite becomes its own record.
2. **Error annotation:** otherwise, the first specific `##[error]` line. The generic `Process completed with exit code N.` is used only when it is the only error, and it is kept as written.
3. **Nothing:** otherwise the record is `conclusion-only`, with `message: null` and `message_source: "none"`.

`root_cause` is always `null`, and the validator refuses any other value. Deciding why something failed is left to review.

## Redaction

Messages, and suite, job, step and branch names, are redacted before they are stored or fingerprinted. The following are each replaced with `[REDACTED:<label>]`:
- private keys;
- GitHub tokens;
- JWTs;
- AWS, Slack, Stripe, Google and npm keys, and `sk-` keys;
- a long key in the path of a URL, as RPC providers use it;
- credentials in URLs;
- `Bearer`, `Basic` and `token` values;
- `password`/`secret`/`token`/`api_key`… assignments, including quoted values with spaces;
- e-mail addresses;
- anything else INT-015's detectors know (`tools/intel/lib/redaction.js`), such as public IP addresses. Only its entropy guess is left out, because it would take ordinary branch and file names.

The record keeps only the number of redactions. The message is then cut to 500 characters.

This is a first line of defence for this record kind only. The programme-wide secret detection and data classification are INT-015 (#1083).

## Fingerprints

`fp1:<sha256>` is computed over the workflow path, job name, step name, failure kind, suite and normalised message. Normalisation removes only noise that is specific to one run:
- ISO and clock times;
- durations (`412ms`, `1.8 s`);
- SHAs (7–64 hex characters with at least one digit and one letter);
- UUIDs;
- `/actions/runs/<id>` paths;
- temporary paths;
- local ports.

It keeps:
- every other number, so `expected 1, found 2` and `expected 1, found 3` differ;
- words;
- the suite, job, step and workflow.

The same failure in another run therefore gets the same fingerprint, and unrelated failures do not merge.

`fingerprint` is `null` when the message does not say why the job failed: there is none, or it is only an exit code, or only a suite's name and counts. Two such failures are not known to be the same. `fingerprint_basis` stores the normalised inputs so a reviewer can see why two failures match.

## Validation

`validateRecord(record)` returns a list of problems, empty when the record is valid. It refuses:
- an unknown kind or `schema_version`;
- a missing or wrongly typed field, or an unknown field;
- a missing provenance block, or one that lacks `source`, `repo` or an ISO-8601 UTC `fetched_at`;
- a provenance source other than `github-actions-api`, or an unknown provenance field;
- a non-null `root_cause`;
- a malformed fingerprint, one on a message that does not say why, or none on a message that does;
- a message over 500 characters;
- a message whose source is `none`;
- a present artifact listed as missing.

`parseJsonl(text)` validates every line and reports problems with line numbers.

## Running the test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-failures.mjs
```

It runs offline on `test/fixtures/intel-failures/runs.json`, 16 synthetic scenarios:
- a retry that passes;
- a cancellation;
- skipped jobs;
- missing, expired and unread artifacts;
- a timeout with no log;
- a startup failure;
- a run in progress;
- an unknown conclusion;
- missing attempts;
- secrets in the log;
- a generic error;
- four fingerprint cases.

The suite is listed as `deferred` in `test/manifest.json`. Session 03 adds the runner line through #200.

## Limits

- **Joins to INT-007 (since 1.1.0).** `ci.run-outcome` carries `ci_run` and `ci.attempt`, `ci.job` and `ci.failure` carry `ci_attempt`. They are the ids INT-007's own `deriveId()` gives the matching `run` and `attempt` records (`tools/intel/lib/ci-join.mjs`). The test builds those records with INT-007's `record()` and compares.
- **Jobs are not joined.** INT-007 names a job by its workflow key (`GITHUB_JOB`, for example `worker`). The API gives only the display name. Neither can be derived from the other.
- **Two fingerprints, two granularities.** `fp1` here fingerprints a failing job and step from the API view. `ffp/1` (INT-037, `failure-fingerprint.v1.json`) fingerprints a test or assertion failure from INT-007 records. They are not interchangeable, and one does not replace the other.
- **Log format:** the log reader understands only this repository's run-summary format and `##[error]` annotations. Other tools' output becomes `error-annotation` or `conclusion-only`.
- **Matrix jobs:** job names are taken as GitHub reports them. A matrix job's name includes its matrix values, so each matrix cell gets its own fingerprint.
- **Redaction is pattern-based:** it can miss a secret in an unusual format, so INT-015 must still scan everything before admission.
