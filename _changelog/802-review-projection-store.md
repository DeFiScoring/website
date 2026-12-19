## Unreleased — D1 store for qualified-review telemetry, not bound (#802)

- Migration `0055_review_projection.sql` adds two tables:
  - `review_events`: validated, tenant-scoped events. The id columns accept
    only the opaque form, so no address, name or free text can be stored.
  - `review_decisions`: the projection, rebuilt from the events only.
- `worker/lib/risk/review-telemetry-d1.js` handles recording (duplicates are
  no-ops), rebuilding, workspace-week counts, retention and deletion by
  pseudonymous workspace id.
  - The retention period must be passed in; there is no default.
  - Nothing is bound to a route.
- `test/risk-review-telemetry-d1.mjs`: 23 checks.
