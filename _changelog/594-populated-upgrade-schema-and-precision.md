## Unreleased — Populated upgrade compares constraints and exact values; 0011 and production's previous schema checked (#594, #82)

- `test/migrations-order.mjs` reads INTEGER values as BigInt, so an INTEGER
  that becomes a REAL, or a value past 2^53, is a changed value (before, the
  first crashed the checker and the second passed).
- Every pre-existing table's column types, NOT NULL, DEFAULT, primary key,
  foreign keys with their actions, unique and plain indexes, CHECKs, triggers
  and AUTOINCREMENT are compared before and after each migration, and the
  AUTOINCREMENT counter may not go back. Removals on main are listed in
  `REVIEWED_CONSTRAINT_CHANGES` (0011, 0015, 0040) with their reasons.
- 0011 is compared from a populated 0010 baseline, per row and column, with
  its one reviewed value change (the orphaned delivery's channel_id becomes
  NULL); the rebuilt table's CHECK, key, NOT NULL, cascade and SET NULL are
  exercised on the copied rows.
- The recorded production state (ledger 0001–0013 and 0015, stripe_events
  by hand) is built, populated and upgraded through wrangler's pending list;
  its final schema must equal filename order's and the empty-database run's.
- New seed `test/fixtures/migrations/populated-0010-values.sql`; fixtures and
  expected versions documented in `docs/dev/migration-fixtures.md`, which the
  suite checks.
