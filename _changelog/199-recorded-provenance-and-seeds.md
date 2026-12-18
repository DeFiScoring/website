## Unreleased — Recorded datasets carry their provenance; seeded property tests (#199)

- `scripts/record-dataset.mjs`: a recorded manifest now names `source` (the
  hosts read, from credential-free request identities), `captured_at` and
  `permitted_use` (the fixed text for its licence class).
- `test/lib/replay.mjs` `verifyDataset()`: refuses a recording missing any of
  the three, and a synthetic dataset without its generator seed.
- `test/lib/seed.mjs`: seeded randomness for property tests, with a
  `TEST_SEED` override and failure details that name the seed and the replay
  command. `test/ids.mjs` uses it; its stream is unchanged.
- `scripts/verification/test-infra-probes.mjs` and
  `docs/verification/2026-12-16-test-infra.md`: independent probes for the 20
  test-infrastructure items of #199, #206, #556, #568, #579, #580 and
  #593–#598, run on main and on #696 and #698.
