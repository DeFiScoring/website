# Wallet completeness, exact thresholds and claim-based concentration (R1, #760)

Modules: `worker/lib/risk/scan-scope.js` (`scan-scope/1`), `worker/lib/risk/wallet-completeness.js` (`wallet-completeness/1`).
Tests: `test/risk-scan-scope.mjs` (end-to-end Worker), `test/risk-wallet-completeness.mjs`.

## Scan scope (DS-37)
`/api/wallet-score` persists a result to `health_scores` only when the scan is **complete**. A complete scan has no `?chains=` filter, covers the default chain set (tier 1, or all chains with `?all=1`) and has no failed input. That table feeds the badge, `/api/health-score/{w}/history`, the cron `score_change` snapshot and the rescore watermark (`MAX(computed_at)`).
A filtered or interrupted scan is still returned to the caller with
`scan_scope = { version, complete:false, chains, filter, scanned_at, excluded_from_history:[reasons], persisted:false }`.
Reasons are `chain_filter`, `default_chains_not_covered`, `input_failed` and `not_scored`. A complete scan carries `complete:true` and `persisted` tells whether the write happened.

## Position completeness (DS-38)
`countPositions([{id, read:"ok"|"unchecked"|"failed", state?}])` returns `{total, active, closed, unknown, unassessed, complete}`. A slot that was not read is `unknown`. It is never counted as active or closed, and it adds no credit. `unassessed = total − closed`.

## Exact threshold (DS-39)
`compareShare(part, total, {num, den, op:"gt"|"ge"})` compares `part·den` with `num·total` on BigInt raw units before any rounding.
Results are `triggered`, `not_triggered`, or `not_defined` when the total is zero. Rounding is for display only.

## Underlying concentration (DS-40)
`underlyingConcentration(exposures)` merges exposures only when they share a **verified** `claim_id`. A matching symbol or ticker, or an unverified claim, never merges. Each network and bridge row is kept in `rows` and in the group's `members`. Shares are exact fractions (`share_num/share_den`).

Not a creditworthiness statement. These are completeness and identity rules for the risk display only.

## Residual additions (S15, 2026-12-16)

`scanScope` takes an optional `positions` (the `countPositions` result). An unread slot (`unknown` above zero) adds `positions_unread`. `unassessed` does not, because it also counts active positions that were read. `complete` is true exactly when `excluded_from_history` is empty, so an unscored scan is not complete either.

## Live scan (S04, 2026-12-22)

`lpCoverage(defiByChain)` turns the Uniswap V3 reads of a scan into slots. `/api/wallet-score` passes the attempted slots to `scanScope` and returns `scan_scope.positions = { held, active, closed, unknown, read_failed, not_attempted, count_unread, complete }`.

| Case | Stored? | Shown as |
|---|---|---|
| A slot was tried and failed, or the count itself could not be read | No. `positions_unread` and `input_failed`, and the result is `partial` | `read_failed`, or the chain in `count_unread` |
| The count could not be read on a chain with no batch provider | Yes, as before | the chain in `count_unread`, `positions.complete: false` |
| The reader leaves the chain out (Base and BNB Chain, where the Uniswap V3 contracts have other addresses) | Yes, as before | the chain in `count_unread`, `positions.complete: false` |
| More positions than the reader enumerates (20 per chain), or no batch provider for the chain | Yes, as before | `not_attempted`, `positions.complete: false` |

The last three cases are stored because no retry can read those slots: excluding it would stop the badge, history and scheduled rescore of such a wallet for good. So `scan_scope.complete` says the scan may enter history, and `scan_scope.positions.complete` says every position was read.

Not covered: with no batch provider the pillar still scores NFTs held, and a failed price lookup still falls back to position count. Changing either is a model change.

## Account age

The first transaction is looked up on the five Tier 1 chains. A chain that was not read is listed in `pillars.account_age.chainsUnread` with a reason.

| Case | Stored? |
|---|---|
| `read_failed` | No. The chain is a failed input, and the result is `partial` |
| `read_failed`, with the pillar already at 100 | Yes. No older date could raise it |
| `chain_not_scanned` (the explorer's plan leaves the chain out, and no other source is set up for it or that source leaves it out too), with a date from another chain | Yes, as before. No retry can read that chain |
| `chain_not_scanned`, and no date is known | No. The wallet's whole history may be there |

The chains the plan leaves out are remembered for a day, for all wallets, and not asked again in that time. Setting `ALCHEMY_KEY` starts a new list.
