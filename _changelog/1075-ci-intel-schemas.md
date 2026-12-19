## Unreleased — CI intelligence record schemas, version 1 (#1075)

- `tools/intel/ci/schema.mjs` defines strict, versioned JSONL records for CI intelligence: provenance, run, attempt, job, test, assertion, failure and coverage. Each record has a stable ID derived from its identifying fields and a schema name such as `ci-intel/test/1`.
- `node tools/intel/ci/validate.mjs <file.jsonl>` accepts a valid artifact and rejects malformed lines, unknown versions, missing provenance and records that disagree with each other. Diagnostics name the line, the code and the field, never a value.
- The generated contract is `tools/intel/contracts/ci-records.v1.json`; the operational notes are in `docs/intel/ci-artifacts.md`. Status: provisional until INT-001 (#1069) is accepted. Nothing in CI uses it yet.
