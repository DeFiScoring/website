# Model card: nft_collection · nft-collection-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #192. Consumers owned elsewhere are listed below.
- Collection identity is owned by the registry (#110).
- Sales and bid data rights are owned by #114.
- The NFT cohort and indicative capitalization are owned by #111.
- The wallet NFT reader and the unavailable-versus-zero fix are owned by #106.
- Ranking is owned by Session 04.
- The public evidence view (#222) is owned by Session 06.
- Outcome validation (#118) is owned by Session 10.

## Coverage
The subject is a **collection**. A rating here is collection-level. It does not describe the value or risk of any individual token. Traits, rarity and individual valuation are outside the model. Every output carries the statement "Collection-level. It does not describe the value or risk of any individual token." A wallet holding is shown as count × an indicative collection figure, labelled "Indicative, collection-level".

This card covers non-fungible (`erc721`) and semi-fungible (`erc1155`) collections with a canonical registry collection id. The registry class label is `nft_collection` and the registry version is `nft-collection-risk@0.1.0-draft`.

This version is a draft. No threshold is set, so the version abstains with `class_model_not_ready` until the thresholds are measured and the [readiness review](/methodology/#readiness-review) has passed.

The floor prices shown with a wallet's NFTs are not inputs. They are asking prices, and not every source gives one.

## Question and quantity
How severe is the evidence that a holder of items in this collection could not exit at a price near recent genuine trades? The evidence can be:
- thin or artificial trading;
- concentrated ownership;
- shallow executable bids;
- metadata that its controllers can change.

The question is asked over the horizon. The quantity is `risk_severity`, from 0 to 100.

## Direction, horizon and bands
- **Direction:** `higher_is_more_risk`.
- **Horizon:** `P90D`.
- **Bands:** the shared reference bands: severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20 and low ≥ 0.
- **Aggregation:** worst-of over the four dimensions.

Cut-offs and hysteresis have no effective date until they are measured.

## Dimensions and features
Four dimensions, mapped to the common dimension keys. Fungible-token dimensions (`peg_stability`, `reserve_backing`, `supply_unlocks`) are `not_applicable` and are not scored.

**sales_activity** (common key `liquidity`). Executed trades in the window, computed twice: raw, and after the published wash filters.

| Filter | What it flags |
|---|---|
| `self_trade` | Buyer is the seller. |
| `circular_flow` | A token goes A → B and later B → A, or returns to its first seller through a chain of at most `wash.circle_max_sales` sales. Every leg is flagged. |
| `reward_venue` | The trade is on a listed reward-farming venue. |
| `zero_fee` | A zero fee at or above a price floor. |

Count, volume, median price, tokens traded, share of supply traded and last sale are all published raw and filtered, with the gap. Each series carries its own provenance: the raw series names its source, as-of and record count (after de-duplication); the filtered series is marked as derived from the raw one and names the filters, their parameter values and how many trades they removed. It claims no source of its own.
- **Gap rules:** a gap above the withhold limit is `wash_sensitive` and withholds. A gap above the lower limit lowers confidence by one step.
- **No sales:** a collection with trading history but no sale in the window is `observed_none`, with a dated statement and a severity that is never favourable.
- **Severity** is the shortfall of the share of supply traded (filtered) against the healthy share, and time since the last filtered sale.

**ownership_concentration** (common key `concentration`). The largest holder's share and the count of unique holders, with marketplace escrow, staking and bridge contracts excluded. No countable holder is unavailable, never zero concentration. One holder reported with two different counts, or as both excluded and countable, is `conflicting` (`holder_counts_disagree`) and gives no share. Holder data that does not cover the supply reports `supply_coverage` and `items_unseen`, lowers confidence (`holder_coverage_partial`), and scores the upper bound (`top_share_upper_bound`: every unseen item held by one holder), never the seen-only share. A sample rather than a census (`method: sample`) also lowers confidence (`holder_sample_not_census`).

**bid_depth** (common key `liquidity`). Executable collection bids walked best first, reported at no fewer than three quantities: the value and average price obtainable for each. Each estimate states its size (one row per quantity), its observation time and age (`observed_at`, `age_seconds`), and how the book was observed (`order_book_snapshot` or `marketplace_offers_api`). Any other method, or none, is published as null and lowers confidence (`bid_depth_method_unstated`). An offer on one token, on a trait, or with an item scope is a token-level observation: it is excluded from collection depth and counted as `item_bids_excluded`.
- A quantity beyond depth is `insufficient_depth`.
- **Severity** is the discount of the average bid at the reference quantity to the filtered median sale, or maximum severity when the reference quantity cannot be filled.
- No executable bid is `observed_none`, dated, and never favourable.
- **The ask floor is never substituted for a bid.**

**metadata_mutability** (common key `governance`). Storage (`onchain`, `content_addressed` or `mutable_host`), the controller of metadata or reveal (`none`, `eoa`, `multisig` or `timelock`), and contract upgradeability.
- A mutable host with any controller takes the controlled-mutable severity.
- An EOA-upgradeable contract takes the EOA severity.

**Display only, never read for severity:**
- The **ask floor** comes per source with its as-of and the label "Indicative, collection-level ask floor".
  - A floor older than its maximum age is labelled stale.
  - A provider floor of 0 while executed sales exist is `unavailable` from that source, never an observed zero.
- **Indicative capitalization** is not read.
- **Marketplace verification** is recorded as one source's opinion (`source_opinion`), never as identity.

- **Incomplete records:** a holder without a readable count, or a collection bid without a price or size, makes the dimension `insufficient`; it is never dropped. A second sales source that cannot be read, or an unstated upgrade right, lowers confidence one step and is noted.

## Required and optional inputs
**Required:** all four dimensions. These outcomes withhold the overall rating:

| Input condition | Result |
|---|---|
| Unknown sales, supply, holders, bids or metadata controller | `required_dimension_insufficient` |
| A wash-sensitive sales feature | `required_dimension_insufficient` |
| Stale inputs | `input_stale` |
| Sales sources disagreeing beyond the limit | `sources_in_conflict` |

Unknown inputs are never a neutral default. **Optional:** none in this version.

## Intended use
Comparing collections on the evidence a holder relies on to exit:
- genuine executed trading, with the wash-filter gap shown;
- who holds the supply;
- what bids would actually pay at stated quantities;
- whether the content can be changed under the holder.

Confidence and abstention reasons are shown alongside.

## Uses it must not be put to
- Not a valuation of a collection or of any token, and not a price view.
- Not a statement about any individual token, trait or rarity.
- Not advice to hold, buy, sell or list.
- An ask floor or indicative figure must not be presented as an executed or obtainable value.
- Not to be read without its confidence, its abstention reasons and its collection-level statement.

## Exclusions
- `identity_unresolved`: no canonical registry collection id. A marketplace verification flag alone is not identity.
- `spam_or_lookalike`: spam, or a look-alike sharing a name or image with another collection.
- `routed_to_derivative_model`: position NFTs that are financial receipts, such as concentrated-liquidity positions, which go to the derivative position model.
- `not_a_collection`: a fungible standard routed here.
- `non_transferable`: soulbound or otherwise non-transferable tokens.
- `inactive_below_minimum`: below the published lifetime minimum of executed trades.

Each exclusion carries its review state. With no dated review by the evaluation time it is `unreviewed`, never confirmed.

## Known limitations and failure modes
- The wash filters are heuristics. A circle longer than the limit, one that includes a free transfer between two of its addresses, and wash trading spread across many wallets are not caught. A genuine seller who later buys the same token back is flagged. The gap is a lower bound on artificial volume.
- Trait bids are not included in depth. A collection whose liquidity sits in trait bids reads as shallower than it is.
- Concentration uses the largest holder's share only. Clusters of wallets under one owner are not merged.
- Executed-sales and bid data may need a licensed source. No source is assumed, and none is connected yet.
- Thresholds are unmeasured. Every number in the fixtures is synthetic.

## Fixture summary
The fixtures are synthetic collections in `test/fixtures/class-nft/collections.mjs`; none describes a real collection, marketplace or holder. Results come from `test/class-nft.mjs`. `behaviour` covers the issue's own cases (wash pair, ask-only collection, stale floor, one dominant holder, mutable metadata, zero floor beside sales, thin bids) and is not part of the #186 tally.

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 3 | 3 | 0 |
| missing_required_input | 2 | 2 | 0 |
| stale_input | 1 | 1 | 0 |
| conflicting_sources | 1 | 1 | 0 |
| excluded_structure | 2 | 2 | 0 |
| mislabelled_class | 2 | 2 | 0 |
| adversarial_lookalike | 2 | 2 | 0 |
| behaviour | 7 | 7 | 0 |

The wash fixture's volumes match the hand-computed figures exactly: raw 1,120 and filtered 120.

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results.

Implementation check, not validation: the bid depth, the holder concentration and the wash filters are recomputed by an independent second implementation, written from the same definitions.

## Change history
- 0.1.0-draft (2026-12-10): first slice. Raw and filtered sales, bid depth at three quantities, concentration with escrow excluded, metadata mutability, floor provenance, collection-versus-token boundary and the documents for the readiness review. No threshold set. No reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status names the second implementation of the calculations.
- 2026-12-23 (0.1.0-draft, behaviour fix): an excluded collection carries its review state. Thresholds stay unset; no output was published.
- 2026-12-23 (0.1.0-draft, owner decision): one holder with two counts is `conflicting` and gives no share. Thresholds stay unset; no output was published.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.
- 2026-12-27 (0.1.0-draft): the circular-flow filter follows a token through more than two addresses, up to a new limit on the number of sales. The limit is unset; no output was published.

## For maintainers
- Class issue #192. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every threshold is null in `docs/models/classes/nft/params.draft.json`. The limit on the length of a circle is `wash.circle_max_sales`.
- The wallet reader's "floor" values in `worker/lib/nft.js` are asking prices from two of its three sources, and null from the third.
- Indicative capitalization is #111, data rights #114, position NFTs #191.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers `bidDepth`, `holderConcentration` and `washFilter`. Its results, including any registered divergence, are in `docs/validation/models/2026-12-18-s13-class-oracles.md`.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
