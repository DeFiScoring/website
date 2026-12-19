# Common risk dimensions for assets (#177)

Status: **research specification, draft.** Reference implementations are in `worker/lib/common-dimensions.js`; fixtures are in `test/common-dimensions.mjs`. **No feature on this page is collected by a running job today.** Each entry says "Collected today: no" until an observation source for it exists in the source registry. This page does not reintroduce any claim that methodology 2.0 removed (timelock detection, oracle grading, concentration analysis); it defines how such signals would be measured once collected.

Six dimensions are shared by every asset class. Class models (#113) differ only where the class differs, and they record any class-specific dimension with a justification (see "Class mapping").

General rules:
- **States** per dimension per subject are `assessed`, `not_applicable` (with reason), `insufficient` (a required feature is missing), `stale` and `conflicting`. An insufficient dimension never defaults to a mid value.
- **Parameters, not constants.** Trade-size ladders, windows, `n` for concentration, and staleness limits belong to the model version (#176). Staleness limits are null until baseline measurement (#118).
- **Observation quality is not severity.** The quality of *our* observations (source count, agreement, age) feeds model confidence and coverage, never severity (#174). An observation dated after the evaluation time is not known yet: it is dropped and counted as `future_observations`, never treated as fresh (#621).
- **Horizon.** Every dimension describes the subject at the evaluation time (`as_of`). A feature with a window looks back over that window and never forward; a point-in-time feature uses the latest observation at or before `as_of`. No dimension is a forecast, and none states a holding period or a probability over a future horizon (#174).
- **Availability tags.** `M1-external` means computable from external sources by Cloudflare-hosted jobs in M1. `M2-external` means external, but later. `later-first-party` needs our own chain reads. No M1 feature needs an owner-operated node.

Out of scope: weights, bands and thresholds (#178, class cards); source licensing (#114); empirical validation (#118).

## 1. Liquidity at stated trade sizes
Question: what would it cost to exit a position of a given size now? It is quoted per ladder size and kept separate from market size. Capitalization and TVL are never used as a substitute (`liquidityAtLadder` refuses them).
Not applicable: never for a tradable asset. If no venue exists, the dimension is `insufficient` and the class model may use a primary redemption path instead (stablecoin, RWA).

#### `exit_cost_bps`
- Formula: order book: sell `notional / mid` units down the bids; cost = 1 − proceeds / (units × mid). Constant-product pool: out = y·dx(1−fee) / (x + dx(1−fee)); cost = 1 − out / (dx × mid). Expressed in basis points.
- Unit: basis points of mid value, per ladder size.
- Window: point in time.
- Required observations: a bid-side book or pool reserves, and a mid, per venue. A ladder of at least three increasing notional sizes.
- Sources: market_feed, indexer.
- Staleness limit: null (to be measured).
- Failure mode: a thin or spoofed book understates cost. A size beyond total depth is `insufficient_depth` with the filled fraction, never extrapolated. Pool reserves read mid-block can be manipulated in the same transaction.
- Availability: M1-external.
- Collected today: no.

#### `venue_coverage`
- Formula: the number of venues with a usable book or pool at the as-of.
- Unit: count.
- Window: point in time.
- Required observations: the venue list for the asset.
- Sources: market_feed, indexer.
- Staleness limit: null (to be measured).
- Failure mode: venues we do not read are invisible, so coverage is stated, never implied complete.
- Availability: M1-external.
- Collected today: no.

## 2. Market volatility and drawdown
Question: how much has the price moved, and how far has it fallen from a peak? Pegged assets use deviation from the reference instead of raw return.
Not applicable: assets with no market price (some RWA). Those use NAV age under data quality.

#### `realized_volatility`
- Formula: sample standard deviation (n−1) of log returns ln(pₜ/pₜ₋₁) × √(periods per year).
- Unit: annualized fraction.
- Window: a parameter (for example P30D of daily closes).
- Required observations: at least three positive prices at a fixed interval.
- Sources: market_feed.
- Staleness limit: null (to be measured).
- Failure mode: gaps in the series inflate returns across the gap. Thin markets show spurious volatility. Pegged assets show near-zero volatility until a break.
- Availability: M1-external.
- Collected today: no.

#### `max_drawdown`
- Formula: max over t of (running peak − pₜ) / running peak.
- Unit: fraction of the running peak.
- Window: a parameter (for example P90D).
- Required observations: at least two positive prices.
- Sources: market_feed.
- Staleness limit: null (to be measured).
- Failure mode: the window start decides the peak. A drawdown before the window is invisible.
- Availability: M1-external.
- Collected today: no.

#### `max_peg_deviation`
- Formula: max |p / reference − 1|, with the reference currency and value taken from the registry, never inferred from the market.
- Unit: fraction of the reference value.
- Window: a parameter (for example P7D).
- Required observations: prices quoted in the reference currency.
- Sources: market_feed, indexer.
- Staleness limit: null (to be measured).
- Failure mode: prices quoted in the wrong currency look like a depeg. The class model refuses a mismatched quote (#189).
- Availability: M1-external.
- Collected today: no.

## 3. Concentration
Question: how much of the supply, trading or liquidity sits with a few parties? Known custodial, bridge, contract, burn and issuer-treasury addresses are excluded, and every exclusion carries one of those reasons; an exclusion without a reason is refused.
Not applicable: never. A subject with too few holders is `insufficient`.

#### `top_n_holder_share`
- Formula: sum of the top `n` balances / total, after stated exclusions.
- Unit: fraction of non-excluded supply.
- Window: point in time.
- Required observations: a holder list with balances, an exclusion list with reasons, and the holder chain namespace.
- Address policy (#621, from `docs/data-contracts/identifiers.md`): holders and exclusions are keyed by `holderKey(address, chain_namespace, checksum)`.
  - `eip155`: lower case. All-lower and all-upper spellings are accepted. A mixed-case spelling must match the EIP-55 checksum given by the caller's `checksum` (`toChecksumAddress` in `worker/lib/ids.js`, injected so this widely imported module adds no hash dependency). Without a checksum speller, or on a mismatch, the address is refused (`address_not_valid_for_chain`).
  - `bip122`: hex is lower-cased; other spellings are compared exactly.
  - `solana`: base58 is case-sensitive and never folded.
  - No namespace stated: exact comparison, for holders and exclusions alike, reported as `address_policy: exact_unspecified_chain`.
  - Case sensitivity is therefore intentional only where the chain policy says so.
- Duplicate rows: rows that resolve to one holder collapse when their balances agree (a redelivery) and are refused when they differ (`conflicting_balances_for_one_holder`). One address has one balance, so two spellings are never summed.
- Sources: indexer.
- Staleness limit: null (to be measured).
- Failure mode: an unlabelled exchange or bridge wallet inflates the share. One entity behind many addresses deflates it.
- Availability: M2-external.
- Collected today: no.

#### `top_n_venue_share`
- Formula: sum of the top `n` venue volumes / total measured volume.
- Unit: fraction of measured volume.
- Window: a parameter (for example P30D).
- Required observations: per-venue volume.
- Sources: market_feed.
- Staleness limit: null (to be measured).
- Failure mode: wash trading on one venue inflates its share.
- Availability: M1-external.
- Collected today: no.

#### `top_n_lp_share`
- Formula: sum of the top `n` liquidity-provider positions / total measured pool liquidity, after stated exclusions (for example a router or staking contract that holds positions for others is excluded with reason `contract`, and its underlying owners are counted instead when they are known).
- Unit: fraction of measured pool liquidity.
- Window: point in time.
- Required observations: per-provider position value in each measured pool.
- Sources: indexer.
- Staleness limit: null (to be measured).
- Failure mode: one provider spread over many addresses deflates the share; a wrapper contract that is not excluded inflates it. Fewer providers than `n` is `insufficient`.
- Availability: M2-external.
- Collected today: no.

## 4. Governance
Question: who can change the asset or its rules, by what process, and with what delay? This uses control facets from #110.
Not applicable: when the asset is verified to have no admin controls (`immutable_verified`). An empty control list without verification is `insufficient`, not the best value.

#### `control_facets`
- Formula: the list of {facet: upgrade | pause | mint | freeze | parameter; holder type: eoa | multisig | governance | timelock; delay in seconds}.
- Unit: typed list.
- Window: point in time.
- Required observations: the contract's control roles, and the holder type of each role.
- Sources: node_rpc, curated_research.
- Staleness limit: null (to be measured).
- Failure mode: roles reachable through a proxy admin or a delegate call are missed. A multisig's signers may be one party.
- Availability: later-first-party.
- Collected today: no.

#### `min_change_delay_seconds`
- Formula: the minimum delay over all control facets.
- Unit: seconds.
- Window: point in time.
- Required observations: `control_facets`.
- Sources: node_rpc, curated_research.
- Staleness limit: null (to be measured).
- Failure mode: an emergency path with zero delay that is not modelled as a facet.
- Availability: later-first-party.
- Collected today: no.

## 5. Operational dependencies
Question: which outside parties and systems does the subject rely on to keep its value or function?
Not applicable: never. An unresearched subject is `insufficient`.

#### `dependency_list`
- Formula: a list of {id, type: bridge | custodian | sequencer | upstream_protocol | issuer | oracle, source, as-of}, grouped by type. Each entry needs a type, a source and a date.
- Unit: typed list.
- Window: point in time.
- Required observations: research notes or issuer filings naming each dependency.
- Sources: curated_research, issuer_filing.
- Staleness limit: null (to be measured).
- Failure mode: transitive dependencies (a dependency's dependency) are missed unless researched.
- Availability: M2-external.
- Collected today: no.

## 6. Data and oracle quality
Question, part A: how does the asset's own price or NAV reach the chain? Part B: how good is *our* observation of it? Part B feeds confidence and coverage only.
Not applicable: part A for assets with no price dependence.

#### `price_dependency_count`
- Formula: the number of `oracle` entries in `dependency_list`.
- Unit: count.
- Window: point in time.
- Required observations: `dependency_list`.
- Sources: curated_research, indexer.
- Staleness limit: null (to be measured).
- Failure mode: a count says nothing about each oracle's design. Grading oracles is not claimed.
- Availability: M2-external.
- Collected today: no.

#### `observation_agreement`
- Formula: across fresh observations from distinct sources: source count, and spread = (max − min) / min. Spread above the limit is `conflicting`. No fresh observation is `stale`.
- Unit: fraction; feeds confidence, not severity.
- Window: point in time.
- Required observations: at least the minimum number of sources within the age limit.
- Sources: market_feed, indexer.
- Staleness limit: null (to be measured).
- Failure mode: sources that copy each other agree without being independent.
- Availability: M1-external.
- Collected today: no.

## Class mapping
Each class track maps its factors onto these keys, or records a class-specific dimension with a justification. The machine-readable mapping is `CLASS_MAPPINGS` in `worker/lib/common-dimensions.js`.

| Track | Factor | Maps to | Justification or note |
|---|---|---|---|
| stablecoin (#189, draft #379) | peg_stress | volatility_drawdown | Pegged treatment |
| | reserve_evidence | class-specific | Reserve attestation exists only for reserve-backed assets |
| | collateral | class-specific | Property of the issuance mechanism |
| | redemption | liquidity | Primary path, alongside secondary exit cost |
| | freeze_controls | governance | |
| | oracle_dependence | data_oracle_quality | |
| RWA (#190, draft #383) | legal_claim | class-specific | Claim and ranking come from offering documents |
| | issuer_custodian | operational_dependencies | |
| | nav_valuation | data_oracle_quality | The asset's own price dependence |
| | reserve_attestation | class-specific | Off-chain holdings have no on-chain measure |
| | settlement | liquidity | Primary settlement cycle |
| | gates_recourse | class-specific | Contractual terms |
| native crypto (#187, draft #440) | consensus_finality | class-specific | Finality and reorgs are properties of the network itself |
| | concentration | concentration | Operator and client shares instead of holder balances |
| | liveness | operational_dependencies | Halts and degraded periods of the network |
| | custody | governance | Protocol-level freeze or admin capability (who can change or stop holdings), as the native evaluator states |
| | market_liquidity | liquidity | Exit cost at the ladder |
| protocol token (#188, draft #400) | supply_unlocks | class-specific | Unlocks and mint authority dilute a governance token |
| | governance_controls | governance | |
| | treasury | class-specific | Treasury held in the protocol's own token is reflexive |
| | exploit_history | operational_dependencies | Incident record of the governed protocol |
| | realizable_liquidity | liquidity | Exit cost at the ladder; protocol-owned liquidity stated separately |
| derivative position (#191, draft #433) | underlying | class-specific | Look-through to the underlying asset's own dimensions |
| | counterparty | operational_dependencies | Issuer or protocol and its redemption path |
| | leverage | class-specific | Leverage comes from the position structure |
| | slashing | operational_dependencies | Validator operators of a staking position |
| | depeg | volatility_drawdown | Pegged treatment: discount to the underlying |
| | bridge | operational_dependencies | Bridge of a bridged representation |
| NFT collection (#192, draft #437) | sales_activity | liquidity | Executed, wash-filtered sales |
| | ownership_concentration | concentration | Holders after escrow, staking and bridge exclusions |
| | bid_depth | liquidity | Executable bids at item-count ladder sizes |
| | metadata_mutability | governance | Who can change what the token points to |

The factor keys are copied from each draft's evaluator. `test/class-acceptance.mjs` (#444) checks them against the class modules on main. The draft numbers in the table are the PRs that first proposed each track.

## Keys and storage
The dimension keys are `COMMON_DIMENSIONS` in `worker/lib/common-dimensions.js`, re-exported as `DIMENSION_KEYS` from `worker/lib/quantity.js`. Keys are stable once a snapshot uses them; a rename is an additive alias. Adopting the keys in the `dimension_values` table (#175) is a follow-up to #331.

## References to consult
Listed in #177 (LlamaRisk, CoinGecko methodology, S&P stablecoin stability assessment). Their contents are not asserted here.
