## Unreleased — Walk-forward tail-risk block; explicit no-warning rule (#704, #248, #511)

- **Tail-risk block (#511).** `runWalkForward` takes an optional
  `tail_risk: { subjects, method, level, dataset?, params? }`. Each fold then
  carries a `walk-forward-tail/1` block per subject: horizon, level, method,
  sample size, exceedances, and the Kupiec and Christoffersen results from
  `exceedanceBacktest`. Short history abstains with the tail-risk reason,
  count and minimum, and carries no statistic. A fold reads nothing after its
  test end.
- **Unchanged bytes when off.** The report stays `walk-forward-report/1`, and
  `test/walk-forward.mjs` pins the fixture report's content hash and version
  from before the change.
- **`min_severity: Infinity` (#248 finding).** It is now refused with
  `invalid_spec` by `runWalkForward` and `reportVersion`, as are `-Infinity`
  and `NaN`. `null` is the documented form for a run that issues no warnings.
- `test/walk-forward.mjs`: 26 → 42 checks, all on synthetic data.
