## Unreleased — Internal intelligence: failure records with retries, cancellations and fingerprints (#1078)

- `tools/intel/lib/failures.mjs` turns what the GitHub Actions API reports about a run into four kinds of record:
  - the run outcome across attempts;
  - each attempt;
  - each job;
  - each failure.

  It normalises conclusions without coercion, records retries, cancellations, skipped jobs and missing or expired artifacts, redacts failure messages and fingerprints failures. Run-specific noise does not split a failure, and different suites, jobs or assertions are never merged. `root_cause` is always null.
- `tools/intel/contracts/failure-records.v1.json` is the versioned contract (`intel.failure-records/1.0.0`, provisional until INT-007). `docs/intel/failures.md` documents it.
- `test/intel-failures.mjs` checks 97 cases on 16 synthetic scenarios. Internal only: no workflow, required check or production file changes.
- Contract 1.1.0 aligns with INT-007 (#1075): run, attempt, job and failure records carry `ci_run` or `ci_attempt`, the ids of the matching INT-007 records, so API-side and runner-side records join. Jobs are not joined (different names on each side). `test/intel-failures.mjs` now runs 102 checks.
- CI24-05: the Wave 14 fixture token (`ghp_` with underscores) passed through redaction; it is now caught, as are Stripe, Google and npm keys. `test/intel-failures.mjs` now runs 106 checks.
- Contract 1.2.0. The log reader reads every failed and incomplete suite the runner prints: without a count, stopped by a signal or timed out, too.
- A failure that gives no reason (no message, only an exit code, or only counts) has no fingerprint, so unrelated failures are no longer grouped.
- Jobs that were not supplied are reported and never counted as none.
- Suite, job, step and branch names are redacted as well as messages. Redaction now also covers quoted passwords with spaces, `sk-` keys, keys in URL paths and public IP addresses.
- A new local command writes the failure records of one completed run to a private file. It refuses the runs the collector refuses. It does not read job logs yet, so these records have no message.
