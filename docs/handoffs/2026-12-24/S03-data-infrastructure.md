# Session 03 handoff: data infrastructure and integration (2026-12-24)

Session `DFS-20261224-S03`. Base `main` at `a76ae67c`. Synthetic data only. This session merged and deployed nothing, and changed no production setting.

## Open pull requests, in merge order

| PR | Issues | What it does | Needs first |
|---|---|---|---|
| DeFiScoring/website#1528 | #1352, #196 | Finds credentials the check on `main` still misses: after `#`, in header pairs, and percent-encoded | nothing |
| DeFiScoring/website#1537 | #200 | One command that lists slot, route and runner-line conflicts between open pull requests; registers ten suites that never ran | nothing |
| DeFiScoring/website#1548 | #144, #197, #758 | Overlapping ingestion runs store an observation once; recovery exercise on local D1 and R2 | nothing |
| DeFiScoring/website#1557 | #196, #162 | Market ingestion writes through the evidence store, with a coverage count for the release check | #1548 |
| DeFiScoring/website#1558 | #194, #198 | `evidence_type` beside `source` in responses; a failed cache read is told apart from a miss | nothing |
| DeFiScoring/website#1577 | #194 | `evidence_type` in the protocol score response | #1558 |
| DeFiScoring/website#1382 | #754 | A withdrawn model's rating is not served as current; ten cases recorded from the real routes | nothing |
| DeFiScoring/website#1388 | #146, #148, #201, #529, #753 | Missed runs, queue depth and stored-data ages on the admin health page | nothing |
| DeFiScoring/website#1394 | #147, #197 | Reorganised blocks and late or rejected records in ingestion | nothing |
| DeFiScoring/website#1469 | #755 | Fence for a restored database | nothing |
| DeFiScoring/website#1491 | #746 | Histories rebuilt from evidence receipts | nothing |
| DeFiScoring/website#1384, #1386, #1390, #1396, #1457, #1492 | node qualification | See #1457 for their order and the owner's decisions | #1457 last |

#1548, #1394 and #1469 each add one line at the same place in `test/manifest.json`: keep every line. The sixteen pull requests other than #1577 merge together with no other conflict, and the full suite passes on the result.

## Issue status

| Issue | State | What blocks closing | Who acts |
|---|---|---|---|
| #142, #145, #199 | Closed, verified on `main` | Nothing | |
| #1352 | Closed; #1528 widens it | #1528 merged | Integrator |
| #109, #114 | Parent epics | Their child issues | |
| #124 | On `main` | Which checks CI must require, and the tolerances | Owner |
| #144 | Every criterion met on `main`; #1548 fixes an overlap defect | #1548 merged. Agree to move "scans read stored observations" to its own issue | Owner |
| #146 | On `main`; #1388 | Approval of the freshness budgets | Owner |
| #147 | #1394 | #1394 merged | Integrator |
| #148 | #1388 | Seven days of deployed runs | Owner deploys |
| #193 | On `main`, record still `proposed` | Acceptance of the data-plane record | Owner |
| #194 | Every criterion met on `main`; response labels in #1558 and #1577 | Both merged | Integrator |
| #196 | On `main`; #1528, #1557 | A production bucket; the coverage count run on real rows | Owner |
| #197 | #1394, #1548 | The published cutoff for late data; one real source | Owner |
| #198 | Read outcomes in #1558 | Which record is authoritative for the served cohort, and the stale budget | Owner |
| #200 | Open while sessions work in parallel | | Session 03 |
| #201 | #1388 | Trigger, credentials and notice channel | Owner |
| #202 | Open by design | Reviews at M1, M2 and M3 | Owner |
| #203 | Harness on `main` | An isolated environment (#80) and the expected monthly reads | Owner |
| #529 | On `main` | Permission to open the import route | Owner |
| #531 | On `main` | An isolated environment, a revocation bucket, the recovery targets, and one real restore | Owner |
| #532 | Closed, verified on `main` at `405a5ad1` | Nothing | |
| #746 | #1491 | #1491 merged | Integrator |
| #753 | #1388 | Design frames; real telemetry | Design; owner |
| #754 | #1382 | Design frames; the maximum age of a rating | Design; owner |
| #755 | #1469 | Binding the control object, wiring it to publication, a remote restore | Owner |
| #758 | On `main` | Policy values; measured load | Owner |
| #759 | On `main` | A tabletop exercise with people; design frames | Owner; design |

