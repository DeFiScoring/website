# Chain facts that each rating engine needs

<!-- Written by scripts/chain-state-inputs.mjs from chain-state-inputs.json. Do not edit by hand. -->

Issue #1721. Read by the ingestion work (#144). Data: [chain-state-inputs.json](chain-state-inputs.json). Suite: `test/chain-state-inputs.mjs`.

The facts each rating engine needs, and the read that gives each one. A list, not a collector: no row says that a read runs today. It has 112 rows: 75 chain reads, 34 facts that a node cannot give, and 3 facts that no operation reads yet.

## How to read a row

- **Read:** an operation of `worker/lib/chain/interface.js` with its contract function or event. An operation that starts with `index` needs an address index. A standard node does not have one.
- **Dataset:** an entry of [the evidence manifest](../models/evidence-manifest.json), or `missing` when no entry exists yet.
- **Freshness:** no budget is approved, so every row says "not decided" and names the issue that decides.
- **Finality:** `published` needs a finalized block and an approved finality rule. `interactive` is a private view, and never supports a published rating.
- **When missing:** what the engine does today, with the code or field in its source. A failed read must reach the engine as missing, never as 0.

## Facts that no operation reads yet

The egress list allows the two calls below, but `interface.js` has no operation for them. A new operation is a change to the chain interface, not to this list.

| Fact | Needs | Row |
| --- | --- | --- |
| Implementation and admin of an EIP-1967 proxy | A storage read at a block (eth_getStorageAt) | `control.proxy_slot` |
| Hash of the deployed code | A code read at a block (eth_getCode) | `control.code_hash` |
| Whether the reviewed code is the deployed code | A code read at a block (eth_getCode) | `protocol.audit_correspondence` |

## Stablecoin class model

