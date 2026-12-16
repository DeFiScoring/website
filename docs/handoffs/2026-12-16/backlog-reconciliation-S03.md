# Backlog reconciliation: 2026-12-16 (S03)

Sources: every issue and PR read through the GitHub REST API, plus every comment on #200. I read workflow runs through the Actions API, and checked their jobs and steps one by one. A skipped job or step is never counted as a pass.

Baseline: `main` @ `580e24bb`. Integration branch: #919 (`claude/nifty-ptolemy-jkj6r1`).

## Summary

| | Count |
|---|---|
| Open issues | 375 (376 at the start; #77 closed on evidence) |
| New since the 2026-12-15 sweep | 0 |
| Claimed by a session | 338 |
| Unclaimed | 37 (see below) |
| With an open PR | 205 |
| With only merged PRs, issue still open | 103 |
| With no PR | 67 |
| With every acceptance box ticked | 0 |

Claims by session (an issue can have more than one):

| Session | Issues |
|---|---|
| S10 | 147 |
| S14 | 102 |
| S13 | 36 |
| S09 | 29 |
| 014eo2 | 29 |
| S07 | 26 |
| S12 | 24 |
| S06 | 21 |
| S01 | 12 |
| S15 | 5 |
| S02 | 3 |
| S03 | 1 |

A further 115 claims don't name a session.

## Closed this pass (evidence verified, not taken from a PR title)

**#77 (production smoke).** Every acceptance item is checked against `scripts/smoke.mjs` on `main`. I also checked [deploy run 49660245281](https://github.com/DeFiScoring/website/actions/runs/49660245281) on `cabd152a` myself:
- These jobs succeeded: test, build, candidate, upload, verify and release-record.
- Two steps were skipped, and both are conditional:
  - the production-ref guard, which fires only off `main`;
  - the failure-artifact upload, which fires only on a failure.

## Checked and left open

| Issue | What remains | Owner |
|---|---|---|
| #131 | Inclusion in one aggregate required check. The "Tests result" job is on #919, not on `main`. | Owner: OWNER-78-1; then S01 (#698) or S03 (#919) |
| #132 | One live `verify_only` re-run showing zero uploads. Only offline fixtures cover it today. | Owner |
| #119 | The abstention cache is in #685 (#551). Sign-off is needed on `MIN_COVERAGE = 0.5`, including whether exactly 0.5 scores. | Owner; codex (#685) |
| #580 | The TVL default is fixed (#880 merged: `tvlOrNull`). Synthetic slice A is merged (#701). Slice B, the pilot fixture, needs the real exported rows. | Owner (export), S09 |
| #199 | Its dependency #308 merged, and #405 superseded the separate request-identity path. The replay harness acceptance itself is still unticked. | S07 / S12 |
| #194 | #308 and #405 merged. A rescope was proposed and needs the owner's decision before close. | Owner |

## Unclaimed issues (37)

| Issues | Notes | Proposed owner |
|---|---|---|
| #844–#873 (30) | Children of #843. #874 (S15) landed the deterministic core. Seven suites from it are on `main` but not in the runner: portfolio-membership #844, portfolio-cutoff #847, flow-reconcile #849, loan-health #850, model-compare #851, usage-ledger #857 and agent-plan #862. They are `deferred` in `test/manifest.json` until a #200 runner request. | S15 |
| #222 | Has no claim but has PRs: #708, #387 and #883 merged; #901 is open. v1 `data_status` rule 3 is on `main` through #554. | S10 (author of #708) |
| #532 | Extract the remaining domain logic from `worker/index.js`. The ratchet is on #919 (3343 → 3340 lines). This is ongoing work under #255. | S03 |
| #758, #759 | Reliability E6 and E7. #886 merged; #906 (#759) is open. | Author of #906; #759 needs the owner's sign-off |
| #832–#834 | Decisions V1–V3. These are owner decisions, prepared in the #898 closeout pack (open). | Owner |

## Duplicates and supersessions

| Item | Status | Action |
|---|---|---|
| #687 | Superseded by #919, which applies its queue and repairs. | Close after #919 lands. |
| #901 vs #919 | Both register the same "probability of default" negation. #919 now carries the owner's row (`not-a-probability-negation`) byte for byte, so either order merges cleanly. | None. |
| #308 | Merged; its separate code path was superseded by #405. | None. |

No issue was closed as a duplicate on title alone.

## Blocked

| Item | Blocker |
|---|---|
| #670 (migration `0045`) | The `0043` gap (#508, PR #649 merged without the file) and the `0044` gap (#529, PR #663 merged without the file). Owners: S06 and S09. |
| #698 | OWNER-78-1. |
| #571 | One test run per SHA. Needs #698 or #919 plus OWNER-78-1. |
| #572 | `merge_group` for tests and pages. Needs OWNER-78-1. |
| #80, items 5–6 | No isolated preview environment or staging fixture. Owner work in Cloudflare. |
| Other signals (24 issues) | Blocked signals on #84, #112, #134, #147, #163, #169, #182, #186, #203, #206, #215, #216, #220, #222, #225, #236, #243, #244, #253, #509 and #535. The blocker is named in each issue's latest comment. |

## Owner-gated or external evidence: kept explicitly open

- **Production D1.** The ledger holds `0001`–`0013` and `0015` only. `stripe_events` (0014) was created by hand. No table from `0016`–`0042` exists. `D1_SCHEMA_READY_THROUGH` is empty, so the release gate reports `unattested` and passes. Owner: back up, run `npm run migrate:remote`, then set the variable.
- **Owner-signal issues (45), plus #832–#834.** #78, #79, #82, #83, #105, #106, #113, #116, #119, #132, #134, #146, #149, #156, #164, #169–#172, #174, #187, #193–#196, #200, #202, #203, #210, #214, #237, #238, #244, #255, #469, #548–#550, #570, #573, #583, #585, #595, #598 and #759.
- **External-evidence issues (23).** These need data, legal or third-party input: #78, #105, #112, #156, #174–#176, #178, #179, #182–#187, #200, #214, #252, #505–#507, #525 and #526.
- **#554.** Five withheld-status mappings are under exceptions that expire 2027-01-12.
- **#540 / #839.** The `/prototype/713/` claims are unregistered. `claims-register` is deferred.

## Parent epics

| Epic | Children | State |
|---|---|---|
| #105 | 19 closed, 140 open | Stays open |
| #546 | 1 closed, 65 open | Stays open |
| #547 | 17 closed, 44 open | Stays open |
| #715 | 3 closed, 148 open | Stays open |
| #843 | 1 closed, 45 open | Stays open |

None of the five epics can close while they have open children.

## CI evidence

- **`main` @ `580e24bb` is red.** These jobs fail on it: Tests `test`, `Worker integration suite` and `Build site`. The cause is `claims` 165/166 and `build-isolation` 19/20, from #887's unregistered disclosure text. This commit cannot serve as release evidence.
- **#919 @ its head.** The checks were still running at the time of writing. The release evidence is the run on the commit that merges.
- **Deploy evidence for #77 and #132.** Taken from run 49660245281 on `cabd152a`. That run ended `published-verified`, with no skipped job counted.