## Coordination (#200)

- **Split with `DFS-20261224-S01`:** Session 01 has merge order, CI, deploys and the register comment. Session 03 has `docs/contract-index.json`, migration slots, the route register and the lines in `test/run.mjs`.
- **Migration slots:** 0077 is `DFS-20261224-S04R` (#1544). 0078 and 0079 are `DFS-20261224-S05` (#1570, #1571). 0080 and 0081 are `DFS-20261223-S02N` (#1576, #238). **The next free slot is 0082.** Two earlier notes that day gave S02N 0077 and then 0078; no pushed file used them.
- **Migration order:** the eighteen queued files 0046 to 0076 were applied together and pass the ledger, order and schema checks. #1463 goes first.
- **Runner lines waiting for a merge:** `rank-history-replay` (#1520), `corrections-admin` (#1556), `role-name-guards` (#1570), `pit-archive-store` (#1571), `client-work` (#1568), `v1-compare` (#1566), `v1-timeline` (#1572), `v1-methodology-changes` (#1573).
- **Routes waiting:** the two `/api/admin/corrections` routes in `worker/index.js`, after #1556.

## Test results

| What was tested | Result |
|---|---|
| All sixteen pull requests merged on `a76ae67c`, full suite | 557 of 557 suites, 36,753 checks |
| The same tree, `workerd-ingest-recovery` and `workerd-recovery-fence` (listed as `deferred`, so run by hand) | 19 of 19 and 59 of 59 |
| #1528, #1537, #1548 and #1558 each alone, full suite | every suite passed |
| #1557 alone, full suite | 545 of 546; the failure was its changelog note, since fixed and covered by the combined run |

CI on the five pull requests opened today was still queued when this was written.

Twelve suites are on `main` but fail there and are not registered, so nothing reports it. Each was run again on the pull request that fixes it:

| Suite | Fixed by | Result there |
|---|---|---|
| `agent-security`, `portfolio-usage-residual` | #1478 | 87 of 87, 82 of 82 |
| `claims-register` | #1407 | 45 of 45 |
| `e2e-evidence-reports` | #1490 | 77 of 77 |
| `e2e-portfolios` | #1473 | 92 of 92 |
| `intel-negative-knowledge`, `intel-model-validation` | #1418 | 103 of 103, 348 of 348 |
| `mcp-hosts`, `mcp-portfolio` | #1438 | 57 of 57, 56 of 56 |
| `published-links` | #1496 in part | 30 of 33 |
| `shim-semantics`, `worker-schema-compat` | #1373, now on `main` and registered | 29 of 29, 68 of 68 |

The three links left in `published-links` point to pages that do not exist: `/docs/data-contracts/lookthrough/#concentration`, `/docs/api/v2/#deprecation` and `/research/review/queue/`. No user gets the first two today, because their modules have no route. They must be published or changed before those routes open. The v2 page would commit to 180 days of notice before a field is removed, so the owner decides that text.

**Known limit of the credential check:** an unquoted number in a key field is not detected.

## Next tasks

1. After each merge, check the issue against `main` and close it with evidence. Ready first: #147, #194 and #746.
2. Close #194 once #1558 and #1577 are on `main`.
3. Add the waiting runner lines and routes above as their pull requests merge.
4. Register each failing suite above once its pull request is on `main` and it passes in a one-commit checkout.
