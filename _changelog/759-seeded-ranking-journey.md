## Unreleased — Seeded ranking journey for release evidence (#759)
- `worker/lib/reliability/ranking-journey.js` reads the real `/api/v1` ranking, snapshot list, coverage, corrections, capitalization detail and history routes for one cohort. It checks them against the release evidence and against each other, and reports every hold, not only the first.
- New checks catch a financially wrong release that answers 200 on every route: a higher rank worth less than the rank below it, a value that price × supply of its cited observations does not reproduce, and detail or history that disagree with the ranking.
- Fact age is measured from `observed_at` against an inclusive budget. Republishing a seven-day-old observation does not renew it.
- `test/reliability-ranking-journey.mjs` (31 checks) runs on the seeded synthetic world. The record is `docs/rehearsals/2026-12-18-ranking-journey.json` (local simulation), and the containment runbook is `docs/ops/semantic-release-hold.md`. The rendered-page pass (E7/6) is not run.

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

- The release evidence report can take a ranking journey verdict
  (`--ranking-journey`). A held, unusable or wrong-revision verdict fails the
  report even when every route answered 200. No workflow passes one yet.
- The browser check of the public asset index now also runs at 320×568 and 1440×900. No page changed.
