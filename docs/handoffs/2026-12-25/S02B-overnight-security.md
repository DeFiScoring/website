# S02B handoff: security, identity, alerts and incidents, overnight

Session `DFS-20261225-S02B`, 2026-12-25, evening. `main` was at `aa109725`. It
continues `S02N-security-identity-alerts.md` in this folder: the issue table and
the merge order there still hold, except as changed below. The session merged
nothing into `main`, deployed nothing, changed no setting and closed no issue.

## What changed since S02N

| PR | Head | Change |
|---|---|---|
| #1476 | `fa452741` | A subject-alert run never uses more than its 100 database calls. What it cannot afford stays queued, unclaimed, for the next run. `main` merged in |
| #1612 | `6b3c8f4e` | A page that shows private data reloads when another tab signs in to another account or signs out |
| #1638 | `72c353a6` | Consent can be given per client book, with the listing route now on `main` |
| #1480, #1576, #1581, #1625 | `bf2aebee`, `436a3de9`, `f220cf83`, `b34e0866` | `main` merged in; no other change |
| #1654 (new) | `c9b0287f` | An unknown `AUTHZ_MODE` refuses everything; an unknown class in `STEP_UP_ENFORCE` enforces every class; `scripts/security-config.mjs` checks the five settings offline |
| #1664 (new) | `32282fec` | Every private `/api/v1` route against every caller who may not use it, and with storage down. It found one defect, fixed there |
| #1665 (new) | `d55fdea9` | The author of a model change may not review or promote it, compared by person. Migration 0088 |
| #1680 (new) | `5b130c74` | Every role on every client-report route. It found one defect, fixed there: a plan or consent that could not be read paused a recurring draft for good |
| #1683 (new) | first push | Sign-out says when the server could not end the session; it used to report success. Account routes tested with one table down at a time |
| #1687 (new) | first push | Health shows a check it could not run as unknown; it used to show failing channels as idle. Staff routes tested under storage faults |
| #1688 (new) | first push | A score history that could not be read is no longer shown as empty. Stripe webhook, sign-in and public routes tested under storage faults |

The ten pull requests without a migration also merge cleanly with the 23 in Session 01's checkpoint 5 (on `d262f9ae`). One follow-up: #1597 adds `GET /api/v1/portfolios/{id}/lookthrough/runs`, so `member-route-matrix` (#1664) needs the row ``[`GET ${P}/lookthrough/runs`]: { p: pf },``. With it the suite passes 408/408. Whichever merges second carries the row.

`main` gained #1542 and #1529. #1592 and #1600 are both inside #1480; #1600 has
no commit of its own left and can be closed.

**Merge order.** Without a migration, in any order: #1612, #1618, #1625, #1638,
#1654, #1664,
#1680, #1683, #1687, #1688. After the hold: #1476, #1480, #1576, #1581, #1509, #1665.

**One conflict needs care.** #1654 and #1581 both change `authorize()` in
`worker/lib/permissions.js`. Keep #1581's version, and in its `decide()` replace
the line that falls back to `legacy` with #1654's refusal
(`authz_mode_invalid`). `security-config` fails if that is lost. #1680 and #1652
meet in `reports-v2.js`; #1680's description says how to join them. The other
conflicts are the ones S02N lists: keep both sides.

## Tests

All of these branches merged together on `aa109725`, in a local container:

- `npm test`: 550 of 551 suites, 38,408 of 38,409 checks. The one failure is the
  recorded account-deletion receipt, which now lists six more tables. Recorded
  again, it passes 164/164, and no earlier line of it changed.
- Suites the runner does not name yet: `security-config` 60/60, `model-people`
  22/22, `member-route-matrix` 416/416, `subject-alert-scan` 145/145,
  `identity-link` 125/125, `review-incidents` 124/124.
- #1680 came after that run and is not in the combined tree. On its own branch:
  `client-book-matrix` 331/331, `client-books` 53/53, `reports-v2-route` 64/64.
