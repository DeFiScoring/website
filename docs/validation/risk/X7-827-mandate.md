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

## Interactive prototype follow-up

The [editable prototype](../../../prototype/risk-pro/mandate.html) has phone and desktop layouts for a Pro portfolio manager. Start at Investment policy limits, open **Review local positions** to enter or paste positions, then use **Run comparison** before keeping, downloading or adding a draft to the local report. The comparison uses the same frozen data and cutoff on both sides.

| Fixture | Expected and observed |
| --- | --- |
| A draft limit of 80.04% under **Above** | The 80.04% position clears in the draft. The original 80% breach and its assigned exception stay visible in the comparison record. |
| Invalid quantity, duplicate lot, unknown identifier | The invalid row stops import until corrected. Duplicate lots require confirmation. The unknown position stays visible and prevents a definitive total-portfolio decision. |
| Draft regrouped to a custodian with the same name as an issuer | Both dimensions remain in the comparison and download as separate groups. |
| Decision added to the local report, then draft changed | The report keeps the attached decisions, versions, cutoff and evidence. |
| Free or denied role | Free shows the comparison with editing and export unavailable. Denied shows a return link with the editor and data removed from view. |

Verification uses `node test/risk-mandate.mjs`, `node test/risk-pro-prototype.mjs`, and `PW_CHROMIUM=/usr/bin/chromium node scripts/validation/risk-pro-browser.mjs <frames-directory>` after regenerating the prototype. The browser suite checks keyboard entry and recovery, downloads, and reflow at 320×568, 390×844 and 1440×900. Its captures of the editable prototype are `mandate-320.png`, `mandate-390.png` and `mandate-1440.png`.

Persistence across visits, actual Pro PDF rendering, production route and approval wiring, owner-authored design frames and screen-reader review remain unverified.
