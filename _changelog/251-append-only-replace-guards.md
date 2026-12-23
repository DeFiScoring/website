## Unreleased — Stored evidence, model and snapshot rows cannot be replaced (#251, #179, #187)

- Migration 0067 closes a gap in 32 append-only tables: they refused `UPDATE` and `DELETE`, but `INSERT OR REPLACE` could still rewrite a stored row. No Worker code does this, and no stored row changes.
- Repeated writes that were already harmless stay harmless.
- `test/append-only-guards.mjs` checks every guarded table and unique key, with a control that shows the row was lost before.
