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

## DFS-20261218-S02 (2026-12-17)

- A NaN circulating amount used to be ranked first with `cap: null`. A negative amount or a numeric string was ranked as well. These are now unrankable with the reason `supply_invalid` (or `price_invalid`).
- Capitalisations are compared at 15 significant digits, so `3 × 0.1` and `1 × 0.3` share a rank.
- Independent oracle: `test/evidence-oracles.mjs`.

## Tie rule, 2026-12-23 (harness 0.2.0)

- Owner decision on #165: equal capitalisations get distinct ranks, id ascending. The harness shared ranks before, so the two tie lines above describe version 0.1.0.
- A rank reversal is now judged on capitalisations. Otherwise the id order of two equal assets would count as an order, and leaving a tie as a reversal.
- `node test/risk-rank-stability.mjs`: 16/16. Synthetic fixtures only.

## Every pair of choices, 2026-12-26 (harness 0.3.0)

- The matrix compared each supply choice with the first one only. A reversal between two later choices still gave `order_stable`. Every pair is compared now.
- An asset with a rank under one choice and none under another now gives `rank_missing_under_some_choices` and is named. Losing the first asset used to leave the order "stable".
- Two different amounts that became known at the same time give no rank. The one listed last used to win.
