## Unreleased — Candidate wallet model 2026.12 excludes expired inputs (#1172, #146)

Owner decision 2026-12-19. Nothing served changes.

- `worker/lib/score.js`:
  - Under the candidate 2026.12 only, `computeWalletScore` puts dated inputs
    through `excludeExpiredInputs()` before the gate, composite,
    adjustments and coverage.
  - Dated inputs are the live Snapshot read, plus caller-supplied
    `inputs: [{ input, pillar, dataset, as_of }]`.
  - An input that is expired, of unknown age or of invalid age makes its
    pillar a neutral 50. Its weight leaves coverage and no adjustment reads it.
  - The candidate reports `input_freshness: { excluded, stale, undated }`.
- The served 2026.11 is unchanged. Promotion follows change control (#185).
- Tests: `test/score-boundaries.mjs` gains `Exclusion:` checks.
  `scripts/score-mutants.mjs` gains mutants X01–X05; 71 of 71 are detected.
