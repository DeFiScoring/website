# Stability and robustness invariants (#250)

Status: draft. This covers the model-level checker slice only (session 10).
Implementation: `validation/lib/invariants.js`. Tests: `test/validation-stability.mjs`. Fixture model: `validation/fixtures/stability/toy-model.mjs` (synthetic; not a class model).

Every class model version, and the #251 baselines, must pass these on recorded or synthetic data before publication. Each checker returns `{ ok, failures }` and names every violation. The test runs every checker against a broken model variant to prove that it can fail.

> Tolerances, coverage floors, hysteresis widths and response bounds are arguments **pending baseline measurement**. The values in the fixture are arbitrary. These are test scenarios, not forecasts.

## Model interface

`model(inputs, ctx)` returns `{ status: rated | partial | abstained, severity, band, reasons[], coverage, quarantined[], presentation }`.
- `inputs` are #119 value objects.
- `ctx` is `{ now, display_currency, fx, prev_band }`.

## Families

| Family | Checker | Asserts | Broken variant caught |
|---|---|---|---|
| Display currency | `checkCurrencyInvariance` | Everything except declared presentation fields (severity, band, status, reasons, coverage) hashes identically across display currencies and FX tables, and so do cohort ranks. Only `presentation` differs. | Converts an input by display FX |
| Shocks: direction and bound | `sensitivityTable` + `checkShockResponse` | For price gap, liquidity withdrawal, volatility spike and peg deviation at graded magnitudes: severity is non-decreasing, and \|Δseverity\| ≤ `max_step` × Δmagnitude | Thin depth scored "safe"; step jump on drawdown |
| Shocks: stored table | `compareSensitivity` | The table (with `table_hash`) is stored with the model version. Drift beyond `tolerance` sets `needs_review`. | Changed response |
| Hysteresis | `countBandChanges` | ≤ 1 band change for an input oscillating inside the hysteresis width around a band edge | No hysteresis (19 changes in 20 steps). The publication job itself is checked in `test/snapshot.mjs` |
| Outage, model-input level | `checkOutageFamily` + `OUTAGE_MODES` | For each input and each of timeout, error, empty, malformed, partial and conflicting: the output is never `rated`, never equals the zero-substituted rating, and has a reason naming the input | Zero substitution |
| Observed with no usable value | `checkOutageFamily` + `IMPOSSIBLE_OBSERVATIONS` | The same rules when an input says `observed` but its value is null, absent, NaN or infinite; a severity is always a finite number or null | NaN passed through; zero substitution |
| Stale quarantine | `checkStaleQuarantine` | On a controlled clock: an input is excluded exactly when age > budget (age = budget is still used) and is listed; a value with no date, an unreadable date or a future date is excluded too; coverage never rises with age; the model abstains below the coverage floor and not above it | Keeps aged inputs; treats undated values as fresh |

On the #251 baselines:
- a decision-day gap record makes the subject abstain (`unavailable` / `provider_outage`);
- depth exactly 2 days old is ranked, and 1 ms older abstains as `stale`.

## Class drafts: relational checks

