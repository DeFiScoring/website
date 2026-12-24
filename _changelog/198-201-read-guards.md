## Unreleased — Cached cohorts checked against the pointer; read-only feed probes (#198, #201)

- `readCachedCohort` (`worker/lib/cohorts.js`) uses a KV copy only when it is
  the pointer's promoted, non-withdrawn cohort; a superseded copy under the fixed
  key, a late cache warmer or unreadable bytes are refused and the store answers.
  `selectServed` answers a withdrawn publication with explicit unavailability.
  `envelopeGet` takes an optional expected publication and returns `not_current`
  for any other.
- The source monitor refuses any probe that is not a read (GET/HEAD, or POST
  JSON-RPC with only read methods) before sending a request.
- `GET /api/protocols` no longer keeps a failed DeFiLlama read for an hour. A
  failed protocol is read again after one minute, on its own, and the catalog
  names the protocols affected in `enrichment_failed`. Their figures stay
  `null`. A complete catalog is unchanged.
- Removed an unused copy of the catalog reader.
