## Unreleased — Freshness budgets are inclusive (#759)

- `worker/lib/freshness.js`: a value whose age equals its dataset's
  `stale_after` is now `fresh` (was `stale`); one millisecond more is
  `stale`. The withhold limit is unchanged: at `withhold_after` a value is
  `expired`. Registry version 1 → 2.
- Sanctions screening: a feed exactly 48 h old is no longer reported stale.
- `scripts/release-gates.mjs` applies the same boundary, so a value labelled
  `observed` at exactly its budget is not a finding.
- `test/fixtures/score-boundaries.json` gains the version 2 table (three rows
  at exactly `stale_after` move from stale to fresh); version 1 stays as the
  record. The mutation runner flips the new comparison.
- Same change as the freshness part of draft PR #906, applied hunk for hunk so
  the two merge cleanly.
