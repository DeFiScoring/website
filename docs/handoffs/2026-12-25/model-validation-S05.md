# Handoff: risk models, methodology and validation (Session 05, 2026-12-25)

Continues [`model-registry-S05.md`](../2026-12-24/model-registry-S05.md). Two sessions wrote this: `DFS-20261225-S05` until 20:47 UTC, then `DFS-20261225-S05N`. State at `main` `aa109725e`, 21:30 UTC. Nothing was deployed or turned on, and no governance cutover was recorded. No issue is closed: none of the 50 has all its acceptance evidence on `main`.

## Merged

#1547, #1565, #1582 and #1608, each on a green "CI verdict".

## Merge order for the rest

Merge only on a green "CI verdict". About 220 CI runs were queued at 21:10 UTC.

1. **#1656.** It contains #1553 and #1643, so one green run lands all three.
2. **#1648.** It contains #1617.
3. **#1662.** It contains #1628.
4. **Any order:** #1611, #1615, #1620, #1627, #1637, #1644, #1645, #1646, #1647, #1649, #1650, #1663, #1678.
5. **Only after Session 01 lifts the migration hold on #200:** #1571 (0079), #1585 (0082), #1406 (0051, 0052), #1429 (0068). #1571 and #1585 conflict with `main`; the merges were prepared and tested but not pushed. #1406 and #1429 also need an independent human review. The hold ends after #1622 is merged, the owner approves the request in #82, and the migrations are applied.

#1678 and #1618 both add `readFailed` to the Compound reader in `worker/lib/defi.js`. The second one to merge keeps the line from #1678.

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
| #1645 | #246 | Release gates accepted evidence that proves less than it seems; the outage tests now feed the gates |
| #1646 | #508 | Control events were lost or wrong after a reorg or a failed read |
| #1647 | #523 | The scan for browser scorers missed folders and five ways to write a cut-off |
| #1649 | #175, #177 | Two sources with no tolerance always agreed; future observations were used |
| #1656 | #179, #174 | A rating could name no stored input at all |
| #1662 | #251 | Baselines used one of two sources that disagree; registry rows and cards added |
| #1663 | #540, #1116 | `claims-register` and `intel-model-validation` failed on `main` |
| #1678 | #124, #119, #177 | A failed lending read was scored, stored and served as "no debt" |

## Issues

"Read today" means every criterion was checked against `main` on 25 December, before the four merges. The others carry the disposition of the 24 December handoff.

| Issue | State | What remains |
| --- | --- | --- |
| #112, #113, #118 | Epics | Their children |
| #119, #175, #178, #180 | Read today | #1627, #1649. #119 also: the owner confirms the 50% data rule. #180 also: 180 days' notice for the old route, not announced yet |
| #174, #179 | Read today | #1627, #1656 |
| #176 | Read today | #1611 |
| #177 | Partial | #1615, #1678; a second source for the Morpho lookup; review by risk research and an engineer |
| #182 | Owner | License a source (#195); freshness budget (#146) |
| #183 | Blocked | #182 |
| #184 | Read today | #1656; a ruling on the source registry |
| #185, #186 | Read today | #1656, #1611, #1637; whether a first version needs review and shadow; whether a rollback may restore a version whose validation failed or expired |
| #187 to #192 | Withheld | Class sign-off, thresholds, licences, freshness budgets |
| #245 | Blocked | #1571; a licensed source |
| #246 | Read today | #1645; a producer for the control-plane evidence (#236); who may waive a gate |
| #248 | Partial | #1620; archived real data; minimum counts |
| #249 | Partial | #1620; two reviewers; an event ledger |
| #250 | Read today | A tolerance, and whether hysteresis survives a gap in the ratings |
| #251 | Read today | #1662; a comparison on real archived data; a minimum sample; a person's review |
| #252 | Partial | A first snapshot and report |
| #253 | Owner | Choice of peers, legal view, two raters |
| #254 | Owner | A measured production baseline |
| #505, #514 | Read today | #1644; #202 does not list the first-party factors of #514 |
| #506, #507 | Partial | Storage in #1406, which needs human review |
| #508 | Read today | #1646; contract catalogue, log sources, scheduling |
| #513 | Partial | Storage in #1429; an approved attribution source |
| #521 | Read today | #1662, #1648 |
| #523 | Read today | #1647; stays open until the scores are retired (owner decision) |
| #525 | Read today | #1662 |
| #526 | Partial | #1611, #1648; a validator, then the cutover |
| #527 | Owner | Name a validator; answer on legal advice |
| #747 | Owner | A permitted source |
| #748, #772 | Owner | Two reviewers and a real lending cohort; a signature |
| #773 | Synthetic only | Real alert history will not be studied (owner decision) |
| #813, #814 | Partial | Design frames (#833); real devices and screen readers |
| #823 | Owner | Qualified legal review |
| #824 | Owner | An independent reviewer decides 18 cut-offs |

## Known test failures on `main`

| Suite | Cause | Fix |
| --- | --- | --- |
| `claims-register`, `intel-model-validation` | Real | #1663 |
| `published-links` | Real: three pages missing | #1653 (Session 04) |
| `role-name-guards` | Real | #1585, on hold |
| `crypto-known-answers`, `toolchain`, `risk-pro-prototype` | Environment: all pass on a clean install | none needed |

`portfolios-browser` and `stress-lab-browser` cannot run in this container.

A run that started before 20:39 UTC fails on the `schema-readiness` time limit. #1596 fixed that. `main` is now merged into every branch above whose run was older, except #1628, which #1662 replaces.

CI does not run `research-live`, `class-oracle`, `network-oracle`, `market-quality-oracle`, `live-scores-oracle`, `monitoring-oracle`, `pit-archive-store` or `role-name-guards`. The runner lines that can go in are requested on #200.

## Watch after #1678

On 25 December, three of four live `/api/defi` calls with made-up addresses could not look up Morpho markets on Ethereum, and still answered "no debt". Four calls are not a rate. #1678 asks once more, then calls the score `partial` and does not store it. If the lookup keeps failing, history, badges and scheduled rescoring will store fewer scores. The lookup needs a second source.

## Owner questions still open

1. Does the 50% data rule in #119 stand: exactly 50% is scored as partial, and nothing is rescaled?
2. For #527: is going without legal advice an accepted risk, or does it stay an open one?
3. #82: approve and apply the pending migrations.

## Next tasks

1. Merge in the order above, then run the full suite on the new `main`.
2. Read the issues again after the merges. Close only those with every criterion met.
3. After the hold is lifted: push the prepared merges of #1571 and #1585, then update #1429.
4. An independent reference for the lending cohort study, agreed with Session 03 (#1604 and #1630 change that module). The Aave and Morpho fixtures and loan health already have one: `scripts/oracle/lending_position_oracle.py`, `test/fixtures/lending-pilot/morpho-reference.py` and `test/quant-oracles.mjs`.
