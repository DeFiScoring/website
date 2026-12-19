## Unreleased — Risk-workflow fixture walkthrough (#224, #225, #226, #227, #228, #229, #230, #231, #232, #233, #234, #235, #509, #515, #517, #518, #519, #520, #521, #522)

- `test/risk-workflow-walkthrough.mjs` takes one synthetic portfolio through
  the risk-workflow libraries in order: import, look-through and
  concentration, threshold rule, delivery, incident and attribution,
  reproducible report, saved view, review queue, and every scenario-style
  output.
- Each step feeds the next where the data formats connect; comments mark
  where they do not.
- Modules still in open PRs load only when present; when absent the suite
  prints a `GAP` line instead of failing. A wording guard checks that no
  scenario output says forecast, prediction, expected loss or a probability
  outside its own disclaimer.
- Fixture-only: no network, D1, routes or migrations. Not yet registered in
  `test/run.mjs` (requested from the runner owner).
