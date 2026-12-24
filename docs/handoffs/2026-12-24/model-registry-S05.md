# Handoff: model registry and independent validation, Session 05 (`DFS-20261224-S05`)

Checked against `main` @ `a76ae67c`, 2026-12-24. All data was synthetic. This session merged nothing, deployed nothing, applied no migration and recorded nobody's approval.

It replaces the issue statuses in the [2026-12-23 handoff](../2026-12-23/model-registry-S05.md). Several of those said "human review" or "external blocker" where a closer audit found missing code. The pull requests below add it.

## Pull requests

All are based on `main`. Only the last two add a migration.

| PR | Issues | What it does |
|---|---|---|
| #1521 | #250, #178, #179 | Applies band hysteresis when a snapshot is published |
| #1524 | #748, #772, #773 | Validation helpers refuse input they used to pass as clean |
| #1534 | #175, #179 | A stored feature value needs an input; reconstruction states its as-of time |
| #1541 | #245, #248, #249, #251 | Walk-forward reports carry their baselines, empty cells and data range |
| #1547 | #526, #185 | After the governance cutover, only `promote()` activates a model; monitoring breaches reach the review queue |
| #1551 | #178, #180, #523 | One label for a missing score; the model API gives the withholding reasons |
| #1552 | #184, #525 | Names every override in the asset evidence file |
| #1553 | #186 | Applies class exclusions at publication and in shadow runs |
| #1554 | #246 | A release-gate waiver needs its audit record |
| #1555 | #253 | Peer comparison protocol: terms before collection, two raters, approval bound to the table |
| #1559 | #824, #250 | Cut-off and market-shock tests on the real models |
| #1565 | #252 | Public history and validation pages |
| #1570 | #185 | Migration 0078: the database refuses a decision whose actor is not a role name. Needs #1463 first |
| #1571 | #245 | Migration 0079: point-in-time archive of snapshot inputs, with a publication gate. Needs #1463 and #1570 first |

**Conflicts between them.** Merged together on `main`, two pairs conflict, each on one import line. Keep both imports.
- #1547 and #1551 in `worker/lib/model-registry.js`
- #1547 and #1553 in `worker/lib/model-change.js`

**#1571** conflicts with #1393 in `worker/lib/snapshot.js`. Keep both sides; 16 suites pass on that merge.

**With #1368:** #1547 also conflicts in `test/model-monitoring.mjs`. Activate through `promote()`, drop the direct activation, and accept `/validation_missing|no current independent validation/`. Session 05 makes that edit when the second one is due.

**Checks.** With the first twelve merged and the imports kept, 109 of 111 model, validation and site suites pass.
- `claims-register` fails on `main` too; #1407 fixes it.
- `risk-pro-prototype` fails only where `node_modules` is a symlink, as in this checkout.

The browser suites ran only on their own branches.

## Every assigned issue

| Issue | State | What is left, and who |
|---|---|---|
| #112, #118 | Epics | Every child issue |
| #119 | Met on `main` | Risk research confirms the abstention rule (`docs/data-status.md`, open decision 2) |
| #174 | Code done | Risk research signs off the labels; the owner picks the quantity for the portfolio aggregate |
| #175 | #1534 | Independent review of the lineage contract |
| #176 | Met on `main` | Stays open by owner decision: #1393, its migration in production, and registration of the live models |
| #177 | Code done | Review by risk research and one engineer |
| #178 | #1521, #1551 | Contract review; onboarding thresholds after a baseline |
| #179 | #1521, #1534 | #1393 and a first published snapshot |
| #180 | #1551, #1462 | Deprecation headers and the notice, once #1462 is live |
| #182 | Blocked | Owner licenses one source (#195) and sets its freshness budget (#146); then a collector can be built |
| #183 | Blocked | #182, then a person reconstructs the snapshot independently |
| #184 | #1552 | #1393, and the ruling on where source documentation is stored (Session 03) |
| #185 | #1547, #1570 | Guardrail limits, after a baseline |
| #186 | #1553 | No production job calls the class modules yet; Session 06 adds the match rule to the protocol exclusions; a person reviews each class |
| #245 | #1541, #1571 | A licensed source (#195). The owner opens the archive before the first real publication |
| #246 | #1554 | Four of six gates have no producer (Session 01); the owner names the waiver role |
| #248, #251 | #1541 | Archived real data and minimum event counts |
| #249 | #1541 | Two reviewers agree the outcome definitions; an event ledger table |
| #250 | #1521, #1559 | The risk owner accepts the exact baseline or sets a wider tolerance |
| #252 | #1565 | #1393 for revision reasons, #111 for cap-weighted coverage, a first snapshot and a first report |
| #253 | #1555 | Owner and legal choose peers and review their terms; two raters |
| #254 | Blocked | A measured production baseline, then the owner sets the numbers |
| #523 | #1551 | Register or retire the alignment number and AI audit score. The wording stays, by owner decision |
| #524 | Closed | Nothing |
| #525 | #1552 | Migration 0048 in production; risk research reviews the vocabulary |
| #526 | #1547 | The cutover is recorded once a validator is appointed; limits are unset |
| #527 | #1368 | The owner appoints a validator who did not write the model, and says whether going without legal advice is an accepted risk |
| #748 | #1524 | Two qualified reviewers and a real lending cohort |
| #772 | #1524 | The #748 cohort and the owner's signature |
| #773 | #1524 | Synthetic only, by owner decision: real alert history is not studied |
| #824 | #1559 | An independent reviewer accepts, revises or withholds 18 cut-offs |

## Owner decisions on #527

- **Decided, 2026-12-23:** a separate person validates every tier. A validation counts for 365 days. Every new version needs its own. With no validator, new models stay unpublished.
- **Open:** who that person is, and the legal-advice question. An AI session cannot be the validator.

## For the reviewer of #824 and #250

- 18 cut-offs make a result jump on a tiny change. They are listed in `docs/validation/risk/X4-824-rating-stability.md` on #1559.
- With the fixture thresholds, a stablecoin 0.5% off its peg for one day scores 100, the same as after a 30% fall.

## Next actions

1. Watch CI on the pull requests above; resolve the conflicts as they merge.
2. After each merge, recheck the related issue on `main`.
3. Session 03 was asked on #200 for a workflow step for `model-history-a11y` (#1565) and for two migration slots (#185 role check, #245 archive table).
4. When every required input is stale, `decide()` withholds the item with the reason `input_stale` but drops the list of stale dimensions. #250 asks for that list. The change alters stored item hashes, so agree it before the first published snapshot.
