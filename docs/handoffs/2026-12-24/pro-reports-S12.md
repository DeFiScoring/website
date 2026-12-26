# Professional reports: handoff (`DFS-20261224-S12`)

Checked against `main` at `a76ae67c`. Synthetic data only. Nothing was merged, deployed or switched on.

## Work waiting to merge

Order: #1342, #1344, #1464, #1467, #1337, #1472, #1478, #1482, then the three branches below. No migration slot is used.

| Branch | Contents | Issues |
|---|---|---|
| `codex/871-multi-wallet-reports` (#1337), `007f2666` | Reports over several wallets; wrong figures fixed | #871, #775 |
| `claude/serene-ptolemy-ptkoz0-s12-report-library` | Back, unsaved reports, rename, discard | #776 |
| `claude/serene-ptolemy-ptkoz0-s12-client-workflow` | Screens for client reports, shared links, repeat reviews | #779, #781, #782 |
| `claude/serene-ptolemy-ptkoz0-s12-exports-page` | Saved exports page | #234 |

The last two each change the count of dashboard pages in `test/site-build.mjs` and `test/pages-router.mjs`. Whoever merges second adds the counts.
Test results are in each pull request.

## State of each issue

| Issue | State on `main` | What is missing |
|---|---|---|
| #234 | Rendering, history and rebuild | #1482 and the page; the owner's retention period; published ratings (#217) |
| #724, #725 | Designs (#993) | Tests with real people and devices; decision D2 on plans |
| #743 | Parent | Closes after its child issues |
| #744 | Field permissions; both audit findings fixed | The owner's real rights terms |
| #750 | Correction cases and prototype | A study with real reviewers |
| #774 | Rules and capability route; UI and server agree | The owner's plan decision (#1019); a screen-reader pass |
| #775 | Reopened: evidence after the cutoff passes as complete | #1337 |
| #776 | Local library | The library branch; a real phone and a screen reader |
| #777, #778 | Composer and local files | A real phone, a screen reader, a paper print |
| #779, #781, #782 | Logic only | #1467, #1478 and the client branch; the owner's account list, link length and rule for a deleted reviewer |
| #780 | Logic only | Owner decisions 1 and 2 below, then a renderer |
| #803 | Four audit findings fixed, with tests | Owner decisions (byte-order mark, version `1`, conflicting redelivery) and an independent human sign-off |
| #871 | Not on `main` | #1337; real-device, screen-reader and paper evidence |

## Decisions only the owner can make

1. **How an issued report reaches the server (#780).** Today the server holds only its digest. Recommended: the author sends the report with the issue request. Alternatives: a synced copy, or signing the file on the author's device.
2. **Issuing resources (#780):** signing key, queue, bucket, accounts and allowances.
3. **Who gets client books (#779):** `PRO_CLIENT_BOOK_ACCOUNTS`, and whether a deleted reviewer's ID stays in the record.
4. **How long saved reports are kept (#234):** `REPORT_RETENTION_DAYS`. Suggested: 365.
5. **Plans and release (#1019):** whether `pro_reports` is switched on, and for whom.
6. **Rounding of the health factor (#871):** 0.99999999 prints as 1.0000 beside "Breach".

## Next steps for an engineer

1. After #1337 is on `main`: rerun `test/pro-export-parity.mjs` there, then close #775.
2. After #1467, #1478 and #1482: merge `main` into the client and exports branches and rerun their browser tests.
3. After decision 1: build the renderer for #780.
4. Report templates for treasury and performance need their sections in the composer first (#783, #784, #1540).
