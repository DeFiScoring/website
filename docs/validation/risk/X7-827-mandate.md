# X7-827: #827 mandate editor and limit review, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-mandate.mjs`. Browser and keyboard results: `R15-R16-783-784-pro-sections.md` (shared prototype suite).

## Observed
```
PASS  bad units in a quantity are a row error; nothing imported
PASS  duplicates are flagged for confirmation
PASS  an edit can be undone
PASS  unknown identifiers and ticker-only rows are kept as unassessed, never dropped
PASS  cancel commits nothing
PASS  policy validation rejects a bad threshold or denominator
PASS  limit >80%: exactly 80% is clear
PASS  80.04% breaches
PASS  80.06% breaches
PASS  same result with the inputs in the other order
PASS  a missing valuation gives indeterminate, not clear
PASS  a changed denominator (assessed value only) changes the result: 80/90 → breach
PASS  the policy version is preserved with the decision
PASS  dry run on a frozen portfolio shows the revision's effect before acceptance
PASS  an assigned, approved exception with expiry and trace marks the breach excepted — still a breach
PASS  an expired exception cannot hide the breach
PASS  a rejected exception cannot hide the breach
PASS  an exception for another policy version does not apply
PASS  original and revised decisions export with reasons and evidence, no trade execution

19/19 passed
```

## Not run (labelled)
- Real screen readers; Claude Design frames (owner-run design work); server routes and a D1 policy store (worker routes go through S03, #200).
