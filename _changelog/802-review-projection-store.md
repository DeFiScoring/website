## Unreleased — D1 store for qualified-review telemetry, not bound (#802)

- Migration `0055_review_projection.sql` adds two tables:
  - `review_events`: validated, tenant-scoped events. The id columns accept
    only the opaque form, so no address, name or free text can be stored.
  - `review_decisions`: the projection, rebuilt from the events only.
- `worker/lib/risk/review-telemetry-d1.js` handles recording (duplicates are
  no-ops), rebuilding, workspace-week counts, retention and deletion by
  pseudonymous workspace id.
  - Events are kept for 180 days unless the caller names another period.
  - Nothing is bound to a route.
- `test/risk-review-telemetry-d1.mjs`: 27 checks.

## Unreleased — Review usage can be recorded, off by default (#802)

- A submitted, approved, withdrawn or replaced client review can write a usage event.
  It holds keyed hashes only, and nothing is written until `REVIEW_TELEMETRY_ENABLED` and
  `REVIEW_TELEMETRY_KEY` are set. A failed write does not affect the review.
- A decision counts as completed only when the reviewer's page states its outcome.
- Weeks also show reviews that were started and not completed: failed, partial,
  unsupported, stale or unknown.
- Deleting an account removes its figures. `expireReviewTelemetry` removes everything older
  than 180 days; no job runs it yet.
