# Handoff: Pro reporting, entitlements and AI usage (`DFS-20261223-S07N`)

Written 2026-12-24 against `main` at `aed0ebd7`. Synthetic data only. Nothing was deployed, switched on, bought or changed in billing, and nothing was merged by this session. `main` was on a merge hold (#200).

## Next action

After the hold, merge in this order. Each pull request contains the ones above it, except #1482, which contains only #1467.

| Order | PR | Head | What | Issues |
|---|---|---|---|---|
| 1 | #1342 | `569010f4` | One switch for personal reports | #1019 |
| 2 | #1344 | `a191f927` | A hold needs the plan decision | closes #1020 |
| 3 | #1464 (session S08N) | `c1034b87` | Agent analysis recovered | #1021, #862 to #866 |
| 4 | #1467 | `3e9d15bc` | Tables for client reports, migration 0070 | #779 to #782 |
| 5 | #1337 | `61b96a51` | Two-wallet report | #871 |
| 6 | #1472 | `5d118aaa` | AI note and end-to-end suite | #743, #871, #860, #861 |
| 7 | #1478 | this branch | Client workflow routes and issue queue | #779 to #782 |
| 8 | #1482 | `9f73ae25` | Stored reports, migration 0072 | #234 |

Between #1482 and the others, `docs/contract-index.json` and `test/manifest.json` conflict. Keep every entry of both sides, then run `contract-index` and `test-manifest`.

The integrator also needs to add, as asked on #200:

- runner lines for `report-entitlement`, `pro-storage`, `pro-e2e`, `client-books`, `issue-queue` and `report-records-route`;
- daily lines for `runSchedules(env)` and `purgeReportRecords(env)`.

## Tests

| Command | Tree | Result |
|---|---|---|
| `npm test` | `main` at `aed0ebd7` + #1468 + #1478 + #1482 | 547/547 suites, 35,790 checks. `build-isolation` over its time budget (137 s of 120 s) |
| `node test/<suite>.mjs`, the six suites above | same | 17, 34, 51, 53, 41 and 39 checks, all pass |

Continuous integration had not reported on any of these heads when this was written.

`e2e-evidence-reports` is not in the runner. Its check C17 fails on `main` too: no page links chart points to transactions yet.

## Owner decisions

| Decision | Recommended | Written up on |
|---|---|---|
| Is `pro_reports` the switch for personal reports? | Yes | #1019 |
| Health-factor rounding | Half to even, as the code does | #871 |
| How a report reaches the server for signing | Send it with the request | #780 |
| Signing key, queue, private bucket, who may issue, allowances | None; needs values | #780 |
| Who may open client books; keeping a deleted reviewer's opaque id | Keep the id | #779 |
| Longest life of a recipient link | 90 days | #781 |
| How long reports are kept | 365 days | #234 |
| Release gate for AI notes | None; needs a review | #871 |
| Access map, proposed quota keys, where refusal counts live | Approve; pricing; Analytics Engine | #223 |

## Issues

| Issue | State |
|---|---|
| #775, #858, #859 | Closed. Every criterion met on `main`, evidence in the closing comments |
| #1020 | Closes with #1344 |
| #1021 | Close after #1464 and #1472 merge and `integration-pi-s36` passes on `main` |
| #1019 | Close after #1342 merges and the owner confirms the switch |
| #234 | Storage and routes in #1482. Open: retention, published snapshots (#217), the exports page, four report types without a builder |
| #779, #781, #782 | Server side in #1467 and #1478. Open: screens, frames, device tests |
| #780 | Queue consumer in #1478. Open: the decision above, then a renderer |
| #774, #776, #777, #778 | Built and tested on `main`. Open: phone, screen-reader and paper results |
| #871, #743 | Waiting for the merges, the release gate and device evidence. #743 is a parent and closes last |
| #856, #860, #861 | Built and tested with synthetic data. Open: device evidence on #833; settlement route and legal terms for #860 |
| #857 | Open: the terms review and an approved live pilot |
| #744 | Open: the real rights terms, and frames |
| #750 | Open: a reviewer study with people |
| #803 | Open: sign-off by an independent reviewer |
| #724, #725, #736 | Designs merged. Open: tests with real devices and people |
| #817 | Merged in #1346. Open: device evidence |
| #223 | Open: the three decisions above. The refusal counter exists but nothing calls it |

## Things worth knowing

- **Deleting an account while a copy is being issued** is handled: the consumer removes the file it had just stored.
- **Without a signing key, queue or renderer**, issuing answers `issuance_unavailable`, or the job waits as `signing_unavailable` or `renderer_unavailable`. It never issues an unsigned copy.
- **An R2 object's `bytes` is a method, not data.** Tests with a stand-in bucket hid this. `test/issue-queue.mjs` uses a real local bucket.
- **#1470 is closed.** #1464 did the same recovery.
