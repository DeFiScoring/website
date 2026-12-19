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

## 8.3b Questions the owner answers (#542 discovery, #544 perimeter, permitted use)

Answer each in the issue's outcome table, with a date. "Not decided" is a valid answer and keeps the default.

**Discovery (#542, #801)**

| # | Question | Default if unanswered |
|---|---|---|
| D1 | Run discovery now (B or C), or defer until #169 and #183 exist (A)? | A, deferred |
| D2 | Which segments, and how many sessions per segment (#801 proposes 12 participants across at least 6 organisations)? | none recruited |
| D3 | Who conducts outreach (a role, kept private), and through which channels? | no contact |
| D4 | Recruiting or incentive spend ceiling (#202 row)? | zero |
| D5 | Which gate counts as success? #801: at least 4 of the first 6 eligible organisations show artifact, recurring pain, decision maker and budget route | gate as written |
| D6 | May sessions show the live product, or simulated data only (#712)? | simulated only |
| D7 | Consent and data handling: approve `docs/discovery/consent-and-data-handling.md` as written? | not approved, so no sessions |

**Regulatory perimeter (#544)**

| # | Question | Default |
|---|---|---|
| P1 | Target customer types (from the #542 candidates) | none: no targeted marketing copy |
| P2 | Target jurisdictions | none: no jurisdiction-specific claims |
| P3 | Commission legal review? Scope and spend kept private, #202 row | not commissioned; recorded as an accepted risk |
| P4 | Option A (no regulatory content), B (internal research) or C (published control mapping after review) | A |
| P5 | Revisit trigger (e.g. first paid customer in a named jurisdiction) | none set |

**Permitted use (#545, #823, #834)**

| # | Question | Default |
|---|---|---|
| U1 | May any surface say the wallet score supports lending or underwriting decisions? | no (the claims suite blocks new copy) |
| U2 | Is automated credit decisioning by customers explicitly prohibited in terms and API docs (#823 fixture "prohibited automated credit decisions")? | not stated |
| U3 | Personal-advice requests to assistants: refuse or route to a human (#738, #806)? | refuse |
| U4 | Redistribution by API customers into their own products: permitted, and under which licence classes (packet 04)? | not permitted beyond `display_only` sources |
| U5 | Which uses need a dated qualified review before external distribution (#823)? | all external distribution |

## 8.4 Order of decisions (dependency, not a recommendation)

1. #544 regulatory perimeter (packet 07) constrains the naming options.
2. #545 naming and #539 positioning interact: option B of #539 implies a renamed or qualified wallet product.
3. #542 discovery can run under any positioning, but its results are the evidence #539 C's trigger and #834 rely on.
