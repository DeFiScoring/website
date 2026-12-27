## Unreleased — Capability scoring and qualification gates (#1132)

- `tools/intel/qualify/gates.mjs` assesses a subject against levels L0–L5. Each gate reports its numerator, denominator and Wilson 95% interval. Thresholds apply to the interval bound, with a minimum denominator per gate.
- Evidence is digest-sealed and bound to its subject and gate. Mock, synthetic, stale, contaminated or self-evaluated evidence is rejected.
- A missing or failing mandatory gate blocks its level and every level above, and `promote()` moves one level at a time.
- The levels are a provisional proposal pending the qualification tracker. On a provisional contract a passing level is only `measured`, and promotion is refused. No model is qualified.
- `tools/intel/contracts/qualification-targets.v1.json` records the tracker's own L0–L5 definitions and gate targets, for reference only. The provisional levels above do not match them; `docs/intel/qualification-targets.md` lists the differences and the open decisions.
- Evidence times must be real UTC timestamps, and evaluator independence ignores case and surrounding spaces.
- `docs/intel/qualification-register.md` records what each capability may be used for, its limits and its blockers. Nothing is qualified.
- Longitudinal windows must be distinct measured runs that do not overlap. Promotion is bound to the contract, the subject and the time of the assessment. A listed operator cannot approve an attestation.
- An evidence window that is not an object is refused instead of throwing.
- The subject is recognised as its own reviewer under other spellings of its name. A report or window that ends after the measurement is refused.
- One party under two names no longer counts as two: `agent@v2` cannot review `agent@v1`, nor `github:jane` the work of `jane`. The same rule holds for promotion, repair review, experiments and pull requests.
- A level with no mandatory check can no longer qualify, and measured results can be compared with the tracker's targets, with a 95% interval for each. The comparison never qualifies anything.
