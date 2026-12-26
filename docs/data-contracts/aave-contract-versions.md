# Aave V3 rules per contract version (C6, #790)

`worker/lib/lending/aave-versions.js` says which rules apply to which Aave V3 contract version. `aave-replay.js` and `aave-liquidation.js` use it. The manifest names the version in `implementation.contract_version`, as `"3.0"` to `"3.7"`. Nothing infers it. Without it, or with any other text, no balance and no health factor is given (`contract_version_unstated`, `unsupported_contract_version`).

Everything here is synthetic. The checks show agreement with the published contract source on made-up markets. They show nothing about a live Aave market, and nobody has checked which version a real pool runs.

## Sources

Each rule was read in the Solidity at one tag, not in a summary.

| Version | Source | Commit |
|---|---|---|
| 3.0 | `aave/aave-v3-core` v1.19.4 (the 3.0.2 line) | `b74526a7bc67a3a117a1963fc871b3eb8cea8435` |
| 3.1 | `aave-dao/aave-v3-origin` v3.1.0 | `e627c7428cbb358b9c84b601a009a86b4b871c08` |
| 3.2 | same, v3.2.0 | `7c6023e64a1c462f138997ec122d49a97a3d4890` |
| 3.3 | same, v3.3.0 | `5431379f8beb4d7128c84a81ced3917d856efa84` |
| 3.4 | same, v3.4.0 | `d7a64127dbecb944a73670fbe6fba136329d9e15` |
| 3.5 | same, v3.5.0 | `6138e1fda45884b6547d094a1ddeef43dcab4977` |
| 3.6 | same, v3.6.0 | `5a230ec82fcb10afc7fe7cffa8978752fb17aa2b` |
| 3.7 | same, v3.7.0 | `cff15de6d1271b0c800fc001f4aea4c263e8a597` |

The files are under `protocol/`: `libraries/logic/GenericLogic.sol` (health factor), `LiquidationLogic.sol`, `ValidationLogic.sol`, `IsolationModeLogic.sol`, `EModeLogic.sol`; `libraries/math/WadRayMath.sol`, `PercentageMath.sol`, `MathUtils.sol`; `libraries/helpers/TokenMath.sol` (3.5 on); and `tokenization/StableDebtToken.sol` (3.0).

## What differs

| Rule | 3.0 | 3.1 | 3.2 | 3.3 | 3.4 | 3.5 | 3.6 | 3.7 |
|---|---|---|---|---|---|---|---|---|
| Scaled amounts and balances | half up | half up | half up | half up | half up | directed | directed | directed |
| eMode | one category per reserve | same | bitmaps | bitmaps | bitmaps | bitmaps | and zero-LTV bitmap | and `isolated` flag |
| Category price source | yes | yes | no | no | no | no | no | no |
| Isolation mode | yes | yes | yes | yes | yes | yes | yes | no |
| Stable debt | yes | no | no | no | no | no | no | no |
| Collateral with a zero threshold of its own | left out | left out | left out | left out | left out | left out | counted | counted |
| Close factor | half of the reserve's debt | same | same | by value | by value | by value | by value | by value |
| Leftover rule and write-off | no | no | no | yes | yes | yes | yes | yes |

**Rounding.** To 3.4 every step rounds half up. From 3.5 each step favours the protocol: a supply mints down, a withdrawal or transfer burns up, a borrow mints up, a repayment burns down. A supplied balance is rounded down and a debt up, and so is the debt's value. The health factor is `wadDiv(Σ value × threshold, debt) / 10000`, without the truncated average that 3.0 to 3.4 use. Version 3.1 did not change the rounding, although older notes here said "3.1 and later".

**eMode.** A reserve in the account's category uses the category's threshold, LTV and bonus. To 3.1 the category may have a price source, which then prices that reserve; in a liquidation it prices the debt too.

**Isolation mode.** It is on when the only enabled collateral has a debt ceiling. It limits borrowing and does not enter the health factor. The debt is counted in hundredths, truncated. A repayment lowers it. A liquidation lowers it to 3.2 only while the borrower is still isolated after the seizure, and from 3.3 always.

**Stable debt.** Balance = principal × compounded rate, by block time. It exists in 3.0 only: at tag v3.1.0 `StableDebtToken` returns 0 and refuses to mint or burn.

**Liquidation.**
- It needs a health factor below exactly 1. At 1 it is refused.
- To 3.2: half of the reserve's debt above 0.95, all of it at 0.95 or below.
- From 3.3: all of the reserve's debt. Only if the health factor is above 0.95 and both this debt and this collateral are worth 2,000 or more, at most half of the account's whole debt.
- From 3.3: a call that closes neither side must leave 1,000 or more of both. Otherwise the answer is `must_not_leave_dust`.
- From 3.3: when no collateral is left, the pool writes off all remaining debt. `deficit` gives the part in the reserve asked about; debts in other reserves are written off too and are not in that figure.
- 3.5 and 3.7 each change the direction of some divisions.

