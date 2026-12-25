## Unreleased — Outcome cohort: no rate before review, reviewer labels reconciled, observed-only means observed (#748)

- A cohort that meets its support rule is `eligible_for_review` with its
  counts only. The probability is withheld until the calibration review
  approves it.
- Reviewer final labels must agree with the ledger outcomes they adjudicate.
  Any mismatch blocks calibration as `adjudication_not_reconciled` and is
  listed row by row.
- A cohort with observed and unresolved rows is mixed evidence. It is no
  longer labelled `observed_evidence_only`.
- The residual checks from 2026-12-16 are applied: the plan must match its
  sealed registration, and a position with a missing status stays in the
  population as `unknown`.
- An event dated before the position opened, or after the data ends, is no
  longer a confirmed event.
- A repeated receipt is a duplicate in any position and any letter case. The
  same episode delivered twice counts once, and one id with two different
  contents is refused.
- Synthetic fixtures only. No empirical benchmark is complete, and no
  reviewer has adjudicated real labels.
