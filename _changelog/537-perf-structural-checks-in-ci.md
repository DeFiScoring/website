## Unreleased — Route weight checks run in CI (#537)

- `test/perf-baseline.cjs` runs in the CI browser job. It fails when the
  chart library is requested on a route that draws no chart, or when a route
  asks for a third-party host not listed in `test/fixtures/perf-hosts.json`.
  Its regression fixture is an injected third-party script. Timings are
  reported only; no budget is set before the baseline is reviewed.