- #1688 came last: `public-storage-faults` 74/74, `chart-tables-a11y` 603/603.
- #1687 came later still: `staff-storage-faults` 137/137, `admin-health-ui` 17/17.
- #1683 also came later: `account-storage-faults` 207/207, `account-login-ui` passes.
- Headless Chromium: `s38-ui-fixes` 161/161, `alert-inbox-a11y` 48/48,
  `review-incidents-a11y` 72/72, `reviewer-incident-a11y` 81/81,
  `admin-step-up-a11y` 42/42, `admin-identity-a11y` 56/56, `account-login-ui`
  passes. `consent-live-a11y` 36/36 on its own branch, not on the combined tree.

`role-name-guards` is still 30/31 on `main` (#1585). GitHub's checks for these
heads had not all finished when this was written.

**Not tested:** real phones, passkey devices, Safari, Firefox, screen readers,
the live site, a real restore, and any real recipient of an alert.

## Authorization: what is covered

| Surface | Suite | Callers |
|---|---|---|
| Staff routes | `admin-authz` | Every principal × every routed endpoint, role lost during the request, last owner |
| Private `/api/v1` routes | `member-route-matrix` (#1664) | No, forged, expired or ended session; suspended; another member; the owner; storage down |
| Older account routes | `security-authz-routes`, `security-authz-sharing` | Signed out, another member, cross-tenant sharing |
| Client reports, `/api/v2/reports` | `client-book-matrix` (#1680) | Every role, access that ran out, removed, stranger, suspended, no session; storage down |
| Confirmation reuse | `step-up` | Used twice, another action, another target, expired, suspended |

**No sensitive action rests on the page alone.** Staff routes check the
permission on the server and check it again when the change is saved (#1625). The
text a person signs is written by the server.

**Not covered:** the older wallet-keyed routes, which `AUDIT.md` describes.

## Restore (#751)

The restore guard applies roles, credentials, recovery, suspensions, admin flags
and, on #1581, identity links and passkeys again. The exact bucket, binding and
order are in `docs/architecture/recovery.md`. Creating them is decision 9 below.

## The 14 decisions

**Done or no longer needed**

- The review thread on #1581: checked in the code and its test, then resolved.
- CodeQL "Analyze (ruby)": no longer runs. `main` is analysed for JavaScript,
  Python and Actions. No setting was changed.

**For the owner.** Each stays unset and refuses until decided.

1. Passkey host, `PASSKEY_RP_ID` (#238).
2. How long an identity link lasts, `IDENTITY_LINK_LIFETIME_MS`. Suggested: 90 days (#238).
3. How long owner recovery waits (#243).
4. When roles replace the admin flag, `AUTHZ_MODE`, and whether support may suspend an owner (#239).
5. Which admin changes need a confirmation, `STEP_UP_ENFORCE` (#242).
6. Whether an analyst is also a reviewer, and whether a reviewer may assign work to someone else (#232, #235).
7. Alerts of a lapsed plan; alerts above the hourly limit: dropped or sent later; whether switching quiet hours off sends what was held (#227, #228).
8. How long reports are kept, `REPORT_RETENTION_DAYS` (#234).
9. Create and bind `defiscoring-revocation-ledger` (#751). Until then, end every session after a restore.

**Engineering can propose, the owner confirms**

10. The permission for each kind of queue item (#235).
11. Incident outcome codes and severities (#232).
12. Whether the account export may leave out the content of incident reports, as #1480 does now (#232, #234).
13. An absent wallet in the audit log. Proposed: null, because an empty text is a value (#236).

## Issues

None of the 30 is ready to close. Every row in S02N's table still needs a merge,
an owner decision, or evidence from people or devices. What moved:

- **#227:** the call budget is met on #1476.
- **#816:** the listing route and consent per book are on #1638.
- **#1043:** #1529 is on `main`. #1612 is the last merge, then a look at the live site.
- **#117:** a promotion by its own author is refused by person on #1665.
- **#240, #822:** the member side has its matrix on #1664.

## Next

1. `test/run.mjs` lines for `security-config`, `model-people`, `member-route-matrix`, `client-book-matrix`,
   `account-storage-faults`, `staff-storage-faults` and `public-storage-faults` (Session 01 or 03).
2. After #1438 merges, call `decide()` from `worker/lib/purpose-policy.js` in the read, report, partner and assistant handlers (#745).
3. When a route first records a model review, pass the signed-in account's reference to `reviewChange` and `requestPromotion`.
