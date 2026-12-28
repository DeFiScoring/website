## Unreleased — An Analysis page, off by default (#865)

Nothing changes for users: `analysis_studio` is `false`, so the page says it is
not available and no link to it is built.

- With the flag on, `/dashboard/analysis/` shows the scope, the evidence cutoff
  and the choice between included, hosted and connected analysis before anything
  runs. Portfolios, Portfolio, Inbox, Flows and Reports get an **Analyze** link,
  and the page leads back to the one it was opened from.
- Included: a stated price fall on one held asset, or on every asset with a
  price, over the stored snapshot. It is the scenario service of the stress lab,
  with its plan check and daily limit. A missing figure stays unknown.
- Without a portfolio the page shows a labelled sample with invented holdings
  and asks the server for nothing.
- Hosted specialists are not offered. The page has no code that could request a
  price, start a run or charge one.
- On phones, amounts and mode names no longer break in the middle of a word.
