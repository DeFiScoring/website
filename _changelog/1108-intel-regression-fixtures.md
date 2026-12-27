## Unreleased — Internal intelligence: regression fixtures from historical failures (#1108)

- `tools/intel/regression/`: a versioned regression-fixture record (`intel.regression-fixture/1`,
  contract `tools/intel/contracts/regression-fixture.v1.json`) and an offline replay runner. The
  runner checks each fixture against its failing commit, its fixing commit and HEAD, using
  `git archive` trees, one Node process per revision, net-guard and a PATH-only environment.
- Six fixtures from this repository's history: four reproduced (alert threshold shadowing,
  EIP-1271 mainnet fallback, inclusive freshness boundary, scenario sole zero exposure), one
  open (concurrent quota over-admission, still on main) and one pending (Workers Builds second
  publisher, needs a hosted service).
- Internal tooling only; nothing is deployed or published.
- A fixture must show that the parent of the fixing commit still failed. A failure that was already gone, or commits in the wrong order, no longer count as a reproduced repair.
- A fixing commit that changes only tests or documents is not a fix (`fix_changes_no_subject_code`).
- A fix in a file that the subject loads counts as a fix.
- A fixing commit that loosens a test and changes only comments or layout in the JavaScript it tests is not a fix either.
- The concurrent quota defect is fixed on `main` (#231). Its fixture now names the fixing commit and replays as `reproduced`.
