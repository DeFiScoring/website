# Handoff: model registry and risk validation, Session 05 (`DFS-20261223-S05`)

Checked against `main` @ `266da9dd` on 2026-12-23. All data used was synthetic. Nothing was merged, deployed or applied to production, and no person's approval was simulated.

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
| the #525 branch | Critical conditions stored and shown; unreadable override dates refused (#525, #184) | 0048 | Any |
| #1409 | Model history, coverage history and revision routes (#252) | none | After #1378 |

All seven merge together without a conflict. Other sessions also edit `docs/contract-index.json`, so whoever merges second may need to resolve it.

**Slots:** 0066 is not used here (Session 07 has it), and 0067 is free.

**The #525 branch** is `claude/optimistic-einstein-7kiclu-525-conditions` (`66b31cba`). It is pushed. Its pull request was not open yet when this was written, because GitHub was refusing new posts.

## Tests
- **All seven branches merged together locally (not pushed):** the full run passed 435 of 439 suites. One failure was real: `account-risk-v1` used a snapshot fixture without a subject count, which migration 0047 refuses. It is fixed in #1393, and that suite then passed on the merged tree (119/119). The full run was not repeated after that one-line fixture change.
- **The other three failures** (`changelog`, `browser-env`, `risk-pro-prototype`) also occur on unmodified `main` in the same container.
- **CI on #1368, #1369, #1370 and #1378:** 438 of 439 suites pass. Only `changelog` fails, because #156 has three notes on `main`. **#1362 fixes that and must merge first**; then the checks need to run again.

## Decisions for the owner
1. **#527:** how long a validation stays valid; a named person to validate; whether tiers 2 and 3 may be lighter; whether going without legal advice is accepted.
2. **#526:** when to record the governance cutover. Until then the validation rule is off.
3. **#523:** rename the RWA and protocol tier words, or keep them until those scores are retired.
4. **#180:** keep or retire `POST /api/health-score`.
5. **#176:** whether the public list shows versions that were never active. #1378 lists them and withholds their parameters.
6. **#773:** whether real alert history may be studied.

