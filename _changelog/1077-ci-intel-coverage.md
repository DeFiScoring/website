## Unreleased — Coverage, assertion identities and execution metadata (#1077)

- With `CI_INTEL_COVERAGE=1` as well as `CI_INTEL_JSONL`, `npm test` measures line, branch and function coverage of `worker/` from V8, with no new dependency. A file no suite loaded is recorded as `not_loaded`, never as 0%, and the totals are recounted before they are written.
- Each check record carries its suite file and, when its name is a literal found once in that file, its line. The provenance record pins the commit. A new `execution` record holds the Node, V8, tool and lockfile versions.
- `node tools/intel/ci/compare.mjs <before> <after>` lists renamed-check and moved-suite candidates without merging their histories.
- `tests.yml` does not turn coverage on; that is an owner decision. Status: provisional until INT-001 (#1069) is accepted.
