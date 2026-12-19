# CI instrumentation: structured test results (INT-008, #1076)

**Status: provisional**, like the schemas it emits (`docs/intel/ci-artifacts.md`). It depends on INT-001 (#1069) and on INT-007 (#1075).

`npm test` (`test/run.mjs`) writes CI intelligence records (INT-007 JSONL) when the environment variable `CI_INTEL_JSONL` names a file. The records are written whether suites pass or fail. Nothing else about the runner changes:

- **Exit code.** It is decided before the records are built, and nothing in the adapter can change it. If the adapter fails to load, cannot build the records, or cannot write them, the runner prints one `ci-intel: …` line on stderr and exits as it would have.
- **Output.** Stdout is byte-for-byte the same as without the variable. Stderr gains exactly one `ci-intel:` line.
- **Without the variable**, the runner does not keep check names, and the scanner returns the same fields as before.
- **Invalid artifacts are not written.** The records are validated against INT-007 first. If they would not validate, nothing is written (`ci-intel: artifact not written (<code>:<field>, …)`), so no consumer gets half a file. A valid artifact is written to a temporary name and renamed into place.

| | |
|---|---|
| Adapter | `tools/intel/ci/emit.mjs` (`provenanceFromEnv`, `buildRecords`, `writeArtifact`, `emitFromRunner`) |
| Runner hook | `test/run.mjs`, after the summary and before `process.exit` |
| Check names | `test/lib/run-summary.mjs` `createScanner({ collectAssertions })`: names and outcomes of `PASS`/`FAIL` lines in order, at most 20,000 per suite. Lines over the cap are counted (`assertionsDropped`) and named in the `ci-intel:` line. |
| Workflow | `.github/workflows/tests.yml`: `CI_INTEL_JSONL` on the step **Run test suites**, then **Upload CI intelligence records** |
| Tests | `test/ci-intel-emit.mjs` (the real runner in a sandbox, on `test/fixtures/ci-intel/suites/`) |

## What is recorded

| Record | From |
|---|---|
| provenance | `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF`, `GITHUB_EVENT_NAME`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`, `GITHUB_WORKFLOW`; producer `defi-test-runner` 1.0.0 |
| run, attempt, job | The same variables. The conclusion and exit code are the runner's: `success` and 0, or `failure` and 1. |
| test | One per SUITES entry: `test/<id>.mjs`, the runner's status (`passed`, `failed` or `incomplete`), counts, duration, exit code, signal and reason |
| assertion | One per `PASS`/`FAIL` line, in order. A `PASS` name is the whole text after `PASS`; more than 2,000 real check names contain `→`, so nothing is cut from it. A `FAIL` line has the suite's detail cut, so the same check has the same name whether it passed or failed (see below). A repeated name gets occurrence 2, 3, and so on. `source_line_status: not_resolved` until INT-009. |
| failure | One per failing check (`assertion`). If a suite did not pass but printed no failing check, it gets one failure saying how it ended: `timeout`, `signal`, `incomplete`, `crash` or `exit_code`. |

Suites write the detail after a failing check in several ways. `checkName` in `test/lib/run-summary.mjs` cuts it at the first separator it finds, in this order: `  →  ` (the usual form), `  → `, `  — `, then, only for names that start with `[n] ` (the security-authz suites, which always print a detail), the last ` → `, and finally two or more spaces followed by a JSON value (`{`, `[`, `"`, a number, `true`, `false`, `null`, `undefined`). A `PASS` name is never cut, so `a → b` keeps its arrow. Suites that print the detail on the following lines, or as `name: message`, are not cut: a failed check written that way gets a key different from its passing key (`direct-fetch-baseline`, `table-markup-baseline`, `attest-heartbeat` today). Failure reasons have the detail cut the same way. A failed check's message is its name. Absolute filesystem paths in reasons and messages (`file:` URLs, `~/`, drive letters, and POSIX paths under roots such as `/home`, `/tmp`, `/Users` or a runner work directory) become `<path>`; a URL path such as `/api/v1/users` is kept.

An artifact holds at most 450,000 assertion and check-failure records together (the record limit less 50,000 for the others). At the first check that does not fit, it and every later check are dropped, so no occurrence number is skipped, and the `ci-intel:` line on stderr says how many.

Trust class:
- `trusted-default-branch` only for a `push` to `refs/heads/main` (`CI_INTEL_DEFAULT_REF` overrides the ref).
- `untrusted-pull-request` for `pull_request*` events.
- `untrusted-other` for every other Actions event.
- `local` outside Actions. A local run has the run id `local-<16 hex>` and takes its commit from `git rev-parse HEAD`.

The trust class is a statement made by the producer. The collector (INT-011) decides trust for itself.

Some data is deliberately left out:
- The `→` detail after a failing check. It can hold values from the suite under test.
- Suite output.
- Environment values other than the provenance variables above.
- Absolute paths. Control characters in names are replaced, and messages are cut to 500 characters.

## Workflow change

`tests.yml` gains one environment variable on the gating step and one new step after it:

```yaml
      - name: Upload CI intelligence records
        if: ${{ always() && steps.install.outcome == 'success' }}
        continue-on-error: true
        uses: actions/upload-artifact@<pinned sha> # v7.0.2
        with: { name: ci-intel-<attempt>, path: <runner.temp>/ci-intel.jsonl, if-no-files-found: ignore, retention-days: 14 }
```

The step adds no job and no check name, so required checks are unchanged. It uses `continue-on-error: true`, so a failed upload cannot turn the job red. It runs on failure too, because `always()`. It is skipped only when dependencies did not install, in which case the suites did not run either. The artifact is named per attempt, so a re-run does not overwrite the first attempt's records.

The workflow reads no secret for this step, and the artifact holds none. Artifacts from pull requests, including fork pull requests, are untrusted input to INT-011.

## Commands

```bash
CI_INTEL_JSONL=/tmp/ci-intel.jsonl npm test; echo "exit $?"
node tools/intel/ci/validate.mjs /tmp/ci-intel.jsonl
node --import ./test/lib/blocking-stdio.mjs --import ./test/lib/net-guard.mjs test/ci-intel-emit.mjs
```

## Limitations

- It covers `npm test` in `tests.yml` only. Other workflows and steps (`deploy.yml`, `pages.yml`, browser steps, Ruby and Jekyll) emit nothing yet.
- It records one job per artifact. The attempt record states this job's conclusion, not the whole attempt's. Joining the jobs of an attempt is the collector's task.
- Check names come from printed `PASS`/`FAIL` lines. A suite that ends with only a total line (for example `N passed, M failed`) contributes counts and no assertion records.
- Retries, cancellations and failure fingerprints belong to INT-010 (#1078). `fingerprint` is `null`.
