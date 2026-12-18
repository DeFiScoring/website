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

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Limitations.**
  - The repeat-use gate is exercised on synthetic team-weeks. Fewer than four eligible weeks stays `incomplete`, and eligibility defined after observation does not count.
  - The economics use synthetic cost lines. A missing material cost blocks margin claims, and zero completions leave the unit cost undefined.
- **Unverified.**
  - No pilot has run, so there is no observed repeat use.
  - There is no paid continuation, no real cost line and no integration interview.
  - The continue/narrow/stop decision is `deferred`.
