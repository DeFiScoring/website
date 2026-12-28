## Unreleased — A large alert digest stays within a limit of database calls (#1863, #757)

- `sweep` takes a limit of storage calls per run. It sends the oldest alerts first, keeps room to record each outcome, and
  reports how many alerts wait and since when. The rest goes out in the next runs, each once.
- Tests: 120 alerts in runs of at most 60 calls, on local D1; the same for retries and for sends without an answer.

No scheduled job calls `sweep` yet, so nothing changes in production.
