# Handoff: overnight continuation of Session 04 (`DFS-20261225-S04B`)

Written 2026-12-25 against `main` at `aa109725`. It continues the `DFS-20261225-S04` handoff in #1641 and changes
only what is listed here. This session deployed and switched on nothing. It turned on auto-merge for #1471 because the
owner asked for that merge. All evidence is synthetic, from Chromium on Linux with emulated screen sizes.

## Pull requests from this session

| PR | Issue | What | Waits for |
|---|---|---|---|
| #1651 | #152, #158 | Of two overlapping registry changes, only one is stored | CI |
| #1653 | #151, #230, #235 | The three `published-links` failures | CI; runner line on #200 |
| #1657 | #195, #169, #170 | One eligibility answer per data provider; `scripts/ranking-readiness.mjs` for 25, 50 and 100 assets | #1601 first; runner line on #200 |
| #1658 | closes #164 | The API lists every part that is not counted, and names what a wrapper stands for | CI |
| #1675 | #114, #166 | A ranked value withheld by a licence is withheld on the ranking and history too, not only the detail | CI |

## Second-reader results

`main` at `bab31889` with the 14 open Session 04 PRs merges without conflicts.

- **Node suites:** all pass except `published-links`, which #1653 fixes.
- **Browser suites:** 53 runs, 48 passed first time. Three of the other five were set up wrongly here: two needed a build with their flag on, one a browser path. All three pass when set up right. `perf-baseline` counts one icon that only this container's older browser downloads; CI passes it. The fifth is real: see #1510 below.
- **#1510** fails once merged with current `main`: its route map lacks `/dashboard/portfolios/`. The one-row fix is tested and posted there.
- **#1556** is atomic for one request. Two requests about one asset could still both be accepted; #1651 closes that.
- **#1601, #1502, #1544, #1639, #1640:** no defect found.
- **Left for #195:** if only the price is withheld, market value divided by supply gives it back. The licence mapping must name the ranked value too.

## Corrections to #1641

- **#164** does not wait for #1471. That change was already on `main`; what is left in #1471 is a faster test. The API was the missing item, and #1658 adds it.

## Owner decisions

Decisions 1 to 11 of #1641 are written out, with options and what to record, in
[the owner packet](../../decisions/ranking-and-research-owner-packet.md). Decisions 12 (ten report area names) and
13 (named testers) are unchanged.

## Next actions

1. When #1601 is on `main`: run `build-snapshot`, `rank-snapshot`, `rank-history-replay` and `cohort-reconstruction` there, then close #165. The storage bucket, the schedule line and the approved thresholds are production needs, not part of that code check.
2. When #1658 is on `main`: confirm that #164 closed.
3. #1544 carries migration 0077 and waits until the production deploy is reported on #200.
4. #1510 needs its row, then a merge of `main`.
5. Epics #108, #110, #111 and #136 stay open.
