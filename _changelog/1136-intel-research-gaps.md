## Unreleased — Research-gap discovery (#1136)

- `tools/intel/eval/gaps.mjs` finds research gaps in three places:
  - **Evaluation reports:** skills that regressed or are confidently below target, and skills measured on too few tasks.
  - **Knowledge base:** skills with no admitted knowledge, and admitted knowledge that is old, superseded or has an unresolved source.
  - **Prioritisation:** gaps are ranked by the skill's risk and by how many other skills depend on it.
- Every gap cites only its inputs, and an absence is stated as the query that found nothing. `checkCitations` re-checks each reference.
- A shared skill registry (`skills.mjs`) holds the prerequisite graph used by this and the curriculum.
- Fixture-only, offline; nothing runs in CI. Status: provisional.
- Knowledge verified in the future, reports measured after the stated time, and impossible dates are rejected.
- `tools/intel/eval/cycle.mjs` checks a whole improvement cycle: gap, new baseline, correction verified in the sandbox, measurement, closure, promotion gates. It refuses the run that revealed the gap as the baseline, changed held-out tasks, revoked pieces and results evaluated by the patch author. Its record is only a candidate. Nothing was measured with it yet.
- Only qualifying reports are read, so a later mock report cannot hide a measured regression. A skill where most tasks errored is unmeasured.
- A re-run of the same version no longer hides the regression before it, and a report made with weaker settings is not read (`report_method_weaker`).
- A re-run counts as a regression only when it is significantly worse, and only until a later version is measured. A report without totals is named `report_outdated`.
