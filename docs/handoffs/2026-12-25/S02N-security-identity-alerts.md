# S02N handoff: identity, permissions, alerts and incidents

Session `DFS-20261225-S02N`, 2026-12-25. `main` was at `bab31889`. It continues
`docs/handoffs/2026-12-24/S02N-security-identity-governance.md`. The session
merged nothing into `main`, deployed nothing, changed no setting and closed no
issue. Everything new is off by default or waits for an owner setting.

## Pull requests

Branches start with `claude/wizardly-albattani-44tkze-s02n-`.

**No migration: these can be merged now, in any order, once CI is green.**

| PR | Head | Branch | Issue | What it does |
|---|---|---|---|---|
| #1529 | `bc4f356b` | `1043-account` | #1043, #255 | Account and Settings say when a session has ended |
| #1612 | `e4d89fc9` | `back-private` | #1043 | Back after signing out loads the page again, on every page that reads private data |
| #1542 | `c07c9106` | `role-routes` | #239, #240, #243 | Routes for staff roles and the owner's lifecycle, off |
| #1618 | `5f6bf421` | `wallet-scan` | #757 | Five ways in which the wallet alert scan lost or blocked an alert |
| #1625 | `04405e2f` | `staff-guards` | #239, #240, #242, #243 | Staff permissions, server-written step-up text, restore guard, a second check when a change is saved |
| #1638 | `74c57890` | `consent-panel` | #816 | Members see, give and withdraw their own consents |

**With a migration: wait for the hold on #200.** Then in this order.

| PR | Head | Branch | Issue | Migrations | Contains |
|---|---|---|---|---|---|
| #1476 | `295cbe32` | `subject-alerts` | #227, #228, #721, #757, #811 | 0071, 0075 | #1500, #1533, #1539, #1543, #1612, #1618 |
| #1480 | `5b02745c` | `review-queue` | #232, #235, #225 | 0073 | #1489, #1592, #1600, #1612 |
| #1576 | `83e9c47d` | `owner-recovery` | #243 | 0080 | #1542, #1625 |
| #1581 | `f50b5d58` | `identity-link` | #238 | 0080, 0081 | #1576 |
| #1509 | `55d9b844` | `revocation-writer` | #751 | 0076 | none |

0080 changed on 25 December. It has not been applied anywhere.

**Conflicts.** The branches meet in `docs/contract-index.json`,
`test/fixtures/entry-parity.json` and `worker/lib/account-delete.js` (with #1509
also `account-export.js`). Keep both sides, and record the fixture again with
`node test/entry-parity.mjs --record`.

## Tests

All eleven branches merged together on `bab31889`, in a local container:

- `npm test`: 551 of 551 suites, 38,322 of 38,322 checks.
- Browser suites on that tree (headless Chromium): `s38-ui-fixes` 153/153,
  `admin-identity-a11y` 56/56 with a virtual passkey device,
  `admin-step-up-a11y` 42/42, `alert-inbox-a11y` 48/48,
  `review-queue-a11y` 59/59, `review-incidents-a11y` 72/72.
- On the branch itself: `consent-live-a11y` 27/27, `pro-shell` 219/219.

Suites that `test/run.mjs` does not name, run by hand on their branch:
`subject-alert-scan` 133/133, `review-incidents` 124/124, `review-queue-routes`
83/83, `identity-link` 125/125, `revocation-outbox` 18/18. #1537 or the
integrator registers them.

**Failures that remain.** `role-name-guards` is 30/31 on `main` itself:
`model_validations` has no trigger that refuses a person's name as a role. #1585
adds it. `schema-readiness` can pass its 120 s limit on GitHub; #1596 fixes that.

**Not tested:** real phones, passkey devices, Safari, Firefox, screen readers,
the live site, and any real recipient of an alert.

## New negative cases

- **Every changing admin route**, with the role revoked or the account suspended
  just after the permission check: refused, nothing stored, no outside call
  (`admin-authz`). Without the change, 20 of the 24 cases went through.
- **Permission changes during a workflow:** a step-up confirmation ends with a
  suspension; two people changing one role; two verifiers ending each other's
  links; a passkey from another session; a recovery request that blocks others.
- **After a restore:** suspensions, removed admin flags, earlier role expiry and
  narrower scope are applied again, and never raised.
- **Alerts:** a chain that cannot be read, a read limit, a limit crossed during a
  cooldown, a lost answer, a removed channel, a suspended member, held alerts,
  overlapping runs, a restated figure.
