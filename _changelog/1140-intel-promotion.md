## Unreleased — Internal intelligence: comparative promotion and rollback (#1140)

- `tools/intel/experience/promotion.mjs` (contract `tools/intel/contracts/promotion.v1.json`)
  decides whether an experience generation or model adapter may replace the entry in force. It
  blocks on regressed, unmeasured or revoked evidence, failed or missing gates, negative tests and
  regression fixtures, and on a missing, stale or non-independent approval.
- While the qualification contract is provisional a decision is a rehearsal at most. Promotions go
  to an append-only, hash-chained log; a revocation rolls back to the last eligible generation or
  the baseline.
- Internal tooling only; nothing is deployed, trained or published.
