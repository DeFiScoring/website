# Evidence register (Assurance X1, #821)

Generator and rules: `scripts/validation/evidence-register.mjs`. Data:
- `validation/evidence-register/study-map.json` is the sanitized map (study id → issues), derived from the issues' Research basis lines.
- `validation/evidence-register/register.json` is generated from it.
Test: `test/risk-evidence-register.mjs`.

**Row fields:** `study_id`, `question_ref` (opaque), `implementation`, `mapping` (`implementation` / `documented_overlap` / `deferred_no_mapping` with a reason), `class`, `evidence_status`, `data_cutoff`, `owner_role`, `permitted_claim`, `required_review`, `due_date`, `exclusion`, `unresolved_decision`, `superseded_by`, `release_gate`, `evidence`, `source_revision`.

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

**Seed (2026-12-15):** 138 rows.
- 31 map to one implementation, 67 are documented overlaps and 40 are deferred for lack of a mapping. The deferred ids are DS-01–12 and DS-21–36; the owner supplies a sanitized mapping or a reasoned deferral.
- DS-37–40 and DS-90–92 are `simulated` (fixture evidence in this branch). Everything else is `planned`.
- Operational tests and product experiments have no study ids in any issue and are not seeded; this is listed as a gap.
- `node scripts/validation/evidence-register.mjs --gaps` prints the gap list by owner role and release gate.
