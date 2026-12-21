## Unreleased — Read-only production schema inventory (#550, #82)

- `docs/production-schema-inventory-2026-12-16.md` and
  `test/fixtures/migrations/production-schema-2026-12-16.json`: production D1
  `defi_health` read with SELECT statements only (rows_written 0). Ledger
  `0001-0013,0015`; every table, column, index and trigger matches those
  migrations; `stripe_events` matches `0014` but was made by hand and is
  recorded as evidence, not as an applied migration. 23 files pending.
- `test/production-schema-inventory.mjs` (12 checks) compares the inventory
  with the migrations through `scripts/schema-readiness.mjs` and the deploy
  gate's suggestion.
