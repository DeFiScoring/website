## Unreleased — Research evidence register (#821)

- `docs/research-evidence/register.json`: 149 rows. R01–R28, A00–A17 and
  DS-01–DS-92 are mapped by group from the #715 delivery table, as documented
  overlaps. OP-E1–E7 (#753–#759) and PX-S2/S5/S6/S7 (#802, #805, #830, #831)
  each map to their own issue. Study text stays in the restricted catalogue,
  referenced as `catalogue:<id>`.
- Status is what has been shown. 148 rows are `planned`. OP-E7 is
  `simulated` on the synthetic fixtures in `test/reliability-release-gate.mjs`.
  No row is measured and no row permits a claim.
- `scripts/research-evidence.mjs` validates the register. A measured status
  needs a fixture or cohort, version, population, uncertainty, reviewer,
  result and source revision, and an issue reference or a date is not
  evidence. It also handles a conflicted reviewer on `independently_checked`,
  reopening on a new source revision, and superseded rows and the claims that
  rest on them.
- `docs/research-evidence/gaps.md` is generated, grouped by owner role and
  release gate. Every row is `unassigned · unassigned`: naming the owner role
  and the gate is an owner decision.
- `test/research-evidence.mjs`: 43 checks.
