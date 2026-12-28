# What each class still needs, 2026-12-27

For #113, #182 and #186. It follows the [class report of 2026-12-26](2026-12-26.md) and lists only what is missing. The source is the [evidence manifest](../../models/evidence-manifest.json), which now covers NFT collections and derivative positions too.

**No class is ready.** Every input has three open blockers: a licence or access record (#195), a freshness budget (#146) and a collector (#182). A class can rate a real subject only when all of its required inputs are present, licensed and fresh.

## Classes with a source-input contract

| Class | Inputs | Need a market or venue licence | Technical work still open |
| --- | --- | --- | --- |
| Native crypto assets (#187) | 7 | Ladder depth, drawdown | Merging operators under common control needs an ownership record. |
| Protocol tokens (#188) | 8 | Ladder depth, protocol-owned liquidity | None in the evaluator. An undisclosed unlock cannot be seen. |
| Stablecoins (#189) | 7 | Venue prices | The class does not read the redemption-by-amount-and-time model in `reserve-ladder.js`. Adding it changes the method, so #189 must decide it. |
| Real-world assets (#190) | 8 | None. Each document needs access terms. | Secondary-market liquidity is not a dimension. |
| NFT collections (#192) | 6 | Executed sales, bids | Wash trading spread over many wallets, or with free transfers between the sales, is not caught. |
| Derivative positions (#191): savings and vault receipts, liquid staking, pool positions, bridged assets | 8, of which a position needs 3 to 5 by type | Discount series (not for pool positions) | Concentrated pool ranges are read in the fixture ledger, not in the class. |

A derivative position also needs a rating for every asset under it. It cannot become ready before the class of that asset.

## Exposures without one

| Exposure | Why | What would start it |
| --- | --- | --- |
| Lending (#505, #790, #795) | No registered class version. The reference simulations take stated positions. | Position data with publication rights, then a class card |
| Synthetic exposures (#771) | Perpetuals and options are outside the class model by decision. | A decision to cover them, with funding and settlement records |
| Network infrastructure (#514) | A descriptive profile, not a class rating. Its facts have their own contract, in review. | Reviewed terms for each public dataset |

## Independent recalculation

| Class | Covered by a second implementation | Tested only by its own suite |
| --- | --- | --- |
| Native, protocol token, stablecoin, NFT, derivative | The calculations in [oracles.md](../../models/oracles.md) | How features become a dimension state |
| Real-world assets | NAV age; attestation, settlement, gate, role, review and confidence figures | Claim type, source order, counterevidence, second reviewer |

These checks were written by agents, on synthetic values. They show that the code follows its documents. They are not a validation by a separate person (#527), and they are not evidence of performance (#118).

## Datasets over time

No class has a dataset of real outcomes. Until one exists, stress sizes and thresholds cannot be calibrated, and every threshold stays unset. The order is: licence, collector, history of at least the class's window, labelled outcomes by two reviewers (#249), then calibration (#118).
