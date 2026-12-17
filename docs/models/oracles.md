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
| `exitCostOrderBook` | Sell `notional/mid` base units into bids from the best price down. Cost = (1 − proceeds ÷ notional) × 10⁴ at each ladder step. If the units exceed total depth, `insufficient_depth` with filled fraction = depth ÷ wanted. | bps of notional | Ladder has fewer than 3 steps or is not strictly increasing; mid ≤ 0; no bids |
| `exitCostConstantProduct` | Pool mid = R_q / R_b. Sell dx = notional ÷ mid with fee f: out = R_q − k / (R_b + dx(1 − f)), k = R_b·R_q. Cost = (1 − out ÷ notional) × 10⁴. | bps | Ladder as above; reserves ≤ 0; f ∉ [0, 1) |
| `realizedVolatility` | Sample standard deviation (n − 1) of log returns × √(periods per year). | annualised fraction | Fewer than 3 prices; any price ≤ 0 |
| `maxDrawdown` | max over i ≤ j of (P_i − P_j) / P_i, with P_i the highest price at or before j. Ties go to the earliest trough, then the earliest highest peak. | fraction | Fewer than 2 prices; any price ≤ 0 |
| `maxPegDeviation` | max \|P / reference − 1\| | fraction | No prices; reference ≤ 0 |
| `topNShare` | Exclude listed addresses (each needs a reason from the closed list). Collapse identical rows for one holder. Share = sum of the top n ÷ sum of all kept. | fraction | An exclusion without a reason; two different amounts for one holder; fewer than n holders |

The oracle compares addresses exactly, which is the policy when no chain is stated. The chain-specific spelling rules are covered by `test/common-dimensions.mjs`.

### Stablecoins (#189): `worker/lib/class-stablecoin.js`

| Function | Definition | Unit | Abstains when |
|---|---|---|---|
| `reserveEvidence` | Latest attestation dated at or before as-of. Age = as-of − date. `stale` if age > abstention limit; confidence lowered if age > confidence limit. | days | Limits unset (`parameters_unset`); no dated attestation |
| `collateralFeature` | Over points in [start, end]: minimum ratio, whether any ratio is below the threshold (strictly), and the time of the first breach. | ratio | Threshold unset; no point in the window |

The oracle does not cover `pegFeatures`. Its gap and episode rules are covered by `test/class-stablecoin.mjs`, and an oracle for it is proposed below.

### Protocol tokens (#188): `worker/lib/class-protocol-token.js`

| Function | Definition | Unit |
|---|---|---|
| `unlockedBetween` | A dated tranche counts in full if its instant is in (from, to]. A linear stream counts amount × overlap ÷ span. Malformed items (no time, negative amount, end ≤ start) count nothing. | token units |

### Native assets (#187): `worker/lib/class-native.js`

| Function | Definition | Unit |
|---|---|---|
| `topShare` | Sum of the n largest finite non-negative shares | fraction |
| `outageHours` | Per kind (halt, degraded), the length of the **union** of reported intervals clipped to the window. An hour is halted once, however many sources report it. | hours |
| `unobservedHours` | Union of observation gaps clipped to the window | hours |

The library differs from this definition of `outageHours` on main. That divergence is registered below.

### Derivative, LST, LP and bridged positions (#191): `worker/lib/class-derivative.js`

