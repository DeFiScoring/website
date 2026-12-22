## Unreleased — Immutable correction history in the challenge journey (#1259, #752)

Synthetic research journey only; no new route or live delivery.

- Publish a correction to a fresh revision, keep the original in history, and preserve terminal case status on retries.
- Prepare the notice before updating the correction history. Invalid notice data leaves the reviewed case available to retry rather than creating a partial publication.
- Copy replacement inputs and returned notices so later local edits cannot change the frozen published record.
