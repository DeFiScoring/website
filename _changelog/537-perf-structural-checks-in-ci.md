## Unreleased — Route weight checks in CI; research pages stop jumping when data arrives; proposed budgets (#537)

- `test/perf-baseline.cjs` runs in the CI browser job. It fails when the
  chart library is requested on a route that draws no chart, or when a route
  asks for a third-party host not listed in `test/fixtures/perf-hosts.json`.
  Its regression fixture is an injected third-party script.
- Fixed: the research index, asset detail and comparison pages moved by
  0.40–0.58 of the screen (cumulative layout shift) when their data landed.
  Measured after the fix: 0.02–0.09 at 1280px and 390px. The pages now
  reserve one screen, the index filters appear with the first answer, and the
  asset page stays busy until its content is written.
- Fixed: a hidden, empty status strip drew a bordered box on the research index
  while loading and when the data was unavailable.
- Added: per-route budgets for weight, requests, layout shift and the "good"
  timing thresholds, set from a measured run (`test/fixtures/perf-budgets.json`,
  `docs/validation/perf-budgets.md`). A heavy-script fixture checks the
  evaluator on every run.
- Changed: the owner approved the budgets on 2026-12-18. A route over its
  budget now fails the CI browser job; a legitimate rise updates that route's
  budget in the same PR, with its reason.
- Added: a throttled mobile profile (Lighthouse's mobile preset: Slow 4G,
  4x CPU, 390px) with measured timing budgets, reported in CI and not yet
  enforced. On an emulated phone, asset detail's largest paint is at 6.3 s and
  dashboard home's at 4.5 s. Request counting no longer drops late requests.
- Faster: on an emulated phone, the asset detail page shows its rating 2.5 s
  sooner (largest paint 6.3 s → 3.9 s). The page no longer waits for the Peers
  section, which fills in on its own, and Peers fetch their data in parallel
  and once.
- Faster: on an emulated phone, the asset detail page starts downloading the
  asset's data at once instead of after all its scripts, and no longer waits
  for the watchlist scripts before drawing. Largest paint 3.8 s → 3.25 s;
  Peers finish 1.2 s sooner.
- Faster: on an emulated phone, a new visitor to the dashboard sees the welcome
  dialog 1.6 s sooner (largest paint 4.7 s → 3.1 s). It no longer waits for
  scripts it does not use; its buttons wait only if they need one.
