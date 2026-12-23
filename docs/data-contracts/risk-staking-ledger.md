# Staking and restaking withdrawal ledger (R10, #769)

Module `worker/lib/risk/staking-ledger.js` (`staking-ledger/1`); test `test/risk-staking-ledger.mjs`.

- Economic exposure = shares × rate + queued receipts. A withdrawal receipt replaces shares and adds no capital. Transferring a receipt changes its holder only.
- `terminalRecovery(receipt, policy, penalties)` applies a **reviewed** loss policy per product version:
  - `pass_through_until_finalization` applies penalties whose interval ends by finalization;
  - `cutoff_at_request` applies penalties whose interval ends by the withdrawal request;
  - `documented_cutoff` applies penalties whose interval ends by a stated time.
  - A missing cutoff or an unreviewed policy gives `unresolved` with the full exposure. Consensus and service penalties are reported separately.
- `exitAlternatives` gives a secondary sale (market discount) and a protocol redemption (time to cash) as mutually exclusive routes. `chooseExit` refuses to take both.
- `restakingAllocation` flags allocations to several operators that reuse the same underlying.
- `UNSUPPORTED_CASES` is published. No frequency estimate and no live product admission follow from fixtures.

## Residual additions (S15 batch 2, 2026-12-16)

`restakingAllocation` states `economic_exposure` equal to the underlying. The allocated total is slashing exposure, not additional capital.
