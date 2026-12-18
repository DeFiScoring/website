# X3-823: #823 permitted uses, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic or sanitized inputs only.
- Command: `node test/risk-permitted-use.mjs`

## Observed
```
PASS  twelve candidate indicators, each sourced
PASS  each indicator is reconciled individually as supported / inapplicable / unverified
PASS  only primary-checked indicators are supported
PASS  an off-chain indicator without a primary check stays unverified
PASS  an inapplicable indicator is marked as such for the class
PASS  a count is never a score or a legal determination
PASS  information-only research is permitted with disclaimers
PASS  an automated credit decision is prohibited
PASS  a personal advice request goes unanswered with a plain explanation
PASS  an expired assessment blocks and names its renewal trigger
PASS  a blocked redistribution use is blocked
PASS  redistributing a permitted research output is blocked without redistribution rights
PASS  a new jurisdiction resets the gate
PASS  a new method version resets the gate
PASS  a new product use resets the gate
PASS  external distribution requires a qualified dated review
PASS  a disallowed claim is blocked
PASS  redacted approval matrix: unresolved by default, review references opaque
PASS  gate keys include use, product, jurisdiction and method

19/19 passed
```

## Blocked for owner
- #544 (jurisdictions, customer types, legal review) and #545 (wallet score wording) are owner decisions. Every use stays `unresolved` until a qualified, dated review exists. Private opinions are never stored; only opaque references are.
- Reconciliation against the R21 proposal's own twelve indicators needs the proposal text; the repo-derived candidates stand in.
