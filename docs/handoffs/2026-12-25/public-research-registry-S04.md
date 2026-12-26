# Handoff: asset registry, ranking and public research (`DFS-20261225-S04`)

Written 2026-12-25 against `main` at `bab31889`. Continues
[the 24 December handoff](../2026-12-24/public-research-registry-S04.md) and replaces its #165 line.
This session merged, deployed and switched on nothing. All evidence is local and synthetic. Browser
results come from desktop engines on Linux with emulated screen sizes, not from devices, Safari, screen
readers or people.

## Pull requests

All are open. None is approved or merged by this session.

| PR | Head | Issue | What | Waits for |
|---|---|---|---|---|
| #1601 | `b94372dd` | #165 | Scheduled snapshot builder, approval bound to the content, immutable copy of each snapshot | integrator |
| #1544 | `2720fae4` | #169 | Snapshots cite the selection version; migration 0077 | the migration hold |
| #1556 | `2ac1694c` | #158 | A correction decision and its registry change are one batch | #1602 or #1596 |
| #1471 | `b6d0180e` | #164 | A wrapped token counts only when its original does | #1602 or #1596 |
| #1502 | `e1e46f3f` | #171 | Two real-world asset cohorts at issuer NAV | CI |
| #1503 | `dbc8de37` | closes #162 | Ingestion subjects from the registry, cost record per run | #1602 or #1596 |
| #1420 | `63255607` | #140 | Focused footer links stay on screen in Firefox | #1602 or #1596 |
| #1498 | `ba5e4613` | #716, #717, #718, #722, #728 | Prototype pass 5 fixes | integrator |
| #1510 | `19e42484` | #718 | Prototype route map and address state | after #1498 |
| #1511 | `a6f89267` | #741 | Design register lists entries with missing states | integrator |
| #1610 | `7b19d4ed` | #535 | The table markup check reads subfolders | #1568 and #1569, then a new baseline |
| #1639 | `3a1a3b60` | #217 to #220 | Research pages drop an answer the reader has moved on from | CI |
| #1640 | `077d8f04` | #536, #157 | Search finds issuers and protocols by name, addresses on any chain | CI |

#1532 belongs to the alerts session. It was tested here with the others and needs nothing from this session.

**One cause blocks several of these.** `schema-readiness` passes its checks but reaches its 120 s limit on
slow CI runners, which turns the required build red. #1602 and #1596 each fix it. When one is on `main`,
merge `main` into each red branch once.

## Tests

- **Combined tree:** `main` at `7b09872d` with #1601, #1544, #1556, #1471, #1502, #1503, #1420, #1498,
  #1510, #1511 and #1532 merges without conflicts. `npm test`: 551 of 551 suites, 37,758 checks.
- **Chromium,** same tree: 25 browser suites and both browser matrices pass (320, 390, 768 and 1280 px,
  200% zoom), with `research_entry` off and on.
- **Firefox 162 and WebKit 27.2,** same tree, from the official Playwright 1.66.0 image: both matrices, the
  research, table and trust suites, the research journey and navigation. All pass, after two results that were
  not page faults: a changelog check that read the page while it loaded (fixed in #1639), and one WebKit
  skip-link timing on a busy machine (passes when run alone, 0 failures).
- **#1639:** the new checks fail 15 of 15 before the fix and pass 15 of 15 after.
- **Container only:** `perf-baseline` reports the home page over its weight budget with and without these changes.

## Issues

**Closed on the evidence of `main`:** #533 and #219.

| Issue | What is left |
|---|---|
| #165 | #1601 on `main`, then run `build-snapshot`, `rank-snapshot`, `rank-history-replay` and `cohort-reconstruction` there and close |
| #162 | #1503 on `main`, then check and close |
| #535 | #1610 on `main`, then close. The other criteria are met |
| #164 | #1471 on `main`, then check |
| #169 | #1544; then licensed data, a recomputation by another person, and the owner's go |
| #158 | #1556, its two route lines, then decisions 9 and 10 |
| #153, #154 | Their scheduled lines (#200), then decision 3 |
| #157, #166, #167 | Decisions 3 and 4 |
| #161, #170, #171, #172 | Decisions 1, 5 and 6. #172 also needs marketplace adapters, once a source is licensed |
| #217, #218, #220, #222 | Live data and decisions 1, 2 and 7. #218 also needs a screen-reader pass (#140) |
| #536 | #1640, and the ten report area names |
| #728, #716, #717, #718, #722 | The prototype pull requests, then tests with people |
| #741, #820 | #1511, decision 7, linked design frames (#833), feed evidence |
| #809 | Linked frames (#833) and a real-device run |
| #139 | The 404 status of an unknown page on the live site (#80) |
| #140 | Firefox and WebKit in CI, then real devices and assistive technology |
| #149, #156, #216, #828 | #705 approvals; contract review; a walkthrough and sign-off; decision 8 |
| #108, #110, #111, #136 | Epics. They stay open until every child gate is met |

## Requests to the integrator (#200)

1. #1602 or #1596 first.
2. Scheduled lines and `JOB_CATALOG` entries for `reconcile-registry`, `evaluate-inclusion` and
   `build-snapshot`. Each records `skipped` until its variable is set.
3. Runner lines for `build-snapshot` (#1601) and `corrections-admin` (#1556), and the two #1556 route lines.
4. #1610 after #1568 and #1569.
5. Firefox and WebKit in the browser job (#140).

## Owner decisions

No default is assumed for any of these; until one is made, the feature stays off or the value is withheld.

| # | Decision | Unblocks |
|---|---|---|
| 1 | Which price, supply and NFT market sources are licensed, and what may be republished. Every source is `under_review` today | Any real ranking: #161, #162, #169, #170, #172, #222 |
| 2 | When `research_entry` is switched on | #136, #217, #218, #220 |
| 3 | Copy review of the inclusion policy, corrections, API and ranking-rules pages | #153, #157, #166, #167 |
| 4 | The public read limit | #157, #166 |
| 5 | Real-world assets: the "represented" boundary, the NAV source and its age limit | #171 |
| 6 | Ranking size, schedule and coverage thresholds; NFT floor budget and gates | #169, #170, #172 |
| 7 | The `/trust/` text and footer link; the final address of the public changelog | #741, #820, #220 |
| 8 | The wording for ranking instability (D9) | #828 |
| 9 | When admin routes move from the admin flag to roles | #158, #117 |
| 10 | The step-up time limit | #158, #117 |
| 11 | The `EVIDENCE_BUCKET` storage bucket, needed before the snapshot builder can run | #165 in production, #80 |
| 12 | The ten report area names | #536 |
| 13 | Named testers for devices, screen readers and walkthroughs | #140, #216, #717, #718, #722 |

## Next action

Once #1602 or #1596 is on `main`, merge `main` into the red branches. When #1601 is on `main`, verify and
close #165.
