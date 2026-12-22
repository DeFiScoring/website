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

## Follow-up: Session 08, 2026-12-21 (S18-F09/F10)

Base: `main` `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Offline synthetic fixtures; Node v24.24.0, with `DEFI_NET_GUARD=enforce`. Before the patch: the existing suite passed 19/19 while each of U02, U03, U05 and U06 in S18's independent probe returned `permitted`. After the patch:

- `node --import ./test/lib/net-guard.mjs test/risk-permitted-use.mjs`: **40/40 passed** (21 new regression/boundary checks).
- `node --import ./test/lib/net-guard.mjs validation/independent/s18/probes-assurance.mjs`: all eight determinate #823 probes hold; U04 remains owner-policy scope and now blocks an assessment without a known expiry.
- Missing or invalid clock/expiry blocks; expired at equality. Impossible calendar dates and ambiguous local timestamps are rejected. Date-only values are UTC midnight.
- Matching is case-insensitive for the restriction vocabulary (not the gate key). A missing, invalid or future review date does not structurally satisfy the external distribution gate. The reviewer role/reference are still opaque and do not establish qualification.

This is a regression fix to an offline policy fixture, **not a legal conclusion, independent human review, product qualification or distribution approval**. Missing expiry is conservatively blocked; the owner still owns approval/renewal policy. All twelve R21 indicators remain unverified against the original proposal. No real protocol, jurisdiction or reviewer was admitted. Full repository suite not run in this partial checkout; CI remains required.
