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

## Update 2026-12-17: D1 store for #802 (slot 0055)

- **What landed.** `migrations/0055_review_projection.sql` adds `review_events` and `review_decisions`. The store is `worker/lib/risk/review-telemetry-d1.js`. The slot was claimed on #200 (comment 7811467695).
- **`review_events`** holds contract-valid events only, keyed by tenant and event id. A duplicate delivery is a no-op. The id columns accept only the opaque form, so an address or a name is refused even by a direct write; so are free-text dispositions and unknown event types.
- **`review_decisions`** is rebuilt from `review_events` by `project()` and by nothing else. The rebuild matches the pure fold and gives the same rows for reversed, one-at-a-time delivery.
- **Tenants.** Every statement is scoped by tenant. Rebuilding one tenant leaves the other untouched, and an event naming another tenant is refused.
- **Retention and deletion.** `applyRetention(tenant, { days })` has no default, because the period is an owner decision. `deleteWorkspace` removes a pseudonymous id's events and decisions. Both rebuild afterwards.
- **Tests.** `node test/risk-review-telemetry-d1.mjs` passes 23/23.
- **Still owner/S03:** binding the store to a Worker route or queue, the retention period, and any real usage measurement.
