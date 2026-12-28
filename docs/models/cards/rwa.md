# Model card: rwa · rwa-risk@0.1.0-draft

Owner: Session 05 lane (models, evidence and validation), issue #190. Evidence review: risk research, following `docs/models/rwa-evidence-review.md`. Consumers owned elsewhere: ranking (Session 04), the public evidence view (#222, Session 06), schedules (Session 07), outcome validation (#118, Session 10), the review-queue UI (#116) and reviewer roles (#117).

## Coverage
Assets with registry class label `rwa` whose structure is a fund share, note, direct claim or beneficial interest. Registry version `rwa-risk@0.1.0-draft`. It is a draft: no limit or severity is set, so the version abstains with `class_model_not_ready` until the limits are measured and the [readiness review](/methodology/#readiness-review) has passed. The interim rule behind the asset score on the dashboard (`rwa-asset-2`) is separate.

## Question and quantity
How severe is the documented evidence that a holder may not receive the value the token represents, or may not be able to exit, over the horizon? Quantity: `risk_severity`, 0 to 100.

## Direction, horizon and bands
`higher_is_more_risk`. Horizon `P30D`. Bands are the shared reference bands (severe ≥ 80, high ≥ 60, elevated ≥ 40, moderate ≥ 20, low ≥ 0), aggregated worst-of over the six factor groups. Cut-offs and hysteresis have no effective date until measured.

## Dimensions and features
Each factor group is one dimension. It is assessed only from dated evidence items about this subject, each with a document reference, a document date, a source class and its reviewers. Every dimension carries its `evidence_ids` and `evidence_date`.
- **legal_claim**: what the token represents and where the holder ranks relative to other creditors. This is recorded as a reviewer finding; it is not legal advice. The dimension names the `position`, `instrument` and `structure` it read. An unstated instrument is `insufficient`. An instrument that differs from the subject's structure label is `conflicting` (`instrument_differs_from_structure`).
- **issuer_custodian**: issuer, custodians, transfer agent and administrator, as entities of the registry. If the issuer also acts as custodian, the independence flag is set and the higher severity applies. With no custodian entity the factor is `insufficient`; it is never read as independence.
- **nav_valuation**: valuation source (published report or on-chain feed), frequency and valuation time. NAV age is shown with every item. Past the confidence limit, confidence drops one step. Past the abstention limit, the factor is `stale`. A NAV older than the issuer's own disclosed valuation frequency (plus any disclosed publication lag) is also `stale` (`nav_overdue_vs_disclosed_frequency`), even inside both class limits; an unstated frequency lowers confidence one step (`nav_disclosed_frequency_unstated`) and is never assumed. A valuation time after the evaluation time (`nav_valued_after_evaluation_time`), or one that is not a date (`nav_valuation_time_invalid`), is `insufficient` and shows no age. While the NAV factor is stale, undocumented, insufficient for either reason or conflicting (`nav_conflicting`), the NAV-derived size `nav_total` is withheld (`display.nav_total_withheld` names why).
- **reserve_attestation**: type, attestor, date and scope. The type is shown as the document states it; an unstated type is `null`, never an audit. An unstated period is noted (`attestation_period_unstated`). Age runs from the end of the period the attestation covers (`period_end`), or from its publication date when no period is stated. Past the confidence limit, confidence drops one step. Past the lapse limit, the factor is `stale`. A scope other than full holdings (`holdings`), or no stated scope, lowers confidence one step; severity is unchanged.
- **settlement**: settlement time in days and transfer restrictions (allow-lists, permitted counterparties).
- **gates_recourse**: the right to gate or suspend redemptions, gates used in the window, and the holder's recourse. The severity is the largest of these.
- **Terms are documentary and dated** (settlement, gate rights and recourse): they are read only from an offering document, filing or research item, never from a chain read; only terms in force at the as-of are read (`effective_from` / `effective_until`), so amended terms published early wait for their effective date. Each such dimension shows the document, its date and source (`terms`). An unstated settlement period, transfer restriction, gate right, or a recourse outside `claim_on_fund_assets` / `claim_on_issuer` / `claim_on_collateral` / `none` makes the factor insufficient (`<factor>_indicator_unstated`); nothing is defaulted. Every factor is read only from the source classes its source hierarchy lists; anything else is listed in `ignored_evidence` with its reason.

Factor states: `evidenced`, `evidenced_with_counterevidence`, `undocumented`, `stale`. Size measures (`distributed`, `represented`, `nav_total`) are shown and are never read for severity.

- **Incomplete records:** a missing list of gate events, a gate event without a time, or a custodian without an id makes the factor `insufficient`. Counterevidence that cannot be read (no id, date, reference or source) stays unresolved, so the factor is `conflicting`. An attestation whose period ends after the evaluation time is `insufficient`; it never reads as fresh.

## Required and optional inputs
All six factor groups are required, and each needs at least one dated evidence item. A factor without one is `undocumented` and the overall rating is withheld (`required_dimension_insufficient`); assessed factors can still be shown. The following are not usable as evidence:
- an item dated after the as-of;
- an item about another subject;
- an item without a document reference;
- a finding with no recorded reviewer (`no_reviewer`). Counterevidence is the exception: it counts against the factor even before it is reviewed.

A material finding needs two distinct reviewers; until then the subject is `review_pending`. Subject states: `assessable` (rated or partially assessed), `review_pending`, `review_expired`, `unassigned`, `excluded`, `withheld`.

## Intended use
Reading the dated, reviewed documents behind each factor of a tokenized fund, note or claim, with NAV age, review date and next-review date shown, and seeing which factor is missing or stale when no rating is given.

## Uses it must not be put to
- Not a probability of loss or default.
- Not legal advice, and not a determination of any issuer's or holder's legal or regulatory standing.
- Not a statement about who may hold the asset.
- Not advice to hold, buy, sell or list it.
- Issuer names are not evidence: name matching confers nothing.

## Exclusions
- `no_offering_documents`: offering documents not accessible to the reviewer (`subject_excluded`).
- `structure_not_researched`: tokenized equity and real estate, until researched (`subject_excluded`).
- `structure_unknown`: any other structure label (`subject_excluded`).
- `routed_to_stablecoin_model`: stablecoins filed under RWA, which go to the stablecoin model (`subject_model_mismatch`).
- `issuer_unidentified`: no issuer entity id; the subject stays unassigned and is not rated (`subject_excluded`).

## Known limitations and failure modes
The model is only as current as its last review. Between reviews, a change in the documents is not seen until counterevidence is filed. Reviewer findings are judgements recorded against documents; the second-reviewer rule covers material findings only. An on-chain NAV feed and a published report can disagree; both are recorded and the higher-ranked source is used. Secondary-market liquidity is not yet a dimension; items show "primary redemption only" until the trade-size ladder is wired. Severity mappings are fixture values until baseline measurement.

## Fixture summary
Synthetic dossiers in `test/fixtures/class-rwa/dossiers.mjs`; none describes a real asset, issuer, custodian or attestor. Results from `test/class-rwa.mjs`:

| Kind | Count | Passed | Failed |
|---|---|---|---|
| positive | 7 | 7 | 0 |
| missing_required_input | 3 | 3 | 0 |
| stale_input | 4 | 4 | 0 |
| conflicting_sources | 1 | 1 | 0 |
| excluded_structure | 2 | 2 | 0 |
| mislabelled_class | 1 | 1 | 0 |
| adversarial_lookalike | 1 | 1 | 0 |

## Validation status
Not yet validated against outcomes. No calibration, coverage or accuracy is claimed until outcome validation reports measured results, including the redemption-suspension outcome.

Implementation check, not validation: the age of the net asset value is recomputed by an independent second implementation, written from the same definition: which document is current, its age, the disclosed frequency, the confidence and abstention limits, and when `nav_total` is withheld. The attestation, settlement, gate, role, review and confidence figures are recomputed the same way. The rules about documents are covered by test cases.

## Change history
- 0.1.0-draft (2026-12-10): first draft. No limit set, readiness review not passed, no reviewer sign-off.
- 2026-12-18 (documentation only, version unchanged): validation status states that the second implementation does not cover this card.
- 2026-12-18 (documentation only, version unchanged): NAV valuation age added to a second implementation of the calculation, with one difference recorded.
- 2026-12-18 (0.1.0-draft, behaviour fix): NAV age is compared with the confidence limit, the abstention limit and the disclosed frequency + lag at full precision. Before, it was rounded to 2 dp first, so a NAV up to about 7 minutes past a limit passed. `nav_age_days` is still published rounded to 2 dp. Limits stay unset; no output was published.
- 2026-12-23 (0.1.0-draft, behaviour fix): the legal dimension names position, instrument and structure; an unstated instrument or custodian is `insufficient`; an instrument that differs from the structure is `conflicting`; a finding with no reviewer is not read; the attestation type is shown and an unstated period is noted. Limits stay unset; no output was published.
- 2026-12-23 (0.1.0-draft, owner decision): a NAV valued after the evaluation time is `insufficient`, and a conflicting NAV withholds `nav_total`. A valuation time that is not a date is also `insufficient`. Limits stay unset; no output was published.
- 2026-12-24 (0.1.0-draft, defect fix): missing or unreadable records no longer lower a severity. Thresholds stay unset; no output was published.
- 2026-12-27 (documentation only, version unchanged): the second implementation covers the figures other than NAV age. No difference was found.

## For maintainers
- Class issue #190. The readiness review is the class gate of #186, and the reference bands are `REFERENCE_BANDS` (#178). Dimension keys are defined in #177.
- Every limit and severity is null in `docs/models/classes/rwa/params.draft.json`.
- The interim browser rule `rwa-asset-2` is #121 and is not migrated. Entity ids come from #110, size measures from #111. Importing `assets/data/rwa-provenance.json` as curated-review evidence (#184) is not part of this slice.
- The second implementation is `scripts/oracle/class_oracle.py`, written from `docs/models/oracles.md` and run by `test/class-oracle.mjs`. It covers the NAV valuation age and, as `rwa_figures`, the attestation, settlement, gate, role, review and confidence figures. The difference registered on #190, age rounded to 2 dp before the limit check, is fixed: the exact age is compared, and `nav_age_days` stays rounded for display. The documentary rules are covered by `test/class-rwa.mjs`.
- Stablecoins filed under RWA go to #189.
- Outcome validation is #118 and baseline measurement #247. The changes of 2026-12-18 are recorded as DFS-20261218-S13.
