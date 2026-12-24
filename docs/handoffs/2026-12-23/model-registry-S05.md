# Handoff: model registry and risk validation, Session 05 (`DFS-20261223-S05`)

Issues checked against `main` @ `266da9dd` on 2026-12-23. All data used was synthetic. Nothing was merged, deployed or applied to production, and no person's approval was simulated.

## Result
- **Closed:** #524, after every acceptance item was checked on `main`.
- **Open:** the other 32 assigned issues. Each row below names what is missing and who can supply it.

## Pull requests

| PR | What it does | Migration | Merge order |
|---|---|---|---|
| #1368 | Promotion needs a current validation record after the cutover (#527, #526, #185) | 0065 | Any |
| #1369 | Every price names its source (#119) | none | Any |
| #1370 | Release gates name their producers; impossible values are quarantined (#246, #250) | none | Any |
| #1378 | Model registry routes (#176) | none | Before #1409 |
| #1393 | Reserved migrations landed; a revision needs a reason code (#176, #179, #184, #185, #252) | 0046, 0047, 0049, 0050 | Any |
| #1445 | Critical conditions stored and shown; unreadable override dates refused (#525, #184) | 0048 | Any |
| #1456 | The welcome dialog keeps keyboard focus on links with a `#section` (#94); found while checking a CI failure on #1447 | none | Any |
| #1409 | Model history, coverage history and revision routes (#252) | none | After #1378 |

All seven merge together without a conflict. Other sessions also edit `docs/contract-index.json`, so whoever merges second may need to resolve it.

**Slots:** 0066 is not used here (Session 07 has it), and 0067 is free.

## Tests
- **All seven branches merged together locally on `main` @ `92d2a056` (not pushed):** 437 of 439 suites pass.
- **The other two** (`browser-env`, `risk-pro-prototype`) also fail on unmodified `main` in that container, and passed in the earlier CI runs of these pull requests.
- An earlier combined run found one real failure: `account-risk-v1` wrote a snapshot without a subject count, which migration 0047 refuses. It is fixed in #1393.
- **CI:** earlier runs failed only on `changelog`. #1362 fixed that on `main`, and every branch now includes it.

## Owner decisions, 2026-12-23
1. **#527:** a validation counts for 12 months (365 days). The same rule applies to every tier. No separate person is available to validate yet, so new models stay unpublished. Recorded in #1368.
2. **#526:** the governance cutover is recorded only after a validator is appointed.
3. **#523:** the risk words on "higher is safer" scores stay until those scores are retired.
4. **#180:** `POST /api/health-score` stays for now, is marked deprecated, and is removed after a notice period.
5. **#176:** the public list shows versions that were never active and withholds their parameters, as #1378 does.
6. **#773:** synthetic data only. Real alert history is not studied.

