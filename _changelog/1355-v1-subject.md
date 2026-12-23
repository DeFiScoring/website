## Unreleased — Corrections and evidence state their subject in the standard shape (#1355, #156)

- **Added:** `subject { subject_type, subject_id }` on each entry of
  `GET /api/v1/corrections` and `GET /api/v1/assets/{id}/corrections`, on the
  per-asset corrections answer itself, and on `GET /api/v1/assets/{id}/evidence`.
- **Kept:** the flat `subject_id`, `subject_type` and `asset.asset_id` fields,
  with the same values. Nothing is removed or renamed.
- `correctionEntry` in the v1 schema now requires `subject`. That schema is
  closed, so a client validating against an older copy must update it.
