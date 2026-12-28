## Unreleased — Database: the waiting migrations are listed, checked and rehearsed as one batch (#1723, #82)

- `docs/ops/migration-batch-2.md` lists the 16 waiting files with checksums, the order of their pull requests and what changes in the second owner run. `docs/contract-index.json` now holds every claimed slot, so nobody can take one twice. Slot 0057 is recorded as retired.
- `scripts/migration-rehearsal-d1.mjs` applies the pending files to a local D1 that starts from production's recorded state, and a later batch on top. It cannot reach a remote database.
- `scripts/migration-candidates.mjs --write-dir` keeps the last newline of each file, so checksums match.
- A pull request that adds a migration now needs its slot on `main` first, with its own number (#1726). The check runs inside `CI verdict`.
- The plan has #1809, the new pull request of migration 0087, and lists the conflicts between the pull requests of the batch.
- `docs/ops/migration-batch-2.md`: rehearsed again with the changed file 0087 of #1809; two new conflicts are listed.
