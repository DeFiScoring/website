# S02 handoff: security, identity and governance

Session `DFS-20261223-S02`, 2026-12-23. Audited against `main` at `266da9dd`,
updated at `89ee1cf5`. The session deployed and approved nothing and closed no
issue. The owner merged the pull requests below or told the session to. Open findings about
current access control are not listed here; they go through private
vulnerability reporting.

`DFS-20261223-S02N` took over these issues at 23:06 UTC on 2026-12-23 (#200),
except #238 and #243, which wait for the owner. This session only finishes its
open pull requests.

## Pull requests

Every row below is on `main` except the last, and live since `89ee1cf5` was
deployed at 22:34 UTC on 2026-12-23. Merges to `main` stay on hold until the
owner confirms that the pending D1 migrations are applied (#200).

| Issue | Change | PR | Local result |
|---|---|---|---|
| #1043 | A 401 or 403 is never an empty portfolio, list or score | #1397 | `s38-ui-fixes` 95/95 |
| #243 | Deletion refused for the last owner and for people with role records; one complete table list (#255) | #1428 | `owner-lifecycle` 111/111 |
| #127 | Shared-secret retention route removed | #1430 | `security-authz-routes` 134/134 |
| #236 | Backfill and its audit row commit together; typed credentials scrubbed; every admin handler classified | #1433 | `admin-audit` 127/127, `admin-backfill` 20/20 |
| #240, #751 | Account-separation suite repaired; it and two revocation suites join the required run | #1437 | 38/38, 45/45, 52/52 |
| #238 | Wallet sign-in naming an unknown chain refused | #1440 | `security-authz-identity` 90/90 |
| #255 | Remove a sign-in method; sign out on every device | #1441 | `account-matrix` 328/328, `onboarding-a11y` 88/88 |
| #818 | Request id reuse, elevation times, incident closure, recorded network list; restores PR #1253 | #1432 | `pro-product` 211/211 |
| #822 | Tenant guard fails closed on lists, missing tenants, unknown restrictions | #1435 | `risk-tenant-assurance` 34/34 |
| #237 | Identity checklist in the PR template; private reporting link | #1442 | `identity-hygiene` 44/44 |
| #816 | Consent routes: give, list, withdraw; off behind `consent_center` | #1452 | `reports-v2-route` 64/64 |
| #1043 | The page keeps the signed-in wallet whichever script loads first | #1459, **open** | `s38-ui-fixes` 107/107 |

Also merged from this session: #1398 (#760), #1401 (#536) and #1402 (#535).

Still open: #1459 above, and #1400 (#532), which moves handlers out of
`worker/index.js`. Merge #1400 last. If `main` changes a moved handler first,
make the same change in `worker/handlers/`, and record
`test/fixtures/entry-parity.json` again from `main`'s own entry file.

#1459 fixes a load-order fault that is older than these changes. The My Score
checks from #1397 catch it now and then, so "Route-sweep UI fixes" can fail on
`main` until #1459 merges. #1415 makes deploys wait for that job, so it should
merge after #1459.

`browser-env` and `risk-pro-prototype` fail in the session's container with or
without these changes (a Playwright version and a path in generated output).

## Where each issue stands

| Issue | State | What is missing | Who |
|---|---|---|---|
| #1043 | #1397 merged; #1459 open | Merge #1459; pages keep "Session ended" after a renewed sign-in until a reload (S02N) | S02N |
| #127 | Partly | Private advisory decisions; delete the unused secret, now that the route is gone | Owner |
| #236 | Partly | A migration to store an absent wallet as null | Engineering, number from #200 |
| #237 | Partly | Private owner record and attestation; the check in CI | Owner, CI session |
| #238 | Blocked | Identity mechanism, link lifetime, whether identities are per chain | Owner |
| #239 | Code met | Cut-over: `AUTHZ_MODE` and the role mapping | Owner |
| #240 | Partly | Some matrix cells need handlers routed; identity links need #238 | #200, owner |
| #242 | Partly | Step-up freshness and enforcement values, then a screen | Owner, then engineering |
| #243 | Partly | Recovery waiting period, whether role records may be erased, notice delivery, rehearsal outside production | Owner |
| #244 | Partly | Routing the model and incident pages; reviewer separation compares roles, not people | Engineering |
| #255 | Partly | Recovery period, staging check | Owner |
| #735 | Prototype met | Research participants and devices | Owner |
| #745 | Partly | `decide()` has no caller because there is no grant store; #544 and #545 | Owner, then engineering |
| #751 | Partly | A live writer for the revocation ledger; bucket, holds and deadlines | Owner |
| #816 | Fixtures met; consent routes merged, off | Storage migration for the `pro_*` tables, then connect the workspace screens | Engineering, number from #200 |
| #818 | Fixtures met | Production controls stay off until sources are admitted | Owner |
| #819 | Fixtures met | Who holds the finance role | Owner |
| #822 | Reference only | Tenant model, single sign-on, region, named reviewer | Owner |
| #106 | Open epic | #119, #124, #126, #127, #131, #132 and its owner gates | Several |
| #117 | Open epic | Its eight children above | Several |

Unset policies stay unset and fail closed. No default was guessed.

## Next actions

1. When #200 says the hold is over: merge #1459, then #1400.
2. Check #1043 on `main` before closing it. The other merged changes were
   checked there with their own suites on 2026-12-23.
3. Engineering work that needs no owner decision: record who reviewed a model
   change, so that `worker/lib/model-change.js` can compare people (needs a
   migration number from #200).
