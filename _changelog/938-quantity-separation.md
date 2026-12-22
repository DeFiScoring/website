## Unreleased — Quantity separation: symmetric compare rules and public coverage numbers inventoried (#938, #174)

- `worker/lib/quantity.js`: `market_size` and `wallet_creditworthiness` now list `coverage` under `must_not_compare_with`. The rule is now symmetric for every pair.
- `LEGACY_INVENTORY` adds three public numbers, each with `conforms: false` and a note:
  - the published snapshot item's coverage (`coverage`);
  - the `/api/v1/coverage` entity ratios (`coverage`: catalogue coverage of a cohort, never confidence or risk);
  - the cap-weighted ratio (`market_size`, meaningful only with its named reference).
- `docs/data-contracts/quantities.md` is regenerated.
- `test/quantity.mjs` adds a symmetry check and an inventory check. Both fail on the previous code. Result: 152/152.
