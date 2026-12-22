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

`scanScope` takes an optional `positions` (the `countPositions` result). Unread slots (`unknown` or `unassessed` above zero) add `positions_unread`, and `complete` is true exactly when `excluded_from_history` is empty, so an unscored scan is not complete either. The handler in `worker/handlers/wallet-score.js` does not pass `positions` yet.
