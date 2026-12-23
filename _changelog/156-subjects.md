## Unreleased — Subjects: protocol and portfolio decisions, and one subject shape (#156)

- **Protocols** keep only the Protocol Safety Score, labelled legacy. No other
  protocol risk rating is published.
- **Portfolios** state total value and aggregate risk as two separate figures,
  never combined into one score. The contract now accepts both.
- The two decisions above change contract, schema and tests only. No number the API or the site shows changes.
- `serveLegacyProtocol()` adds `subject { subject_type: "protocol", subject_id: "prt_…" }`
  to a `GET /api/score/{slug}` answer when the slug has a current registry
  mapping. A slug without one, or a failed lookup, leaves the answer unchanged.
- The `/api/score/{slug}` route now passes the slug and the database, so this is
  served. It costs one extra D1 read per answer and is not stored in the cache.
- **Added:** `subject { subject_type, subject_id }` on each entry of
  `GET /api/v1/corrections` and `GET /api/v1/assets/{id}/corrections`, on the
  per-asset corrections answer itself, and on `GET /api/v1/assets/{id}/evidence`.
- **Kept:** the flat `subject_id`, `subject_type` and `asset.asset_id` fields,
  with the same values. Nothing is removed or renamed.
- `correctionEntry` in the v1 schema now requires `subject`. That schema is
  closed, so a client validating against an older copy must update it.
