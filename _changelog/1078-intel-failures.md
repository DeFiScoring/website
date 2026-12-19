## Unreleased — Internal intelligence: failure records with retries, cancellations and fingerprints (#1078)

- `tools/intel/lib/failures.mjs` turns what the GitHub Actions API reports about a run into four kinds of record:
  - the run outcome across attempts;
  - each attempt;
  - each job;
  - each failure.

  It normalises conclusions without coercion, records retries, cancellations, skipped jobs and missing or expired artifacts, redacts failure messages and fingerprints failures. Run-specific noise does not split a failure, and different suites, jobs or assertions are never merged. `root_cause` is always null.
- `tools/intel/contracts/failure-records.v1.json` is the versioned contract (`intel.failure-records/1.0.0`, provisional until INT-007). `docs/intel/failures.md` documents it.
- `test/intel-failures.mjs` checks 97 cases on 16 synthetic scenarios. Internal only: no workflow, required check or production file changes.
