# X1-821: #821 evidence register, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic or sanitized inputs only.
- Command: `node test/risk-evidence-register.mjs`

## Observed
```
PASS  register.json matches the generator (run node scripts/validation/evidence-register.mjs)
PASS  seeds R01–28, A00–17 and DS-01–92 (138 rows)
PASS  every study maps to an implementation, a documented overlap or a reasoned deferral
PASS  restricted material is referenced opaquely
PASS  no seeded row is beyond simulated
PASS  seeding ignores issue state: the map has no state field and seed takes none
PASS  all seven statuses are distinguished
PASS  an issue closure does not pass a row
PASS  a document date does not pass a row
PASS  a measured claim without fixture/cohort, version, population and uncertainty is rejected
PASS  a complete measured claim is accepted as reproduced
PASS  a conflicted reviewer (an author) cannot independently check
PASS  an unconflicted reviewer can
PASS  a new source revision reopens the row (back to planned, with the prior status kept)
PASS  the same revision again changes nothing
PASS  a superseded measure is withdrawn and points to its replacement
PASS  externally permitted needs a permission reference
PASS  gap list is grouped by evidence owner and release gate
PASS  every open row appears once in the gap list
PASS  unmapped studies say what is needed

20/20 passed
```
