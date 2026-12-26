## Unreleased — What the data infrastructure still needs before it is operational (#193, #146, #148, #196)

- `scripts/verification/operational-evidence.mjs` lists ten topics, such as freshness budgets, evidence storage and recovery targets. Each says whether it waits for a decision, for evidence from a deployed run, or was filed and rejected. It reads repository records and saved exports, and opens no connection.
- A saved health baseline is judged from its days, not from its own `complete` flag. The evidence count is refused when a table has no rows.
- `docs/decisions/data-infrastructure-owner-decisions.md` puts the open decisions to the owner. None is recorded as taken.
