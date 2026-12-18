# S1 #801 validation record: willingness-to-pay protocol

Branch `claude/gallant-clarke-365o9k-risk`, revision `wtp-study 0.1.0`. Synthetic interviews only.

| Check | Command | Result |
|---|---|---|
| Protocol freeze, authorization, tally, gate, capability comparison, decision, anonymized summary | `node test/risk-wtp-study.mjs` | 25/25 |

## Expected and observed
| Case | Expected | Observed |
|---|---|---|
| Four of the first six eligible organisations meet all criteria | pass | pass |
| Three of the first six, with two later passes | fail, later organisations ignored | fail (`later_orgs_ignored: 2`) |
| Five eligible organisations | inconclusive | inconclusive |
| No owner authorization | deferred, nothing recorded | deferred, `study_not_authorized` |

## Frozen protocol (draft for the owner)
- Target: 12 participants across at least 6 independent organisations, including advisors and risk decision makers.
- Questions:
  1. Show a recent decision artifact.
  2. How often does this decision recur?
  3. Who approves it?
  4. Which budget line would pay?
  5. Compare the Pro report, team approval workflow and machine-readable feed for the same decision.
  6. Who may see the output?
  7. What would prevent purchase?
- Exclusions: existing customers, employees, and anyone holding an undisclosed position in a covered asset.
- Consent script: "This is research, not a sale. We record your role and organisation type, never your name. You can stop at any time. Nothing you say changes current prices."

## Blocked for the owner
- **Contact authorization** and **spending authorization** are separate, dated owner decisions bound to the protocol hash. Until they exist, the study stays `deferred` and no evidence is collected.
- The proceed, narrow or stop decision follows the observed gate. The live price list and product ladder are unchanged.

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Since the first record.** Payment and renewal count only with a dated record. Each capability reports intent (stated willingness, accepted scope) apart from completed behaviour (payment, renewal), and a `proceed` reached on intent alone says `stated_intent_only`. The suite passes 27/27.
- **Limitations.** No interview has been run. The study stays `deferred` until the owner gives contact and spending authorization.
- **Unverified.** There is no willingness-to-pay figure and no completed payment. No pricing claim follows from this record.
