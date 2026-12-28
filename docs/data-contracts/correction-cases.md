# Correction cases: classification, sealed review and notices (#750, evidence G7)

- **Module:** `worker/lib/correction-cases.js` (pure).
- **Tests:** `test/correction-cases.mjs` (45 checks).
- **Fixtures:** `test/fixtures/corrections/`:
  - `reference.json` holds the expected decisions;
  - `responses.json` holds the reviewer responses, stored apart from them;
  - `proposed-correction-cases.sql` is a proposed table, not a migration; a slot is requested on #200.

**Status: fixture only.** The cases, amounts and reviewers (`rv_a`, `rv_b`, `adj_1`, `steward_board`) are invented, and no real reviewer study has taken place. Two decisions stay open: who validates corrections (#527), and the private challenge journey UI (#752, which needs design frames).

## Where it sits

#158's `worker/lib/corrections.js` is the public intake: requests, steward actions and the public log. This module is the case file behind a dispute that is taken up. Work assignment stays with #235's review queue.

## Case file

`new CaseFile(open)` records:
- the disputed statement;
- observation and discovery times (discovery before observation is refused);
- source, method and original artifact digest;
- affected descendants;
- interim action;
- final authority.

Events are append-only and hash-chained, and `verify()` fails on any edited event. The proposed `correction_case_events` table has triggers that refuse update and delete.

## Classes

The eight classes are: `editorial_revision`, `evidence_correction`, `new_observation`, `methodology_restatement`, `calculation_defect`, `unresolved_dispute`, `withdrawal` and `distribution_restriction`.

`classify(primary, secondary[])` allows primary and secondary actions to coexist. `changes_value` is true only for classes that change a published risk value. A distribution restriction or an editorial revision never does.

## Worked example (synthetic)

Collateral is 125,000 at a liquidation threshold of 0.8.
- **Debt 80,000:** HF = 1.2500.
- **10:00 debt corrected to 88,000 at 11:00:** HF = 1.1364. `supersede` replaces only the statements at 10:00 that read the debt input. The 09:00 HF and the collateral statement are unaffected, and no new borrow is reported.
- **Separately evidenced new borrow at 10:30:** this is a `new_observation`. It adds a statement and keeps the earlier publication. Without its own evidence it is refused.
- **Missing debt:** HF is `withheld`, never 0 or infinity.
- **Invalid inputs:** negative debt (`invalid_debt`), negative collateral (`invalid_collateral`) and a threshold outside (0, 1], such as `80` written for 80% (`invalid_threshold`), all withhold HF. Before 2026-12-17 (DFS-20261218-S02), each produced an `observed` figure. HF is rounded half to even at 4 places; `test/evidence-oracles.mjs` checks 200 seeded values against an exact rational oracle.
- **Distribution restriction:** limits channels and changes no value.
- **Sponsor request:** cannot modify the common baseline. A permitted client variant has its own id, stated assumptions and approval, and `common_baseline: false`.

## Sealed review (`ReviewPanel`)

- **Sealing.** At least two independent assessments are sealed. Until every assigned reviewer has answered, only commitments (hashes) are visible. Each covers a random `nonce`, which is revealed with the assessment, so a commitment can be checked afterwards but not guessed before.
- **Recusal and pending.** A conflicted reviewer recuses. A missing review leaves the result `pending`. A sealed assessment cannot be changed.
- **No judgment.** Reviewers who agree on `no_judgment` or `insufficient_evidence` approve nothing: the result is `withheld` with that reason until it is adjudicated. An adjudication must name one of the eight classes and comes after every assessment.
- **Disagreement.** Agreement of all assigned reviewers gives `approved`. Substantive disagreement gives `withheld` until an independent adjudicator (not on the panel) decides.
- **Digests.** Approvals and adjudications are bound to the evidence and artifact digests. Changing either gives `invalidated`.

## Reviewer study (`reviewerStudy`)

The study reports:
- confusion counts (`reference→response`);
- material disagreements (an abstention is not a disagreement);
- reversals on repeated cases;
- review minutes;
- `no_judgment` and `insufficient_evidence`, counted separately;
- pending (incomplete) responses;
- shared errors: reviewers who agree with each other but not with the evidence;
- results by set, so `held_out` cases used after a rubric revision are reported apart from calibration.

Hand counts for the fixture are in `responses.json`'s `$comment`.

## Notices (`buildNotice`)

Only the case's final authority can issue a version-specific status. The notice names:
- changed statements, before and after;
- unaffected statements;
- added statements;
- withheld statements;
- restricted channels;
- the effective time;
- the case head hash.

Approval is bound to one publication version. When the case's `ReviewPanel` is passed, the notice is issued only if the panel is `approved` or `adjudicated`, belongs to this case, and its artifact digest equals the notice's `version_digest`. Otherwise it is refused: `not_approved` (with the panel state, for example `pending` or `invalidated` after an edit), `approval_for_another_case` or `approval_not_for_this_version`. An issued notice records `approval` (the state, judgment, artifact and evidence digests, and the blind commitments). A notice built without a panel records `approval: null` and never implies a review.

Deliveries are reconciled per channel (`alert`, `report_copy`, `api`, `tool`) and per state (`failed`, `pending`, `delivered`, `read_confirmed`). Delivered is never counted as read. The notice says that copies already downloaded cannot be retracted, and never claims otherwise.

## Not claimed

No route, no migration, no UI, no real reviewers or study. The proposed table needs a slot; that request is on #200.
