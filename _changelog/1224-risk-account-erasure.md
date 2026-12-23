## Unreleased — Account erasure covers risk workflow data (#1224, #226, #227, #228)

- Account deletion explicitly removes asset watchlists, watchlist items and visits,
  subject alert rules, and alert preferences. If one of these writes fails, the
  batch rolls back and the account session can retry.
- The test runner covers authenticated risk routes, tenant-scoped deletion,
  watchlist persistence, and large alert and watchlist batches on local D1.
