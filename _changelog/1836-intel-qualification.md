## Unreleased — Internal intelligence: independent qualification and a random-history suite (#1836, #1070 to #1098, #1166)

- `docs/verification/2026-12-27-int-independent-qualification.md` checks 29 issues criterion by criterion on `main`, offline and on synthetic data. A second round tests the fixes of #1843. It is not a review by a person.
- `test/intel-random-histories.mjs` draws random histories for the identity crosswalk, the rights ledger and the queue processor. It is registered as `deferred`.
- No product code changes.
