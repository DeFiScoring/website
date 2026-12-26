## Unreleased — Seven more suites run on every pull request (#1686, #200)

- "More browser checks" also runs the tokenized-asset export, the design tokens,
  the portfolios page, the stress lab, repair retrieval, the financial
  invariants and the stress benchmarks.
- The first browser job may take 30 minutes. Green runs had reached 19 of 20,
  and the production deploy waits for the same job.
