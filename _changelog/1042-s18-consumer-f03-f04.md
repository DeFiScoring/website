## Unreleased — #803 consumers: withdrawn revisions, decimals, blocks and timestamps (#1042)

Test code only (`test/consumers/`). Nothing in the product changes.

- When every revision of a record is withdrawn, the CSV consumer now reports
  no current revision instead of `-Infinity` (S18-F03, #803).
- The JSON consumer flags amounts that are not exact decimals, such as
  `"1e3"`. Both consumers withhold a non-integer block instead of truncating
  it. The JSON consumer orders notifications by time, so timestamps with
  offsets sort correctly (S18-F04, #803).
