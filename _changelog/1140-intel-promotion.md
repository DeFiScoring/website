## Unreleased — Internal intelligence: comparative promotion and rollback (#1140)

- `tools/intel/experience/promotion.mjs` (contract `tools/intel/contracts/promotion.v1.json`)
  decides whether an experience generation or model adapter may replace the entry in force. It
  blocks on regressed, unmeasured or revoked evidence, failed or missing gates, negative tests and
  regression fixtures, and on a missing, stale or non-independent approval.
- While the qualification contract is provisional a decision is a rehearsal at most. Promotions go
  to an append-only, hash-chained log; a revocation rolls back to the last eligible generation or
  the baseline.
- Internal tooling only; nothing is deployed, trained or published.
- `tools/intel/experience/evidence-adapter.mjs` turns real INT-067, INT-064, INT-066 and INT-040 results into promotion evidence. Revoking a source report now makes its evidence ineligible.
- An effective promotion looks for INT-064's own status word, `accepted`. It looked for `qualified`, which that contract never uses, so no promotion could have become effective. The contract is still provisional, so none is today.
- A comparison with too many excluded tasks is refused. Revoking a run, cohort or gate evidence behind a report blocks or undoes the promotion. Qualification evidence counts only for the installed contract, and the regression fixtures are read from the library, not from the caller.
- An approval must be newer than the evidence it covers and cannot be used again after a rollback.
- Only the installed qualification contract can make a promotion eligible; with any other one the result is a rehearsal.
