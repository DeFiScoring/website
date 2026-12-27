# Evidence register (Assurance X1, #821)

Generator and rules: `scripts/validation/evidence-register.mjs`. Data:
- `validation/evidence-register/study-map.json` is the sanitized map: which issue cites which study, and the research table of [#715](https://github.com/DeFiScoring/website/issues/715).
- `validation/evidence-register/register.json` is generated from it.
Test: `test/risk-evidence-register.mjs`.

**Row fields:** `study_id`, `question_ref` (opaque), `implementation`, `mapping` (`implementation` / `documented_overlap` / `plan_group` / `deferred_no_mapping` with a reason), `primary_issue`, `primary_basis`, `mapping_confirmation`, `class`, `evidence_status`, `data_cutoff`, `owner_role`, `permitted_claim`, `required_review`, `due_date`, `exclusion`, `unresolved_decision`, `superseded_by`, `release_gate`, `evidence`, `source_revision`.

**Statuses:** planned, simulated, reproduced, independently_checked, blocked, withdrawn, externally_permitted.

**Events.**
- `issue_closed` and `document_dated` are refused (`not_evidence`).
- `evidence` validates the new status:
  - a measured claim needs fixture or cohort, version, population, uncertainty, reviewer and result. A claim is measured when `claim_kind` is `measured`, when it states a number or a percentage, when it says "measured" (but not "no measured"), or when it sits on reproduced, independently checked or externally permitted (`isMeasuredClaim`);
  - reproduced, independently checked and externally permitted need a reviewer;
  - an independent check must name its authors, and an author cannot be the independent checker. Names are compared trimmed and without case;
  - externally permitted needs a permission reference;
  - a superseded row refuses new evidence (`row_superseded`). Evidence belongs on its replacement.
- `supersede` withdraws the row, points to its replacement, and sets `permitted_claim` to `none`. The withdrawn claim is kept in `withdrawn_claim`.
- A `source_revision` reopens the row to `planned` and sets `permitted_claim` to `none`. The prior status and claim are kept in `reopened`.

## How a study gets its issues

A citation is `own` when an issue's Research basis names the study, or a range that is its own. It is `shared` when the same line stands on a batch of issues, or names the study as a second source.

| `mapping` | Meaning | Rows |
| --- | --- | --- |
| `implementation` | One issue cites the study | 59 |
| `documented_overlap` | Several issues cite it | 93 |
| `plan_group` | No issue cites it. Its issues are the group that #715 gives for the range | 41 |
| `deferred_no_mapping` | Neither | 0 |

**Lead issue.** The first of these rules that leaves exactly one issue decides `primary_issue`, and `primary_basis` names it:

1. `own_citation_in_plan`: own citations that #715 also lists.
2. `own_citation`: own citations.
3. `plan_topic`: the issue that #715 gives for this study alone.
4. `citation_in_plan`: any citation that #715 also lists.

If none does, there is no lead, and the row asks a person. That holds for 52 rows: R06, R07, R12, DS-01 to DS-17, DS-19 to DS-36, DS-41 to DS-52, DS-89 and OPS-EX-06. The studies themselves are not in this repository, so nobody can settle these from here.

**Rows by series:** 28 R, 18 A, 92 DS, 24 EXP, 14 MET and 17 operational tests (OPS-EX, CAP-EX, DATA-EX), 193 in all. DS-37 to DS-40 and DS-90 to DS-92 are `simulated`, from fixtures. Everything else is `planned`. The map also lists the ids that are not seeded, with the reason.

**Corrected on 2026-12-26.** The first map read issue titles such as "Risk R11" as study numbers. #715 says they are delivery labels. Seven links were wrong (R10 to R16) and are listed under `withdrawn`. The correct issue for R11, #822, had been missing.

## Confirmation by a person

A derived lead is a proposal. **No row has been confirmed.** To confirm one, a person who can read the study adds an entry to `confirmations` in the map and runs the generator:

```json
{ "study_id": "R06", "primary_issue": 750, "by": "<opaque reference>", "at": "2026-12-26", "authors": ["<opaque reference of whoever wrote the map>"] }
```

`confirmMapping` refuses an entry without a person, without authors, with an author as the confirmer, or with an issue that the row does not list. It cannot tell whether a reference belongs to a person: an AI session must not add one. A confirmation settles the mapping only. It changes no evidence status and permits no claim.

`node scripts/validation/evidence-register.mjs --gaps` prints the gap list by owner role and release gate.