`worker/lib/class-stablecoin.js`. Owner: #189.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Supply outstanding, the lower half of the collateral ratio | token base units, with the token's decimals | `callAt` `totalSupply()`, `decimals()` | `stb.collateral` | not decided (#146) | `published` | The collateral dimension is insufficient. The ratio is not computed from an assumed supply (`collateral_record_incomplete`) | #189 |
| Collateral held by each registered reserve contract. The value in USD also needs a price, which is not a chain read. | token base units per collateral asset | `callAt` `balanceOf(address)`, `decimals()` | `stb.collateral` | not decided (#146) | `published` | The collateral dimension is insufficient: an unreadable row could be the breach (`collateral_record_incomplete`) | #189 |
| Who can freeze or block a holder. That a contract has a freeze function at all is a reviewed finding from its source code. This read gives the current holder. | address or role | `callAt` `blacklister()` (example; the name differs per contract) | `stb.freeze` | not decided (#146) | `published` | Freeze controls are insufficient. Unknown is never read as cannot freeze (`freeze_capability_unknown`) | #189 |
| Use of the freeze function in the window | dated events | `getLogs` `Blacklisted(address)` (example; the name differs per contract) | `stb.freeze` | not decided (#146) | `published` | Freeze controls are insufficient. No list is never read as never used (`freeze_events_unrecorded`) | #189 |
| Price feeds that the collateral system depends on | list of contract addresses | `callAt` `getSourceOfAsset(address)` (example; the name differs per contract) | `stb.oracle` | not decided (#146) | `published` | Oracle dependence is insufficient (`oracle_fact_missing`) | #189 |
| Price per venue in the reference currency | reference-currency units per token | Not a chain read: `market_feed` | `stb.prices` | not decided (#146) | — | Peg stress is insufficient and the unobserved time is counted (`insufficient_venues`) | #189 |
| Registered reference currency | ISO currency code | Not a chain read: `curated_research` | `stb.reference` | not decided (#146) | — | Peg stress is insufficient. No reference is assumed (`reference_mismatch`) | #189 |
| Reserve attestation: date, type, period and scope | dated document | Not a chain read: `issuer_disclosure` | `stb.attestations` | not decided (#146) | — | Reserve evidence is insufficient (`no_dated_reserve_evidence`) | #189 |
| Who may redeem, and past suspensions | access class and dated periods | Not a chain read: `issuer_disclosure` | `stb.redemption` | not decided (#146) | — | Redemption is insufficient. No list is never read as never suspended (`suspension_history_unrecorded`) | #189 |

## Tokenized real-world-asset class model

`worker/lib/class-rwa.js`. Owner: #190.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Net asset value from an on-chain feed, where the issuer names one. The time of the report is the feed's updatedAt, not the block time. | currency units per share, and the feed's own update time | `callAt` `latestRoundData()`, `decimals()` | `rwa.nav_valuation` | not decided (#146) | `published` | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Tokens issued, shown as a size measure | token base units, with the token's decimals | `callAt` `totalSupply()`, `decimals()` | `missing` | not decided (#146) | `published` | The size is not shown. It never changes a severity (`SIZE_FIELDS`) | #190 |
| Transfers or redemptions stopped by the contract | dated events | `getLogs` `Paused(address)`, `Unpaused(address)` | `rwa.gate_events` | not decided (#146) | `published` | Gates and recourse is insufficient. No list is never read as no gate used (`gate_events`) | #190 |
| Claim and its priority | dated document with its reference | Not a chain read: `issuer_disclosure` | `rwa.legal_claim` | not decided (#146) | — | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Issuer and custodian | dated document with its reference | Not a chain read: `issuer_disclosure` | `rwa.issuer_custodian` | not decided (#146) | — | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Reserve attestation | dated document with its reference | Not a chain read: `issuer_disclosure` | `rwa.reserve_attestation` | not decided (#146) | — | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Settlement terms | days, and a dated document | Not a chain read: `issuer_disclosure` | `rwa.settlement` | not decided (#146) | — | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Gate rights and recourse | dated document with its reference | Not a chain read: `issuer_disclosure` | `rwa.gates_recourse` | not decided (#146) | — | The factor is undocumented and the rating is withheld (`undocumented`) | #190 |
| Date of the next review | date | Not a chain read: `curated_research` | `rwa.review_cadence` | not decided (#146) | — | Confidence drops in the grace period, then the rating is withheld (`review_expired`) | #190 |

## Native asset class model

`worker/lib/class-native.js`. Owner: #187.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Time from a block to its finalized state. Only a chain with an approved finality rule has a finalized head. #1720 and #208 hold the open rules. | seconds | `getHead` | `nat.consensus` | not decided (#146) | `published` | Consensus and finality is insufficient (`consensus_profile_unknown`) | #187 |
| Depth and date of a replaced block. One node sees only the reorgs that happen while it is watching. | blocks, and a date | `getBlock` | `nat.consensus` | not decided (#146) | `published` | Consensus and finality is insufficient. An unplaced reorg is never read as no deep reorg (`consensus_record_incomplete`) | #187 |
| Gaps between blocks, for halts and degraded periods | hours | `getBlock` | `nat.liveness` | not decided (#146) | `published` | Liveness is insufficient. A gap in our own reading is observation_dropout, never a halt (`liveness_review_missing`) | #187 |
| Share of stake or hash per operator. Consensus-layer data. No operation in interface.js reads it. | fraction | Not a chain read: `curated_research` | `nat.operator_shares` | not decided (#146) | — | Concentration is insufficient (`operator_distribution_unavailable`) | #187 |
| Share per client implementation | fraction | Not a chain read: `curated_research` | `nat.client_shares` | not decided (#146) | — | Concentration is insufficient (`client_distribution_unavailable`) | #187 |
| Protocol-level freeze or admin capability | two booleans | Not a chain read: `curated_research` | `nat.custody` | not decided (#146) | — | Custody is insufficient. Absence is recorded only when observed (`custody_capabilities_not_observed`) | #187 |
| Exit cost at every ladder size | basis points per size | Not a chain read: `market_feed` | `nat.ladder_depth` | not decided (#146) | — | Market liquidity is insufficient (`reference_size_not_on_ladder`) | #187 |
| Largest price fall in the window | fraction | Not a chain read: `market_feed` | `nat.drawdown` | not decided (#146) | — | Market liquidity is insufficient (`market_liquidity`) | #187 |

## Derivative, liquid-staking, pool and bridged position model

`worker/lib/class-derivative.js`. Owner: #191.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Underlying units per derivative unit. A token that is not an ERC-4626 vault has its own rate function, named in its registry record. | exact ratio of base units | `callAt` `convertToAssets(uint256)`, `decimals()` | `drv.relationship` | not decided (#146) | `published` | The rating is withheld. A missing ratio is never 1 (`exchange_rate_unsourced`) | #191 |
| Supply of the derivative and of its underlying | token base units, with the token's decimals | `callAt` `totalSupply()`, `decimals()` | `missing` | not decided (#146) | `published` | The claim on that underlying stays unresolved (`underlying_supply_missing`) | #191 |
| Pool price and active liquidity | sqrt price (Q64.96), and liquidity units | `callAt` `slot0()`, `liquidity()` | `drv.pool_state` | not decided (#146) | `published` | The underlying is unresolved and the position is not rated (`pool_state_unusable`) | #191 |
| Range and liquidity of one pool position | ticks, and liquidity units | `callAt` `positions(uint256)` | `drv.pool_state` | not decided (#146) | `published` | The underlying is unresolved and the position is not rated (`pool_state_unusable`) | #191 |
| Length of the redemption queue. The contract gives an amount. Days need a documented rule for each token. | days | `callAt` `unfinalizedStETH()` (example; the name differs per contract) | `drv.counterparty` | not decided (#146) | `published` | Counterparty is insufficient (`queue_length_unknown`) | #191 |
| Whether one key can upgrade the wrapper | holder address and holder type | `callAt` `owner()`, `hasRole(bytes32,address)` (example; the name differs per contract) | `drv.counterparty` | not decided (#146) | `published` | Confidence drops one step and a note names the gap (`upgrade_control_unstated`) | #191 |
| Stake per node operator | units of the staked asset per operator | `callAt` `getNodeOperatorsCount()` (example; the name differs per contract) | `drv.validator_set` | not decided (#146) | `published` | Slashing is insufficient. An operator with unreadable stake may be the largest (`validator_set_unknown`) | #191 |
| Signers needed to move bridged funds | signatures, out of a number of signers | `callAt` `getThreshold()`, `getOwners()` | `drv.bridge_security` | not decided (#146) | `published` | The bridge factor is insufficient. Unknown is never enough signers (`multisig_threshold_unknown`) | #191 |
| Leverage of the position's strategy | ratio | Not a chain read: `issuer_disclosure` | `drv.leverage` | not decided (#146) | — | Leverage is insufficient (`leverage_unknown`) | #191 |
| Market discount to the redemption value | fraction per time | Not a chain read: `market_feed` | `drv.discount_series` | not decided (#146) | — | Depeg is insufficient (`discount_series_missing`) | #191 |
| Security incidents of the bridge | dated events with a source | Not a chain read: `curated_research` | `drv.bridge_security` | not decided (#146) | — | The bridge factor is insufficient (`incident_record_incomplete`) | #191 |
| Rating of every underlying, from one snapshot. Our own published rating of the underlying, not an outside source. | severity 0-100 per dimension | Not a chain read: `curated_research` | `drv.underlying_ratings` | not decided (#146) | — | The position is unresolved. An underlying without a rating is never read as low risk (`underlying_not_in_snapshot`) | #191 |

## NFT collection class model

`worker/lib/class-nft.js`. Owner: #192.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Token standard of the contract | erc721 or erc1155 | `callAt` `supportsInterface(bytes4)` | `nft.identity` | not decided (#146) | `published` | The collection is excluded (`not_a_collection`) | #192 |
| Number of items. Many collections have no totalSupply(). Then the count comes from the transfer events. | items | `callAt` `totalSupply()` | `nft.supply` | not decided (#146) | `published` | Sales activity is insufficient (`executed_sales_unavailable`) | #192 |
| Items per holder, built from every transfer. Needs the full range from the deployment block. An ERC-1155 collection has other events. | items per address | `getLogs` `Transfer(address,address,uint256)` | `nft.holders` | not decided (#146) | `published` | Ownership concentration is insufficient (`holder_distribution_unavailable`) | #192 |
| Where metadata is stored and who can change it | storage class, and holder address | `callAt` `tokenURI(uint256)`, `owner()` (example; the name differs per contract) | `nft.metadata` | not decided (#146) | `published` | Metadata mutability is insufficient (`metadata_control_unknown`) | #192 |
| Executed sales in the window | currency units, with buyer, seller and venue | Not a chain read: `marketplace` | `nft.sales` | not decided (#146) | — | Sales activity is insufficient (`executed_sales_unavailable`) | #192 |
| Executable bids | currency units per item, and quantity | Not a chain read: `marketplace` | `nft.bids` | not decided (#146) | — | Bid depth is insufficient. The ask floor never replaces a bid (`bids_unavailable`) | #192 |

## Protocol token class model

`worker/lib/class-protocol-token.js`. Owner: #188.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Total supply | token base units, with the token's decimals | `callAt` `totalSupply()`, `decimals()` | `pt.circulating_supply` | not decided (#146) | `published` | Supply and unlocks is insufficient (`circulating_supply_missing`) | #188 |
| Balances of the published non-circulating addresses. The address list is a reviewed record. Total supply alone is not circulating supply. | token base units, with the token's decimals | `callAt` `balanceOf(address)`, `decimals()` | `pt.circulating_supply` | not decided (#146) | `published` | Supply and unlocks is insufficient (`circulating_supply_missing`) | #188 |
| Who can mint | holder address or role | `callAt` `owner()`, `hasRole(bytes32,address)` (example; the name differs per contract) | `pt.mint_authority` | not decided (#146) | `published` | Supply and unlocks is insufficient (`mint_authority_unknown`) | #188 |
| Holder of the upgrade and admin roles | holder address or role | `callAt` `owner()`, `hasRole(bytes32,address)` (example; the name differs per contract) | `pt.control_facets` | not decided (#146) | `published` | Governance controls is insufficient (`controls_unknown_or_unsourced`) | #188 |
| Delay before a change takes effect | seconds | `callAt` `getMinDelay()` | `pt.control_facets` | not decided (#146) | `published` | Governance controls is insufficient (`controls_unknown_or_unsourced`) | #188 |
| Token balances of the disclosed treasury addresses | token base units, with the token's decimals | `callAt` `balanceOf(address)`, `decimals()` | `pt.treasury` | not decided (#146) | `published` | Treasury is insufficient (`treasury_undisclosed`) | #188 |
| Native balance of the disclosed treasury addresses | smallest native unit | `getBalanceAt` | `pt.treasury` | not decided (#146) | `published` | Treasury is insufficient (`treasury_undisclosed`) | #188 |
| Tokens held that the disclosure does not list. A standard node cannot list the tokens of an address. An index answer can show a gap. It cannot support a published value. | token addresses and base units | `indexTokenHoldings` | `pt.treasury` | not decided (#146) | `interactive` | Nothing is added to the treasury (`treasury_undisclosed`) | #188 |
| Share of a pool that the protocol owns. Only pools with a fungible pool token. A position in a range pool uses the pool position read. | fraction of pool token supply | `callAt` `balanceOf(address)`, `totalSupply()` | `pt.protocol_owned_liquidity` | not decided (#146) | `published` | Realizable liquidity is insufficient (`depth_not_measured`) | #188 |
| Tokens released per date | token units per date | Not a chain read: `issuer_disclosure` | `pt.unlock_schedule` | not decided (#146) | — | Supply and unlocks is insufficient (`unlock_schedule_unavailable`) | #188 |
| Incident record | dated events with a source | Not a chain read: `curated_research` | `pt.incidents` | not decided (#146) | — | Exploit history is insufficient. No record is never read as safe (`incident_review_missing`) | #188 |
| Exit cost at every ladder size | basis points per size | Not a chain read: `market_feed` | `pt.ladder_depth` | not decided (#146) | — | Realizable liquidity is insufficient (`depth_not_measured`) | #188 |

## Economic look-through graph

`worker/lib/lookthrough-graph.js`. Owner: #749.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Quantity held by an address | token base units, with the token's decimals | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The revision is not valid and is not evaluated (`quantity must be a non-negative decimal string`) | #749 |
| Units received per vault share. The adapter must refuse the claim when the read fails, not leave the rate out. | exact ratio of base units | `callAt` `convertToAssets(uint256)`, `decimals()` | `missing` | not decided (#146) | `published` | A rate that is not a number makes the revision invalid. An absent rate is read as 1, which is a wrong value (`rate must be a non-negative decimal`) | #749 |
| Capacity that several holdings share | units of the facility's asset | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The revision is not valid and is not evaluated (`capacity must be a non-negative decimal`) | #749 |
| Value of one unit at the common time | currency units per token unit | Not a chain read: `market_feed` | `missing` | not decided (#146) | — | The revision is not valid and is not evaluated (`unit_value must be a non-negative decimal string`) | #749 |
| Reviewed relations between assets | relation with its evidence | Not a chain read: `curated_research` | `missing` | not decided (#146) | — | The revision is not valid and is not evaluated (`evidence is required`) | #749 |

## Vault and market look-through

`worker/lib/lending/morpho-lookthrough.js`, `worker/lib/lending/morpho-events.js`. Owner: #749.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Supplied and borrowed totals, shares, fee and last accrual | asset base units, shares, and unix seconds | `callAt` `market(bytes32)` | `missing` | not decided (#146) | `published` | The look-through is withheld when the markets are not at one time (`markets_not_accrued_to_one_time`) | #749 |
| Loan asset, collateral asset, oracle, rate model and threshold | addresses, and a fraction with 18 decimals | `callAt` `idToMarketParams(bytes32)` | `missing` | not decided (#146) | `published` | The market is withheld, and so is every vault that uses it (`unknown_market_configuration`) | #749 |
| Shares and collateral of one holder, or of a vault. An allocation left out cannot be seen here. The reader must fail when one position read fails. | shares, and asset base units | `callAt` `position(bytes32,address)` | `missing` | not decided (#146) | `published` | An impossible allocation withholds the result (`allocation_exceeds_market_supply`) | #749 |
| Markets that a vault allocates to | list of market ids | `callAt` `withdrawQueueLength()`, `withdrawQueue(uint256)` | `missing` | not decided (#146) | `published` | A market that is not supplied withholds the result (`unknown_market_configuration`) | #749 |
| Supply cap per market | asset base units | `callAt` `config(bytes32)` | `missing` | not decided (#146) | `published` | The cap is shown as absent. The allocation is unchanged (`allocations_vs_caps`) | #749 |
| Vault shares issued | share base units, with the vault's decimals | `callAt` `totalSupply()`, `decimals()` | `missing` | not decided (#146) | `published` | The look-through is withheld (`vault_shares_inconsistent`) | #749 |
| Vault shares of the holder. The engine reads an absent holder as 0. The adapter must fail on a failed read, not leave the holder out. | share base units, with the vault's decimals | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The look-through is withheld when shares do not add up (`vault_shares_inconsistent`) | #749 |
| Collateral price of the market | loan units per collateral unit, scaled by 1e36 | `callAt` `price()` | `missing` | not decided (#146) | `published` | Collateral value and health are withheld (`missing_quote`) | #749 |
| Every supply, borrow, repayment and liquidation of the market. A missing event that leaves the sums intact cannot be seen. The reader must prove the range is complete. | asset base units and shares per event | `getLogs` `AccrueInterest(bytes32,uint256,uint256,uint256)`, `Supply(bytes32,address,address,uint256,uint256)`, `Withdraw(bytes32,address,address,address,uint256,uint256)`, `Borrow(bytes32,address,address,address,uint256,uint256)`, `Repay(bytes32,address,address,uint256,uint256)`, `SupplyCollateral(bytes32,address,address,uint256)`, `WithdrawCollateral(bytes32,address,address,address,uint256)`, `Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)` | `missing` | not decided (#146) | `published` | The second calculation is withheld, so nothing may be published (`unknown_event`) | #749 |

## Treasury payment calendar

`worker/lib/risk/fx-treasury.js`. Owner: #783.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Token balance per treasury address | token base units, with the token's decimals | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `interactive` | The engine takes a balance as given. The adapter must refuse a failed read, not send 0 (`a balance cannot be negative`) | #783 |
| Native balance per treasury address | smallest native unit | `getBalanceAt` | `missing` | not decided (#146) | `interactive` | The engine takes a balance as given. The adapter must refuse a failed read, not send 0 (`a balance cannot be negative`) | #783 |
| Incoming token transfers to a treasury address. An ERC-20 log query filtered by recipient. A native transfer has no event and needs an address index. | token base units, with block time | `getLogs` `Transfer(address,address,uint256)` | `missing` | not decided (#146) | `interactive` | The leg is unknown and not spendable (`receipt_overdue`) | #783 |
| Transfer history of an address, native transfers included. A standard node has no address history. | transfers with block time | `indexTransfers` | `missing` | not decided (#146) | `interactive` | The leg is unknown and not spendable (`receipt_overdue`) | #783 |
| Executable bid and ask | currency units per currency unit | Not a chain read: `market_feed` | `missing` | not decided (#146) | — | The amount is unvalued. No amount is shown (`no_fx_route`) | #783 |
| Bank holidays per calendar | dates | Not a chain read: `curated_research` | `missing` | not decided (#146) | — | The settlement window is unknown (`holiday_calendar_missing`) | #783 |

## Protocol control evidence and control events

`worker/lib/deployment-evidence.js`, `worker/lib/control-events.js`. Owner: #506.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Change of the implementation | dated events | `getLogs` `Upgraded(address)`, `BeaconUpgraded(address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Change of the proxy admin | dated events | `getLogs` `AdminChanged(address,address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Transfer of ownership | dated events | `getLogs` `OwnershipTransferred(address,address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Roles granted and revoked | dated events | `getLogs` `RoleGranted(bytes32,address,address)`, `RoleRevoked(bytes32,address,address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Contract paused and resumed | dated events | `getLogs` `Paused(address)`, `Unpaused(address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Change scheduled and executed | dated events | `getLogs` `CallScheduled(bytes32,uint256,address,uint256,bytes,bytes32,uint256)`, `CallExecuted(bytes32,uint256,address,uint256,bytes)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Price source changed | dated events | `getLogs` `AssetSourceUpdated(address,address)`, `PriceOracleUpdated(address)` | `missing` | not decided (#146) | `published` | The deployment reads source_unavailable. It never reads as no event (`source_unavailable`) | #506 |
| Implementation behind a beacon | contract address | `callAt` `implementation()` | `missing` | not decided (#146) | `published` | The deployment state is proxy-unresolved (`proxy-unresolved`) | #506 |
| Implementation and admin of an EIP-1967 proxy. Upgrade events show changes since the start block. They do not prove the current value of the slot. | contract address | **No operation yet.** A storage read at a block (eth_getStorageAt) | `missing` | not decided (#146) | — | The deployment state is proxy-unresolved (`proxy-unresolved`) | #506 |
| Hash of the deployed code | keccak-256 of runtime code | **No operation yet.** A code read at a block (eth_getCode) | `missing` | not decided (#146) | — | The field is unknown, and an audit is not-assessed against it (`implementation_code_hash`) | #506 |
| Holder of the upgrade, admin, pause and emergency roles | holder address or role | `callAt` `owner()`, `hasRole(bytes32,address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The facet is unknown. It never reads as none (`upgrade_authority`) | #506 |
| Threshold and signers of a multisig holder | signatures required, and signers | `callAt` `getThreshold()`, `getOwners()` | `missing` | not decided (#146) | `published` | The facet is unknown. It never reads as none (`multisig_threshold`) | #506 |
| Delay of the timelock | seconds | `callAt` `getMinDelay()` | `missing` | not decided (#146) | `published` | The facet is unknown. It never reads as none (`timelock_delay`) | #506 |
| Whether the contract is paused at the block. The state of the pause. Who can pause comes from the holder row. | boolean | `callAt` `paused()` | `missing` | not decided (#146) | `published` | The facet is unknown. It never reads as none (`pause_power`) | #506 |
| Audit scope, version and remediation | dated document | Not a chain read: `issuer_disclosure` | `missing` | not decided (#146) | — | The correspondence is not-assessed. An audit count is never read (`not-assessed`) | #506 |

## Protocol risk track

`worker/lib/protocol-track.js`. Owner: #505.

| Fact | Unit | Read | Dataset | Freshness | Finality | When missing | Owner |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Control observations per deployment. The rows of the control engine supply this factor. It has no collector of its own. | holder address, seconds and signatures | `callAt` `owner()`, `hasRole(bytes32,address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`control_evidence_missing`) | #505 |
| Whether the reviewed code is the deployed code | keccak-256 of runtime code | **No operation yet.** A code read at a block (eth_getCode) | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Price source per asset | list of contract addresses | `callAt` `getSourceOfAsset(address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Bridges, custodians and upstream protocols | list with evidence | Not a chain read: `curated_research` | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Recorded loss events | dated events with a source | Not a chain read: `curated_research` | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`not_reviewed`) | #505 |
| Collateral per asset. Shares also need a price per asset, which is not a chain read. | token base units per asset | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Supplied, borrowed and withdrawable amounts per market | asset base units | `callAt` `getReserveData(address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Loan-to-value, threshold, bonus and caps per market | basis points, and asset units | `callAt` `getReserveConfigurationData(address)`, `getReserveCaps(address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| The protocol's own liquidation condition | documented formula | Not a chain read: `issuer_disclosure` | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Reserve balance per market. The reserve address is a reviewed record. | asset base units | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Bad debt per market. Protocol versions without such a function need their liquidation events. | asset base units | `callAt` `getReserveDeficit(address)` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Pool state for the exit-cost ladder | sqrt price (Q64.96), and liquidity units | `callAt` `slot0()`, `liquidity()` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Liquidity at each price step near the price | liquidity units per tick | `callAt` `tickBitmap(int16)`, `ticks(int24)` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Liquidity added and removed per provider. Most positions belong to a position manager contract. The holder then needs its transfer events. | liquidity units per address | `getLogs` `Mint(address,address,int24,int24,uint128,uint256,uint256)`, `Burn(address,int24,int24,uint128,uint256,uint256)` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Token balances of the pool | token base units per asset | `callAt` `balanceOf(address)`, `decimals()` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Share of the provider return that is paid as incentives | fraction, with a schedule | Not a chain read: `issuer_disclosure` | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Stake per node operator | units of the staked asset per operator | `callAt` `getNodeOperatorsCount()` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Size of the withdrawal queue | units of the staked asset | `callAt` `unfinalizedStETH()` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Market discount to the redemption value. The redemption value is the vault rate read. | fraction | `callAt` `slot0()`, `liquidity()` | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Staked assets against receipt supply | units of the staked asset, and token base units | `callAt` `getTotalPooledEther()`, `totalSupply()` (example; the name differs per contract) | `missing` | not decided (#146) | `published` | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |
| Slashing events of the operator set. Consensus-layer data. No operation in interface.js reads it. | dated events | Not a chain read: `curated_research` | `missing` | not decided (#146) | — | The factor is insufficient. A required factor also withholds the rating (`evidence_missing`) | #505 |

## Engines that need no chain read

- `worker/lib/risk/governed-change.js`: It takes control events that the control engine has already read. It needs no chain read of its own.

## One read, several engines

Collect each of these once. The same call always has the same name.

| Shared read | Call | Used by |
| --- | --- | --- |
| `erc20.total_supply` | `callAt` `totalSupply()`, `decimals()` | `stablecoin.supply`, `rwa.supply`, `derivative.supply`, `protocol_token.supply`, `morpho_lookthrough.vault_supply` |
| `erc20.balance_of` | `callAt` `balanceOf(address)`, `decimals()` | `stablecoin.collateral_balance`, `protocol_token.locked_balances`, `protocol_token.treasury_tokens`, `lookthrough_graph.holding`, `lookthrough_graph.facility_capacity`, `morpho_lookthrough.vault_balance`, `treasury.token_balance`, `protocol.collateral_concentration`, `protocol.reserves`, `protocol.pool_imbalance` |
| `oracle.asset_source` | `callAt` `getSourceOfAsset(address)` | `stablecoin.oracle_dependencies`, `protocol.oracle_dependence` |
| `control.pause_events` | `getLogs` `Paused(address)`, `Unpaused(address)` | `rwa.gate_events`, `control.pause_events` |
| `vault.share_rate` | `callAt` `convertToAssets(uint256)`, `decimals()` | `derivative.exchange_rate`, `lookthrough_graph.vault_rate` |
| `pool.v3_state` | `callAt` `slot0()`, `liquidity()` | `derivative.pool_state`, `protocol.exit_cost_ladder`, `protocol.receipt_discount` |
| `staking.withdrawal_queue` | `callAt` `unfinalizedStETH()` | `derivative.redemption_queue`, `protocol.withdrawal_queue` |
| `control.holder` | `callAt` `owner()`, `hasRole(bytes32,address)` | `derivative.upgrade_control`, `protocol_token.mint_authority`, `protocol_token.control_holder`, `control.holder`, `protocol.control_evidence` |
| `staking.operators` | `callAt` `getNodeOperatorsCount()` | `derivative.validator_set`, `protocol.operator_concentration` |
| `multisig.threshold` | `callAt` `getThreshold()`, `getOwners()` | `derivative.bridge_threshold`, `control.multisig` |
| `token.transfer_events` | `getLogs` `Transfer(address,address,uint256)` | `nft.holders`, `treasury.receipts` |
| `timelock.delay` | `callAt` `getMinDelay()` | `protocol_token.timelock_delay`, `control.timelock_delay` |
| `native.balance` | `getBalanceAt` | `protocol_token.treasury_native`, `treasury.native_balance` |
