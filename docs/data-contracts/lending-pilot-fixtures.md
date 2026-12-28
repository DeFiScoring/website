# Lending pilot fixtures: C6, C8, C10, C11, C12

Pilot #712, delivery #715. These are the five qualification items that PR #884 does not build:

| Item | Issue | Module | Fixture |
|---|---|---|---|
| C6 Aave event replay | #790 | `worker/lib/lending/aave-replay.js` | `test/fixtures/lending-pilot/aave-market.json`, plus the `aave-reference.py` reference |
| C8 Shared repricing vs periodic alerts | #792 | `worker/lib/lending/alert-compare.js` | `test/fixtures/lending-pilot/alert-scenarios.json` |
| C10 Outcome cohort study | #794 | `worker/lib/lending/cohort-study.js` | `test/fixtures/lending-pilot/cohort-slice.json` |
| C11 Morpho market and vault | #795 | `worker/lib/lending/morpho-lookthrough.js` | `test/fixtures/lending-pilot/morpho-inputs.json`, plus the `morpho-reference.py` reference |
| C12 Hub/spoke and hooks | #796 | `worker/lib/lending/topology-risk.js` | `test/fixtures/lending-pilot/topology.json` |

**Suite:** `test/lending-pilot.mjs`, 187 checks. `test/lib/lending-adversarial-checks.mjs` holds the cases that once gave a wrong answer quietly.

All five modules share `worker/lib/lending/fixed.js`, which holds the integer ray/wad math and the canonical digest. They are pure. They make no source call, read no binding and no clock, and nothing is wired into a handler. Every input is synthetic: identifiers, hashes, balances and prices are invented. A fixture that names a market (for example `aave-v3-ethereum-core`) uses that name only as a label. Its contents are not on-chain values.

The Aave and Morpho fixtures carry *expected* values from small Python programs. Those programs share no code with the JavaScript modules, so the reconciliation compares against numbers the replay did not produce. To regenerate a fixture:

```bash
python3 -I test/fixtures/lending-pilot/aave-reference.py test/fixtures/lending-pilot/aave-market.json
```

```bash
python3 -I test/fixtures/lending-pilot/morpho-reference.py test/fixtures/lending-pilot/morpho-inputs.json
```

## C6 #790: Aave replay from a pinned manifest

**The manifest (`aave-replay-manifest/1`)**
- It pins:
  - chain 1, market `aave-v3-ethereum-core`, cutoff block **21,000,000** with its hash;
  - pool, addresses provider, implementation id, contract version and code hash with its valid block range, the ABI digest and the rounding mode;
  - per reserve: decimals, asset mode, category, LTV and LT, and the metadata observation;
  - one oracle round per reserve;
  - a starting state at block 20,999,000, with scaled balances and indices;
  - the covered log ranges, the event log, governance actions and pinned direct reads.
- `sealManifest` deep-freezes the manifest and digests it.
- `replay(sealed)` takes only the sealed manifest, so a second run from stored data makes no source call. It gives the same `run_digest`.

