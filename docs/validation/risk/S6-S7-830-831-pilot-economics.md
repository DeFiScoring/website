# S6 #830 and S7 #831 validation record

Branch `claude/gallant-clarke-365o9k-risk`. Synthetic records only.

| Check | Command | Result |
|---|---|---|
| Pre-onboarding, start gate, repeat-use gate, outcome, cost allocation, scenarios, continuation, API, expansion, comparison | `node test/risk-pilot-economics.mjs` | 34/34 |

## Central synthetic scenario (#831)
The central scenario has setup and R&D of 25,000 (one-off) and recurring cost of 2,000 over 40 completed reviews, which is 50 per completed review.
- Low scenario: 1,600.
- High scenario: 3,000.
- With the analyst cost missing, contribution is `null` and margin claims are blocked.

## Blocked for the owner
- #830: live study authorization, the rights matrix sign-off, the independent service-boundary review, priced offers and onboarding of three teams. The decision without authorization is recorded as `deferred`.
- #831: real cost lines, continuation outcomes, integration interviews and the comparison runs on permitted alternatives. No pricing, cohort or comparative claim is changed or published.
