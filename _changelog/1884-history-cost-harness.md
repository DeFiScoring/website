## Unreleased — A repeatable cost model for the planned chain history service (#1884)

- A seeded, offline harness counts what 1, 10 and 100 million requests a month would use, under six conditions such as a cold cache or a throttled source.
- It uses only prices with a source and a read date. Everything else is listed as missing, so every amount is a lower bound. **It sets no price and measured no service.**
- Proposed test gates, rollout steps and stop conditions are in code. None is passed or approved.
