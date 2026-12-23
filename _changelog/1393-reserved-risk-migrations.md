## Unreleased — Four reserved database migrations for risk models and evidence (#1393)

- `0046`: a model version cannot skip change control, or reuse an old rollback, even through raw SQL (#176, #185).
- `0047`: a published risk snapshot cannot gain items, and only a complete one can become current. Moving back to an earlier snapshot records the reason and the role on the row itself.
- `0049`: tables for evidence items and their reviews, append-only (#184).
- `0050`: a table for why a published snapshot was revised, append-only (#252).
- These slots were reserved earlier and the SQL was only a test fixture. The code works before and after the migrations are applied. The owner applies them in production.
- Publishing a corrected snapshot now needs a reason code: data correction, source restatement or model rollback. It is stored with the snapshot. Without one, nothing is published (#252).
- `INSERT OR REPLACE` can no longer rewrite a stored evidence item, review or revision kind (0049, 0050).
