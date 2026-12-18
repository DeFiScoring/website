## Unreleased — Lending liquidation specification and reference case (#516, #509)

- New `docs/models/lending-liquidation.md`, a research specification. It
  covers scope, actors, inputs (each with its source contract, or "not
  collected today"), rules, metrics in #231 scenario wording, benchmark and
  evidence requirements, and entry preconditions.
- **Reference case (synthetic).** `validation/lib/liquidation-reference.js`
  runs three positions over two steps against a depth ladder, in exact
  rational arithmetic. Five scenarios cover: everything clears, depth runs
  out (bad debt 178.75 after a 50 reserve), oracle delay, unprofitable, and
  missing depth (`insufficient`, no number). Each is hand-computed in the doc.
- **Entry gates.** `advanced-model-entry.json` gains a `lending_liquidation`
  family (`gate_unmet`, venue unknown) with the six #509 entry conditions, all
  not met. It also gains a proposed, undecided #202 row,
  `position-level-lending-data`, and #509 becomes a consumer of the existing
  outside-compute row.
- `test/validation-advanced-entry.mjs`: 24 → 41 checks.
