# Risk alerts and incidents: handoff (`DFS-20261224-S11`)

Checked on 2026-12-25 at 15:20 UTC. `main` was at `3d5d81eb`. #1525 is merged; the other
pull requests below are open. Nothing here was deployed by this session. All new features
are off by default.

Issues: #225, #227, #228, #232, #235, #719, #721, #757, #810, #811. **None can be
closed yet.** Each has open code, or needs people.

## Pull requests

`DFS-20261223-S02N` built the alert scan, the alert inbox, the review queue and the
incidents. This session checked that work and fixed what broke.

| PR | Head | Merges into | What it does |
|---|---|---|---|
| #1525 | `9a51e5c2` | on `main` | Suspended accounts get no wallet alerts; edited rules are checked |
| #1532 | see the PR | `main` | Asset watchlists show what changed since the last visit |
| #1592 | `11a49560` | the branch of #1480 | An incident says when a figure was restated or rolled back, with every reason |
| #1600 | `16c12c84` | the branch of #1592 | A report made from an incident, in export history |
| #1533 | `7f1026da` | the branch of #1476 | No false all-clear; a retried digest is one message; removed recipients |
| #1539 (draft) | `89a2875c` | the branch of #1533 | Staff can settle a subject alert whose delivery is not confirmed |
| #1543 (draft) | `48708ada` | the branch of #1539 | Quiet hours hold wallet alerts too |

**Order: #1533, then #1476. #1600, then #1592, then #1480.** The other way round, the fix does not
reach `main`: GitHub shows it as merged, but only into a branch that nobody merges again.
This happened to #1526, which #1592 replaces. If #1476 or #1480 goes to `main` first, point
#1533 or #1592 at `main`. #1476 needs #1533 for its own checks too: without it,
`subject-alert-scan` stops with `revision_kind_required`.

#1539 and #1543 come after, pointed at `main` in that order. #1532 fits anywhere. #1476
contains #1500, and #1480 contains #1489. No new migration or runner line is needed
from this session. #1600 adds two staff routes and registers them itself.

## Tests

- #1533: whole suite on `542ee7bc`, 550 of 550 suites, 36,670 checks. The later merge of
  #1476's branch was checked with ten suites, and `schema-readiness` on #1543.
- #1600: `npm test` 550 of 550 suites; `review-incidents-a11y` 72 of 72 and
  `reviewer-incident-a11y` 81 of 81 at 1280 and 390 px.
- #1592: `review-incidents` 97 of 97, `review-incidents-a11y` 52 of 52, `changelog`.
- #1539 and #1543: focused suites only. The counts are in each pull request.
- On 2026-12-24, all of this work and the five pull requests of `DFS-20261223-S02N`, merged on
  `9b20e547`: 550 of 550 suites and 4 browser suites. The branches have changed since.
- CI on the heads above was still running at the time of this check.
- No message left a test. Every value is synthetic.

## Issues

"Open" lists what is missing once the pull requests above are on `main`.

| Issue | State | Open |
|---|---|---|
| #225 journey | Document on `main` | Walkthrough with three reviewers; four sign-offs; vocabulary |
| #227 rules | #1476, #1533 | Portfolio rules: #1408 added a table for dated runs, but nothing writes to it yet (`portfolio-risk-v1.md`, "Before this can be switched on", item 2); activation |
| #228 delivery | Library on `main`; #1476, #1533, #1543 | Activation |
| #232 incidents | #1480, #1592, #1600 | Audit role and severities; report retention days (`REPORT_RETENTION_DAYS`) |
| #235 review queue | #1480 | Four item types have no producer or record to link; who may act on each type |
| #719 watchlist design | Design merged (#993); #1532 | Design acceptance by a person |
| #721 alert design | #1476 | Reassignment, because accounts have no teams; one-handed rehearsal with a person |
| #757 durable claim | #906, #1515 and #1525 merged; #1539, #1543 | Design frames linked and checked (last criterion) |
| #810 inbox and loan detail | Fixture-level criteria on `main` | Design frames (#833); real devices; screen readers |
| #811 alert cases | Fixture-level criteria on `main`; #1476, #1533 | The same; reassignment |

## Decisions for the owner

1. **Reviewer role:** which role may acknowledge, assign and settle incidents (#232).
2. **Queue permissions:** who may act on each item type (#235).
3. **Disposition codes and severities** (#225, #232). Should "correction" have its own
   code? #1592 records it on the incident, but not as a code.
4. **Lapsed plans:** alert rules keep running after a downgrade. Stop, or keep?
5. **Quiet hours turned off:** should held alerts go out at once? Today they wait for the
   time first given (#1543).
6. **A visit** to the watchlists ends after 30 minutes without a request. Confirm the value
   (#1532).
7. **Activation:** apply the pending migrations, then set `ACCOUNT_RISK_API_ENABLED`,
   `SUBJECT_ALERTS_ENABLED`, `REVIEW_QUEUE_API_ENABLED` and `REVIEW_INCIDENTS_ENABLED`.
   Set `ACCOUNT_RISK_API_ENABLED` only when #1543 is in: before that, the alerts page
   promises quiet hours that wallet alerts ignore.
8. **People:** three reviewers for the walkthrough, and someone with a screen reader and
   real phones.

## Next action

Merge #1533 into #1476's branch, #1600 into #1592's, and #1592 into #1480's. When #1476 is on `main`, point
#1539 and then #1543 at `main`, run the whole suite and mark them ready.
