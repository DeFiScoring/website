# Independent calculation oracles for the asset-class library

Session DFS-20261218-S13. Issues: #177, #186, #187, #188, #189, #191, #192, #771.

## What this is

`scripts/oracle/class_oracle.py` is a second implementation of the library's numeric features. It is written in Python, using the standard library only, from the definitions on this page, not from the JavaScript. `test/class-oracle.mjs` runs both implementations on the same cases and compares the results.

The comparison answers one question a reviewer would otherwise check by hand: does the code compute what the card says?

- It is **implementation evidence**. In the #527 decision package (#704) it supports the "implementation check" step.
- It is **not validation against outcomes**. Every card still says "Not yet validated against outcomes" (#118).
- It sets no threshold, band, weight or rating, and promotes no model. Thresholds stay null and every real subject stays withheld (`class_model_not_ready`) until the #186 gate passes.

### How independence is kept

- The two implementations share no code, no helper and no language.
- Exact quantities use `fractions.Fraction`. Floats appear only where a logarithm or square root is needed.
- Where a different method exists, the oracle uses it:

| Feature | Library method | Oracle method |
|---|---|---|
| Maximum drawdown | Single pass | Brute force over every peak/trough pair |
| Constant-product cost | Closed form | Invariant k = x·y |
| Look-through units | Path walk | Memoised recursion |
| NFT bid depth | Walks price levels | Expands the book to one entry per item |
| Outage and gap hours | — | Interval union |

### Cases

Each function gets:
- fixed cases: positive, negative (abstention) and boundary;
- seeded random cases: seed `20261218`, 40 per function by default.

`ORACLE_SEED` and `ORACLE_RANDOM_PER_FN` change the random cases for a wider sweep.

### Return series (#512)

`scripts/oracle/market_quality_oracle.py` is the reference for `worker/lib/return-series.js`, written from [`market-quality.md`](../data-contracts/market-quality.md). `test/market-quality-oracle.mjs` compares every point, flag, return, volatility and drawdown, and runs each case a second time with its inputs in reverse order. The reference works each point out from the full list of observations, takes logarithms with 50-digit decimals, and measures drawdown over every pair of points. `ORACLE_SEED` and `ORACLE_RANDOM` change the random cases.

## Tolerance policy

| Output | Rule |
|---|---|
| Exact rationals (decimal strings or `n/d`): look-through exposure, cohort claims, #771 margin figures | Equal after reduction to lowest terms |
| Floats | \|a − b\| ≤ abs + 1e-9 · max(\|a\|, \|b\|) |
| Library rounding (abs) | Exit cost: 1e-6 bps (published to 6 dp). Peg deviation and top-N share: 1e-12. All others: 1e-12 |
| States, reasons, counts, keys | Equal |

Session 01 owns the quantitative contracts. This policy was proposed to it on #200 and is pending confirmation.

## Definitions

Times are ISO-8601 UTC. A window `(from, to]` excludes `from` and includes `to`; `[start, end]` includes both. "Abstains" means the library returns a non-assessed state, and the oracle must return the same one.

### Common dimensions (#177): `worker/lib/common-dimensions.js`

| Function | Definition | Unit | Abstains when |
|---|---|---|---|
| `exitCostOrderBook` | Sell `notional/mid` base units into bids from the best price down. Cost = (1 − proceeds ÷ notional) × 10⁴ at each ladder step. If the units exceed total depth, `insufficient_depth` with filled fraction = depth ÷ wanted. An excess below 10⁻¹² of the size is rounding, whatever the token's price. | bps of notional | Ladder has fewer than 3 steps or is not strictly increasing; mid ≤ 0; no bids; best bid above the mid; a cost outside the number range |
| `exitCostConstantProduct` | Pool mid = R_q / R_b. Sell dx = notional ÷ mid with fee f: out = R_q − k / (R_b + dx(1 − f)), k = R_b·R_q. Cost = (1 − out ÷ notional) × 10⁴. | bps | Ladder as above; reserves ≤ 0; f ∉ [0, 1) |
| `realizedVolatility` | Sample standard deviation (n − 1) of log returns × √(periods per year). | annualised fraction | Fewer than 3 prices; any price ≤ 0; periods per year ≤ 0 |
| `maxDrawdown` | max over i ≤ j of (P_i − P_j) / P_i, with P_i the highest price at or before j. Ties go to the earliest trough, then the earliest highest peak. | fraction | Fewer than 2 prices; any price ≤ 0 |
| `maxPegDeviation` | max \|P / reference − 1\| | fraction | No prices; reference ≤ 0; any price missing or negative (zero is a price) |
| `topNShare` | Exclude listed addresses (each needs a reason from the closed list). Collapse identical rows for one holder. Share = sum of the top n ÷ sum of all kept. | fraction | An exclusion without a reason; two different amounts for one holder; a missing or negative amount for a holder that is not excluded; fewer than n holders |

The oracle compares addresses exactly, which is the policy when no chain is stated. The chain-specific spelling rules are covered by `test/common-dimensions.mjs`.

### Stablecoins (#189): `worker/lib/class-stablecoin.js`

| Function | Definition | Unit | Abstains when |
|---|---|---|---|
| `reserveEvidence` | Latest sourced attestation dated at or before as-of. Unsourced attestations do not establish reserve evidence. Age = as-of − date. `stale` if age > abstention limit; confidence lowered if age > confidence limit. Several attestations on the latest date that differ in type, period or scope, when not stale: `conflicting`. | days | Limits unset (`parameters_unset`); no dated, sourced attestation; same-date conflict |
| `collateralFeature` | Over points in [start, end]: minimum ratio, whether any ratio is below the threshold (strictly), and the time of the first breach. | ratio | Threshold unset; no point in the window; a row without a readable time or a positive ratio |

#### `pegFeatures`

Inputs: points `{ts, venue, price, currency}`; reference currency and value; window [start, end]; `tolerance`, `min_venues`, `max_venue_spread`, `max_age_seconds`; as-of. Unit: fraction of the reference for deviation, seconds for time.

1. **Abstain** in this order: a limit unset (`parameters_unset`, `missing` lists them in the order tolerance, min_venues, max_venue_spread, max_age_seconds); no registered reference (`reference_mismatch`, `no_registered_reference`); the first point in input order quoted in another currency (`reference_mismatch`, `quoted_in_X_not_Y`).
2. **Instants.** Points in [start, end] are grouped by the instant they name, not by how the timestamp is spelled. Prices are read as the decimals they print as (0.995 is 995/1000), so comparisons at a limit are exact.
3. **Usable instants.** At an instant, a venue that reports more than one price, or a venue spread (max − min of the venues' prices) above `max_venue_spread`, makes the instant conflicting. Fewer than `min_venues` venues makes it unusable. Re-delivery of one price by one venue is one observation. Deviation at a usable instant = |median of venue prices ÷ reference − 1|.
4. **No usable instant:** `conflicting` if any instant was conflicting, else `insufficient_venues`. **Stale** if as-of − last usable instant > `max_age_seconds`. Conflict and staleness withhold every figure.
5. **Coverage.** A usable instant t covers [t, min(next usable instant, t + max_age)). Every other part of [start, end) is a gap, including the part before the first usable instant. `seconds_unobserved` is the total gap time.
6. **Time beyond tolerance** is covered time in which the deviation is > `tolerance` (strictly). At exactly the tolerance a point is within it.
7. **Episodes.** An episode starts at a usable instant with deviation > tolerance after one within it (or at the first). It ends at the first later usable instant within tolerance (the recovery observation); `recovery_seconds` = recovery − start. **Its unobserved time is the gap time between its start and its recovery**, or between its start and the window end if it never recovers. A recovered episode with unobserved time > 0 has `recovery_bound: "upper"`: the recovery happened no later than the stated time, and may have been earlier.
8. **State:** `depegged_in_window` if the last episode is unrecovered, else `deviating` if any episode, else `within_tolerance`. `max_deviation` is the largest deviation, rounded to 10 dp. `recovery_seconds` (top level) is the longest recovered episode.
9. **Window.** Every result from step 4 on, including an abstention, repeats the input window as `window: {start, end}`. The step 1 abstentions do not.

### RWA (#190): `worker/lib/class-rwa.js`

The oracle covers the arithmetic in the NAV factor: which NAV is current, its age, and the age limits. The other figures follow under `rwa_figures`. The documentary rules (legal claim kind, source hierarchy, counterevidence, second reviewer) stay with `test/class-rwa.mjs`.

Inputs: NAV items `{id, document_date, finding: {nav_total, valuation_at?, valuation_frequency_days?, publication_lag_days?}}`; limits `confidence_age_days`, `abstain_age_days`; as-of. Unit: days.

1. Only documents dated at or before as-of are in force. None: `insufficient`, `nav_undocumented`, NAV withheld.
2. The latest document date wins. Two documents on that date with different findings: `conflicting`.
3. Age = as-of − `valuation_at`, or − `document_date` if no valuation time is given. Exact, not rounded.
4. Disclosed bound = frequency + lag. A frequency ≤ 0 or absent counts as unstated (`frequency_unstated`); a negative or absent lag counts as 0.
5. **Stale**, checked in this order: age > `abstain_age_days` (`nav_age_past_abstention_limit`), then age > the disclosed bound (`nav_overdue_vs_disclosed_frequency`). At exactly a limit it is not stale. Stale withholds `nav_total`.
6. **Confidence note** (`confidence_lowered_by_age`) only when not stale and age > `confidence_age_days`.
7. **State precedence:** conflicting > insufficient > stale > assessed.
8. **Display:** `nav_age_days` is the exact age rounded half up to 2 dp. Rounding is for display only and is never compared with a limit.

Owner decisions of 2026-12-23 (#190):

9. A `valuation_at` after as-of is `insufficient` (`nav_valued_after_evaluation_time`): no age is shown and `nav_total` is withheld. Exactly at as-of the age is 0.
10. A conflicting NAV withholds `nav_total` (`nav_conflicting`). If the NAV is also stale or later-dated, that reason is the one shown.

#### `rwa_figures`

Inputs: the latest attestation `{document_date, finding}`, settlement and gate findings, gate events, issuer and custodians, the review record; the class limits; as-of. Severities are 0–100, rounded half up and capped.

1. **Attestation age** = as-of − `period_end`, or − `document_date` if no period end is given. Negative: `insufficient`, with no age. Above `lapse_days`: `stale`. Both comparisons use the exact age. Severity is the one set for its type; an unlisted type is 100.
2. **Settlement** severity = days × `severity_per_day`, plus `restricted_severity` if transfers are restricted. Unstated or negative days, or an unstated restriction, is `insufficient`.
3. **Gates** severity = the largest of the right to gate, a gate used in [as-of − window, as-of], and no recourse, each only where it applies; otherwise 0. An unstated right, an unlisted recourse, no event list, or an event without a time is `insufficient`.
4. **Roles** severity is the same-entity one if the issuer is among the custodians. No custodian is `insufficient`.
5. **Review:** `review_pending` if it has no date, next date or reviewer, or was recorded after as-of. Past the next date by more than `expiry_grace_days`: `review_expired`.
6. **Confidence** starts at high and loses one step for each of: attestation age above `confidence_age_days` (not when stale), attestation scope other than `holdings`, and a review past its date but within the grace period. It stops at low. NAV steps are defined above.

### Protocol tokens (#188): `worker/lib/class-protocol-token.js`

| Function | Definition | Unit |
|---|---|---|
| `unlockedBetween` | A dated tranche counts in full if its instant is in (from, to]. A linear stream counts amount × overlap ÷ span. Malformed items (no time, negative amount, end ≤ start) count nothing. | token units |

### Native assets (#187): `worker/lib/class-native.js`

| Function | Definition | Unit |
|---|---|---|
| `topShare` | Sum of the n largest finite non-negative shares | fraction |
| `outageHours` | Per kind (halt, degraded), the length of the **union** of reported intervals clipped to the window. An hour is halted once, however many sources report it. Time both halted and degraded counts as halted only (owner decision 2026-12-23, #187), so the two never overlap. | hours |
| `unobservedHours` | Union of observation gaps clipped to the window | hours |

The library differs from this definition of `outageHours` on main. That divergence is registered below.

### Derivative, LST, LP and bridged positions (#191): `worker/lib/class-derivative.js`

| Function | Definition | Unit | Abstains when |
|---|---|---|---|
| `attributeExposure` + `lookthroughIndex` | Edges valid at as-of (`valid_from` ≤ t < `valid_to`, not closed) are normalised to derivative → underlying. `underlying_of` is reversed and its ratio inverted. Units of an underlying per unit held = sum over all paths of the product of ratios. An observation key counts once. LP positions count each leg. | exact rational | Cycle (`loop`); longest path > `max_depth` (`depth`); a disputed, unsourced or ratio-less edge (`edge_unusable`); an amount that is not an exact decimal string |
| `cohortSupply` | Each representation's supply is a claim on its **immediate** underlying only (one hop). Canonical = supplies of subjects with no out-edge. Divergent if claims on a subject exceed its own supply. | exact rational | Claims on a subject with no supply are listed as missing |
| `loopLeverage` | Σₖ₌₀ᴸ ltvᵏ | × | ltv ∉ [0, 1); loops not a non-negative integer |
| `operatorConcentration` | Largest stake ÷ total stake | fraction | No stake; total 0 |
| `depegFeature` | Over time-sorted distinct (parsed time, discount) points: maximum discount, and the longest run of consecutive points strictly above the threshold, from the first to the last point of the run | fraction; days | Fewer than 2 distinct points |

### NFT collections (#192): `worker/lib/class-nft.js`

| Function | Definition | Unit |
|---|---|---|
| `bidDepth` | Collection-scope bids only (item, trait and token bids never count). An `order_id` counts once. Value of selling q items into the best bids, and the average price. If q > fillable items, `insufficient_depth`. | price units; items |
| `holderConcentration` | Escrow, staking and bridge holders are excluded. Identical whole holder records are counted once irrespective of field order; distinct holder identifiers with equal counts remain distinct. One holder with two different counts, or reported as both excluded and countable, is a conflict and gives no share (owner decision 2026-12-23, #192). Largest holder's count ÷ counted items. | fraction |
| `washFilter` | Flags: self trade (buyer = seller); reward venue; zero fee at or above the minimum price; circular flow (the same token A → B and later B → A, both legs flagged; or a chain of at most `circle_max_sales` sales of one token that returns it to its first seller, every leg flagged). In a chain each leg is sold by the previous buyer: it is that buyer's earliest sale of the token that is not before the purchase, not already in the chain and not a self trade, with ties decided by buyer, then price. A chain ends at the first return. Kept = unflagged trades; kept volume = sum of their prices. | count; price units |

### Synthetic margin and PT leverage (#771): `worker/lib/risk/synthetic-leverage.js`

| Function | Definition | Unit |
|---|---|---|
| `transferCeiling` | Equity = sum of distinct balance ids. Requirement = max(initial margin, retention × notional). Ceiling = max(0, equity − requirement). One id with two amounts is refused (`conflicting_balance`). | quote currency, exact |
| `retentionBuffer` | Remaining margin + reconciled rebates − retention × notional. Unreconciled rebates are excluded. | exact |
| `stressMatched` | Long spot, short perpetual. Net = (long − short) × price. Funding = short × price × rate × days. Funding owed comes out of margin, floored at 0. Funding receivable is contingent and never added. | exact |

### Live scores (#177, #180)

`scripts/oracle/live_scores_oracle.py` is the reference for the two scores served today: the wallet score (`worker/lib/score.js`, 2026.11) and the protocol safety score (`worker/lib/protocol-score.js`). It is written from [`methodology.md`](../../methodology.md) sections 1.3 to 1.7 and 3.1 to 3.5. `test/live-scores-oracle.mjs` compares the score, band, coverage, adjustments and every pillar or component, and both reasons for leaving a wallet unscored.

They agree except in two places. Both scales are frozen (#180), so the suite records the differences and changes nothing.

| Where | Published rule | Served |
|---|---|---|
| Wallet, largest holding just above 80% (for example 80.04%) | 50 points off | No penalty: the adjustment compares a rounded share. The model card lists this; candidate 2026.12 corrects it. |
| Protocol, six combinations of pillar values that end in exactly one half | Rounds up | One point lower, in the same band. 0.4 and 0.3 have no exact binary form. |

## Registered divergences

S07 removed the stale outage overlap register entry after reproducing #704 on main; fixed duplicate and overlap cases remain in the oracle. The table below is historical; the machine-readable register is authoritative for active expected divergences.

`test/fixtures/class-oracle/known-divergences.json` lists each condition under which the library and the oracle differ. Each entry is a defect with its issue and a named fix. The test fails on two things:
- any difference not covered by an entry;
- any entry that no longer differs. Remove an entry once its fix merges.

| Function | Condition | Library on main `a0141620` | Fixed by |
|---|---|---|---|
| `transferCeiling` | One balance id with two amounts | Keeps the first row, so the result depends on input order | `claude/s13-r12-boundaries` |
| `stressMatched` | Funding exceeds margin | Margin after funding goes negative | `claude/s13-r12-boundaries` |
| `stressMatched` | Favourable funding | The credit is added to margin; unavailable margin is negative | `claude/s13-r12-boundaries` |
| `stressMatched` | Long ≠ short | Legs not read; net hard-coded 0 | `claude/s13-r12-boundaries` |
| `pegFeatures` | A coverage gap inside or after an episode (field-scoped: `episodes[*].unobserved_seconds`, `episodes[*].recovery_bound`) | Credits the gap after an episode's first observation to no episode, and the gap after its recovery observation to that episode. A depeg at 0 with the next observation at 60 min and `max_age` 600 s reports 0 unobserved seconds and an exact 3,600 s recovery; a fully observed episode followed by a gap is marked an upper bound | #1022 (#189): rule 7 above |
| `pegFeatures` | Venue spread exactly at the limit | Spread in binary floats: 1.1 − 1.0 = 0.10000000000000009 > 0.1, so the instant is conflicting | #1022 (#189): round the spread as deviation is rounded |
| `pegFeatures` | One instant, two timestamp spellings (`…00Z`, `…00.000Z`) | Grouped by string: two instants with one venue each, both unusable | #1022 (#189): group by parsed instant |
| NAV age (`evaluateRwa`) | Age within display rounding of a limit | Rounds age to 2 dp before comparing: 3 days and 5 minutes (3.0035) against a 3-day confidence limit raises no note | #1022 (#190): compare the exact age |

## Not covered (proposed, not executed)

- RWA documentary rules (#190): legal claim kind, source hierarchy, counterevidence and the second reviewer, not arithmetic. `test/class-rwa.mjs` covers them.
- The stablecoin evaluation (`evaluateStablecoin`) beyond its feature functions: how features become dimension states and scores. `test/class-stablecoin.mjs` covers it.
- Network profiles (#514) have their own oracle and definitions: [`oracles-network.md`](oracles-network.md).
- `tracePtLoop` (#771): its edge-walk rules are covered by `test/risk-synthetic-leverage.mjs`.
- Chain-specific address spelling in `topNShare`, covered by `test/common-dimensions.mjs`.

## Vault, staking, liquidity and bridge ledgers

`scripts/oracle/ledger_oracle.py` is the reference for `vault-waterfall.js`, `staking-ledger.js`, `lp-ledger.js` and `bridge-ledger.js` in `worker/lib/risk/`, written from their contracts in `docs/data-contracts/`. The bridge reference keeps no running balance and reads each balance from the whole event history. Its 450 artificial cases are frozen in `test/fixtures/risk-ledger-oracle.json`; the four `test/risk-*` suites of these modules compare every figure exactly. `python3 -I scripts/oracle/ledger_oracle.py --check` compares the fixture with the reference.
