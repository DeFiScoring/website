# Handoff: wallet inputs, model governance and validation (Session 05, 2026-12-26)

Continues [`model-validation-S05.md`](../2026-12-25/model-validation-S05.md) of 25 December. Session `DFS-20261226-S05`. Nothing was merged, deployed or turned on, no governance cutover was recorded, and no issue was closed. All data in the tests is synthetic, and no live provider was called.

## Pull requests

| PR | State | What this session did | What it waits for |
| --- | --- | --- | --- |
| #1691 | Draft, `b7d87a108` | Merged `main`; fixed four reads that took an answer without a number for one; added the provider check | Its owner session, and the two questions below |
| #1665 (0088) | `d5fb9bc32` | Closed two ways around the person check; added the missing upgrade test | The migration hold; a person's review |
| #1571 (0079) | `a26bd310d` | Merged `main`; a correction is archived together with its kind | The hold; a person's review |
| #1585 (0082) | `c12b8a1f0` | Merged `main` and #1571 | The hold; a person's review |
| #1429 (0068) | Draft, `c65278be0` | Merged `main` | The hold; a person's review; an attribution source |
| #1406 (0051, 0052) | Draft, `7ebec4c23` | Tested on `main`; no push needed | The hold; a person's review |
| #1705 | New | An independent reference for the lending cohort study (#794) and the fault it found | CI |
| #1708 | New | Tests for limits nothing checked (#245, #178, #179, #184, #185, #186); an exclusion rule that states two conditions at once is refused | CI |

The six held migrations were tested together, in number order, on `main` at `033cc8bb`. The upgrade tests and the suites of each pull request pass there. #1665 changed after that, so repeat the test before merging.

**Order after the hold:** #1406, #1429, #1571, #1585, #1665. #1585 contains #1571. Each later one conflicts in `docs/contract-index.json`, and #1665 also in `_changelog/185-role-name-guards.md`. Keep both sides every time.

## Faults found and fixed

- **Empty answers read as zero (#1691).** An empty native balance counted as 0, a missing token list as "no tokens", and a short answer from Aave as "no loan". Missing token decimals were taken as 18.
- **The person check could be passed by (#1665).** An author could name somebody else as the author of a validation and sign it, or leave the author out and keep the weaker role check.
- **Unknown watch time (#1705).** The cohort study took a position as watched long enough when its record did not say so.
- **Two conditions in one exclusion rule (#1708).** Only one was used. No rule in the repository does this.

## Test evidence

- #1691: full suite, 601 of 601 suites, on the pushed commit.
- #1665: full suite, 594 of 600. All six failures had one cause, the missing upgrade test. The six suites pass since the fix; the full suite was not run again.
- #1571, #1585, #1429, #1406, #1705 and #1708: their own and related suites. CI runs the rest.
- **Small deliberate faults:** in the cohort study, 87 of 92 were noticed, and 89 after a check was added. In #1708, 450 were tried in seven modules (archive, grading, class gate, change control, registry, overrides, history). Of those, 99 went unnoticed and 77 are now caught. The most serious gap: no test ran a full canary cycle in which the new model changes too many bands and must be halted. The code did halt it. The other 22 mostly change nothing a reader sees.
- These are samples, not every fault the tool can make.

These references and tests were written by agents. They do not count as an independent review by a person.

## Check the provider set-up without showing a key

`scripts/provider-config-check.mjs` (in #1691) says whether the configured names are enough to store a score. It reads names only and changes nothing. The owner, or whoever may list the Worker's secrets, runs:

```bash
npx wrangler secret list --format json | node scripts/provider-config-check.mjs
```

It was tested on invented lists only. Nobody has run it against the live Worker.

## Issues

The dispositions of 25 December still hold, except:

| Issue | Change |
| --- | --- |
| #119 | The failed-read cases are in #1691. The 50% rule is still the owner's |
| #177 | `main` can now ask the operator's own node for the Morpho lookup, if one is configured. The reviews are still open |
| #185, #527 | The person check covers registration, validation and promotion. Gate artifacts, governance reviews, canary and rollback still check the role only |
| #245 | #1571 is merged with `main` again and tested |
| #246, #251 | Nothing left to build on `main`. #246 waits for control-plane evidence (#236) and the waiver decision; #251 for archived data, a minimum sample and a person's review |

All runner lines requested on 25 December are in, including the oracle suites. `pit-archive-store` and `role-name-guards` follow with #1571 and #1585.

## Owner questions

1. A wallet can hold more tokens than the readers fetch (100 with Alchemy, 8 with the explorer). Should its score then count as incomplete? Today it does not.
2. Without an explorer key the wallet age counts as neutral, and the score is still stored. Is that right?
3. Should gate artifacts, governance reviews, canary and rollback also check the person, not only the role?
4. Who reviews the five held pull requests? It has to be a person.
5. #82: approve and apply the pending migrations.

## Next tasks

1. When the hold ends, merge `main` into the five held pull requests in the order above, and test the migrations together once more.
2. #238 with Session 02: once 0081 is in, let `personRef()` use the linked person, so that one person with two accounts counts once.
3. #1689 and #1691 conflict in ten files, `cron.js` and `entry-parity.json` among them. Session 04 has #1689.
