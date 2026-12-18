# S2 #802 and S3 #803 validation record

Branch `claude/gallant-clarke-365o9k-risk`. All fixtures are synthetic.

| Check | Command | Result |
|---|---|---|
| Usage projection, retention, experiments | `node test/risk-review-telemetry.mjs` | 17/17 |
| Two-consumer reconstruction | `node test/risk-reconstruction.mjs` | 40/40, zero critical mismatches |

## Not done here (owner-only)
- #802: the production event stream needs a migration slot, an S03 binding and an owner retention decision. This record covers the pure projection only; no production telemetry was added.
- #803: the acceptance criteria require that an independent reviewer, not the author, write or sign off at least one consumer. Both consumers here were written by the same session, so the sign-off is **blocked for the owner**. Steps: give a reviewer `validation/reconstruction/contract.md` and the fixtures only, have them write or audit a consumer, then run `node test/risk-reconstruction.mjs` and record the result.

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Since the first record.**
  - #802: holdings cannot ride in `scope_hash`, `manifest_items` or `at`. ENS, Bitcoin and base58 addresses are refused, and the projection folds only contract-valid events. The suite passes 20/20.
  - #803: the contract fixes a delivery order. Both consumers reconstruct the same current revisions in all 120 delivery orders and keep the withdrawn history. The suite passes 41/41.
- **Limitations.**
  - #802 ships the pure projection only. The production event stream needs a migration slot and an S03 binding.
  - #803: both consumers were written by this session.
- **Unverified.**
  - No retrieval has been measured on real usage.
  - Independence for #803 needs a consumer written by someone else, from `validation/reconstruction/contract.md` alone.
