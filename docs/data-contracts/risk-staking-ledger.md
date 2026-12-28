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

## Penalties that cannot be placed (2026-12-26)

- `terminalRecovery` stays `unresolved`, with the full exposure, when a penalty cannot be placed against the cutoff: `penalty_interval_unreadable`, `penalty_cutoff_unreadable`, `penalty_kind_unknown`, or `penalty_interval_spans_cutoff` when a stated `interval_start` is on or before the cutoff and the end is after it. Leaving the penalty out would report too much recovery.
- Without `interval_start`, a penalty counts by its end only, so an interval that spans the cutoff cannot be detected.
- A withdrawal above the shares held, a receipt id used twice, a negative penalty, and a sale discount above 1 are refused with a `RangeError`. A negative discount is a premium.

Independent reference: `scripts/oracle/ledger_oracle.py`, frozen in `test/fixtures/risk-ledger-oracle.json`. Its cases are artificial and are no evidence about a real product.
