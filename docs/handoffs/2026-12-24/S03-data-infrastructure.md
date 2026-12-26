# Session 03 handoff: data infrastructure and integration (2026-12-24)

Session `DFS-20261224-S03`. Written against `main` at `a76ae67c`, updated 2026-12-25 against `37b44f8d`. Synthetic data only. This session merged and deployed nothing, and changed no production setting.

## Pull requests

**On `main` since 25 December:** #1382, #1384, #1386, #1388, #1390, #1394, #1396, #1469, #1491, #1492, #1528 and #1558.

| Open PR | Issues | What it does | Needs first |
|---|---|---|---|
| DeFiScoring/website#1457 | node qualification | The owner's decisions on the node evidence record | nothing |
| DeFiScoring/website#1537 | #200 | One command that lists slot, route and runner-line conflicts between open pull requests; registers 29 suites that never ran | nothing |
| DeFiScoring/website#1548 | #144, #197, #758 | Overlapping ingestion runs store an observation once; recovery exercise on local D1 and R2 | nothing |
| DeFiScoring/website#1557 | #196, #162 | Market ingestion writes through the evidence store, with a coverage count for the release check | #1548 |
| DeFiScoring/website#1577 | #194 | Every criterion met on `main`; one response label left in #1577 | #1577 merged | Owner |

They merge in any order apart from #1557, and none adds a migration.

## Issue status

| Issue | State | What blocks closing | Who acts |
|---|---|---|---|
| #142, #145, #199 | Closed, verified on `main` | Nothing | |
| #1352 | Closed; #1528 widened it and is on `main` | Nothing | |
| #109, #114 | Parent epics | Their child issues | |
| #124 | On `main` | Which checks CI must require, and the tolerances | Owner |
| #144 | Every criterion met on `main`; #1548 fixes an overlap defect | #1548 merged. Agree to move "scans read stored observations" to its own issue | Owner |
| #146 | On `main`, with #1388 | Approval of the freshness budgets | Owner |
| #147 | Closed, verified on `main` at `11a7d4d8` | Nothing | |
| #148 | On `main`, with #1388 | Seven days of deployed runs | Owner deploys |
| #193 | On `main`, record still `proposed` | Acceptance of the data-plane record | Owner |
| #194 | Every criterion met on `main`; response labels in #1558 and #1577 | Both merged | Integrator |
| #196 | On `main`; #1557 | A production bucket; the coverage count run on real rows | Owner |
| #197 | On `main`, with #1394; #1548 | The published cutoff for late data; one real source | Owner |
| #198 | On `main`, with #1558 | Which record is authoritative for the served cohort, and the stale budget | Owner |
| #200 | Open while sessions work in parallel | | Session 03 |
| #201 | On `main`, with #1388 | Trigger, credentials and notice channel | Owner |
| #202 | Open by design | Reviews at M1, M2 and M3 | Owner |
| #203 | Harness on `main` | An isolated environment (#80) and the expected monthly reads | Owner |
| #529 | On `main` | Permission to open the import route | Owner |
| #531 | On `main` | An isolated environment, a revocation bucket, the recovery targets, and one real restore | Owner |
| #532 | Closed, verified on `main` at `405a5ad1` | Nothing | |
| #746 | Closed, verified on `main` at `11a7d4d8` | Nothing | |
| #753 | On `main`, with #1388 | Design frames; real telemetry | Design; owner |
| #754 | On `main`, with #1382 | Design frames; the maximum age of a rating | Design; owner |
| #755 | On `main`, with #1469 | Binding the control object, wiring it to publication, a remote restore | Owner |
| #758 | On `main` | Policy values; measured load | Owner |
| #759 | On `main` | A tabletop exercise with people; design frames | Owner; design |

## Coordination (#200)

- **Split with `DFS-20261224-S01`:** Session 01 has merge order, CI, deploys and the register comment. Session 03 has `docs/contract-index.json`, migration slots, the route register and the lines in `test/run.mjs`.
- **Migration slots:** 0077 is `DFS-20261224-S04R` (#1544). 0078 and 0079 are `DFS-20261224-S05` (#1570, #1571). 0080 and 0081 are `DFS-20261223-S02N` (#1576, #238). 0082 is `DFS-20261224-S05` (#1585), 0083 `DFS-20261223-S08N` (#1591), 0084 `DFS-20261224-S08V` (#214) and 0085 `DFS-20261224-S07Q` (#827). **The next free slot is 0086.** No migration goes to `main` until Session 01 says on #200 that the production deploy is done. Two earlier notes that day gave S02N 0077 and then 0078; no pushed file used them.
- **Migration order:** the eighteen queued files 0046 to 0076 were applied together and pass the ledger, order and schema checks. #1463 goes first.
- **Runner lines waiting for a merge:** `role-name-guards` (#1585), `corrections-admin` (#1556), `pit-archive-store` (#1571), `client-work` (#1568), `build-snapshot` (#1601).
- **Routes waiting:** the two `/api/admin/corrections` routes in `worker/index.js`, after #1556.

## Test results

| What was tested | Result |
|---|---|
| All sixteen pull requests merged on `a76ae67c`, full suite | 557 of 557 suites, 36,753 checks |
| The same tree, `workerd-ingest-recovery` and `workerd-recovery-fence` (listed as `deferred`, so run by hand) | 19 of 19 and 59 of 59 |
| #1528, #1537, #1548 and #1558 each alone, full suite | every suite passed |
| #1557 alone, full suite | 545 of 546; the failure was its changelog note, since fixed and covered by the combined run |
| 25 December: #1537, #1548, #1557, #1577 and this file merged on `37b44f8d`, one-commit checkout, full suite | 580 of 581 suites, 39,216 of 39,217 checks. The failure was an old copy of `@noble/hashes` on the test machine; with packages installed from the lockfile, that suite passes too |

These suites are on `main` but fail there on 25 December and are not registered:

| Suite | Result | Fixed by |
|---|---|---|
| `claims-register` | 43 of 45 | #1407 |
| `e2e-portfolios` | 90 of 91 | #1473 |
| `intel-negative-knowledge`, `intel-model-validation` | 95 of 100, 289 of 293 | #1418 |
| `mcp-hosts`, `mcp-portfolio` | stops, 55 of 56 | #1438 |
| `role-name-guards` | 30 of 31 | #1585 |
| `published-links` | 30 of 33 | nobody yet, see below |
| `intel-repository-comprehension` | Reported here as 46 of 47 by mistake: it was run in the middle of a merge. It passes, 47 of 47 | Registered by #1633 |

The three links left in `published-links` point to pages that do not exist: `/docs/data-contracts/lookthrough/#concentration`, `/docs/api/v2/#deprecation` and `/research/review/queue/`. No user gets the first two today, because their modules have no route. They must be published or changed before those routes open. The v2 page would commit to 180 days of notice before a field is removed, so the owner decides that text.

**Known limit of the credential check:** an unquoted number in a key field is not detected.

## Next tasks

1. Close #194 once #1577 is on `main`.
2. After #1548, ask the owner about the stored-observation scans in #144.
3. Add the waiting runner lines and routes above as their pull requests merge.
4. Register each failing suite above once its pull request is on `main` and it passes in a one-commit checkout.
