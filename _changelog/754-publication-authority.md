## Unreleased — Publication authority on cached and conditional reads (#754)

- `respond()` in `worker/lib/read-envelope.js` takes an optional authority
  verdict: a read that does not endorse the package is never a 304 and is
  `no-store`; a private variant is never shared-cacheable. Callers that pass
  nothing are unchanged.
- `worker/lib/reliability/publication-authority.js` 1.1.0 adds cache-warmer and
  negative-cache handling, expiry, restored-selector and historical-permission
  denials, and a committed redacted verdict table (synthetic P01–P10).

**Served reads of a withdrawn model**

- `GET /api/v1/assets/{id}/evidence` without a snapshot or as-of no longer serves
  the rating of a rolled-back model version as current. It answers 404 with
  `reason: "model_withdrawn"` and names the snapshot.
- Reads by snapshot id or as-of still answer, marked `model_withdrawn`. They are
  now `no-store` and never a 304.
- `GET /api/v1/snapshots/latest` lists `withdrawn_versions`, and its status is
  `withdrawn` when every version in the cohort was rolled back.
- A reconstruction is cached for five minutes instead of a year, and the ETag of
  a snapshot or item changes when it is superseded.
- When the record of withdrawn versions cannot be read, no rating is served. The
  `/api/v1/snapshots` routes answer 503 `snapshots_unavailable` instead of
  failing with an unhandled error.
- A reconstruct read of a rating from a withdrawn model version, and the JSON
  and CSV exports of it, now say `model_withdrawn`. They used to serve it
  unmarked, and the reconstruct read was cacheable.
- A committed table records how ten serving cases answer on the real API routes, including a withdrawn rating and an unreadable authority record.
