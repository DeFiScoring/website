## Unreleased — Publication authority on cached and conditional reads (#754)

- `respond()` in `worker/lib/read-envelope.js` takes an optional authority
  verdict: a read that does not endorse the package is never a 304 and is
  `no-store`; a private variant is never shared-cacheable. Callers that pass
  nothing are unchanged.
- `worker/lib/reliability/publication-authority.js` 1.1.0 adds cache-warmer and
  negative-cache handling, expiry, restored-selector and historical-permission
  denials, and a committed redacted verdict table (synthetic P01–P10).
