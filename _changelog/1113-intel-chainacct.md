## Unreleased — Intel blockchain state and protocol accounting fixtures (#1113, INT-045)

- New, internal only: `tools/intel/lib/chainacct.js`, BigInt accounting for token decimals and uint256 amounts. It covers:
  - mint, burn and transfer ledgers;
  - a lending-pool balance sheet with protocol-favouring rounding and share-inflation guards;
  - latest, safe and finalized views with reorg refusal;
  - lock, mint, burn and release bridge reconciliation, including dust and pending messages;
  - look-through netting of wrapped, receipt and bridged claims.
- New synthetic fixtures in `test/fixtures/intel/chain/` and `test/intel-chainacct.mjs`. Every invariant is checked by two independent methods, and the suite includes adversarial cases and a regression against `worker/lib/supply-netting.js`. No live chain, wallet or funds are involved.
- The site and the production Worker are unchanged.
- Corrections: interest on a loan that outlives the last share, a deposit after a total loss and a fractional reserve factor no longer crash with an unnamed error. Results past uint256 and one block hash with two contents are refused. Observations above the requested tag are now reported as `pending` instead of disappearing.
- Interest or donations that arrive while a pool has no depositor stay owned by nobody. Before, the next write-off or accrual gave them to a later depositor and could raise the share rate. `accrue` now requires a reserve factor.
- Bridge messages need a text ID, so `7` and `"7"` can no longer pass as two messages. An unknown option is refused instead of ignored.
