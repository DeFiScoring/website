## Unreleased — Coverage, assertion identities and execution metadata (#1077)

- With `CI_INTEL_COVERAGE=1` as well as `CI_INTEL_JSONL`, `npm test` measures line, branch and function coverage of `worker/` from V8, with no new dependency. A file no suite loaded is recorded as `not_loaded`, never as 0%, and the totals are recounted before they are written.
- Each check record carries its suite file and, when its name is a literal found once in that file, its line. The provenance record pins the commit. A new `execution` record holds the Node, V8, tool and lockfile versions.
- `node tools/intel/ci/compare.mjs <before> <after>` lists renamed-check and moved-suite candidates without merging their histories.
- Coverage runs in its own workflow, `intel-coverage.yml`, on every pull request and push to `main`, and uploads `ci-intel-coverage-<attempt>` (14 days). By owner decision it is not a required check: the CI verdict does not read it (`.github/ci-verdict.json` lists it as uncovered) and `tests.yml` keeps its timings. Status: provisional until INT-001 (#1069) is accepted.
- `tools/intel/ci/emit.mjs` takes `checkName` from a copy in `tools/intel/ci/check-name.mjs` instead of importing `test/lib/run-summary.mjs`, so `tools/intel` imports nothing outside itself (INT-003 isolation). `test/ci-intel-emit.mjs` checks the copy is byte-for-byte the runner's.
- Without a usable temporary directory the test run no longer stops before the first suite. The suites run, and coverage is recorded as failed.
