## Unreleased — Risk walkthrough exercises the current alert catalogue (#1254, #224, #226, #227)

- The offline journey validates the canonical watchlist coverage rule and runs
  the breach, clear, coverage loss and partial-data fixtures through the
  published-history replay. It checks that stale severity is withheld and that
  portfolio rules stay unavailable without a recorded series.