`protocol_fee` is the computed fee. The pool can send a unit or two less, when the last scaled units do not cover it.

## The manifest

| Field | When |
|---|---|
| `implementation.contract_version` | always |
| `emode_categories`: per id `ltv_bps`, `lt_bps`, `liquidation_bonus_bps` | when a category is in use; from 3.2 always, `{}` if there are none |
| … `price_source`: `null` or a key of `oracle_rounds` | 3.0 and 3.1 |
| … `collateral_bitmap`, `borrowable_bitmap` | 3.2 on |
| … `ltvzero_bitmap` | 3.6 on |
| … `isolated` | 3.7 |
| reserve `emode_category` | 3.0 and 3.1 |
| reserve `reserve_id` | 3.2 on, when there are categories |
| reserve `asset_mode: "isolation"` with `debt_ceiling`; `borrowable_in_isolation` | isolation mode |
| reserve `virtual_accounting: true` | 3.1 to 3.3 |
| `start_state.emode`, `start_state.isolation_debt` | eMode, isolation mode |
| `start_state.accounts.*.*.stable_debt`: `principal`, `rate`, `last_update`; `block_times` | stable debt |

New events: `emode_set`, `isolation_debt` (the pool's own total, compared with the replay), `stable_borrow`, `stable_repay`, `stable_rebalance`, `rate_swap`, `deficit`.

A decoder must keep to two conventions:
- The protocol fee of a liquidation is an aToken transfer to the treasury, so it is a `transfer` event. `collateral_seized` leaves it out, as the `LiquidationCall` log does.
- A repayment with aTokens is a `repay` and a `withdraw`.

An executed change may name `emode_category` and `set` in place of a reserve. A change to any parameter not listed here is refused.

## Withheld

| Reason | Why |
|---|---|
| `contract_version_unstated`, `unsupported_contract_version`, `rounding_version_mismatch` | the arithmetic is not known; nothing is given |
| `emode_unstated`, `emode_category_unknown`, `emode_category_invalid`, `reserve_id_invalid` | the account's category or its terms are not known |
| `emode_form_not_in_version` | one category per reserve in 3.2 or later, or bitmaps before it |
| `missing_emode_price`, `stale_emode_price` | the category's price source has no usable round |
| `emode_borrow_not_allowed`, `isolation_borrow_not_allowed`, `isolation_ceiling_exceeded`, `isolated_collateral_not_alone` | the pool would have refused this, so the log and the manifest do not belong together |
| `isolation_not_in_version`, `stable_debt_not_in_version`, `deficit_not_in_version` | the version has no such rule |
| `isolation_terms_missing` | an input of isolation mode is missing |
| `isolation_debt_unstated`, `isolation_debt_mismatch` | only the isolation figure is withheld |
| `stable_debt_invalid`, `block_time_missing`, `stable_repay_exceeds_debt` | the stable balance cannot be computed |
| `deficit_mismatch` | the write-off and the liquidation do not add up to the debt |
| `virtual_accounting_unstated`, `unsupported_virtual_accounting` | 3.1 to 3.3: a reserve outside virtual accounting (GHO) has a debt token with a discount, which is not modelled |
| `unsupported_rule_change` | a changed parameter is not modelled |
| `rule_set_not_of_this_version` | bounds asked for under another version's rules |
| `leg_rounding_not_in_version` | `positionLegs` from 3.5 on: `position-math.js` rounds the old way. The replay's own health factor is right |

## Checks

`test/lending-aave-versions.mjs` compares three computations:
1. the modules;
2. `test/lib/aave-second-reader.mjs`, a second implementation that shares no code with them;
3. `test/fixtures/lending-pilot/aave-solidity-vectors.json`: numbers the published contracts gave, 54 per version.

The vectors come from `scripts/oracle/aave-solidity-vectors.mjs`. It compiles the tagged source, runs synthetic markets through the real token contracts, `GenericLogic` and `LiquidationLogic` in a local EVM, and records the balances, the account data and one liquidation. Its harness stands in for the pool. No Aave source is stored in this repository. The script's header lists what it needs.

14 of the 54 are exact boundaries: a health factor one wei below, at and above 1 and 0.95; a debt or a collateral worth 2,000 and one unit less; a leftover of 1,000 and one unit less.

## Not covered

- `Pool`, `SupplyLogic`, `BorrowLogic` and `IsolationModeLogic`'s borrow side were read, not run. The harness makes the token calls in their place. The isolated total before the liquidation therefore comes from the second reader.
- The 3.0 vectors use v1.19.4. For 3.0.0 and 3.0.1 only `GenericLogic.sol` was compared, and it differs in formatting only.
- Bytecode of deployed pools, and pools that run a changed fork.
- Paused, frozen or inactive reserves, the liquidation grace period, the oracle sentinel, siloed borrowing, supply and borrow caps, and a liquidator who is the borrower.
- Liquidations that hand over aTokens were not run in the EVM.
- An upgrade from one version to another inside the replayed range is refused, as before.
