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
| provenance | `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF`, `GITHUB_EVENT_NAME`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`, `GITHUB_WORKFLOW`; producer `defi-test-runner` 1.1.0 |
| run, attempt, job | The same variables. The conclusion and exit code are the runner's: `success` and 0, or `failure` and 1. |
| test | One per SUITES entry: `test/<id>.mjs`, the runner's status (`passed`, `failed` or `incomplete`), counts, duration, exit code, signal and reason |
| assertion | One per `PASS`/`FAIL` line, in order. A `PASS` name is the whole text after `PASS`; more than 2,000 real check names contain `→`, so nothing is cut from it. A `FAIL` line has the suite's detail cut, so the same check has the same name whether it passed or failed (see below). A repeated name gets occurrence 2, 3, and so on. The source line is resolved as described under INT-009 below. |
| failure | One per failing check (`assertion`). If a suite did not pass but printed no failing check, it gets one failure saying how it ended: `timeout`, `signal`, `incomplete`, `crash` or `exit_code`. |

Suites write the detail after a failing check in several ways. `checkName` in `test/lib/run-summary.mjs` cuts it at the first separator it finds, in this order: `  →  ` (the usual form), `  → `, `  — `, then, only for names that start with `[n] ` (the security-authz suites, which always print a detail), the last ` → `, and finally two or more spaces followed by a JSON value (`{`, `[`, `"`, a number, `true`, `false`, `null`, `undefined`). A `PASS` name is never cut, so `a → b` keeps its arrow. Suites that print the detail on the following lines, or as `name: message`, are not cut: a failed check written that way gets a key different from its passing key (`direct-fetch-baseline`, `table-markup-baseline`, `attest-heartbeat` today). Failure reasons have the detail cut the same way. A failed check's message is its name. Absolute filesystem paths in reasons and messages (`file:` URLs, `~/`, drive letters, and POSIX paths under roots such as `/home`, `/tmp`, `/Users` or a runner work directory) become `<path>`; a URL path such as `/api/v1/users` is kept.

An artifact holds at most 450,000 assertion and check-failure records together (the record limit less 50,000 for the others). At the first check that does not fit, it and every later check are dropped, so no occurrence number is skipped, and the `ci-intel:` line on stderr says how many.

**Size.** The collector takes at most 16 MiB of records from one artifact, because the processor joins them in memory. If a run writes more than that less 512 KiB, the check records of passed suites are left out, whole suites at a time and the largest first, until the rest fits. Suites, counts, failures, coverage and every record of a suite that did not pass are kept. The `ci-intel:` line says how much was left out, but the file does not: a `test` record with `checks_total` and no assertion records can also come from a suite that prints its checks in a form the scanner does not keep. When only one of two runs has records for a suite, a comparison lists it under `assertions.not_compared` and does not call its checks removed.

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
- Absolute paths, in messages and in check names. Two names that differ only in the path stay apart: `reads <path> (path withheld, 1 of 2)`. The total is part of the name for the same reason as below.
- Control characters in names are replaced, and messages are cut to 500 characters.
- Counts that contradict each other (more passed than the total) are `null`.
- Any check name, reason or message that looks like a credential or customer data (next section).

## Names that look sensitive

Some checks are named after what they test, for example `0013_api_keys.sql: replayed`. Ingestion (INT-015, `redaction.md`) cannot tell such a name from a real credential, and holds the whole batch. `tools/intel/ci/safe-text.mjs` therefore withholds the text before the file is written:

| Text | In the record |
|---|---|
| A check name that INT-015 would hold or refuse | `(name withheld: secret_assignment, 2 of 5)`: the detector, and the place among the withheld checks of that suite |
| A reason or failure message | `(text withheld: secret_assignment)` |

- **Nothing decides that a text is harmless.** The same detectors run as at ingestion, without a waiver. A real token in a check name is withheld like any other, and now never reaches the artifact.
- **Ingestion is unchanged.** It still scans every record and holds or refuses what it finds.
- **The whole text goes**, because a detector may match only part of a secret. No digest, length or excerpt is kept: a short secret could be confirmed by guessing.
- **What stays:** outcome, order, suite and, for a name written as a literal, the source line. With the commit in the provenance, a reviewer finds the check in the repository.
- **A cut text loses its last word**, because the runner cuts long lines before they are scanned and half a token is not recognised. Plain lowercase words are kept.
- **Identity:** the total is part of the name, so when a suite gains or loses a withheld check, the keys of all its withheld checks change. Their history ends there; it is not joined to another check's. If one is swapped for another of the same kind at the same place, they share a key.
- The `ci-intel:` line on stderr says how many names were withheld. The console output of the tests does not change.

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

# Coverage, assertion identities and execution metadata (INT-009, #1077)

**Status: provisional**, as above. INT-009 depends on INT-001 (#1069), INT-007 and INT-008.

| | |
|---|---|
| Coverage | `tools/intel/ci/coverage.mjs`, from V8 (`NODE_V8_COVERAGE`), with no new dependency |
| Source lines | `tools/intel/ci/assertion-source.mjs` |
| Execution metadata | `tools/intel/ci/execution.mjs`, which writes the `execution` record kind |
| Run comparison | `node tools/intel/ci/compare.mjs <before.jsonl> <after.jsonl>` |
| Tests | `test/ci-intel-coverage.mjs`: real V8 output of `test/fixtures/ci-intel/cov/`, counted by hand, and the real runner in a sandbox |

## Assertion identity

An assertion's cross-run key (`ak_…`) is derived from:
- its suite's test key, which is the repository, suite file and suite id;
- its name;
- its occurrence.

The key is the same in every run where those three are the same.

Each assertion record carries its `source_path`. The provenance record of the same artifact pins the commit. The source line is found by looking for the name as a complete string literal in the suite file, at that checkout:

| `source_line_status` | Meaning |
|---|---|
| `found` | Exactly one line has the literal. `source_line` is that line. |
| `ambiguous` | Several lines have it. Occurrences are not paired with lines, because a suite need not run its checks in file order. |
| `not_found` | No literal matches, for example a name built with `${…}` or concatenation. |
| `not_resolved` | The suite file could not be read. |

Only `found` carries a line number, and no line is guessed.

## Renamed tests and checks

A renamed check or a moved suite gets a new key, and its history is never merged silently. `compare.mjs` reports, between two artifacts:
- the keys that are unchanged, added or removed;
- **rename candidates**. A removed and an added check in the same suite are a candidate when their names are similar (normalised edit similarity ≥ 0.6, basis `similar_name`) or they hold the same position (basis `same_ordinal`). A removed and an added suite are a candidate when the suite id or the file still matches (basis `same_suite_id` or `same_source_path`).

A candidate names both keys. Whether to link the histories is a decision for the consumer or a reviewer, not something the producer does.

The most similar name is chosen when several clear 0.6. Names are compared on their first 200 characters. Pairs whose lengths alone rule out 0.6 are not scored. At most 250,000 pairs are scored per comparison. A suite whose removed × added checks would pass that is not scored pair by pair: only `same_ordinal` candidates are looked up, with `similarity: null`, and the result has `limited: true`.

## Coverage

Coverage is collected only when `CI_INTEL_COVERAGE=1` is set together with `CI_INTEL_JSONL`. The runner then sets `NODE_V8_COVERAGE` to a temporary directory for every suite, reads it once at the end, and removes it.

The scope is `worker/` by default. `CI_INTEL_COVERAGE_SCOPE` takes a comma-separated list of repository-relative directories. Each becomes a prefix ending in `/`, so `worker` does not match `worker-legacy/`. An entry that is absolute, has a segment starting with `.` (so `.` and `..`), an empty segment or a backslash is rejected, never resolved. A rejected entry fails coverage for the whole run (`coverage: failed`, problem `coverage_scope_rejected`) rather than measuring less than was asked for. The joined scope must fit the record's 300 characters, or it is rejected the same way. The schema enforces the same form on `coverage_scope`. A file in scope whose name a record cannot hold (a character outside `A-Z a-z 0-9 _ . / @ + -`, or over 300 characters) also fails coverage (`coverage_path_unsupported`) instead of the artifact. A byte order mark is dropped before offsets are counted, as Node does. Files under `node_modules` and non-JS files are never in scope.

| Measure | Definition (`v8-precise`) |
|---|---|
| Lines | A non-blank line that is not only a comment. It is covered when, in some process, the innermost V8 range containing its first code character has a count above 0. This is close to `v8-to-istanbul`. |
| Functions | Every V8 function range except the script's own, which is the range from offset 0 to the end of the source. An anonymous function that merely starts at offset 0 is counted. A function is covered when some process called it. |
| Branches | Every V8 block range inside a function: if/else arms, conditional and logical operands, loop bodies and catch blocks. |

Coverage files from all processes are merged as follows:
1. The union of functions and blocks is built first.
2. Each function and block is then counted in every process that loaded the file:
   - A block V8 left out in one process, because its count equalled its parent's, takes its parent's count there.
   - A function that was never compiled in a process counts 0 there.

The merge does not depend on the order of the files.

Missing coverage is always explicit:

| Situation | Record |
|---|---|
| A file in scope that no process loaded | A file record with `status: not_loaded` and null counts. It is never reported as 0%. |
| No file in scope was loaded at all | The run record is `not_loaded`. |
| The coverage directory could not be made or is missing, a coverage file is unreadable, or the totals do not reconcile | No coverage records, and the `execution` record says `coverage: failed`. The `ci-intel:` line names the problem. |
| Coverage not requested | No coverage records, and `coverage: disabled`. |

**Reconciliation.** Before anything is written, `reconcile()` recounts every measured file from the merged hit counts, separately from the code that produced the summary, and checks that:
- each file record equals its recount;
- every merged file is reported;
- the run's line, branch and function totals equal the sums of the recounts;
- no file record has covered above total;
- the measured and not-loaded files add up to the number of file records.

The validator (INT-007) checks the same sums again on the artifact (`coverage_not_reconciled`).

## Execution metadata

The `execution` record is one per job. It holds:
- the Node and V8 versions;
- the platform, architecture and OS release;
- the runner OS and image (`ImageOS`/`ImageVersion`) and the CPU count;
- the npm version, from `npm_config_user_agent`;
- the Wrangler, esbuild and Playwright versions, from `node_modules`;
- the SHA-256 of `package-lock.json`;
- the coverage state, method and scope.

Every value is read locally. A value that is not a plain version string is `null`.

## Workflow

Coverage runs in its own workflow, `.github/workflows/intel-coverage.yml` ("CI intelligence coverage / Coverage records (not required)"), on every push to `main`. It does not run on pull requests (owner decision, 2026-12-24): there it repeated the whole suite and took about a fifth of the runner time. It runs `npm test` with `CI_INTEL_JSONL` and `CI_INTEL_COVERAGE=1` and uploads the records as `ci-intel-coverage-<attempt>`, kept 14 days.

The owner chose this over turning coverage on in the gating job:
- **`tests.yml` is unchanged.** The "Worker integration suite" keeps its timings and its `timeout_s` margins.
- **It cannot be part of `tests.yml`.** `test/workflow-guards.mjs` requires "Tests result" to need every job of that workflow, so a non-required job must live elsewhere.
- **It gates nothing.** `.github/ci-verdict.json` lists the workflow under `uncovered`, with its reason, so the CI verdict does not read it. A red run, for example a suite timing out under coverage, blocks no merge.
- **No secrets, read-only.** The collector (INT-011) still treats the records as untrusted input.

## Measured on this repository

Three runs of the full `npm test` at the INT-009 branch head, one after another on one Linux sandbox (Node 22.23.5) on 2026-12-19:

| Run | Result | Wall time | Artifact |
|---|---|---|---|
| plain | exit 0; 419/419 suites, 25,535/25,535 checks | 565 s | none |
| `CI_INTEL_JSONL` | exit 0; the same totals | 569 s (+0.7 %, within run-to-run noise) | 23,945 records, 9.6 MB, valid |
| `CI_INTEL_JSONL` and `CI_INTEL_COVERAGE=1` | exit 0; the same totals | 655 s (+16 %) | 24,275 records, 9.7 MB, valid |

What the coverage artifact recorded:
- 23,521 assertion records. The other checks come from suites that print only totals.
- Source lines: 15,024 `found`, 8,492 `not_found` (computed names) and 5 `ambiguous`.
- Coverage of `worker/`: 294 files measured and 35 `not_loaded`.
- Lines 45,714/48,677, branches 21,312/26,239 (a lower bound) and functions 6,652/7,034.

## Commands

```bash
CI_INTEL_JSONL=/tmp/a.jsonl CI_INTEL_COVERAGE=1 npm test
node tools/intel/ci/validate.mjs /tmp/a.jsonl
node tools/intel/ci/compare.mjs /tmp/before.jsonl /tmp/a.jsonl
node --import ./test/lib/blocking-stdio.mjs --import ./test/lib/net-guard.mjs test/ci-intel-coverage.mjs
```

## Limitations

- **Branch totals are a lower bound.** V8 reports a block only once it has a count that differs from its parent's in some process. A branch that never diverged in any process is not counted. This is not a static branch count, and it can grow as more tests run.
- **Code outside the Node process is not covered.** Worker code run through Wrangler or workerd, or bundled with esbuild, appears only where suites also import it directly in Node. Such files may be reported `not_loaded` although a workerd suite exercised them.
- **Lines are found by a small lexer, not a parser.** It reads comments, strings, template literals (with nested `${ }`) and regular expression literals, and it decides whether `/` starts a regular expression from the previous token, as tokenizers do. A regular expression right after `)` (for example `if (x) /re/.test(y)`) is read as division; the misread stops at the end of that line, so later lines are not shifted. Checked against acorn on 1,111 files (`worker/`, `tools/`, `scripts/` and `test/`): no line differs. The first version of the scanner differed on 5 files under `worker/`, all with a backtick in a regular expression.
- **Reconciliation checks the summary, not the merge.** `reconcile()` recounts from the merged counts, so it catches a summing or copying error, not a wrong merge or a misread line. The merge and the line rules are covered by the hand-counted fixtures and the cases in `test/ci-intel-coverage.mjs`.
- **Source lines are only found for literal names.** Lines for checks with computed names are `not_found`.