**The arithmetic (Aave V3.0, the fixture's version)**
- The manifest names the contract version. 3.0 to 3.7 are supported, each with its own rules: see [aave-contract-versions.md](aave-contract-versions.md). The steps below are those of 3.0 to 3.4.
- Supply, withdraw and aToken transfer: `scaled ± rayDiv(amount, liquidityIndex)`.
- Borrow and repay: `scaled ± rayDiv(amount, variableBorrowIndex)`.
- Accrual arrives as `index_update` events. A balance is `rayMul(scaled, index)`.
- A liquidation repays `debt_to_cover` and takes `collateral_seized` from the borrower. With `receive_a_token: true` the liquidator gets it as aTokens; with `false` it leaves the pool.
- Health at the cutoff uses Aave rounding:
  - base values are `amount × price / 10^decimals`;
  - the average LT is truncated;
  - `HF = wadDiv(percentMul(collateral, avgLt), debt)`.

**Reconciliation.** Each pinned read is compared with the reconstructed balance after the event it follows.

| Residual | Status | Effect |
|---|---|---|
| 0 | `exact` | none |
| within one scaled unit per scaled operation since the last read (one scaled unit is worth ⌈index/RAY⌉ units) | `explained_rounding` | the explanation names the operation count |
| larger | `unreconciled` | `unreconciled_residual` is emitted and the reserve and its holders are suppressed |

All 18 reads in the fixture are exact. The tests show a 1-unit residual being explained and a 1,000-unit residual failing.

**Refused inputs**

| Input | Reason | Effect |
|---|---|---|
| an oracle price of zero or below | `missing_reserve_price` | the reserve and its holders are withheld; a debt never reads as no debt |
| one log delivered twice, by id or by block and log index | `duplicate_event` | applied once; the reserve is withheld |
| a read that names no known event | `unanchored_read` | the reserve is withheld |
| a block with no recorded hash on either side | `mixed_block_hash` | two missing hashes are not a match |
| an index that falls | `index_decreased` | the reserve is withheld |
| a liquidation without `receive_a_token` | `liquidation_mode_unstated` | the collateral reserve is withheld |
| two executed changes of one reserve at the same block and log index | `ambiguous_rule_order` | the reserve is withheld; otherwise the later log is in force |
| no pool, addresses provider, implementation code hash or ABI digest | `unpinned_input` | everything is withheld |
| an executed change with no threshold from 0 to 10,000 bps | `rule_value_missing` | the reserve is withheld |
| a reserve whose own threshold is not a whole number from 0 to 10,000 bps | `rule_value_missing` | the reserve is withheld |
| a price round with no block | `missing_reserve_price` | the reserve and its holders are withheld |
| an index or price older than a limit in the manifest's `limits` | `stale_index`, `stale_price` | the reserve is withheld |
| a price that does not say its block, with or without a limit | `missing_reserve_price` | the reserve is withheld; the price may be newer than the cutoff or of any age |

**Age of inputs.** Interest accrued after the last index event is not in the balances, so a debt is understated by that much. `freshness` reports how many blocks old each reserve's index and price are at the cutoff. The manifest may set `limits.index_lag_blocks` and `limits.oracle_lag_blocks`. Without them nothing is refused for age, because no limit has been approved.

**Coverage.** `reconciliation_coverage` counts the balances and says how many were compared with a direct read. A replay with no reads can be `complete` with `compared: 0`, so read both fields.

**The exact position.** `positionLegs(sealed, run, account)` gives one account at the cutoff as the legs `position-math.js` takes, with the block, its hash and the manifest digest. A withheld account gives its reasons and no legs. To 3.5, collateral with a zero threshold is left out of the collateral total, so it does not lower the LTV. From 3.5 no legs are given, because `position-math.js` rounds as 3.0 to 3.4 do.

**The liquidation boundary.** `liquidationBounds(sealed, run, { rules: "aave-v3.0", account, debt_reserve, collateral_reserve, debt_to_cover })` says whether the pool's rules allow a liquidation at the cutoff and how large it may be.
- `rules` must be those of the manifest's own version, `aave-v3.0` to `aave-v3.7`.
- It is allowed below a health factor of 1, for collateral in use.
- How much may be repaid depends on the version. From 3.3 a call may also be refused for what it leaves behind.
- If the account holds less collateral than the debt takes, all of it goes and less debt is repaid.
- A reserve without `liquidation_bonus_bps` and `liquidation_protocol_fee_bps` is withheld. The committed fixture states no such terms.
- The rules give the numbers that the published contracts gave on synthetic positions. They have not been compared with a deployed contract.

**The independent check.** `scripts/oracle/lending_position_oracle.py` reconstructs the same positions from the same manifests, from events to LTV and health factor. It shares no code with the modules. `test/lib/lending-position-checks.mjs` compares the two on the fixture, on positions one unit below, at and above the threshold, and on 250 seeded manifests (`ORACLE_SEED`, `ORACLE_RANDOM`). All inputs are synthetic, so this checks the arithmetic, not a live position.

**Failure classes.** Each emits a reason code and suppresses the aggregates it touches.

| Code | Scope |
|---|---|
| `mixed_block_hash` | the affected reserve (global when the start or cutoff hash differs) |
| `unknown_upgrade` | global: an upgrade to an unpinned code hash, or a valid range that does not hold every replayed block |
| `missing_reserve_price` | the reserve and its holders |
| `pruned_starting_state` | global |
| `unsupported_asset_mode` | the reserve and its holders (siloed borrowing, isolation without a ceiling, or a category with no definition) |
| `incomplete_predecessor_range` | global: the log ranges must cover start+1 through the cutoff |

**Governance.**
- `effectiveIntervals` uses executed changes only.
- In the fixture, the USDC proposal (gov-p1) leaves 7,800 bps in force.
- WETH moves from 8,250 to 8,300 at block 20,999,750 (gov-x1).
- A later WETH proposal (8,400) does not change the rule at the cutoff.

**Components to observations (task 13).** `positionComponents` ties each component of an account's position to the observation it rests on:

| Component | Observation |
|---|---|
| supply and debt per reserve | the last pinned read, compared exactly |
| collateral flag | the event that set it |
| price | the oracle round id |
| threshold | the rule's source: reserve metadata or the governance execution |

**Exclusions.**
- The fixture does not check a liquidation's eligibility, because no price is pinned at the liquidation block.
- It models neither siloed borrowing (refused) nor reserve-factor minting.
- A real run needs an admitted Ethereum source (#785), the Gateway gates (#786), qualified reads (#787) and #747/#175/#179.

## C8 #792: shared repricing vs periodic alerts

**The scenarios.** Three synthetic scenarios share one set of 12 positions on 10 wallets, one set of initial prices and a 3,600 s heartbeat:
- `quiet-control`: ETH oscillates ±0.3%.
- `conversion-cap`: a capped wstETH-style feed holds at the cap, then drops to the market in one update.
- `stressed-market`: ETH falls 0.25% a minute for 3 hours. The DAI feed stops after one hour, and round `ETH#50` is retracted.

A historical case is listed as `unavailable`, with its reason.

**The two rules.** They see the same messages at the same transport delay (12, 60 or 300 s):
- **shared:** the dependency index maps an oracle to its positions, and each delivered update re-evaluates only those.
- **periodic:** every 300 s, every position is evaluated at the latest arrived price.

Both evaluate actual HF < 1 (eligible) and stressed HF < 1.10 (warn), with BigInt crossings.

**Truth and denominators.**
- The truth is the undelayed oracle sequence.
- A miss is *unavoidable* when the update that made a position eligible was also its first below 1.10.
- `denominators()` freezes the positions, wallets, initial debt, horizon and the update digest. `compare()` refuses two runs with different digests or different delays.

**Which warning counts.** Lead time runs from the earliest warning that was still standing when the position became eligible. A warning that had cleared by then counts as none, so a later miss stays a miss.

**Reported metrics.**
- usable coverage;
- missed stressed debt;
- false alerts in total and per wallet-month;
- lead time (min, p50, max and the full list);
- the share warned at least 300 s ahead;
- unavoidable misses;
- calls, evaluations and jobs, in total and per affected position.

**Results on the fixture (shared vs periodic):**

| Scenario @ delay | p50 lead (s) | warned ≥ 5 min | missed | unavoidable | false alerts |
|---|---|---|---|---|---|
| stressed @ 12 s | 2265 vs 2097 | 9/10 vs 9/10 | 0 vs 1 | 0 | 0 vs 0 |
| stressed @ 60 s | 2217 vs 2097 | 9/10 vs 9/10 | 0 vs 1 | 0 | 0 vs 0 |
| stressed @ 300 s | 1977 vs 1857 | 9/10 vs 9/10 | 1 vs 1 | 0 | 0 vs 0 |
| conversion cap @ 12 s | 3705 vs 3477 | 5/5 vs 4/5 | 0 vs 0 | 1 (p11) | 2 vs 2 |
| conversion cap @ 60 s | 3657 vs 3477 | 5/5 vs 4/5 | 0 vs 0 | 1 (p11) | 2 vs 2 |
| conversion cap @ 300 s | 3417 vs 3477 | 4/5 vs 4/5 | 0 vs 0 | 1 (p11) | 2 vs 2 |
| quiet @ any delay | n/a | n/a | 0 | 0 | 3 vs 3 |

On this fixture, shared repricing does more evaluations (4,152 vs 876), because ETH updates every 60 s while the periodic rule runs every 300 s. It also makes more calls (410–420 vs 288) and creates about the same number of jobs. At a 300 s delay, its median lead in the conversion-cap case falls below the periodic rule's (3,417 vs 3,477 s). The fixture does not show that one rule is cheaper. The cost depends on update frequency and fan-out, and the suite only checks that both sets of costs are reported.

**Timestamps and stream faults.**
- Each alert carries `observation_at`, `evaluation_at`, `enqueue_at`, `receipt_at` and `ack_at`.
- A stale feed opens an interruption and never clears an open event.
- Duplicates are dropped by (oracle, round).
- A retracted round withdraws the incident it opened. A later round stays in force.
- Dropped rounds delay detection but converge to the same final state.
- Shared and periodic agree on every final classification.

Every comparison states that a monitoring cadence does not prevent liquidation.

**Exclusions.** The fixture has no gas or inclusion model and no real oracle path. CPU is counted as evaluations, not measured. The 12/60/300 s delays are simulated.

## C10 #794: preregistered cohort study

**Preregistration.**
- `preregister` seals the deployment, a 180-day target, the cutoff, the allowed data, the feasibility note, label maturity and the failure thresholds.
- Registering after labels mature is refused, and so is a run under another digest.
- `realRunGate` blocks a real run until both a source and a budget are cleared.

**Outcome classes.** `classify` assigns one per position from events visible at the cutoff:

| Outcome | Note |
|---|---|
| `liquidated` | dated by the first liquidation; carries the `residual_debt` that the last one left, or `null` when that is missing or disputed |
| `rescued` | the last distress, then a full repayment, or a top-up with no unexplained exit after it |
| `repaid` | no later distress |
| `migrated` | only with a known destination |
| `economic_distress` | |
| `censored` | the label is not yet mature, or nobody recorded how long the position was watched |
| `unresolved` | a disappearance, a migration with no known destination, or no terminal event |

Disappearance is never read as default. `unresolved` and `censored` are never success.

**Look-ahead and labels.**
- Events after the cutoff are excluded, and so is anything that became available after it (c11, c12).
- A position with no opening time is excluded as `opening_time_unknown`.
- An event with no time is not dropped. The position is `unresolved` (`event_time_unknown`), unless a dated liquidation was seen. If the undated event is a liquidation too, the residual debt is unknown.
- A label revision is kept in two forms: the historical choice as known at the cutoff, and the restated one.
- When reviewers disagree on the latest revision, the label is `disputed`.

**One position, one member.** A record listed twice counts once (`duplicate_position`). Two records of one id that differ are both left out (`conflicting_duplicate`).

**The manifest.** It holds the population, counts, reasoned exclusions, timestamp bounds, coverage, gaps, label revisions, restated differences, reviewer disagreements and per-partition digests. `reproduce` lets a second reader rebuild the manifest and compare digests.

**Friction log and verdict.**
- The friction log lists failed calls, incomplete windows, missing outcomes, rights exclusions, costs (`not_measured`) and unresolved bias.
- A gap in history gives `blocked_empirical` with the blocker named.
- The reduced slice is reportable only as synthetic.

**Masked-loss limits.** `runStudy` returns `masked_loss` from `maskedLossLimits`. Liquidations are the visible outcome in these position-count bounds. The study reports no loss amount.

| Path | What it can hide | Evidence that would resolve it |
|---|---|---|
| `rescued` | a loss absorbed by the borrower's top-up or repayment | the rescue's funding source and value |
| `migrated` | a loss realised at the destination venue | the destination position's outcome |
| `economic_distress` | distress with no terminal event by the cutoff | a matured label after the cutoff |
| `unresolved` | an unobservable outcome | an outcome record for the position |
| `censored` | an immature label | observation through label maturity |

- Lower bound: the liquidated positions (2 in the slice, 1 with residual debt).
- Upper bound: the liquidated positions plus every position on a masking path (10 in the slice).
- `visible` separates known positive, observed zero and unknown residual debt. Missing or invalid residuals are `null` in the position row and its ID appears in `friction.missing_residual_debt`.
- `residual_debt_positions` counts known positives as its lower bound and all positives plus unknowns as its upper bound.
- `amount` is always `null`. An open masking path or an unknown residual keeps `estimate` at `not_estimable`. Otherwise it is `bounded_by_observation`.
- **Limits:** the bounds count positions, not value. A masked-loss rate needs the evidence named for each path, and none of it is in the slice. The feasibility answer for a real run is therefore: positions can be bounded, but loss amounts cannot be estimated without rescue-funding and destination-outcome sources.

**Independent reference.** `scripts/oracle/cohort_study_oracle.py` is written from this section and shares no code with the module. `test/quant-oracles.mjs` compares the two on 1,500 random synthetic cohorts: who is counted, every outcome, the labels, gaps, coverage, blockers and bounds. It does not cover events without a time.

**Exclusions.** The module writes no R2 partitions and no D1 manifest. The manifest is the proposed D1 row shape. A real run waits for #748, #789, #790 and #746, plus owner clearance (D12 in the packet).

## C11 #795: Morpho market and vault look-through

**Market identity.** A market is identified by the digest of (loan, collateral, oracle, IRM, LLTV). A config whose id does not hash from its parameters is `unknown_market_configuration`. A protocol fee mints supply shares to its recipient. Without a known recipient, or above 25%, the market is `unsupported_market_fee`. A refused action changes nothing.

**Share math.** `SharesMathLib` with virtual offsets: 1e6 virtual shares and 1 virtual asset.

| Function | Used for |
|---|---|
| `toSharesDown` | supply and repay |
| `toSharesUp` | withdraw and borrow |
| `toAssetsDown` | supplier balance |
| `toAssetsUp` | debt |

Interest is `borrowAssets × wTaylorCompounded(rate, elapsed)`, added to both supply and borrow assets.

**Health.** `maxBorrow = collateral × price / 1e36 × LLTV / 1e18`, against debt rounded up.

**Reconciliation.** Across four checkpoints, every market total and every position matches the independent reference:
- s05, after the borrows;
- s08, after a 30-day accrual and a repayment;
- s09, after a partial withdrawal;
- s10, after a 1-unit supply.

The 1-unit supply mints 996,523 shares, worth 0 assets. Zero shares are zero.

**Checked against the contract.** `test/morpho-contract.mjs` repeats 960 seeded actions that Morpho Blue v1.0.0 (`55d2d993`) ran in a local EVM. Every amount, refusal, market total and position is equal to the unit. The actions cover supply, withdrawal, collateral, borrowing, repayment, liquidation, bad debt, protocol fees, dust, and amounts given in shares.

- The vectors are in `morpho-solidity-vectors.json`. `scripts/oracle/morpho-solidity-vectors.mjs` writes them by hand from a checkout of the contract. The contract's source is not in this repository.
- The contract does not accrue interest when collateral is added. The module did, and drifted by a few units. That is fixed.
- The borrow rate is an input. The interest model is a separate contract and is not reproduced or checked.
- A borrow or collateral withdrawal without a price returns `health_checked: false`. A liquidation without a price is refused.

**Positions a second way.** `worker/lib/lending/morpho-events.js` adds up what the contract's events say moved. It uses no share math, rate or price, and imports nothing. `comparePositions()` names every difference between the two; a difference, or a withheld side, never agrees. It withholds on an unknown or malformed event, two different events at one place, fee shares without a known recipient, or sums that do not add up. It cannot prove that the range of events is complete.

**Cross-check against `worker/lib/morpho.js`.** The live reader's `healthFactorFor` omits the virtual offsets. On the pilot inputs it agrees with this module to within 1e-6 in HF. The difference is under one part in 10⁶ of debt.

**Vault look-through.**
- NAV is the holder's direct supply plus its pro-rata share of the vault's assets, counted once.
- Per-market exposure splits into a direct part and a via-vault part, and sums to NAV less a non-negative rounding gap below 3 units.
- Curatorial caps are reported beside actual allocations, flagged `cap_is_exposure: false`.
- Markets must be accrued to one time first.

**Withholding.**
- A missing quote withholds collateral value and health.
- A quote of zero or below is a failed feed (`invalid_quote`) and withholds the same two.
- A quote for another market is refused (`quote_for_other_market`).
- A vault allocation to an unknown market withholds the look-through.

**Production use.** `productionUse` denies a market without its own admitted record. m2's record does not admit m1.

**Exclusions.** No adaptive IRM curve (the fixture rate is fixed), no fee shares, no bad-debt realisation and no vault queue logic.

**Refused inputs.** Accruing to an earlier time throws `accrual_out_of_order`, so no interval is charged twice. A withheld market, holders with more shares than the vault has issued (`vault_shares_inconsistent`), a holder who is not in the holder list while part of the shares is unaccounted for (`vault_holder_not_read`), or a vault allocation above the market's own supply (`allocation_exceeds_market_supply`), withholds the look-through.

## C12 #796: hub/spoke and hooked pools

**Hub and spokes.**
- The hub's shared liquidity is supplied − drawn − deficit.
- A spoke's headroom is the lesser of its own cap room and the shared liquidity, and the binding constraint is named.
- A draw by one spoke reduces the other's headroom.
- A deficit reported by both the spoke and the hub is booked once, by event id.
- The deficit is attributed pro rata to hub suppliers, with the remainder to the largest, so the parts sum exactly. It is never attributed to the other spoke's borrowers.
- Conflicting amounts or spokes for one event are refused, also when the event is already booked.
- A deficit above the spoke's draw is refused, and nothing is booked.

**Hooked pool.** A derived pool price is published only when:
- the hook version in force at the observation has reviewed semantics;
- the observation carries a positive price;
- the timestamps are consistent;
- the hook does not return deltas;
- the cached assumption (pool, version, code hash, config digest) still matches.

A hook revision or a configuration change invalidates the cache. Missing semantics, insufficient evidence or inconsistent timestamps withhold the metric.

**Admission.**
- `deploymentEnabled` looks only at that deployment's own records, newest first.
- A rollback restores the record it names, or disables the deployment. It wins over an admission of the same time.
- A protocol-level approval enables nothing, and no record at all means off.

**Evidence still required (task 19).** `EVIDENCE_REQUIRED` and `missingEvidence` name what each deployment kind still needs:

| Kind | Evidence |
|---|---|
| hub | liquidity accounting, deficit reporting path, spoke draw caps, interest model, asset oracle, reviewed semantics version |
| spoke | collateral parameters, liquidation configuration, hub draw cap, risk-premium rule, oracle set, reviewed semantics version |
| pool | pool key, hook code hash, callbacks, fee semantics, delta semantics, admin and upgrade path, reviewed semantics version, price-observation policy |

In the fixture, the hub lacks 3 items, the main spoke 4 and the pool 5.

**Exclusions.** The fixtures model documented shapes and are not adapters. No V4 or v4 address, ABI or event is pinned. Coordinate with #508, #521 and #730 before any adapter.

## What closes each issue

Every item still needs the gates in `docs/decisions/source-activation-packet.md`:
- C6 and C11 need an admitted Ethereum source and a per-market admission (D03, D05, D08, D13).
- C8 needs a reconciled historical path.
- C10 needs D12.
- C12 needs reviewed semantics for each deployment.
