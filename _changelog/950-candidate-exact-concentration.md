## Unreleased — Candidate wallet model 2026.12: exact-share concentration penalty (#950, #760)

Owner decision 2026-12-16.

- `worker/lib/score.js`:
  - The −50 `over_concentrated` rule is now keyed by model version.
  - **2026.11 (served):** unchanged; it compares the share rounded to three
    decimals.
  - **`CANDIDATE_MODEL_VERSION` 2026.12:** compares the exact share in basis
    points, the same comparison as the portfolio pillar's band. 80.004%,
    80.04% and 80.06% take the penalty; exactly 80.00% does not.
  - `computeWalletScore(env, wallet, inputs, { model })` evaluates the
    candidate on request and refuses unknown versions.
  - The exact share is held in a non-enumerable property, so payloads and
    stored rows keep their shape.
- **Nothing served changes:** every route still scores and stores 2026.11.
  The promotion steps (change control, #185) are in
  `docs/models/change-control.md`.
- `test/fixtures/score-boundaries.json`: new `score_model["2026.12"]` table.
  `test/score-boundaries.mjs` checks it:
  - It runs both versions' ladders and composite cases.
  - It re-scores every composite case with the inputs reversed (#592 item 45).
  - It checks that the default is still the served version, that an unknown
    version is refused, and that the payload keys are identical across
    versions.
  - A newer, unpublished candidate table needs no frozen hash yet.
- `scripts/score-mutants.mjs`: C04 follows the moved 2026.11 comparison, and
  C12 covers the candidate's `> 8000`. Result: 66 of 66 changes detected.
