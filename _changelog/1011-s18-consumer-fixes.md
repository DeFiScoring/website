## Unreleased — #803 consumers: unknown notification kinds and restricted amounts (#1011)

Test code only (`test/consumers/`). Nothing in the product changes.

- Both review-interchange consumers now report a notification whose kind is
  neither `correction` nor `withdrawal`, and never apply it. Before this, such
  a notification made its revision current (S18-F01, #803).
- Both consumers now withhold an amount delivered on a restricted or withheld
  record, and flag it, so a delivered `"0"` can no longer read as zero
  (S18-F02, #803).
