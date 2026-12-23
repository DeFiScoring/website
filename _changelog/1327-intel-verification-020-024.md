## Unreleased — Intelligence storage, register, crosswalk, rights and backup: verification fixes (#1327)

Internal tooling only, offline and on synthetic data. Refs #1088, #1089,
#1090, #1091, #1092.

- Rights: a revocation ends every grant recorded before it, including one
  that starts later.
- Register: secrets in an unparseable CSV or in the manifest are refused and
  never repeated in a report. Rejected rows are listed under `rejected_ids`,
  not as removed.
- Crosswalk: an `agent_id` with `/` or a `source.system` with `|` is
  refused, so two items cannot share one key. An alias decision cannot
  repoint an unrelated name.
- Backup: the rehearsal applies `tools/intel/infra/migrations/` and covers
  all 14 tables. A restore without a pin warns `manifest_not_pinned`.
- An incomplete R2 listing is an error in reconciliation and backup.
- New suite `test/intel-verification-020-024.mjs` and record
  `docs/verification/2026-12-22-int-020-024.md`.
