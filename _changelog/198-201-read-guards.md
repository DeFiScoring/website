## Unreleased — Cached cohorts checked against the pointer; read-only feed probes (#198, #201)

- `readCachedCohort` (`worker/lib/cohorts.js`) uses a KV copy only when it is
  the pointer's promoted, non-withdrawn cohort; a superseded copy under the fixed
  key, a late cache warmer or unreadable bytes are refused and the store answers.
  `selectServed` answers a withdrawn publication with explicit unavailability.
  `envelopeGet` takes an optional expected publication and returns `not_current`
  for any other.
- The source monitor refuses any probe that is not a read (GET/HEAD, or POST
  JSON-RPC with only read methods) before sending a request.
