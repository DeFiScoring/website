# 7. Independent model review, permitted use and regulatory decisions

**Owner decisions, none made here.** Each row gives the options already prepared, the evidence that exists, and the evidence that is missing. No option is recommended where the choice depends on spend, legal advice or the owner's risk appetite.

## 7.1 Who validates a model independently (#527)

| Field | Content |
|---|---|
| Decision | Per materiality tier: second role in the same team, a separate person, an external reviewer, or a standing review group |
| Prepared evidence | `docs/models/tiers-and-review.md` (tiers, review record, activation rule; all intervals and limits "to be set after baseline measurement"); `docs/models/signoff-checklist.md` (generated; e.g. stablecoin has 47 unset thresholds); `docs/models/gate-status.md`: **every class gate `not_started`**, every class subject withheld `class_model_not_ready` |
| Draft work | #874 and #704 carry decision cards for #527 (not merged) |
| Missing | Whether external quotes or legal advice were obtained (record "not obtained" as an accepted risk if so); the definition of "validated" a card can quote; the fallback when no validator is available |
| Record must contain | option per tier, reason, date, deciding **role** (no personal identity); #202 row if spend; follow-ups for enforcement (e.g. `activationMissing` call in `model-change.js` `promote()`) |

### 7.1b Choices and tradeoffs (#527)

None is recommended. The owner may choose differently per tier (e.g. the lightest option for low materiality, a stronger one for anything publicly rated).

| Option | What independence it gives | Cost and spend | Speed | Main risk | Needs before use |
|---|---|---|---|---|---|
| A. Second role, same team | Separation of duty only: the author cannot approve their own version (already enforced in code as "reviewer role other than the author's", `docs/models/signoff-checklist.md`) | none | fast | Shared assumptions; weakest claim. "Independently validated" wording would overstate it | Role definitions (#239); the definition of "validated" says "reviewed by a second role" |
| B. Separate person, no authoring role | A person who did not build the model and does not report to its author | internal time | medium | Small-team availability; can lapse to A in practice | A named role (kept private), recusal rule, fallback |
| C. External reviewer | Organisational independence; strongest public wording | spend: #202 row; quotes private | slow (procurement) | Cost per version; vendor scope may exclude data or code | Quotes (private), scope, NDA; "not obtained" is recorded as an accepted risk if skipped |
| D. Standing review group | Repeatable panel with recorded minutes; mixes internal and external | ongoing time, possibly spend | medium, after set-up | Governance overhead at current size | Charter, quorum, conflict rule |

Fallback when no validator is available (#527 requires one): (i) the version stays unpublished, or (ii) it publishes with a stated limit ("not independently validated"). Option (ii) interacts with #545 naming and #544 perimeter (8.3, 7.4).

Evidence that would change the tradeoff: outcome data from #248 and #249 (walk-forward, calibration). Until it exists, every option validates method and implementation only, not predictive performance.

## 7.2 Live legacy models: validation status (#524, #526)

| Model | State | Evidence |
|---|---|---|
| Wallet credit score (300–850) | live, registered outside the class gate; not validated against outcomes | `docs/models/gate-status.md`; open PR #887 adds a validation-status line to the wallet breakdown and protocol badge |
| Legacy wallet health (0–100) | live, same | same |
| Protocol Safety Score | live, same | same |

Owner decision: accept the sentence "Not yet validated against outcomes." on every surface until #118 reports results (that is #524's acceptance), and set tiers and review-by dates (#526).

## 7.3 Permitted use

| Decision | Issue | Options / inputs | Prepared evidence | Missing |
|---|---|---|---|---|
| Permitted uses by product and jurisdiction | #823 (X3) | Each of 12 indicators: supported / inapplicable / unverified. Uses: information-only research, (prohibited) automated credit decisions, personal advice requests, expired assessment, blocked redistribution | none merged | qualified dated review before any external distribution; redacted approval matrix |
| Gateway uses | #786 (C2) | 5 uses, no inheritance | PR #884 (fixture gate record) | packet 04 §4.3 |
| Source licences per channel (page, export, API) | #195 | packet 04 §4.1 | PR #874 register | terms read |
| News and governance sources | #853 (N1) | display, excerpt, summarise, store | none | packet 04 §4.4 |
| Wallet score use claims (lending, underwriting) | #545 | see packet 08 §8.3 | `docs/decisions/wallet-score-naming.md`; claims suite blocks new lending/underwriting copy | owner choice |
| Deployment-level code analysis in the product | #510 | include / exclude | issue body | owner choice |

## 7.4 Regulatory perimeter (#544)

Card: `docs/decisions/regulatory-perimeter.md`. **State: undecided; legal review not commissioned.** Not legal advice; no regime is asserted to apply.

| Option | What is published |
|---|---|
| A. No regulatory content | control facts only |
| B. Research only | internal note on which regimes matter |
| C. Published control mapping | after legal review, "evidence relevant to" wording beside selected control facets |

Inputs the owner records: target customer types (none chosen; #542 segments are candidates only), target jurisdictions (none chosen), whether legal review is commissioned (spend → #202), revisit trigger.

Regimes the research reports name as **candidates to examine** (from the card, not findings): US FCRA definitions of "credit score" / "consumer report"; EU AI Act Annex III 5(b), Consumer Credit Directive 2023/2225 Arts. 18–19, MiCA; UK RAO arts. 89A–89B.

**Dependency:** #544 gates #545 (naming), #823 (permitted uses) and the paid releases in #834. Deciding #545 option 1 ("keep credit score and lending claims") before #544 is the highest-exposure order.

## 7.5 What the owner records, in one place

- [ ] #527: validator per tier, definition, fallback, date, role.
- [ ] #526: tiers and review-by dates (or "after baseline", with the baseline issue).
- [ ] #524: accept or amend the validation-status sentence.
- [ ] #544: option A/B/C, customer types, jurisdictions, legal review yes/no, revisit trigger.
- [ ] #823: approval matrix or explicit "unresolved".
- [ ] #510: include or exclude code analysis.
