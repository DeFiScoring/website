## Unreleased — S07 scenario stage labels (#168)

Test output only.

- `test/cap-scenarios.mjs` no longer names merged PRs or missing modules as
  blockers. Each fixture-only stage names the real module now on main
  (registry-lifecycle, observations and freshness, source-policy, inclusion,
  rank-snapshot) and says its integration runs in
  `test/cap-scenarios-api.mjs`. The skipped API assertions point to that
  suite. The NFT indicative measure key and label are checked there too (#172).
