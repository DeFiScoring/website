## Unreleased — What protocol and portfolio numbers mean is decided (#1357)

Refs #156.

- **Protocols** keep only the Protocol Safety Score, labelled legacy. No other
  protocol risk rating is published.
- **Portfolios** state total value and aggregate risk as two separate figures,
  never combined into one score. The contract now accepts both.
- Contract, schema and tests only. No number the API or the site shows changes.