## Next tasks that need no decision
1. After each merge, re-check the related issue on `main` and close it only if every acceptance item is met. #119 is the closest.
2. Add the condition field to ranking, watchlist and cohort-export payloads (#525), once the #525 branch is merged.
3. Build the public history pages on the #1409 routes (#252, frontend session).

## Every open issue

| Issue | Status | Done | Missing | Who | Next step |
|---|---|---|---|---|---|
| #112 | Epic, open | Registry, lineage, snapshots and change control are on `main`; six pull requests add the rest. | Its child issues, and a first published production snapshot. | Owner and child issues | Close after every child is closed. |
| #118 | Epic, open | The validation harnesses are on `main` and pass on synthetic data. | Real point-in-time data, qualified reviewers and signed decisions in its child issues. | Owner | Close after every child is closed. |
| #119 | Partial, PR open | #1369 records which provider supplied each price and retires the last two known-failure allowances. | Merge of #1369. | Owner (merge) | Re-check every acceptance item on `main` after the merge. |
| #174 | Human review | `quantity` 155/155 on `main`. Severity, confidence, coverage and market size are separate quantities. | Sign-off of the labels, and the choice of which quantity the portfolio aggregate maps to. | Risk research and owner | Review `docs/data-contracts/quantities.md` and record the portfolio choice. |
| #175 | Human review | `lineage` 74/74 and `snapshot` 113/113 on `main`: one value is followed from observation to published item. | Independent review. | A reviewer who did not write it | Review the lineage contract and record the result. |
| #176 | Partial, PRs open | #1378 serves the registry at `/api/v1/models`. #1393 adds migration 0046, which stops raw SQL from skipping change control. | Merges, migration 0046 in production, and registering the live models there. | Owner | Merge, apply the migration, run the registration. Decide the question in #1378 about listing never-active versions. |
| #177 | Human review | `common-dimensions` 109/109 and `class-acceptance` 79/79 on `main`. No code is left. | Review by risk research and one engineer. | Risk research and an engineer | Review `docs/models/common-dimensions.md`. |
| #178 | Human review | `asset-bands` 116/116 on `main`. Missing data abstains; there is no fallback score. | Independent review of the contract, and numeric thresholds after a baseline is measured. | Reviewer, then risk owner | Review the abstention contract. Thresholds wait for #251. |
| #179 | Partial, PR open | `snapshot` 113/113 on `main`. #1393 adds migration 0047: a published snapshot cannot gain items, and only a complete one can be current. | Merge, migration 0047 in production, and a first published snapshot (#183). | Owner | Merge and apply. The rest follows #183. |
| #180 | Partial, PR open | Legacy scales are pinned: `api-legacy-shapes` 47/47 on `main`. the #525 branch adds the protocol subject. | A decision on `POST /api/health-score`: keep it as legacy, or retire it. | Owner | Decide that route. No code should be written before the decision. |
| #182 | External blocker | `risk-cohort-evidence` 56/56 on `main`, on synthetic data. | Source licences (#195), freshness budgets (#146), and collectors for real sources. | Owner, then Sessions 06 and 07 | Qualify one licence and set its budget. Then a collector can be built. |
| #183 | External blocker | `risk-cohort` 45/45 and `risk-cohort-oracle` 15/15 on `main`, on synthetic data. | A real cohort (#182), a rated native asset (#187), and an independent reconstruction by a person. | Owner and a reviewer | Starts when #182 has one licensed source. |
| #184 | Partial, PRs open | `evidence` 58/58 and `overrides` 106/106 on `main`. #1393 adds the evidence tables (0049). the #525 branch makes the database refuse unreadable override dates (0048). | Merges and migrations, and the source-registry ruling named in `docs/data-contracts/evidence-items.md`. | Owner and Session 03 | Merge and apply, then make the ruling. |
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
| #523 | Owner decision | `browser-scorers` 94/94 on `main`. No scorer is unlisted, and no private grade table is left. | Eight files still use risk-severity words on scores where higher is safer. | Risk owner | Choose: rename those tiers, or keep them until the RWA heuristic is retired (#121, #190). |
| #525 | Partial, PR open | the #525 branch stores reviewed critical conditions and names them beside the protocol score. They never change the number. | Human review of the draft vocabulary. Ranking, watchlist and cohort-export payloads do not carry the field yet. | Risk research | Merge and apply 0048, then review `docs/models/critical-conditions.md`. |
| #526 | Partial, PR open | `model-monitoring` 46/46 on `main`. #1368 adds the validation requirement to the same rule. | The rule is off until the governance cutover is recorded. Review limits need a baseline. | Owner | Record the cutover after #1368 is merged and applied. |
| #527 | Decision recorded, items open | The owner chose a separate person for every tier on 2026-12-18. #1368 records it and enforces it after the cutover. An AI session does not count as a validator. | (1) How long a validation stays valid. (2) A named, available person who did not write the model. (3) Whether tiers 2 and 3 may use a lighter review. (4) Whether going without legal advice is an accepted risk. | Owner | Answer the four items. Until then models stay unpublished. |
| #748 | External blocker | `outcome-cohort` 52/52 on `main`. | Two qualified independent reviewers and a real lending cohort. | Owner | Appoint the reviewers. Adjudication stays `pending` until then. |
| #772 | External blocker | `risk-rare-event` 38/38 on `main`. Fixtures hold 2 independent events; the rule needs 5. | A frozen real cohort (#748) and a signed decision. | Owner and a reviewer | Run it on the #748 cohort. |
| #773 | External blocker | `risk-alert-bias` 21/21 on `main`, on synthetic data. | Approval to study real alert history, which is customer data. | Owner | Approve or refuse that study. No session may read the data before then. |
| #824 | External blocker | `risk-rating-stability` 24/24 on `main`. | An independent accept, revise or withhold decision, and a real cohort (#748, #772). | A reviewer and owner | Decide after the sweep runs on the real cohort. |
