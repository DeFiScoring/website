# Data contract: freshness budgets and evaluation

Owner: #146 (parent #109). Module: `worker/lib/freshness.js` (registry version `1`). Tests: `test/freshness.mjs`.

## Evaluation

`freshness(dataset, asOf, now)` is the **only** place the thresholds are compared; a test fails if another worker file reads them.

| Result | Rule | #119 status | Usable in scores/ranks |
|---|---|---|---|
| `fresh` | age ≤ `stale_after` | (value keeps its own status) | yes |
| `stale` | `stale_after` < age < `withhold_after` | `stale` | yes, labelled |
| `expired` | age ≥ `withhold_after` | `unavailable` | no; last as-of shown |
| `unknown-age` | no parsable `as_of` | `unavailable` | no |
| `invalid-age` | `as_of` more than 5 min in the future | `unavailable` | no |
| *budget-unset* | dataset has no registry row | — | throws (fails CI) |

The freshness budget is inclusive (owner decision on #759, 2026-12-16): a value
exactly at `stale_after` is still fresh. The withhold limit is unchanged: at
`withhold_after` a value is expired.

`as_of` is accepted as unix ms, a `Date`, or an ISO-8601 string, and is returned as ISO-8601. A cached value is judged by the `as_of` it carries, not by the cache TTL.

## Registry (provisional)

No budget has been measured and approved yet. Every row is `approved: false`, and evaluations report `budget: "provisional"` until the baseline report attached to #146 is approved by the owner. The provisional numbers come from existing code constants, cited per row:

| Dataset | Owner job (issue) | Cadence | Stale after | Withhold after | Approved | Basis |
|---|---|---|---|---|---|---|
| `wallet_score` | rescore (#143) | 20 h | 2 d | 14 d | no — provisional | RESCORE_MIN_AGE_HOURS default 20 h (worker/handlers/rescore.js); stale after two missed cycles |
| `price_observation` | request-time (prices.js) (#160) | 1 min | 15 min | 6 h | no — provisional | PRICE_TTL 60 s (worker/lib/prices.js) |
| `supply_observation` | asset-ingestion (#144) | 1 d | 2 d | 7 d | no — provisional | no ingestion job yet (#144); daily cadence assumed |
| `protocol_catalog` | request-time (protocols.js) (#116) | 1 h | 6 h | 3 d | no — provisional | CATALOG_CACHE_TTL 3600 s (worker/lib/protocols.js) |
| `governance_votes` | request-time (score.js Snapshot read) (#119) | 1 d | 3 d | 14 d | no — provisional | read per scan; daily is the re-score cadence |
| `sanctions_list` | sanctions-refresh (#116) | 1 d | 2 d | 7 d | no — provisional | daily 03:17 cron; sanctions.js status reads this row (exactly 48 h is fresh; inclusive budget, #759) |
| `provider_listing` | reconcile-registry (#154) | 1 d | 2 d | 7 d | no — provisional | daily 03:17 cron (worker/index.js); stale after two missed runs |
| `nft_floor` | request-time (nft.js) (#141) | 5 min | 1 h | 1 d | no — provisional | NFT_CACHE_TTL 300 s (worker/lib/nft.js) |
| `rwa_dossier_review` | manual review (#120) | 90 d | 120 d | 365 d | no — provisional | curated dossier reviewed_at (test/rwa-provenance.mjs); quarterly review assumed |
## Wired

Sanctions screening status (`worker/lib/sanctions.js`) reads the `sanctions_list` registry row instead of its own 48 h constant (stale is anything not `fresh`; since the #759 decision the budget is inclusive, so exactly 48 h is fresh and anything older is stale), and `GET /api/admin/health` carries an additive `freshness` array from `freshnessReport()`, worst first (DeFiScoring/website#146).

## Not yet wired

Adding `as_of` and `freshness` to API responses, excluding expired inputs from the wallet score, and the coverage-loss alert hook (#116) are follow-ups. They edit handlers and `api.md`, which are shared with other lanes.