**Still needed from the owner:** a validator (#527), whether going without legal advice is an accepted risk (#527), and the notice period and removal date for `POST /api/health-score` (#180).

## Next tasks that need no decision
1. After each merge, re-check the related issue on `main` and close it only if every acceptance item is met. #119 is the closest.
2. Add the condition field to ranking, watchlist and cohort-export payloads (#525), once #1445 is merged.
3. Build the public history pages on the #1409 routes (#252, frontend session).

## Every open issue

| Issue | Status | Done | Missing | Who | Next step |
|---|---|---|---|---|---|
| #112 | Epic, open | Registry, lineage, snapshots and change control are on `main`; six pull requests add the rest. | Its child issues, and a first published production snapshot. | Owner and child issues | Close after every child is closed. |
| #118 | Epic, open | The validation harnesses are on `main` and pass on synthetic data. | Real point-in-time data, qualified reviewers and signed decisions in its child issues. | Owner | Close after every child is closed. |
| #119 | Partial, PR open | #1369 records which provider supplied each price and retires the last two known-failure allowances. | Merge of #1369. | Owner (merge) | Re-check every acceptance item on `main` after the merge. |
| #174 | Human review | `quantity` 155/155 on `main`. Severity, confidence, coverage and market size are separate quantities. | Sign-off of the labels, and the choice of which quantity the portfolio aggregate maps to. | Risk research and owner | Review `docs/data-contracts/quantities.md` and record the portfolio choice. |
| #175 | Human review | `lineage` 74/74 and `snapshot` 113/113 on `main`: one value is followed from observation to published item. | Independent review. | A reviewer who did not write it | Review the lineage contract and record the result. |
| #176 | Partial, PRs open | #1378 serves the registry at `/api/v1/models`. #1393 adds migration 0046, which stops raw SQL from skipping change control. | Merges, migration 0046 in production, and registering the live models there. | Owner | Merge, apply the migration, run the registration. Never-active versions are listed with their parameters withheld (owner, 2026-12-23). |
| #177 | Human review | `common-dimensions` 109/109 and `class-acceptance` 79/79 on `main`. No code is left. | Review by risk research and one engineer. | Risk research and an engineer | Review `docs/models/common-dimensions.md`. |
| #178 | Human review | `asset-bands` 116/116 on `main`. Missing data abstains; there is no fallback score. | Independent review of the contract, and numeric thresholds after a baseline is measured. | Reviewer, then risk owner | Review the abstention contract. Thresholds wait for #251. |
| #179 | Partial, PR open | `snapshot` 113/113 on `main`. #1393 adds migration 0047: a published snapshot cannot gain items, and only a complete one can be current. | Merge, migration 0047 in production, and a first published snapshot (#183). | Owner | Merge and apply. The rest follows #183. |
| #180 | Partial, PR open | Legacy scales are pinned: `api-legacy-shapes` 47/47 on `main`. #1445 adds the protocol subject. The owner decided to deprecate `POST /api/health-score` and remove it later. | The notice period and removal date. The two pages that call the route must move first. | Owner, then engineering | After #1445: move `health-score.js` and `onboarding.js` off the route, then announce with `Deprecation` and `Sunset` headers once the date is set. |
| #182 | External blocker | `risk-cohort-evidence` 56/56 on `main`, on synthetic data. | Source licences (#195), freshness budgets (#146), and collectors for real sources. | Owner, then Sessions 06 and 07 | Qualify one licence and set its budget. Then a collector can be built. |
| #183 | External blocker | `risk-cohort` 45/45 and `risk-cohort-oracle` 15/15 on `main`, on synthetic data. | A real cohort (#182), a rated native asset (#187), and an independent reconstruction by a person. | Owner and a reviewer | Starts when #182 has one licensed source. |
| #184 | Partial, PRs open | `evidence` 58/58 and `overrides` 106/106 on `main`. #1393 adds the evidence tables (0049). #1445 makes the database refuse unreadable override dates (0048). | Merges and migrations, and the source-registry ruling named in `docs/data-contracts/evidence-items.md`. | Owner and Session 03 | Merge and apply, then make the ruling. |
| #185 | Partial, PRs open | `model-change` 95/95 on `main`. #1368 requires a validation record before promotion; #1393 stops a rollback record from being reused. | Merges, the governance cutover, and guardrail limits after a baseline. | Owner | Merge, then record the cutover (#526). |
| #186 | Human review | `class-gate` 56/56 on `main`. An unreviewed class model cannot become public. | Review and policy approvals for each class. Session 06 has the class evidence in #1377. | Risk owner | Approve or reject each class packet. |
| #245 | External blocker | `validation-archive` 61/61 on `main`, including delisted assets. | The archive's first real date, which needs licensed sources. | Owner | Starts with #182. |
| #246 | Partial, PR open | #1370 names the producer of each release gate, and gives the reason when a gate has none. | Producers for provenance (#112), top 25 (#111), control plane (#236) and restore rehearsal (#244), then tolerances. | Those issues, then owner | Session 01 owns the release gates. Set tolerances after the first baseline. |
| #248 | External blocker | `walk-forward` 46/46 on `main`: look-ahead and survivorship checks pass on synthetic data. | A real point-in-time archive (#245). | Owner | Run the harness once the archive has enough history. |
| #249 | External blocker | `outcome-cohort` 52/52 on `main`. Censored cases never count as clean non-events. | Outcome definitions agreed by reviewers, and real outcomes. | Risk research | Two reviewers agree the definitions in writing. |
| #250 | Partial, PR open | #1370 quarantines impossible, undated and future values. `validation-stability` is 34/34 there. | The sensitivity tolerance, after a baseline is measured. | Risk owner | Merge #1370. Set the tolerance after #251. |
| #251 | External blocker | `validation-baselines` 38/38 on `main`, on synthetic data. | Licensed liquidity, volatility and market-cap history for each class. | Owner | Run the baselines on the first licensed source. |
| #252 | Partial, PRs open | #1409 serves model history, coverage history and revisions. #1393 stores the reason code with each revision and refuses a revision without one. | The public pages and the validation dashboard. | Frontend session | Merge #1378, then #1409. The pages can then read the routes. |
| #253 | External blocker | `validation-benchmark` 35/35 and its rehearsal 23/23 on `main`, on synthetic products only. | Peer selection, a terms review for each product, two raters, and approval of the publication checklist. | Owner and legal | Choose the peers and review their terms before any data is collected. |
| #254 | External blocker | `validation-ops-metrics` 26/26 and `health-baseline` 57/57 on `main`. | A measured production baseline, and the objective values. | Owner | Measure a baseline window, then set the numbers. |
| #523 | Decided, waits on retirement | `browser-scorers` 94/94 on `main`. No scorer is unlisted, and no private grade table is left. The owner decided to leave the wording until those scores are retired. | Retirement of the RWA heuristic (#121, #190). | Engineering | No wording change. Recheck when those scores are retired. |
| #525 | Partial, PR open | #1445 stores reviewed critical conditions and names them beside the protocol score. They never change the number. | Human review of the draft vocabulary. Ranking, watchlist and cohort-export payloads do not carry the field yet. | Risk research | Merge and apply 0048, then review `docs/models/critical-conditions.md`. |
| #526 | Partial, PR open | `model-monitoring` 46/46 on `main`. #1368 adds the validation requirement to the same rule. | The cutover, which the owner will record after a validator is appointed. Review limits need a baseline. | Owner | Merge and apply #1368, appoint a validator, then record the cutover. |
| #527 | Decision recorded, validator missing | Separate person, every tier, valid for 365 days. #1368 records it and enforces it after the cutover. An AI session does not count as a validator. | (1) A person who did not write the model. (2) Whether going without legal advice is an accepted risk. | Owner | Appoint a validator. Until then new models stay unpublished. |
| #748 | External blocker | `outcome-cohort` 52/52 on `main`. | Two qualified independent reviewers and a real lending cohort. | Owner | Appoint the reviewers. Adjudication stays `pending` until then. |
| #772 | External blocker | `risk-rare-event` 38/38 on `main`. Fixtures hold 2 independent events; the rule needs 5. | A frozen real cohort (#748) and a signed decision. | Owner and a reviewer | Run it on the #748 cohort. |
| #773 | Limited by decision | `risk-alert-bias` 21/21 on `main`, on synthetic data. The owner decided that real alert history is not studied. | Results on real alerts, which the decision rules out for now. | Owner | No session may read alert history. Reopen the question only if the owner changes the decision. |
| #824 | External blocker | `risk-rating-stability` 24/24 on `main`. | An independent accept, revise or withhold decision, and a real cohort (#748, #772). | A reviewer and owner | Decide after the sweep runs on the real cohort. |
