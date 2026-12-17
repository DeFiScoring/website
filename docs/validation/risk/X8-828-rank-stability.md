# X8-828: #828 membership and rank stability, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-rank-stability.mjs`

## Observed
```
PASS  an unknown circulating amount yields no rank
PASS  a late supply correction does not change the as-published reconstruction
PASS  …but does change the restated view (DDD moves to first)
PASS  as published: AAA 1,000, BBB_v2 750, DDD 720
PASS  before migration: BBB_v1 ranked; BBB_v2 not yet listed
PASS  after migration: old representation excluded (no double count), kept in history
PASS  the delisted member stays historically visible
PASS  reports rank reversals, turnover and unrankable share
PASS  membership states are explicit
PASS  matrix holds prices fixed and varies supply choice: AAA drops below BBB_v2 and DDD ex-treasury
PASS  instability publishes an abstention with a methodology decision blocked for the owner
PASS  financial index publication remains a separate decision
PASS  rank ties share a rank (competition ranking)
PASS  identical choices are stable

14/14 passed
```
