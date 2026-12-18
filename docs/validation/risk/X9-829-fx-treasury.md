# X9-829: #829 dated FX and payment calendars, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-fx-treasury.mjs`. Browser and keyboard results: `R15-R16-783-784-pro-sections.md` (shared prototype suite).

## Observed
```
PASS  weekend and holidays are not business days
PASS  a Friday instruction after cutoff starts Monday; credit window Mon–Tue 17:00 NY
PASS  a holiday + weekend + holiday rolls a EUR instruction to 29 Dec and credit 30–31 Dec
PASS  across the DST boundary the 17:00 NY credit is 22:00Z Friday-start → Monday 21:00Z
PASS  selling EUR for USD uses the bid: 1,000 EUR → 1,080 USD
PASS  buying EUR with USD uses the ask: 1,090 USD → 1,000 EUR
PASS  fees are separate: 10 bps on 1,080 → 1,078.92
PASS  a missing FX route leaves the obligation unvalued
PASS  a non-executable (indicative) rate is not used
PASS  settled 2,000; Friday leg guaranteed by Tue deadline 1,000; EUR leg conditional; late credit late; restricted separate
PASS  usable follows receipt time, not instruction time: the late beneficiary credit is not spendable
PASS  a conditional estimate never becomes spendable cash
PASS  a leg without an FX route makes the obligation unvalued (no shortfall figure)
PASS  a revised rate gives a restated view; the original is preserved
PASS  two obligations share one USD balance once, earliest deadline first; EUR bought at the ask (2,000 × 1.09 = 2,180)
PASS  calendar and exported annex reconcile by currency and due date
PASS  a mismatching annex fails reconciliation
PASS  baseline single-currency fixture unchanged (payroll covered, debt short 30k)

18/18 passed
```

## Not run (labelled)
- Real screen readers; Claude Design frames (owner-run design work); server routes and a D1 policy store (worker routes go through S03, #200).
