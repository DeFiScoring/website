# Status

**As of 26 December 2026, 18:45 UTC.** The integrator rewrites this file in
place. Between two updates, the
[register on #200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8013148767)
is newer. If the two differ, the register counts.

| | |
|---|---|
| `main` | `d8f6936be` |
| Production | `f4eb06da2`, of 25 December (read from `https://defiscoring.com/release.json`) |
| Last deploy | The run of 17:38 UTC for `d8f6936be` has not finished. The one before it that ran to its end was refused, 16:04 UTC, `cd2583d6c`: the evidence for the pending migrations is not on `main` |
| Migrations on `main` | 69, of which 55 are pending in production (register, 17:40 UTC) |
| Next free migration slot | 0091 |

## Holds

### No migrations

Nothing that touches `migrations/` may merge. One more file makes the owner's
evidence incomplete, and the deploy is refused.

It ends when all of these are done, and the integrator says so on #200:

1. The owner approves the
   [request on #82](https://github.com/DeFiScoring/website/issues/82#issuecomment-8076201565)
   and applies the files.
2. `release/d1-evidence.json` is merged.
3. The deploy ends `published-verified`.

**Between 2 and 3, nothing at all may merge,** auto-merge included: a merge
replaces the running deploy.

## Merge order

Each merge needs the owner's word. The full list, with reasons, is in the
register.

1. Named by the owner, and waiting for a conflict or for CI:
   [#1407](https://github.com/DeFiScoring/website/pull/1407),
   [#1695](https://github.com/DeFiScoring/website/pull/1695),
   [#1613](https://github.com/DeFiScoring/website/pull/1613).
2. Not named yet: [#1736](https://github.com/DeFiScoring/website/pull/1736)
   and [#1737](https://github.com/DeFiScoring/website/pull/1737).
3. After the hold: the pull requests with migrations, as one rehearsed set
   ([#1723](https://github.com/DeFiScoring/website/issues/1723)).

`scripts/pr-queue.mjs` prints which pull requests are ready, waiting or refused,
with the reason. Its header has the commands.

## Owner decisions

All open questions are in one numbered list on
[#547](https://github.com/DeFiScoring/website/issues/547#issuecomment-8076659182).

## How to update this file

Replace the values and the time. Keep no history here: git has it. Take the
`main` commit from `git rev-parse origin/main` and the production commit from
`/release.json`. Write "not read" for a value you did not read.
