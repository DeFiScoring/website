# 8. Product positioning, customer discovery and score naming: unresolved decisions

**No conclusion is drawn here.** No interview, task test or survey has been run, so **no customer evidence exists** (`docs/decisions/customer-discovery.md`). Every option below is open. All three cards are on `main` (merged in #703) with blank outcome tables.

## 8.1 Public positioning and product-line naming (#539)

Card: `docs/decisions/public-positioning.md`. State: undecided; the public identity on `main` is still the wallet score.

| Option | Public category | Wallet score |
|---|---|---|
| A. Keep | wallet credit scoring leads; asset risk second | lead product |
| B. Reposition | DeFi risk intelligence | named wallet-health product beside it, own scale |
| C. Staged | A until trigger, then B (trigger: first published risk snapshot, #183) | as A, then as B |

Also to record: product-line names each with one status (available / preview / planned); audience wording ("institutional" has no stated basis yet); whether a demo/contact call to action exists and who answers it; home-page order.

Facts that bear on it (not conclusions): every asset class gate is `not_started`, so no asset class publishes an overall rating today (`docs/models/gate-status.md`); #183 (first published snapshot) is open; #715 and #843 plan Pro reporting and portfolio intelligence that are not yet built end to end.

## 8.2 Customer discovery and packaging hypotheses (#542)

Card: `docs/decisions/customer-discovery.md`; materials in `docs/discovery/` (interview guide, consent note, task list, summary template), unused.

| Option | What runs | Needs first |
|---|---|---|
| A. Defer | nothing until the M1 public slice exists (#169, #183) | — |
| B. Interviews now | interviews with segments the owner picks | owner's session counts per segment |
| C. Interviews plus moderated task tests | B plus task tests on #216, #224, #225 once usable | participant builds |

Candidate segments (from research reports, none chosen): funds; lenders and credit teams; custodians; protocol risk teams and vault curators; exchanges; plus those listed in the card.

Also owner-only: who conducts outreach; any recruiting spend (#202); authorisation to contact anyone (#801 requires separate owner authorisation for contact or spending).

Downstream issues that cannot start without this decision: #801 (S1 willingness to pay), #805 (S5 comprehension study), #830 (S6 three-team pilot), #873 study thresholds, #712 interview line.

## 8.3 Wallet score naming and permitted use claims (#545)

Card: `docs/decisions/wallet-score-naming.md`. State: undecided; today's copy stands, and the claims suite blocks any new credit, lending or underwriting claim.

| Option | Product name | "FICO-style" comparison | Lending / underwriting claims | API, scale, bands |
|---|---|---|---|---|
| 1. Keep | "on-chain credit score" | kept, with validation-status sentence | kept, with the same sentence | unchanged |
| 2. Qualify | "credit score" kept | removed | removed until outcome validation (#248, #249) | unchanged |
| 3. Rename | wallet-health or rule-based index name (owner chooses) | removed | removed | field names, 300–850 scale and bands frozen; label only |

Also to record: which use claims may be published now; what evidence would permit stronger ones; search keywords and structured data; whether `wallet_creditworthiness` is renamed (contract change, #174).

Evidence available: the model is not validated against outcomes (packet 07 §7.2); the regulatory perimeter is undecided (#544); the claims register and lint exist (`docs/claims-register.json`, draft #874 `docs/claims/`), with existing hits registered as dated exceptions, most expiring 2027-01-31.

## 8.4 Order of decisions (dependency, not a recommendation)

1. #544 regulatory perimeter (packet 07) constrains the naming options.
2. #545 naming and #539 positioning interact: option B of #539 implies a renamed or qualified wallet product.
3. #542 discovery can run under any positioning, but its results are the evidence #539 C's trigger and #834 rely on.
