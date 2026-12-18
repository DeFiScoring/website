## Unreleased — Independent verification record S18 (#803, #871, #821, #823, #808, #794, #873)

Verification only. No product behaviour changes, and nothing is enabled.
Every input is synthetic.

- A third review-interchange consumer, written from the contract alone, matches
  the answer key. Differential cases show that the two existing consumers
  promote a notification of unknown kind, and pass on a restricted record's
  `"0"` as zero. Under #803 both are critical, so the integration stays blocked
  (#803).
- An exact-arithmetic oracle confirms every Pro report health factor, buffer,
  LTV, subtotal and flow figure across JSON, CSV and print. At an exact
  rounding tie, the loan-health page and the Pro report round the displayed
  health factor differently (#871).
- Probes record fail-open behaviour in the research evidence register, the
  permitted-use matrix and the diligence annex. None of the three is used in
  production (#821, #823, #808).
- Draft release rows for #873: all untested, none released.

Record: `docs/verification/2026-12-18-s18-independent-verification.md`.
