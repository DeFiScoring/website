## Unreleased — Structured test results from npm test (#1076)

- With `CI_INTEL_JSONL` set, `npm test` (`test/run.mjs`) writes one validated record per suite, check and failure, plus provenance, after the verdict. The exit code and the console output do not change, and a failure to write records cannot fail the run.
- `tests.yml` sets `CI_INTEL_JSONL` on the test step and adds an upload step that runs on failure too and cannot fail the job (`continue-on-error`). No job or check name is added or changed.
- A check has the same name whether it passed or failed; absolute paths in failure text become `<path>`. Notes in `docs/intel/ci-instrumentation.md`. Status: provisional until INT-001 (#1069) is accepted.
- Check names in records no longer carry absolute paths or control characters. A name that is cut stays within the length limit, and counts that contradict each other are left out. Each of these used to leak a path or cost the whole file.
- A suite that reports more checks passed than its total now fails the run. It counted as passed before.
- A records file whose directory cannot be made no longer hangs the test run.
- **The records stay small enough to collect.** A full run was within 2% of the size that the collector accepts. Above that, the check names of the largest passed suites are now left out and counted. Failures, counts and all suites stay, and a comparison does not report the missing checks as removed.
