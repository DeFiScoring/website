## Unreleased — Residual verification for wallets, portfolio, usage and agents on fixtures (#844)

Covers #844–#866 on fixture accounts only. Nothing here enables billing, hosted AI or a route.

- Proof of control is bound to the exact account and purpose it was given
  for. A relink, a removal, a source change or a purpose change drops it;
  only a fresh proof naming the same account and purpose restores it (#846).
- Price books carry `effective_from`. `bookAt` and `classifyReceiptAt` price
  work by the book in force when it was requested, and never reprice earlier
  work with a later revision (#857).
- Model runs record the membership version they used, so a comparison across
  memberships is named even when the snapshot at the cutoff is unchanged
  (#851).
- The flow manifest no longer depends on input order. New
  `worker/lib/flow-trace.js` resolves a chart point to its cited economic
  transaction and refuses a selection made on a replaced manifest (#852).
- New `worker/lib/shared-observation.js`: one public read job per address,
  with alerts, unlinking and AI charges projected per book (#848).
- New `assets/js/pro/book-return.js`: the mobile wallet hand-off returns to the
  same book, selection and filters (#845).
- `test/portfolio-usage-residual.mjs` verifies the 20 residual properties.
  The conclusions are in `docs/validation/portfolio-usage/2026-12-16.md`.
