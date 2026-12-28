# Model card: wallet · wallet-credit@2026.11

Owner: S04 (legacy scoring), issue #524. This card describes the live legacy wallet model as it is. It changes no weight, band or value. Those are frozen by #180 and change only through a new model version (`docs/models/change-control.md`).

## Coverage
EVM wallet addresses (`0x` followed by 40 hex characters), subject type `wallet`, registry class label `_wallet`. Registry version `wallet-credit@2026.11`. It was live before the [readiness review](/methodology/#readiness-review) existed, so it did not go through it.

Served by:
- `GET /api/wallet-score`;
- `POST /api/health-score`, which uses the same calculation.

Stored rows carry `model: "2026.11"`. The public badge, share card and share page read stored rows.

## Question and quantity
How much on-chain evidence of careful use of credit, liquidity and governance does this address show right now, on a fixed rule-based index? Quantity: `wallet_creditworthiness`, an integer from 300 to 850. It is an index of observed on-chain behaviour, not an estimate of anything that will happen.

## Direction, horizon and bands
`higher_is_more_creditworthy`. Horizon `point_in_time`: the scan reads the chain once and does not project forward. The score is `clamp(300, round(300 + Hs/100 × 550) + adjustments, 850)`.

Bands are inclusive floors with no hysteresis, defined once for every page:

| Band | Floor |
| :--- | ---: |
| `excellent` | 720 |
| `good` | 660 |
| `fair` | 580 |
| `poor` | 300 |

## Dimensions and features
Five pillars, each 0 to 100, weighted into `Hs`:

| Pillar | Weight |
| :--- | ---: |
| `loan_reliability` | 0.35 |
| `portfolio_health` | 0.25 |
| `liquidity_provision` | 0.15 |
| `governance` | 0.10 |
| `account_age` | 0.15 |

**Pillar inputs:**
- `loan_reliability`: the lowest health factor across Aave V3, Spark, Compound V3 and Morpho Blue positions.
- `portfolio_health`: priced holdings, concentration and size.
- `liquidity_provision`: the USD value of live Uniswap V3 positions, or a count where valuation is not possible.
- `governance`: Snapshot votes and spaces.
- `account_age`: the oldest first transaction across Tier 1 chains. When some of them were not read, it is a lower bound, and the rationale names them.

**Adjustments:** four, each listed in the payload when it fires:
- `aave_safe_lender` +50;
- `multichain_user` +30;
- `over_concentrated` −50;
- `liquidation_risk` −150.

**Exact thresholds:** every pillar ladder and adjustment threshold is tested just below, at and just above each boundary under this version. The plain-language rules are in the methodology: [the five pillars](/methodology/#the-five-pillars), [adjustments](/methodology/#adjustments) and [bands](/methodology/#bands).

## Required and optional inputs
**Required:** a scored result needs at least one data source to answer.
- If no source answers, or no footprint is found but the balances could not be read on any chain, the result is `scored: false` with `reason: "data_unavailable"`.
- If sources answer and the wallet has no footprint, the result is `scored: false` with `reason: "no_onchain_history"`.

**Optional, pillar by pillar:** a pillar whose source did not answer is `real: false` and contributes a neutral 50. Its weight is excluded from `coverage`, the share of weight backed by observed data, returned with every score.

**Not stored:** a score computed while any input failed (`inputs_failed`) is returned labelled `partial`, but it is not stored. For the account age, a Tier 1 chain that gave no answer is such an input unless the pillar is already at 100, which no older date could raise. A chain that the explorer's plan leaves out counts only while no date is known.

## Intended use
Reading which on-chain behaviours of one address the index observed: lending health, holdings, liquidity provision, governance participation and age.
- Use it together with its pillars, coverage, adjustments and model version.
- Compare it only with other scores of the same model version.

## Uses it must not be put to
- **Not a probability:** not a probability of default, repayment or loss.
- **Not repayment capacity:** it does not measure income, off-chain assets, debts elsewhere or willingness to repay.
- **Not identity:** it describes an address, not a person. One person may hold many addresses, and one address may be controlled by many people.
- **Not protocol or portfolio risk:** it says nothing about the safety of the protocols a wallet uses or of the assets it holds. Those are separate quantities with separate scales.
- **Not a decision on its own:** do not use it as the sole basis for lending, eligibility, pricing or any decision about a person.
- **Not advice:** it is not financial advice. It is not comparable with the Protocol Safety Score or with asset risk ratings.

## Exclusions
- **Malformed address:** an address that is not a well-formed EVM address is refused with HTTP 400 and no score.
- **No footprint (`no_onchain_history`):** a wallet with no footprint on the covered chains is unscored. It is not scored low.
- **Total outage (`data_unavailable`):** a wallet whose every source failed, or whose balances could not be read at all while nothing else was found, is unscored, and no row is written.
- **Uncovered activity:** activity only on protocols or chains outside the fixed list earns a neutral 50 on that pillar, with `real: false`. It is not credited. The [limitations of the wallet score](/methodology/#wallet-score-limitations) list the protocols and chains.

## Known limitations and failure modes
- **Fixed protocol list:** lending outside the four listed protocols reads as neutral, not as evidence.
- **Morpho Blue:** positions are discovered from borrow history on Ethereum only, and at most eight markets are read.
- **Account age:** reads Tier 1 chains only, and on a chain that was not read the wallet may have an older transaction.
- **LP valuation:** needs a batch RPC endpoint. Without one, the pillar counts positions instead, and its rationale says so.
- **Price feeds:** prices come from third-party feeds. When every price tier fails, holdings are unpriced and portfolio health is `real: false`.
- **Point in time:** a health factor can change within one block of the scan.
- **No Sybil resistance.**
- **Sub-threshold boundary:** at a largest-holding share just above 80%, the pillar bands the exact share, while the −50 adjustment compares the share rounded to three decimals. Changing it would need a new model version.
- **Rows without a model id:** stored rows written before versioning, or by the retired legacy writer, carry no model id. An old stored result in which nothing was observed is not shown as a current score. Other old results are still read when they are a wallet's newest row.

## Fixture summary
This is a legacy model outside the gate, so it has no gate `fixtures` artifact. Its fixtures are repository suites, run by `npm test`. On main `2bef7707`:

| Suite | What it checks | Result |
| :--- | :--- | :--- |
| `test/score.mjs` | pillar and composite cases | 168/168 |
| `test/score-boundaries.mjs` | every threshold just below, at and above it, for this version | 219/219 |
| `scripts/score-mutants.mjs` | one-token changes | 65 of 65 detected |
| `test/unavailable-inputs.mjs` | abstention cases | 97/97 |
| `test/api-legacy-shapes.mjs` | frozen payload shape | 46/46 |

## Validation status
Not yet validated against outcomes. The pillar weights, ladders, adjustments and band floors are rules chosen by design. They were not fitted to, or tested against, any record of defaults, liquidations, repayments or losses, and no such study has been run for this model. The score is a rule-based index of observed on-chain behaviour. It does not state a probability of default, loss or exploit.

## Change history
- `2026.11`: Morpho Blue joined the loan-reliability pillar.
- `2026.10`: liquidity provision changed from counting positions to valuing them in USD.
- `2026.09`: account age became multichain, and liquidity provision counts only live positions.
- `2026.08`: the first versioned model, with five pillars.

Rows from before `2026.08` carry no version. What changed in each version is told in [model versioning](/methodology/#model-versioning). This card was added on 2026-12-14. It describes the version above and does not change it.

## For maintainers
- The registry holds this version with `outside_gate: 1`. The quantity is defined in `docs/data-contracts/quantities.md`.
- Weights and bands are `PILLAR_WEIGHTS` and `BANDS` in `worker/lib/score.js`. Every threshold is pinned in `test/fixtures/score-boundaries.json`; the boundary at 80% is pinned as is in `docs/models/change-control.md`.
- `POST /api/health-score` has used this engine since #173. A score with a failed input is not stored since #124.
- Rows without a model id are classified in `docs/legacy-row-options.md` (#590). What current-score readers do with them is decision 7 (resolved) in `docs/data-status.md`.
- Outcome validation is #118 and #248. This card was added by #524.
