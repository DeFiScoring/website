## Unreleased — Protocol scores can state which protocol they are about (#1354)

Refs #156.

- `serveLegacyProtocol()` adds `subject { subject_type: "protocol", subject_id: "prt_…" }`
  to a `GET /api/score/{slug}` answer when the slug has a current registry
  mapping. A slug without one, or a failed lookup, leaves the answer unchanged.
- Not served yet: the route in `worker/index.js` does not pass the slug and the
  database, so no public answer changes.
