## Unreleased — Reads keep working on an older database schema (#1373)

- `GET /api/alerts/deliveries` and `GET /api/admin/audit` answered 500 when the Worker was newer than the database schema. A column from a migration that is not applied yet now reads as `null`, and an absent audit hash chain is reported as unavailable, never as verified. (#82)
- New suite `test/production-schema-routes.mjs` runs this Worker on the last recorded production schema. It records that scheduled alerts are deferred there, not sent, until the pending migrations are applied.
- `test/worker-schema-compat.mjs` had been crashing without any workflow running it. It is repaired and runs in `tests.yml`; `shim-semantics` now runs in `npm test`.
- The D1 migration runbook lists the 42 files pending as of 2026-12-23. (#550)