- **Consent:** lost answers, changed wording, another member's receipts, unreadable
  storage.

## Where each issue stands

No issue can be closed yet: each needs a merge, an owner decision or evidence
from people or devices.

| Issue | State | What is missing | Who |
|---|---|---|---|
| #106, #117 | Open epics | Their children | Several |
| #127 | Code met | This session has no access to the alert lists (403). File the advisory, decide on the alerts, handling note | Owner |
| #225 | #1480 | Merge; the walkthrough with a reviewer | Integrator, reviewer |
| #227, #228, #811 | #1476 | Merge; switch on; a channel approved for real recipients | Integrator, owner |
| #721, #810 | #1476 | Merge; tests with people and screen readers | Integrator, owner |
| #232, #235 | #1480 | Merge; decisions 6 to 8 | Integrator, owner |
| #236 | Partly | Decision 9 | Owner |
| #237 | Partly | The private owner record; the check in CI | Owner, integrator |
| #238 | #1581 | Merge; decisions 1 and 2; a real device | Integrator, owner |
| #239 | Code met | Merge #1542 and #1625; decision 4 | Integrator, owner |
| #240 | #1542, #1625, #1581 | Merge; cells for routes that no handler serves yet | Integrator |
| #242 | #1625 | Merge; set the 5-minute window; decision 5; the usability test | Integrator, owner |
| #243 | #1576 | Merge; decision 3; a way to send notices; a rehearsal outside production | Integrator, owner |
| #244 | #1590 checked, 30/30 | Merge #1590; the rehearsals that change something from the console | Integrator, owner |
| #255 | #1529 | Merge; recovery period; a check outside production | Integrator, owner |
| #719 | #1532 (`DFS-20261225-S04`) | Merge; the FX source | Integrator, owner |
| #735 | Prototype met | Participants, devices, screen readers | Owner |
| #745 | Rules met, nothing calls them | #1438 changes the same handlers; #544 and #545 | `DFS-20261225-S08`, owner |
| #751 | #1509 | Merge; decision 12; holds and deadlines | Integrator, owner |
| #757 | #1618, #1476 | Merge; the design frames of the last criterion | Integrator, design |
| #816 | #1638 | Merge; a list of client books for giving a consent per book | Integrator, engineering |
| #818, #819, #822 | Fixtures met or reference only | Source admission; finance role; tenant model, region, reviewer | Owner |
| #1043 | #1529, #1612 | Merge both, look at the live site and at Safari on a phone, then close | Integrator, owner |

## Decisions for the owner

Unset values stay unset, and the code refuses.

1. **Passkey host** (`PASSKEY_RP_ID`), for example the site's own domain (#238).
2. **How long an identity link lasts** (`IDENTITY_LINK_LIFETIME_MS`). Suggested: 90 days (#238).
3. **How long owner recovery waits** (#243). Asked on 24 December: not decided yet.
4. **When roles replace the admin flag** (`AUTHZ_MODE`), and whether the support role may suspend an owner. Today it could (#239).
5. **Which admin changes need a confirmation** (`STEP_UP_ENFORCE`) (#242).
6. **Is an analyst also a reviewer**, and may a reviewer give work to someone else (#232, #235)?
7. **Which permission each queue item needs** (#235).
8. **Outcome codes and severities** for incidents (#232).
9. **How to store an absent wallet** in the audit log: null or empty (#236).
10. **Alerts:** what happens to alerts of a lapsed plan; whether alerts above the hourly limit are dropped, as now, or sent later; whether switching quiet hours off sends what was held (#227, #228).
11. **How long reports are kept** (`REPORT_RETENTION_DAYS`).
12. **Create and bind the bucket** `defiscoring-revocation-ledger` (#751). Until then, end every session after a restore.
13. **The open review thread on #1581.**
14. **CodeQL "Analyze (ruby)"** fails because of a repository setting; the repository has no Ruby.

## Next steps for engineering

1. When the hold is lifted, take `main` into the five branches with migrations and record the fixture again.
2. After #1438 merges, call `decide()` from `worker/lib/purpose-policy.js` in the read, report, partner and assistant handlers (#745).
3. A route that lists a member's client books, so that `consent-live.js` can offer a consent per book (#816).
4. One sweep of the subject alerts can use more database calls than its budget (344 against 100 in the largest fixture). It makes progress on every run; split it before switching it on (#227).
5. When a route first records a model review, compare the signed-in people, not only the roles: `reviewChange` in `worker/lib/model-change.js`.
