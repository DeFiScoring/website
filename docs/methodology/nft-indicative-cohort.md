# NFT indicative cohort (#172)

Status: draft. It describes what `nftRow` and `nftIndicativeCohort` in `worker/lib/cohort-transforms.js` do today. Two values are still open: the floor budget, which is set after baseline measurement, and the owner's confirmation of the eligible-supply rule. Nothing here is published or served.

## What the figure is

**Indicative value = floor price × eligible supply.** Every row and every cohort response carries the label `indicative`. The value uses the measure `nft_indicative_value` and is never stored under a capitalization key.

`rankCohort` rejects a row of any other measure, so the figure cannot be added to a fungible total, and a fungible row cannot enter this cohort. The figure is an ask-based upper reference. It is not realizable value and not a market cap.

The cohort is collection-level. A collection figure does not describe any single token. A wallet holding is shown as *count × collection figure*, with that label (`holdingsFigure` in `worker/lib/class-nft.js`).

## Eligible supply

Eligible supply is stored as the supply definition `nft_eligible`, with its source and observation time. Every computed row returns the definition it used.

- **Counted:** tokens of the resolved collection (contract, and token range where one contract hosts several collections) that exist at the observation time.
- **Removed:** burned tokens, meaning tokens sent to the zero address or destroyed by the contract's burn function.
- **Removed where evidenced:** permanently locked tokens, meaning tokens held by a contract that cannot transfer them out, shown by its code or by a dated document. A lock that can be undone is not permanent.
- **Still counted:** tokens held in marketplace escrow, staking or bridge contracts. They exist and can return to circulation. *(Proposed, owner to confirm.)* Holder concentration (#192) leaves these contracts out of its own denominator, so the two denominators differ on purpose.
- Two collections that share one contract are two subjects, each with its own eligible supply.
- A missing, unavailable or zero eligible supply gives `no-eligible-supply`. The floor is kept as evidence. There is no value and no rank.

## Floor, sales and bids

- **Floor:** marketplace or source, currency or quote asset, and observation time. A floor quoted in another asset is converted to USD through a dated price observation of that asset. A missing floor is `no-floor`. An unavailable source is `unavailable`. Neither is ever zero.
- **Stale rule:** a floor older than its budget gives `stale-floor`. Value and rank are withheld, and the last floor is kept as dated history. **The budget is unset** until baseline measurement, and while it is unset nothing is ranked.
- **Executed sales:** count and volume over the stated window, with source and time. They are shown beside the value and never change it. The wash-trading flag is reserved and stays `null` until #113 fills it.
- **Bid depth:** the value and quantity of executable bids at stated levels (fractions of the floor), plus how many floor-priced sales the book could absorb. A book with more floor bids than eligible items is flagged, not capped.
- A sales or bid part that is missing, stale, in another unit or malformed makes the row `partial`, and names the missing part.

## Where the parts are served

Each row of `GET /api/v1/rankings/nft` and each collection's capitalization detail carry `executed_sales` and `bid_depth` beside `indicative_value`. The floor and the eligible supply are the detail's `price` and `supply`. A snapshot stores the sales and bids it was published with (`inputs.nft`, built by `nftEvidence()` in `worker/lib/cohort-transforms.js`), so they never change for that snapshot. The same record names the sources of the floor and the eligible supply. The indicative value is served only while both may be published.

A part that is missing has a `status` and a `reason` and no figure. `not-recorded` means that the snapshot stored nothing for it. Under a licence restriction the status is `withheld`, so that a zero is not given away.

## Inclusion and exclusion

Collections enter only through the inclusion policy (#153), with identity resolved to a contract. Each excluded collection is listed with its reason. It also shows its review state: `unreviewed` when nobody has reviewed it by the snapshot, or when the review has no date. Excluded collections sit outside the denominator. Rows that are withheld or excluded are counted in the coverage remainder by reason (#167).

## Sources

- #172 (scope, states and fixtures) and #192 (collection versus token, wash sensitivity).
- `docs/methodology/cohort-transforms.md` (shared cohort rules).
- `docs/validation/class-evidence/2026-12-16.md` (residual checks 19–33).