`validation/lib/class-robustness.js` extends the families above to the feature functions of the class drafts. Those drafts are the stablecoin model (#189, PR #379), the RWA model (#190, PR #383) and the common dimensions (#177, PR #395), and (#621 follow-up) the native-crypto (#187), protocol-token (#188), NFT-collection (#192) and derivative-position (#191) libraries. These drafts take venue prices, dossiers and order books rather than #119 input objects, so the checks are metamorphic: transform the input in a way that must not matter, or that may only move the output one way, and compare the two outputs.

| Relation | Checker | Must hold |
|---|---|---|
| Order | `checkPermutationInvariance` | Shuffling an unordered list (venue points, evidence, bids, venues, holders, controls, observations) changes nothing. Shuffles are seeded. |
| Redelivery | `checkRedeliveryInvariance` | Duplicating an identical record changes nothing. This matches the #245 archive rule that a redelivery collapses. |
| Point in time | `checkFutureInvisible` | A record dated after the evaluation time is invisible. |
| Unit | `checkScaleInvariance` | Rescaling prices and the reference together (another quote unit) leaves unit-free outputs (bps, deviation, volatility, drawdown) unchanged, within a stated relative tolerance. |
| Monotone stress / clock | `checkMonotone` | A larger peg shock never lowers peg severity. A later clock with no new data never makes data fresher or confidence higher. |

The cases live in `validation/fixtures/class-robustness/cases.mjs`. The stablecoin, RWA and common-dimension cases use their own invented dossiers and fixture-only parameters. The native, protocol-token, NFT and derivative cases (`nativeCases`, `protocolTokenCases`, `nftCases`, `derivativeCases`) build every input from the libraries' own synthetic fixtures in `test/fixtures/class-*/`; a variant (reordered list, redelivered record, record re-dated after the evaluation time, common rescale, graded stress) is a transform of a fixture dossier, marked synthetic in a comment. No new market observation is added. `test/validation-class-robustness.mjs` first checks each relation on toy functions: one that must pass and one that must be caught. It then runs the case set for each module it finds, either in `worker/lib/` or in a directory named by `CLASS_ROBUSTNESS_MODULES`. The directory form is for pinned runs against unmerged drafts. Failures listed in `known-findings.json` print as `KNOWN`. Any other failure fails the suite. Once a known finding passes, the suite tells you to remove it from the list.

Coverage (89 relations, all holding against `worker/lib/`):

| Library | Relations | Order | Redelivery | Point in time | Unit | Monotone | Clock |
|---|---|---|---|---|---|---|---|
| Stablecoin (#189) | 10 | 2 | 1 | 4 | 1 | 1 | 1 |
| RWA (#190) | 6 | 1 | 1 | 3 | 0 | 0 | 1 |
| Common dimensions (#177) | 12 | 5, plus 1 address case | 0 | 1 | 4 | 1 | 0 |
| Native crypto (#187) | 14 | 3 | 3 | 4 | 1 | 2 | 1 |
| Protocol token (#188) | 14 | 3 | 2 | 4 | 2 | 2 | 1 |
| NFT collection (#192) | 15 | 4 | 3 | 4 | 1 | 2 | 1 |
| Derivative positions (#191) | 18 | 4 | 4 | 4 | 2 | 3 | 1 |

Unit relations re-denominate every currency figure together (ladder notionals with the reference size, trade and bid prices with fees and the zero-fee price limit, supply with every unlock amount, cohort supplies); monotone relations follow the direction each card states (halt hours, top-operator share, unlock share, treasury own-token share, top-holder share at full coverage, bid thinning, discount depth, redemption queue, loop LTV).

Status after the #621 repairs: the KNOWN register is empty. The nine findings on the first three drafts, the 22 relation findings on the four fixture-backed libraries (6 native, 5 protocol token, 4 NFT, 7 derivative: facts dated after the evaluation time were read, redelivered records were counted twice, and protocol-token supply ties and native source lists depended on input order) and the two invariant findings below are kept in `known-findings.json` under `resolved_regressions`, each with what it was and its fix, and run as named regressions. Each repair left every existing fixture output of the six libraries unchanged. The suite also fails when a KNOWN entry passes but is still listed, so no finding can stay in the register silently. Direct behaviour checks are in `test/class-stablecoin.mjs`, `test/class-rwa.mjs`, `test/common-dimensions.mjs`, `test/class-native.mjs`, `test/class-protocol-token.mjs`, `test/class-nft.mjs` and `test/class-derivative.mjs`. All results come from synthetic fixtures, not ratings.

## Class evaluators: the #250 families

Part 3 of `test/validation-class-robustness.mjs` runs `checkCurrencyInvariance`, `checkOutageFamily` and `checkStaleQuarantine` against all six class evaluators. `validation/fixtures/class-robustness/class-invariants.mjs` is the bridge: each #119 input fills one dossier field (only `observed` values; any other status leaves the field absent), and the library's own `evaluate*()` → `toDecideInput()` → `decide()` with the fixture's decide parameters gives status (rated or abstained), severity, band, reasons (`<dimension>:<state>`, so a reason names the input exactly when that dimension was marked unusable), coverage (applicable required dimensions assessed) and the quarantine list (dimensions `decide()` holds stale). Budgets are each input's effective freshness limit: the library's own maximum age and, where the dimension is dated at the input, `decide()`'s `max_input_age_days`. The coverage floor is 1, because every class requires all applicable required dimensions.

| Library | Currency (4 displays, cohort ranks) | Outage cells | Stale clock steps |
|---|---|---|---|
| Native crypto | ladder notionals, reference size; cap display-only (cohort 8) | 30 (5 inputs × 6 modes) | 10, 5 inputs quarantined |
| Protocol token | ladder notionals, reference size, treasury USD; cap display-only (cohort 8) | 30 | 7, 5 inputs |
| NFT collection | trade prices and fees, bid prices, zero-fee limit; floors display-only (cohort 9) | 24 | 9, 4 inputs |
| Derivative positions | not applicable: no currency-denominated input (ratios, discounts, token units); asserted, presentation only (cohort 10) | 24 (underlying + 3 applicable factors) | 4; ends at the exchange-rate edge budget, after which the whole position abstains as `input_stale` (asserted) |
| Stablecoin (fiat-backed) | prices with the reference value (cohort 4) | 18; optional `freeze_controls` is outside the family by design, and its absence is asserted to leave the dimension out, not defaulted | 7, 3 inputs |
| RWA | size fields, display-only and never read (cohort 7) | 36 | 5; ends at review expiry, 2 aged inputs (NAV, attestation) quarantined |

A negative control (a bridge that re-denominates the ladder but not the reference size) must be caught by the currency check. Two invariant findings were repaired: stablecoin prices that had all aged out of the peg window turned from `stale` to `insufficient_venues`, and RWA compared NAV age with its limits after rounding to 0.01 day.

## Unknown inputs never look safer

`validation/lib/evidence-ablation.js` blanks every input of every class fixture in turn (deleted, null, text, and a negative for numbers) and evaluates it again. A dimension that is still assessed must have a finite severity no lower than before, and one that was withheld must stay withheld. The only exception is a lower confidence level.

The sets, with an adverse dossier for each class, are in `validation/fixtures/class-robustness/ablation-sets.mjs`. Each allowed exception is listed there with its reason, and the check fails if an exception is no longer needed.

## Boundaries with other work

- **HTTP-level provider faults** belong to #147 (session 07, `test/lib/provider-faults.mjs`). Its `FAULT_KINDS` map to the model-input modes here: `timeout` → timeout; `http429`, `http429-retry-after`, `http5xx` and `error-envelope` → error; `malformed` → malformed.
- **Freshness budgets** come from #109/#146 (session 07). Checkers take them as arguments.
- **Band thresholds and abstention codes** belong to #178 (session 05). The fixture model's bands are synthetic.
- **The existing `test/currency.mjs` and `test/governance.mjs`** are unchanged.

## Remaining #250 acceptance

- Run the four families for the protocol and portfolio subjects, and for exports, once those models exist (#112 registry). Shock direction and hysteresis on the class evaluators remain; the six asset class evaluators now run currency, outage and stale quarantine (above).
- Snapshot-hash identity on persisted snapshots (#179).
- Registration in `test/run.mjs` and CI. A request for `validation-stability` is on #200.
- Tolerance and floor values, set after baseline measurement.

## Shocks on the real models

`scripts/validation/shock-sensitivity.mjs` worsens one market input in graded steps and records the score at each step in `docs/validation/risk/250-shock-sensitivity.json`. The inputs and class thresholds are the synthetic fixtures. These are test scenarios, not forecasts.

- A rating may never improve as the input worsens, and a withheld rating may not come back.
- The table is an exact baseline. If a model change moves any cell, `test/risk-rating-stability.mjs` fails until the table is regenerated with `--write` and reviewed. A wider tolerance is a risk-owner decision.
- RWA has no scenario: the model reads documents and dates, not market prices.

| Model | Scenario | Shock size is | Sizes | Score | Largest step |
|---|---|---|---|---|---|
| native | liquidity_withdrawal | multiple of trading cost | 1 → 32 | 39 → 100 | 40 |
| native | volatility_spike | largest drawdown | 0.35 → 0.95 | 39 → 100 | 11 |
| protocol_token | liquidity_withdrawal | multiple of trading cost | 1 → 32 | 20 → 100 | 36 |
| nft | bid_price_gap | fall in every bid | 0 → 0.8 | 10 → 100 | 33 |
| nft | bid_withdrawal | share of each bid withdrawn | 0 → 1 | 10 → 80 | 64 |
| derivative | peg_deviation | discount on the last seven days | 0.004 → 0.2 | 35 → 100 | 20 |
| stablecoin_fiat | peg_deviation | fall in every price over the last day | 0 → 0.3 | 20 → 100 | 80 |
| stablecoin_crypto | peg_deviation | fall in every price over the last day | 0 → 0.3 | 47 → 100 | 53 |
| stablecoin_crypto | collateral_price_gap | fall in collateral value | 0 → 0.8 | 47 → 90 | 31 |
| wallet_loan_pillar | collateral_price_gap | fall in collateral value | 0 → 0.8 | 85 → 0 | 40 |
| wallet_portfolio_pillar | price_gap | fall in portfolio value | 0 → 0.99 | 88 → 65 | 13 |
| loan_scope | collateral_price_gap | fall in collateral value | 0 → 0.8 | 1.6 → 0.32 | 0.48 |
| loan_scope | debt_price_spike | rise in debt value | 0 → 1 | 1.6 → 0.8 | 0.2667 |

For the wallet and loan rows a lower score is worse. The loan score is a health factor.

**For the reviewer.** With the fixture thresholds, a stablecoin that trades 0.5% below its reference for one day already scores 100, the same as a 30% fall. The duration part of the peg rule reaches its maximum, so larger deviations add nothing. Whether that is intended is open until the published thresholds are set.
