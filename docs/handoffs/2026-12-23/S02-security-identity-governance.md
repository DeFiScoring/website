# S02 handoff: security, identity and governance

Session `DFS-20261223-S02`, 2026-12-23. Audited against `main` at `266da9dd`.
Nothing here was merged, deployed or approved by the session, and no issue was
closed. Open findings about current access control are not listed here; they go
through private vulnerability reporting.

## Pull requests

`main` is red on a changelog check. PR #1362 fixes it and every branch below
contains that commit, so **#1362 should merge first**.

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

Also open from this session: #1398 (#760), #1400 (#532), #1401 (#536) and
#1402 (#535, after #1401).

The branches for #243, #127, #236, #240, #238, #255, #818 and #822 merge
together without conflict. The #255 branch contains the #243 one, so merge
#243 first. #1400 conflicts with them in `worker/index.js` and
`docs/owner-lifecycle.md`, because it moves the handlers #243 changes. Merge
#1400 last and reconcile it by merging `main` into it.

`browser-env` and `risk-pro-prototype` fail in the session's container with or
without these changes (a Playwright version and a path in generated output).
Every other required Node suite passes on the combination of all the branches
above except #1043 and #1400.

## Where each issue stands

| Issue | State | What is missing | Who |
|---|---|---|---|
| #1043 | Complete in #1397 | Review, merge, check on `main` | Reviewer |
| #127 | Partly | Private advisory decisions; delete the unused secret after deploy | Owner |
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
| #816 | Fixtures met; consent routes in #1452 | Storage migration for the `pro_*` tables, then connect the workspace screens | Engineering, number from #200 |
| #818 | Fixtures met with this change | Production controls stay off until sources are admitted | Owner |
| #819 | Fixtures met | Who holds the finance role | Owner |
| #822 | Reference only | Tenant model, single sign-on, region, named reviewer | Owner |
| #106 | Open epic | #119, #124, #126, #127, #131, #132 and its owner gates | Several |
| #117 | Open epic | Its eight children above | Several |

Unset policies stay unset and fail closed. No default was guessed.

## Next actions

1. Merge #1362, then the branches above in that order, then #1400.
2. After each merge, check the behaviour on `main` before closing anything.
3. Engineering work that needs no owner decision: record who reviewed a model
   change, so that `worker/lib/model-change.js` can compare people (needs a
   migration number from #200).
