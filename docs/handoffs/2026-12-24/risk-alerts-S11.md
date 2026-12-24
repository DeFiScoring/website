# Risk alerts and incidents: handoff (`DFS-20261224-S11`)

Checked on 2026-12-24 at 11:10 UTC. `main` was at `a76ae67c`. Nothing here is
merged or deployed. All new features are off by default.

Issues: #225, #227, #228, #232, #235, #719, #721, #757, #810, #811. **None can be
closed yet.** Each has open code, or needs people.

## Pull requests

`DFS-20261223-S02N` built the alert scan, the alert inbox, the review queue and the
incidents. This session checked that work and fixed what broke.

| PR | Head | Merge after | What it does |
|---|---|---|---|
| #1525 | `9a51e5c2` | (on `main`) | Suspended accounts get no wallet alerts; edited rules are checked |
| #1532 | `01b98d25` | (on `main`) | Asset watchlists show what changed since the last visit |
| #1526 | `38b8c9b8` | #1489 | An incident says when a figure was restated or rolled back |
| #1533 | `c12fc889` | #1476, #1500 | No false all-clear; a retried digest is one message; removed recipients |
| #1539 (draft) | `f756aa34` | #1515, #1533 | Staff can settle a subject alert whose delivery is not confirmed |
| #1543 (draft) | `ac0e8c10` | #1525, #1539 | Quiet hours hold wallet alerts too |

Order: #1476, #1500, #1533, #1515, #1539, #1525, #1543. Then #1489, #1526. #1480 and
#1532 fit anywhere.

#1515 conflicts with #1500 in `assets/js/dashboard-alerts.js`, and with #1533 also in
`docs/data-contracts/alert-delivery.md`. Keep both lists of reasons. #1539 holds that
resolution. No new migration, route or runner line is needed from this session.

## Tests

- #1533: whole suite on `c12fc889`, 546 of 546 suites, 35,601 checks, exit 0.
- The other branches: focused suites only. The counts are in each pull request.
- #1476, #1500, #1480, #1489, #1515 and all of this session's work, merged on
  `a76ae67c`: the whole suite passes, 546 of 546 suites, 35,763 checks.
- The same without #1543, on `bb2d4cc4`: 4 browser suites pass (`alert-inbox-a11y` 48,
  `review-queue-a11y` 59, `review-incidents-a11y` 50, `asset-watchlist-a11y` 118).
- `worker-schema-compat` is 64 of 68 on these branches. #1373 fixes those four.
- CI had not started on any of the six when this was written.
- No message left a test. Every value is synthetic.

## Issues

"Open" lists what is missing once the pull requests above are on `main`.

| Issue | State | Open |
|---|---|---|
| #225 journey | Document on `main` | Walkthrough with three reviewers; four sign-offs; vocabulary |
| #227 rules | #1476, #1533 | Portfolio rules cannot fire until a dated portfolio series is recorded; activation |
| #228 delivery | Library on `main`; #1476, #1500, #1533, #1543 | Activation |
| #232 incidents | #1489, #1526 | A report made from an incident, in export history (needs #1467); audit role and severities |
| #235 review queue | #1480 | Four item types have no producer or record to link; who may act on each type |
| #719 watchlist design | Design merged (#993); #1532 | Design acceptance by a person |
| #721 alert design | #1500 | Reassignment, because accounts have no teams; one-handed rehearsal with a person |
| #757 durable claim | #906 merged; #1515, #1525, #1539, #1543 | Design frames linked and checked (last criterion) |
| #810 inbox and loan detail | Fixture-level criteria on `main` | Design frames (#833); real devices; screen readers |
| #811 alert cases | Fixture-level criteria on `main`; #1476, #1533 | The same; reassignment |

## Decisions for the owner

1. **Reviewer role:** which role may acknowledge, assign and settle incidents (#232).
2. **Queue permissions:** who may act on each item type (#235).
3. **Disposition codes and severities** (#225, #232). Should "correction" have its own
   code? #1526 records it on the incident, but not as a code.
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

When #1476 and #1500 are on `main`, point #1533 at `main` and run its CI. When #1467 is on
`main`, add the report made from an incident (#232).
