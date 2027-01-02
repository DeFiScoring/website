## Unreleased — Chain History store, design and tests (#1879)

- A store for contiguous chain history under `tools/history/store/`: checked segments, a fenced writer, a manifest with its pending work, consumers that apply once, five watermarks, rewinds and backfills in generations of their own, and a stop on a disagreement about a final block.
- Nothing runs and nothing imports it. The tables are a proposal and not a migration. Scoring, routes and settings do not change.
