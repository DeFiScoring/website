## Unreleased — Capability scoring and qualification gates (#1132)

- `tools/intel/qualify/gates.mjs` assesses a subject against levels L0–L5. Each gate reports its numerator, denominator and Wilson 95% interval. Thresholds apply to the interval bound, with a minimum denominator per gate.
- Evidence is digest-sealed and bound to its subject and gate. Mock, synthetic, stale, contaminated or self-evaluated evidence is rejected.
- A missing or failing mandatory gate blocks its level and every level above, and `promote()` moves one level at a time.
- The levels are a provisional proposal pending the qualification tracker. On a provisional contract a passing level is only `measured`, and promotion is refused. No model is qualified.
