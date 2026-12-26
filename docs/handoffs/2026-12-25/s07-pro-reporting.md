# DFS-20261225-S07: Pro reports, client books and plan rules

**Base:** `main` @ `bab31889e`. **Inputs:** synthetic accounts, portfolios, prices and model answers only.
Nothing was deployed. No live plan, price, payment setting or customer record was read or changed. No customer
study, device test or outside review took place.

## Pull requests

| Pull request | What it does | State when written |
|---|---|---|
| https://github.com/DeFiScoring/website/pull/1472 | AI commentary bound to one frozen report revision and a settled run | merged |
| https://github.com/DeFiScoring/website/pull/1478 | Client books, review, signed copies, recipient access | merged |
| https://github.com/DeFiScoring/website/pull/1569, then https://github.com/DeFiScoring/website/pull/1568 | Saved exports page; client report pages, versions and corrections | S12's branches; merge in this order |
| https://github.com/DeFiScoring/website/pull/1652 | Plan, consent, reviewer, approval, link and withdrawal checked at every step of a signed copy | merge after the two above |
| https://github.com/DeFiScoring/website/pull/1636 | Reports on stored look-through and scenario runs (#234) | any order |
| https://github.com/DeFiScoring/website/pull/1550 | Performance and treasury sections with Session 06 | any order |
| https://github.com/DeFiScoring/website/pull/1624, https://github.com/DeFiScoring/website/pull/1621 | A lapsed or unreadable plan, and a damaged price book or allowance, each say so | any order |
| https://github.com/DeFiScoring/website/pull/1661 | A hosted AI plan needs an end date and stops at it | any order |
| https://github.com/DeFiScoring/website/pull/1666 | Report tables readable on paper and on a phone; exports read back with outside tools | any order |
| https://github.com/DeFiScoring/website/pull/1619 | Approval register, protocols and this record | any order |

## What was checked

| Requirement | Where |
|---|---|
| JSON, CSV, HTML and PDF carry the same figures | `export-readback`: 80 reports read with Python and `pdftotext`, no difference (#1666) |
| Six conditions checked at render, signing, release and reading | `release-gate` 51/51; 46 of 47 deliberate breaks caught, the other changes nothing |
| Queue delivered five times, runtime killed, consent, plan or reviewer ended mid-render, damaged job, altered file, expired link | `pro-issue-workerd` 26/26 with a real local D1, R2 and queue |
| Wrong answers, unsettled runs, another revision and unsupported claims stay out of a report | `pro-e2e` 51/51 with the real payer ledger |
| Paid AI cannot be charged while terms, rates or a trial are missing | `paid-ai-locks` 13/13, `payer-ledger-do` 56/56 |
| Adviser, reviewer, client and recipient journeys | `client-books` 56/56, `client-work` 30/30 |
| Member journey in Chromium | `pro-ui` 63/63, `pro-shell` 219/219, `pro-usage` 66/66 |

## Issues closed today

#774, #776, #817, #856, #860 and #861: every criterion is met on `main`, with the evidence in a comment on each.

#777 and #778 can close once #1666 is on `main`: checking them for closure found tables that could not be read on a
phone, figures split across lines on paper, and private notes left off the page without a word.

## Open

- Owner decisions: 19 rows in `docs/decisions/pro-commercial-packet-2026-12-25.md`.
- Needs people or devices: `docs/validation/pro-reports-s35/protocols.md` has the scripts; none has been performed. A
  comprehension study and a pilot have not been run either.
- #234: asset and exposure reports need published snapshots (#217); comparison and incident reports have no producer.
  Later corrections to a price are not recorded, so the status of a run report reads as unavailable.
- Runner lines for `pro-issue-workerd`, `report-runs`, `release-gate` and `paid-ai-locks`, and a browser step for
  `report-print`, are requested on #200. Until then they run by hand.
- Migrations: none here. Next free slot was 0086, and the hold on migrations reaching `main` still stood.
