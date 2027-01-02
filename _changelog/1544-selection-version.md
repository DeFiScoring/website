## Unreleased — Rank snapshots cite their selection procedure (#1544, #169)

- A rank snapshot records the version of the procedure that chose its members,
  and the public ranking shows it as `policy_versions.selection`. Null means
  none was recorded. Earlier snapshots keep their content hash. Migration
  `0077` adds the column.
