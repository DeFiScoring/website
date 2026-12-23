## Unreleased — /api/v1 reads: dated lifecycle, name and address lookup, ranking filters, crosswalk coverage (#152, #154, #157, #166, #170)

- **Fix.** `GET /api/v1/assets` and `/assets/{id}` reported an asset's current lifecycle for every `as_of`, so an asset read `delisted` for dates before its delisting. Both now give the state that held at `as_of`, as known at `known_at`. The `corrections` marker follows `known_at` too.
- `GET /api/v1/resolve` also takes `?name=` (assets, collections, entities and protocols) and `?address=` without a chain. Several matches are `ambiguous`; none is preferred.
- `GET /api/v1/rankings/{cohort}` takes `class=`, `backing=` (stablecoins) and `chain=`. Filters select rows and never change a rank. They use the labels known when the snapshot was published.
- `GET /api/v1/coverage?scope=crosswalk` serves the per-provider, per-chain mapping counts.

The list read makes 7 D1 statements at any catalogue size (6 before). No migration, no new route path.