| Function | Definition | Unit | Abstains when |
|---|---|---|---|
| `attributeExposure` + `lookthroughIndex` | Edges valid at as-of (`valid_from` ≤ t < `valid_to`, not closed) are normalised to derivative → underlying. `underlying_of` is reversed and its ratio inverted. Units of an underlying per unit held = sum over all paths of the product of ratios. An observation key counts once. LP positions count each leg. | exact rational | Cycle (`loop`); longest path > `max_depth` (`depth`); a disputed, unsourced or ratio-less edge (`edge_unusable`); an amount that is not an exact decimal string |
| `cohortSupply` | Each representation's supply is a claim on its **immediate** underlying only (one hop). Canonical = supplies of subjects with no out-edge. Divergent if claims on a subject exceed its own supply. | exact rational | Claims on a subject with no supply are listed as missing |
| `loopLeverage` | Σₖ₌₀ᴸ ltvᵏ | × | ltv ∉ [0, 1); loops not a non-negative integer |
| `operatorConcentration` | Largest stake ÷ total stake | fraction | No stake; total 0 |
| `depegFeature` | Over time-sorted points: maximum discount, and the longest run of consecutive points strictly above the threshold, from the first to the last point of the run | fraction; days | Fewer than 2 points |

### NFT collections (#192): `worker/lib/class-nft.js`

| Function | Definition | Unit |
|---|---|---|
| `bidDepth` | Collection-scope bids only (item, trait and token bids never count). An `order_id` counts once. Value of selling q items into the best bids, and the average price. If q > fillable items, `insufficient_depth`. | price units; items |
| `holderConcentration` | Escrow, staking and bridge holders are excluded. Largest holder's count ÷ counted items. | fraction |
| `washFilter` | Flags: self trade (buyer = seller); reward venue; zero fee at or above the minimum price; circular flow (the same token A → B and later B → A, both legs flagged). Kept = unflagged trades; kept volume = sum of their prices. | count; price units |

### Synthetic margin and PT leverage (#771): `worker/lib/risk/synthetic-leverage.js`

| Function | Definition | Unit |
|---|---|---|
| `transferCeiling` | Equity = sum of distinct balance ids. Requirement = max(initial margin, retention × notional). Ceiling = max(0, equity − requirement). One id with two amounts is refused (`conflicting_balance`). | quote currency, exact |
| `retentionBuffer` | Remaining margin + reconciled rebates − retention × notional. Unreconciled rebates are excluded. | exact |
| `stressMatched` | Long spot, short perpetual. Net = (long − short) × price. Funding = short × price × rate × days. Funding owed comes out of margin, floored at 0. Funding receivable is contingent and never added. | exact |

## Registered divergences

`test/fixtures/class-oracle/known-divergences.json` lists each condition under which the library and the oracle differ. Each entry is a defect with its issue and a named fix. The test fails on two things:
- any difference not covered by an entry;
- any entry that no longer differs. Remove an entry once its fix merges.

| Function | Condition | Library on main `a0141620` | Fixed by |
|---|---|---|---|
| `outageHours` | Two reports of one kind overlap | Sums them: a 4 h halt reported twice gives 8 h | #704 (S08), per-kind interval union |
| `transferCeiling` | One balance id with two amounts | Keeps the first row, so the result depends on input order | `claude/s13-r12-boundaries` |
| `stressMatched` | Funding exceeds margin | Margin after funding goes negative | `claude/s13-r12-boundaries` |
| `stressMatched` | Favourable funding | The credit is added to margin; unavailable margin is negative | `claude/s13-r12-boundaries` |
| `stressMatched` | Long ≠ short | Legs not read; net hard-coded 0 | `claude/s13-r12-boundaries` |

## Not covered (proposed, not executed)

- `pegFeatures`, the stablecoin peg depth and time beyond tolerance, with gaps and recovery episodes. Its definition needs the gap rule written out first.
- RWA (#190). Its factors are documentary-evidence rules (dated documents in force at as-of, source hierarchy, legal claim kind), not arithmetic. `test/class-rwa.mjs` covers them. An oracle would recheck NAV age against disclosed frequency once that rule has a closed form.
- Network profiles (#514): `network-profile.js` inheritance (weakest dependency, withheld parent). It is rule-based and covered by `test/class-network.mjs`.
- `tracePtLoop` (#771): its edge-walk rules are covered by `test/risk-synthetic-leverage.mjs`.
- Chain-specific address spelling in `topNShare`, covered by `test/common-dimensions.mjs`.
