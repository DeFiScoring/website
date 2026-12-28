## Unreleased — Review usage can be recorded, off by default (#802)

- Migration `0055_review_projection.sql` adds two tables:
  - `review_events`: validated, tenant-scoped events. The id columns accept
    only the opaque form, so no address, name or free text can be stored.
  - `review_decisions`: the projection, rebuilt from the events only.
- `worker/lib/risk/review-telemetry-d1.js` handles recording (duplicates are
  no-ops), rebuilding, workspace-week counts, retention and deletion by
  pseudonymous workspace id.
  - Events are kept for 180 days unless the caller names another period.
- `test/risk-review-telemetry-d1.mjs`: 32 checks.
- A submitted, approved, withdrawn or replaced client review can write a usage event.
  It holds keyed hashes only, and nothing is written until `REVIEW_TELEMETRY_ENABLED` and
  `REVIEW_TELEMETRY_KEY` are set. A failed write does not affect the review.
- A decision counts as completed only when the reviewer's page states its outcome.
- Weeks also show reviews that were started and not completed: failed, partial,
  unsupported, stale or unknown.
- Deleting an account removes its figures. The daily retention job removes everything older
  than 180 days, also while recording is off.
  It deletes in blocks, with a limit for one run.
- While recording is on, the review page asks the reviewer what the review led to. The answer is
  optional. Opening the file of an approved report again is counted once per approval.
- The privacy policy names what is recorded about client report reviews, how long, and what is left out.
