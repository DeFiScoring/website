## Unreleased — Phone boards for settings, consent and model review (#735, #740)

Research prototype only, on simulated data. Nothing here is product code.

- New 390 px board `pass3/I20Settings` (#735). It covers the seven settings
  checks that only had a desktop frame: wallets, privacy, display currency,
  invitations, consent receipts, export, and correction or deletion. A
  missing or stale exchange rate keeps amounts in USD, labelled USD.
  Device-only, queued-offline and synced changes are listed apart. An
  expired invitation or a full team shows nothing from the book.
- New 390 px board `pass3/M25Review` (#740). It covers backtests, cohorts,
  exceptions and rollback. The candidate model is shown beside the approved
  one. A proposer pressing approve on their own release or rollback is
  refused and logged.
- Every state of both boards opens with `?scenario=`. Coverage3, the coverage
  map and the pass 3 hub are updated: 132 of 203 checks now have phone and
  desktop frames, up from 122.
- New browser check `test/prototype-713-p20-p25.cjs`, 52/52 in emulation.
  The record is in `docs/handoffs/2026-12-17/design-p20-p25-phone.md`.
