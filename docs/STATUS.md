# Status

**As of 27 December 2026, 23:07 UTC.** The integrator rewrites this file in
place. Between two updates, the
[register on #200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8013148767)
is newer. If the two differ, the register counts.

| | |
|---|---|
| `main` | `bcd89d0d9` |
| Production | `f4eb06da2`, of 25 December (read from `https://defiscoring.com/release.json`) |
| Last deploy | Refused, as every one since 25 December: the evidence for the pending migrations is not on `main`. All its tests, the three browser jobs included, passed ([run 52165687788](https://github.com/DeFiScoring/website/actions/runs/52165687788)) |
| Migrations on `main` | 73, of which 59 are pending in production (ledger read on 26 December, 23:07 UTC) |
| Next free migration slot | 0091 |

## Holds

### No migrations

Nothing that touches `migrations/` may merge. One more file makes the owner's
evidence incomplete, and the deploy is refused. `CI verdict` enforces the hold;
a verdict from before 26 December, 18:26 UTC, stays green, so do not rely on it.

The owner [approved the run](https://github.com/DeFiScoring/website/issues/82#issuecomment-8105421299)
on 26 December. The hold ends when all of these are done, and the integrator
says so on #200:

1. The owner applies the files (runbook A, steps 1 to 5). **Not started.**
2. `release/d1-evidence.json` is merged.
3. The deploy ends `published-verified`.
4. A pull request removes `.github/migration-hold.json` and nothing else.

**From 2 until the end of the deploy, nothing at all may merge,** auto-merge
included: a merge replaces the running deploy.

### Before the first deploy

[#1753](https://github.com/DeFiScoring/website/pull/1753) is merged and removes
Alchemy. Without `MORALIS_KEY`, `RPC_URL_10`, `RPC_URL_42161`, `RPC_URL_8453`
and `RPC_URL_137` on the live Worker, the new version stores no wallet score.
Not read: whether they are set.

## Merge order

1. Green pull requests without a migration, tested together first:
   `scripts/pr-queue.mjs` prints which are ready, waiting or refused, with the
   reason. Its header has the commands.
2. The pages: #1689, #1699 and #1746 are merged. #1747 is next; its base is now `main`.
3. After the hold: the 16 waiting migrations as one rehearsed set
   ([#1723](https://github.com/DeFiScoring/website/issues/1723)).

## Owner decisions

All open questions are in one numbered list on
[#547](https://github.com/DeFiScoring/website/issues/547#issuecomment-8076659182).

## How to update this file

Replace the values and the time. Keep no history here: git has it. Take the
`main` commit from `git rev-parse origin/main` and the production commit from
`/release.json`. Write "not read" for a value you did not read.
