# Migration fixtures and expected versions

`test/migrations-order.mjs` (suite `migrations-order`, in `test/run.mjs`)
checks every migration against populated fixtures. This page lists the
fixtures, the schema version each one is loaded at, and the production state
the upgrade starts from. The suite fails if a seed stage or the production
record below is missing from this page.

All fixture rows are synthetic: `example.test` addresses and 0x-addresses
made of repeated digits. No production row is copied.

## Seed stages

A stage is loaded once every migration up to its version has been applied,
and before the next migration.

| Fixture | Loaded after | Rows for |
|---|---|---|
| `test/fixtures/migrations/populated-0010.sql` | 0010 | users, linked wallets, sessions, subscriptions, quotas, alert channels/rules/deliveries (one delivery whose channel is gone), admin notes and audit, scores, intel, leads, nonces |
| `test/fixtures/migrations/populated-0010-values.sql` | 0010 | edge values on the same tables: millisecond timestamps, a 64-bit integer past 2^53, REALs with 17 significant digits, omitted DEFAULT columns, NULLs, queued and suppressed deliveries on a second rule, an AUTOINCREMENT counter above the highest surviving id |
| `test/fixtures/migrations/populated-0014.sql` | 0014 | watched wallets, API keys and daily usage, Stripe event claims |
| `test/fixtures/migrations/populated-0021.sql` | 0021 | job state, registry, lineage and model-registry tables |
| `test/fixtures/migrations/populated-0026.sql` | 0026 | one published risk snapshot with its item and pointer, so 0047 adds its triggers and columns over existing rows |
| `test/fixtures/migrations/populated-0027.sql` | 0027 | observation and cap/FDV tables (before 0042's guards) |
| `test/fixtures/migrations/populated-0027-ranks.sql` | 0027 | one corrected ranking and one incomplete build (0023), so 0077 adds its column and replaces its trigger over existing rows |
| `test/fixtures/migrations/populated-0030.sql` | 0030 | staff role assignments (0029) on the 0010 users, so 0031's last-owner guards are created over existing rows |
| `test/fixtures/migrations/populated-0034.sql` | 0034 | two risk overrides (one withholding, one revoked cap) with their audit rows and a revocation, so 0048 adds its columns to existing rows |
| `test/fixtures/migrations/populated-0045.sql` | 0045 | one row in each evidence, model, snapshot, override, ranking and coverage table (0019 to 0045) that 0067 guards |

## Runs and their expected versions

| Run | Starts from | Applies, with every check | Expected |
|---|---|---|---|
| Populated upgrade | `BASELINE` 0014: 0001–0014 in filename order with the 0010 and 0014 stages | 0015 onward | no error; one line per migration |
| 0011 from 0010 | 0001–0010 with both 0010 stages | 0011–0014, compared per row, column and constraint | no error with the two reviewed 0011 entries; without them, exactly those are reported |
| Production's previous schema | the recorded production state below, populated | wrangler's pending list: 0014 again, then 0016 onward | no error; the final schema equals filename order's |
| Empty database | nothing | every file in filename order | applies; the same final schema as the populated runs |

"Every check" means: `integrity_check` and `foreign_key_check` are clean, no
table loses a row, every earlier row keeps its values in its original columns
(INTEGER read as BigInt, so a storage-class change or a lost digit counts),
every column type, NOT NULL, DEFAULT and primary key, foreign key and action,
unique and plain index, CHECK, trigger and AUTOINCREMENT survives, the
AUTOINCREMENT counter does not go back, and the earlier Worker's queries
return the same rows. Removals that were reviewed are listed in
`REVIEWED_TRANSFORMS` and `REVIEWED_CONSTRAINT_CHANGES` in the suite, each
with its reason.

## Production's previous schema

From `docs/release-evidence-record-2026-12-14.md` § 4 (the owner's 12-13
record): `d1_migrations` records 0001–0013, 0015. `stripe_events`, the table
of `0014_stripe_events.sql`, was made by hand and is not in the ledger, so
wrangler runs 0014 again; its `CREATE TABLE IF NOT EXISTS` keeps whatever
table is there. The fixture assumes the hand-made table is 0014's own
statement, because the record does not give its columns. A hand-made table
that differs is reported by the final schema comparison. Whether production
changed since 12-13 is unknown: no export has been taken since. These are
fixture results, not a reading of production.

## Other migration fixtures

| Fixture | Used by |
|---|---|
| `test/fixtures/migrations/0017_provider_registry.pre-amend.sql` | `test/migration-d1-limits.mjs`: the 0017 body before #472's D1 compound-SELECT fix |
| `test/fixtures/workerd/populated-0016.sql` | `test/workerd-runtime.mjs` group A: real `wrangler d1 migrations apply --local` on populated data |
| `test/fixtures/**/proposed-*.sql` | proposed tables. They are not migrations: one reaches `migrations/` only through a slot allocated on #200 in `docs/contract-index.json` (`migration-unlisted`, `migration-not-promoted` and `migration-slot-mismatch` in `test/contract-index.mjs`) |
