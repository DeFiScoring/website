# Production D1 schema inventory, 2026-12-16 (read-only evidence)

**What this is:** evidence of what production holds, not migration history. Nothing here was applied to production and no ledger row was written.

**Source.** Production D1 `defi_health` (the `HEALTH_DB` binding in `wrangler.jsonc`), read on 2026-12-16 through the Cloudflare D1 API. Four SELECT statements were run:
- `sqlite_master` objects;
- `d1_migrations` rows;
- `pragma_table_info` columns;
- `pragma_index_list` / `pragma_index_info` indexes.

For every query the API reported `rows_written: 0` and `changed_db: false`. No row data was read beyond the 14 `d1_migrations` names. No other database in the account was queried.

**Fixture.** `test/fixtures/migrations/production-schema-2026-12-16.json` holds the ledger names and one row per column (table, column, type, not-null, pk). The column fingerprint (`columnsSha256`) is `269602587411d449d9cab51475be853126347fb69c914e7366203de61a5222cd`. `test/production-schema-inventory.mjs` checks the fixture against the migrations in this checkout.

## Findings
| | Production | Expected from the recorded migrations |
|---|---|---|
| Ledger (`d1_migrations`) | 14 rows: `0001`–`0013`, then `0015_account_identities.sql` (applied 2026-12-10 23:49:43) | — |
| Tables (excluding internal) | 25 | 24, plus `stripe_events` |
| Columns | every column of the 24 tables matches type, not-null and pk | — |
| Indexes | 31, identical in name, table, uniqueness and columns | 31 |
| Triggers | `revoke_unlinked_wallet_sessions` on `wallet_connections` | the same |
| `stripe_events` | exists; its 5 columns match `0014_stripe_events.sql` exactly | not created by any recorded migration |

- **`stripe_events` was created by hand.** `0014_stripe_events.sql` is not in the ledger. `scripts/schema-readiness.mjs --dump` reports the state as **drift**, with a single item: `unexpected-table: stripe_events exists but its migration 0014_stripe_events.sql is not recorded as applied`. It also flags `0014` as colliding with the existing table.
- Readiness does not infer success from the table being present. With `0014` added to the record, the same physical schema would read as `pending`, so the gap is in the ledger, not in the schema.
- The deploy gate's suggestion from this record (`release-schema-gate.mjs --suggest`) is `0001-0013,0015`. `0014` is not attested.
- **Pending files (23, in order):** `0014`, `0016`–`0028`, `0032`, `0034`, `0036`–`0042`. Since `docs/release-evidence-record-2026-12-14.md` (20 pending), `main` has added `0040_alert_store.sql`, `0041_portfolios.sql` and `0042_derived_row_guards.sql`. Production itself is unchanged since that record: the same 14 rows, and the same hand-made table.

## Owner-only (not done here)
1. **Reconcile `0014`.** Either insert the `0014_stripe_events.sql` ledger row by hand after confirming the table (a production write), or keep the record and attest without it. The repository must not do either as a side effect of a deploy.
2. **Apply the 23 pending files** with `npm run migrate:remote`, in order. Then set `D1_SCHEMA_READY_THROUGH` from `release-schema-gate.mjs --suggest` on a fresh read-only dump.
3. **Re-take this inventory after any production change** and compare its fingerprint with the one above.
