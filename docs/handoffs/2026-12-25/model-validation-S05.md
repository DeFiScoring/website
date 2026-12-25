# Handoff: risk models, methodology and validation (Session 05, 2026-12-25)

`main` at `bab31889e`. Continues [`model-registry-S05.md`](../2026-12-24/model-registry-S05.md). Nothing here was merged, deployed or turned on by this session. No issue is closed: none of the 50 has all its acceptance evidence on `main`.

## Merge order

1. **#1547, then #1611** (#1611 contains #1547). The two together close the known ways around `promote()` after a governance cutover. The cutover itself is unchanged and not recorded.
2. **#1553 and #1565.** Green, no migration.
3. **#1617, then #1648** (#1648 contains #1617).
4. **Any order, once green:** #1608, #1615, #1620, #1627, #1628, #1637, #1643, #1644, #1645, #1646, #1647, #1649.
5. **Only after Session 01 lifts the migration hold on #200:** #1571 (0079), #1585 (0082), #1406 (0051, 0052), #1429 (0068). #1571 and #1585 conflict with `main`; the merges are prepared and tested but not pushed. #1406 and #1429 also need an independent human review.

#1582 is another author's draft. It is complete except for one check that is still queued.

All branches in 1 to 4 were merged into one local tree with `main`. On that tree the suites that reach the changed files pass, apart from the known failures below.

## What each pull request fixes

| PR | Issues | Fault |
| --- | --- | --- |
| #1608 | #177, #512, #513 | Risk calculations gave a figure they could not compute |
| #1611 | #526, #185 | Two ways around promotion after a cutover |
| #1615 | #177 | No independent reference for the wallet and protocol scores |
| #1617, #1648 | #526, #521 | Monitoring compared other classes, rounded at limits, and lost corrected reference values |
| #1620 | #249, #248 | Outcome labels at the exact threshold; unset limits accepted |
| #1627 | #119, #175, #178, #180 | Ratings on inputs or thresholds that cannot be applied |
| #1628 | #251, #521, #525 | Baseline, profile and critical-condition checks |
| #1637 | #185, #186 | A suspended class could reopen without a gate decision |
| #1643 | #184, #179, #174 | A rating stood although accepted evidence contradicted it |
| #1644 | #505, #514 | An observation with no value counted as evidence |
| #1645 | #246 | Release gates accepted evidence that proves less than it seems |
| #1646 | #508 | Control events were lost or wrong after a reorg or a failed read |
| #1647 | #523 | The scan for browser scorers missed folders and five ways to write a cut-off |
| #1649 | #175, #177 | Two sources with no tolerance always agreed; future observations were used |

## Issues

"Read today" means every criterion was checked against `main` today. The others carry the disposition of the 24 December handoff.

| Issue | State | What remains |
| --- | --- | --- |
| #112, #113, #118 | Epics | Their children |
| #119, #175, #178, #180 | Read today | #1627, #1649. #180 also: 180 days' notice for the old route, not announced yet |
| #174, #179 | Read today | #1627, #1643 |
| #176 | Read today | #1547, #1611 |
| #177 | Partial | #1608, #1615; review by risk research and an engineer |
| #182 | Owner | License a source (#195); freshness budget (#146) |
| #183 | Blocked | #182 |
| #184 | Read today | #1643; a ruling on the source registry |
| #185, #186 | Read today | #1547, #1553, #1611, #1637; whether a first version needs review and shadow; whether a rollback may restore a version whose validation failed or expired |
| #187 to #192 | Withheld | Class sign-off, thresholds, licences, freshness budgets |
| #245 | Blocked | #1571; a licensed source |
| #246 | Read today | #1645; producers for the missing evidence; who may waive a gate |
| #248 | Partial | #1620; archived real data; minimum counts |
| #249 | Partial | #1620; two reviewers; an event ledger |
| #250 | Read today | A tolerance, and whether hysteresis survives a gap in the ratings |
| #251 | Read today | #1628; registry rows and cards for the baselines |
| #252 | Partial | #1565; a first snapshot and report |
| #253 | Owner | Choice of peers, legal view, two raters |
| #254 | Owner | A measured production baseline |
| #505, #514 | Read today | #1644; #202 does not list the first-party factors of #514 |
| #506, #507 | Partial | Storage in #1406, which needs human review |
| #508 | Read today | #1646; contract catalogue, log sources, scheduling |
| #513 | Partial | Storage in #1429; an approved attribution source |
| #521 | Read today | #1628, #1648 |
| #523 | Read today | #1647; stays open until the scores are retired (owner decision) |
| #525 | Read today | #1628 |
| #526 | Partial | #1547, #1611, #1617, #1648; a validator, then the cutover |
| #527 | Owner | Name a validator; answer on legal advice |
| #747 | Owner | A permitted source |
| #748, #772 | Owner | Two reviewers and a real lending cohort; a signature |
| #773 | Synthetic only | Real alert history will not be studied (owner decision) |
| #813, #814 | Partial | Design frames (#833); real devices and screen readers |
| #823 | Owner | Qualified legal review |
| #824 | Owner | An independent reviewer decides 18 cut-offs |

## Known test failures on `main`

In this container, with no change applied: `claims-register`, `published-links`, `role-name-guards` (fixed by #1585), `intel-model-validation`, `crypto-known-answers`, `toolchain`, `risk-pro-prototype`. `portfolios-browser` and `stress-lab-browser` cannot run here.

Pull requests can also fail on `schema-readiness`, which is stopped at 120 seconds on a slow runner. #1602 or #1596 fixes that. #1611 failed on it.

These suites are `deferred`, so CI does not run them: `research-live`, `class-oracle`, `network-oracle`, `market-quality-oracle`, `live-scores-oracle`, `monitoring-oracle`, `pit-archive-store` and `role-name-guards`. `research-live` hid a real break in #1553, fixed there.

## Next tasks

1. After the hold is lifted: push the prepared merges of #1571 and #1585, then update #1429.
2. After #1553 merges: refuse a rating that lists no inputs. It needs a fixture that #1553 changes.
3. Send the output of the outage tests to the release-gate bundle (#246).
4. Give the baselines registry rows and cards (#251).
5. Independent references for the lending modules, agreed with Session 03.
