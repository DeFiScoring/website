# DFS-20261225-S07: Pro reports, client books and plan rules

**Base:** `main` @ `bab31889e`. **Inputs:** synthetic accounts, portfolios, prices and model answers only.
Nothing was deployed. No live plan, price, payment setting or customer record was read or changed. No customer
study, device test or outside review took place.

## Pull requests

| Pull request | What it does | State when written |
|---|---|---|
| https://github.com/DeFiScoring/website/pull/1472 | AI commentary bound to one frozen report revision and a settled run | merged |
| https://github.com/DeFiScoring/website/pull/1478 | Client books, review, signed copies, recipient access | checks running; S12 has the owner's instruction to merge |
| https://github.com/DeFiScoring/website/pull/1569, https://github.com/DeFiScoring/website/pull/1568 | Rename, saved exports, report editing | S12's branches; 1568 conflicts with `main` |
| https://github.com/DeFiScoring/website/pull/1550 | Performance and treasury sections with Session 06 | checks queued |
| https://github.com/DeFiScoring/website/pull/1619 | Owner packet and this record | checks queued |
| https://github.com/DeFiScoring/website/pull/1621 | A damaged price book or allowance gets a reason | checks queued |
| https://github.com/DeFiScoring/website/pull/1624 | A lapsed or unreadable plan is said as such | checks queued |

## Branches without a pull request

- `claude/trusting-hamilton-4qctsa-s07-issue-release`, on top of 1478: consent, role and plan are read again at the
  moment a signed copy is released, and again after a recipient's file is read. Adds `pro-issue-workerd`, which runs
  the workflow in workerd with a real D1, R2 and queue. Open it once 1478 is on `main`.
- `claude/trusting-hamilton-4qctsa-s07-run-reports`: reports on stored look-through and scenario runs (#234).

## What was checked

| Requirement | Where |
|---|---|
| Wrong answers, unsettled runs, another revision and unsupported claims stay out of a report | `pro-e2e` 51/51 with the real payer ledger |
| Concurrent holds, exact settlement, no charge on failure, restart, automatic review | `payer-ledger-do` 54/54 |
| Same revision in PDF, CSV, JSON and HTML | `report-render`, `pro-acceptance` 126/126, `report-runs` 27/27 |
| Adviser, reviewer, client and recipient journeys | `client-books` 53/53; `pro-issue-workerd` 21/21 |
| Queue delivered five times, runtime killed, consent or plan ended mid-render, withdrawal | `pro-issue-workerd` |
| Plan table, report button and permission check agree | `pro-product` 233/233, `pro-shell` 219/219 |

## Open

- Owner decisions: `docs/decisions/pro-commercial-packet-2026-12-25.md`.
- Needs people or devices: real phones, screen readers, paper, a comprehension study and a pilot.
- #234: asset and exposure reports need published snapshots (#217); comparison and incident reports have no producer.
  Later corrections to a price are not recorded, so the status of a run report reads as unavailable.
- Runner lines for `pro-issue-workerd` and `report-runs` are requested on #200. Until then both run by hand.
- Migrations: none here. Next free slot was 0086, and the hold on migrations reaching `main` still stood.
