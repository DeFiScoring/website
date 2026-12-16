## Unreleased — Schema readiness compares indexes and triggers; D1 evidence names the expected revision and candidate commit; old/new Worker compatibility suite (#550, #82, #133)

- `scripts/schema-readiness.mjs`: a third read-only dump query,
  `DUMP_SQL.objects` (every index with uniqueness, origin, partial flag and
  key columns, and every trigger). Readiness reports `missing-index`,
  `index-differs`, `unexpected-index`, `missing-trigger` and
  `unexpected-trigger`, so a table with all its columns but without a unique
  index or guard trigger is drift, not ready. A two-query dump is still
  judged on tables and columns and lists `unchecked`. `dumpFrom(db)` takes
  the dump through any handle (tested through one that throws on writes).
- `scripts/release-schema-gate.mjs --manifest`: the manifest must carry
  `objects` and `objects_sha256` (else `malformed`); every result names
  `expected_revision` (newest file, count, sha256 over names and bytes) and
  the candidate commit; new state `other-candidate` when
  `--artifact-manifest release-manifest.json` names another commit than
  `--candidate-commit`.
- `scripts/release-record.mjs`: `schema_evidence` records the expected
  revision and the judged commit, and flags `commit_matches: false`.
- `test/worker-schema-compat.mjs` (deferred lane, runner line requested):
  the previous commits' real Worker code on the upgraded populated schema,
  and this Worker on the pre-upgrade schema, route by route.
- Workflow wiring for S03: `docs/handoffs/2026-12-16/S03-readiness-deploy.patch`,
  stacked on `docs/handoffs/2026-12-14/S03-550-deploy.patch`.
