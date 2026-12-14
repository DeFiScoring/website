# Model card: wallet · wallet-health-legacy@legacy

Owner: S04 (legacy scoring), issue #524. This card describes a retired calculation so that the rows it left behind can be read correctly.

## Coverage
EVM wallet addresses, subject type `wallet`, registry class label `_wallet`. Registry version `wallet-health-legacy@legacy`, outside the class readiness gate.

**No route computes it any more.** Until #173 (PR #300, merged 2026-12-13), it was the arithmetic behind `POST /api/health-score`. Since then that route computes through `wallet-credit@2026.11`, and the old writer has no caller. The registry still lists this version as `active`; retiring it is a registry step requested from S08.

**Rows it wrote:** `health_scores` rows with the legacy signals blob and no model id. Some of these may still be the newest row for a wallet.

## Question and quantity
The same question as the wallet index: how much on-chain evidence of careful use of credit, liquidity and governance an address showed. It was answered with four Ethereum-only pillars. Quantity: `wallet_creditworthiness`, an integer from 300 to 850.

## Direction, horizon and bands
`higher_is_more_creditworthy`, horizon `point_in_time`. The score was `clamp(300, round(300 + Hs/100 × 550) + adjustments, 850)`. It was banded with the same floors as the wallet index at the time (`bandForScore` in `worker/lib/score.js`):

| Band | Floor |
| :--- | ---: |
| `excellent` | 720 |
| `good` | 660 |
| `fair` | 580 |
| `poor` | 300 |

## Dimensions and features
Four pillars, each 0 to 100, from Ethereum mainnet only:

| Pillar | Weight |
| :--- | ---: |
| `loan_reliability` | 0.4 |
| `liquidity_provision` | 0.3 |
| `governance` | 0.2 |
| `account_age` | 0.1 |

**Pillar inputs:**
- `loan_reliability`: the Aave V3 health factor.
- `liquidity_provision`: the count of Uniswap V3 position NFTs.
- `governance`: the Snapshot vote count.
- `account_age`: the first Etherscan transaction.

**Adjustments:**

| Adjustment | Delta |
| :--- | ---: |
| `votes_bonus` | 50 |
| `healthy_aave_bonus` | 100 |
| `active_liquidation_penalty` | -150 |

`votes_bonus` applied per 10 votes.

## Required and optional inputs
None were required. A source that failed gave its pillar a neutral 50 with `real: false`, and the result was still scored. That is the defect #173 and #551 removed: with every source down the route returned 575 · Poor, and an address with no footprint received 520 · Poor.

## Intended use
Reading stored rows that this calculation produced: telling them apart from current versioned scores and explaining their numbers. Their numbers are not comparable with `wallet-credit` scores.

## Uses it must not be put to
- Not a current score for any wallet.
- Not comparable with any versioned wallet score.
- Not a probability of default, repayment or loss.
- Not a measure of repayment capacity or identity.
- Not protocol or portfolio risk.
- Not advice.
- A stored row whose own signals say nothing was observed (`legacy_unobserved` in `docs/legacy-row-options.md`) carries no information about the wallet at all.

## Exclusions
- **Not covered:** chains other than Ethereum mainnet, and lending protocols other than Aave V3.
- **No abstention reasons:** this calculation produced a number for every well-formed address. That is the defect, so it has no exclusion reason codes.

## Known limitations and failure modes
- **Outage scored as a number:** an outage on every source produced 575 · Poor, which was stored and cached. This is the #551/#590 row fixed in `test/fixtures/legacy-outage-row.json`.
- **Empty wallet scored:** an address with no footprint produced 520 · Poor (#173).
- **Failed reads looked empty:** a Snapshot error body was read as zero votes.
- **Rows still read today:** stored rows from this calculation are still what the badge, share card, share page and the alert scan read when they are a wallet's newest row (decision 7 in `docs/data-status.md`; `test/legacy-row-carryover.mjs` and `test/alert-missing-data.mjs`).
- **Production count unknown:** how many such rows exist in production is not known. The read-only count query is in `docs/legacy-row-options.md`.

## Fixture summary
No route runs this calculation, so its fixtures are the recorded outputs and their readers. On main `2bef7707` plus #650:

| Suite | Result |
| :--- | :--- |
| `test/legacy-health-score.mjs` | 40/40 (the route no longer uses it) |
| `test/legacy-row-carryover.mjs` | 30/30 plus three strict expected failures for decision 7 |
| `test/legacy-row-class.mjs` | 24/24 (the rows are classified) |

## Validation status
Not yet validated against outcomes. It will not be: the calculation is retired. Its weights and adjustments were rules chosen by design, never fitted to or tested against any record of defaults, liquidations, repayments or losses. It is a rule-based index of observed on-chain behaviour. It does not state a probability of default, loss or exploit.

## Change history
- `legacy`: the four-pillar Ethereum-only calculation behind `POST /api/health-score`. It was never versioned in its payload or rows.
- Retired from serving by #173 (PR #300, merged 2026-12-13).
- This card was added 2026-12-14 (#524).
