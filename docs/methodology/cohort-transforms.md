# Cohort transforms: RWA and NFT valuation bases, coverage and evidence safety

This note covers rules version `COHORT_TRANSFORMS_VERSION` 1.0.0, implemented in `worker/lib/cohort-transforms.js` (#171, #172). It describes only what the pure transforms do. It does not define the real-world-asset frameworks referenced in #171, and it does not set any budget or threshold value: the tests use fixture budgets until a baseline is measured.

## One cohort, one valuation basis

Each cohort ranks exactly one measure:

| Cohort | Measure | Meaning in this transform |
|---|---|---|
| `rwa-distributed` | `rwa_distributed` | chain-observed token supply × price; curated figures are refused |
| `rwa-represented` | `rwa_represented` | value the token states it represents, with evidence |
| `rwa-nav` | `rwa_nav` | net asset value with its valuation date, withheld when older than the NAV budget |
| `nft-indicative` | `nft_indicative_value` | floor × eligible supply, always labelled *indicative* |

A row with any other measure makes `rankCohort` throw. That includes `circulating_market_cap` and `fully_diluted_valuation`, which stay with the fungible snapshot (#165). Market cap and FDV are therefore never mixed into, or compared within, these cohorts. Distributed, represented and NAV values for the same asset appear only side by side, in the divergence block. That block is a comparison, not a total.

## Coverage (aligned with #167)

- **Denominator:** the eligible rows, meaning ranked plus withheld.
- **`catalogued`:** eligible plus excluded rows (`excluded-spam`, `identity-unresolved`).
- **`not-applicable` rows** (a measure the asset does not have) count in neither.
- **`remainder`:** counts every non-ranked row by `status:reason`, so each reason for being excluded or unranked is visible.
- **Ratios** (`ratio`, `cataloguedRatio`, the reference ratio) are floored to 6 dp, so coverage is never overstated by rounding.
- **Reference states:**
  - `computed`;
  - `not-available`: no reference, a reference without a source or date, a reference in another measure, or a non-positive reference;
  - `partial-reference`: the reference is stated as partial, or is smaller than the ranked sum (the ratio is shown and may exceed 1);
  - `stale-reference`: older than `referenceBudgetMs`;
  - `not-applicable`: empty cohort.
- **Precedence:** partial-reference wins over stale-reference, as in #167.

An independent oracle for these definitions is in `test/coverage-oracle.mjs`.

## NFT: floor, sales and bids

- **The floor is the only input to the indicative value.**
  - A floor older than the budget gives `stale-floor`, with the dated floor kept as history.
  - A recent sale never refreshes or replaces a stale floor.
  - A floor quoted in a crypto asset is converted with a dated price observation of that asset. When none is available, or it is not contemporaneous with the floor, the row is withheld.
- **Sales and bids are evidence beside the value; they never change it.** Each one is used only when:
  - it is fresh against the floor budget (otherwise `stale`);
  - it is in the floor's unit (otherwise `unit-mismatch`); a bid book with no stated unit is read as quoted like the floor, and is converted with the same quote price;
  - it is well-formed: decimal prices and whole quantities (otherwise `rejected-input`, never an exception).

  If either one is unusable, the row is `partial`, and `missing` names which one.
- **`sales.averageToFloor`** is volume ÷ count ÷ floor, in USD at the floor time. It is reported with no threshold; flagging manipulation belongs to #113.
- **Bid depth** is reported at fractions of the floor (`DEFAULT_BID_LEVELS` 1, 0.9 and 0.8; these are display levels, not risk thresholds).
  - `absorbableFloorSales` is the number of bids at or above the floor.
  - `exceedsEligibleSupply` flags a book with more floor bids than items. That number is shown, not capped.

## Not claimed

Every figure in the tests is synthetic. Nothing here is live coverage, a merged result or a deployed one.
