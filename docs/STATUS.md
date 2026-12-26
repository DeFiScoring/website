# Status

**As of 26 December 2026, 23:45 UTC.** The integrator rewrites this file in
place. Between two updates, the
[register on #200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8013148767)
is newer. If the two differ, the register counts.

| | |
|---|---|
| `main` | `f47494fef` |
| Production | `f4eb06da2`, of 25 December (read from `https://defiscoring.com/release.json`) |
| Last deploy | Refused, as every one since 25 December: the evidence for the pending migrations is not on `main` |
| Migrations on `main` | 73, of which 59 are pending in production (ledger read at 23:07 UTC) |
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

### Other holds

| Pull request | Waits for |
|---|---|
| [#1753](https://github.com/DeFiScoring/website/pull/1753), removes Alchemy | The first verified deploy, or the owner's word that `MORALIS_KEY` and the four nodes are set. Without them the new version stores no wallet score |
| [#1750](https://github.com/DeFiScoring/website/pull/1750) | The security lane's review of the account read |
| [#1787](https://github.com/DeFiScoring/website/pull/1787), browser jobs | The first verified deploy, because it changes `deploy.yml` |

## Merge order

1. Green pull requests without a migration, tested together first:
   `scripts/pr-queue.mjs` prints which are ready, waiting or refused, with the
   reason. Its header has the commands.
2. The score pages: #1689, then #1699, #1746 and #1747. #1689 has to take in
   `main` first, because it conflicts with #1691.
3. After the hold: the 16 waiting migrations as one rehearsed set
   ([#1723](https://github.com/DeFiScoring/website/issues/1723)).

## Owner decisions

All open questions are in one numbered list on
[#547](https://github.com/DeFiScoring/website/issues/547#issuecomment-8076659182).

## How to update this file

Replace the values and the time. Keep no history here: git has it. Take the
`main` commit from `git rev-parse origin/main` and the production commit from
`/release.json`. Write "not read" for a value you did not read.
