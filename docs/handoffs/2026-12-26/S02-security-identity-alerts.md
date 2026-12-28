# S02 handoff: security, identity, authorization and alert delivery, 26 December 2026

Session `DFS-20261226-S02`. It continues `../2026-12-25/S02B-overnight-security.md`.
Nothing was deployed, no setting was changed and no issue was closed. The merges are listed
in the update below.

## Update, end of the day (`main` at `d740b7258`)

This part replaces the tables and "Next" below where they differ.

- **Merged on the owner's word:** #1590, #1612, #1618, #1625, #1638, #1654, #1664, #1683, and #1642.
  #1703 was merged into the branch of #1690.
- **Merged into other branches:** #1600 is inside #1480; #1539 and #1543 are inside #1476. No commit was lost.
- **New, #1745 (draft, no migration):** the purpose policy decides every customer read on the
  `/v2` channels from #1438. They are not deployed. `purpose-gate` 48/48.
- **`main` merged in, related suites pass:** #1476, #1480, #1509, #1576, #1581, #1665.
  #1476, #1480 and #1509 carry the same limit entry for `worker/index.js`, so their order is free.
- **The migration hold on #200 stands.** The six branches above carry migrations, so their
  `CI verdict` is red on purpose. #1476 was marked ready by the owner's account; Session 01
  asks for it to be a draft again.

**Next**

1. Owner: keep or end the migration hold.
2. #1745 needs no migration. Its runner line goes through #200.
3. After the hold: #1689, #1690, then #1509, #1480, #1665, #1576, #1581 and #1476.
4. After a verified deployment: look at the live site for #1043.
5. #745 still needs a production store of authorizations, the site's own member pages, the
   retention figures, and the decisions under #544 and #545.
6. #1730: the owner says where the private record is and how fixes are published.

The runner lines for `security-config`, `member-route-matrix` and `account-storage-faults` are in #1736.

## Pull requests

| PR | What changed today | State |
|---|---|---|
| #1654 | A setting that is only spaces, `0` or `false` is refused too; `STEP_UP_ENFORCE` that names no class enforces every class | Green, ready |
| #1664 | Row for `lookthrough/runs`; snapshot jobs and member-change reversion are tested on records made through the routes. 414/414 | Green, ready |
| #1612, #1618, #1625, #1638, #1683, #1590 | Nothing. No conflict with `main` | Green, ready |
| #1665 | `main` merged in. A version with a recorded author becomes active only through `promote()`. Session 05 closed two more ways: the validation names the recorded author, and after the cutover an author is required | Migration 0088 |
| #1480 | `main` merged in, with its look-through and scenario reports. Monitoring breaches can be acted on in the queue (`model.propose`) | Migration 0073 |
| #1576 | `main` merged in | Migration 0080 |
| #1581 | `main` and #1654 merged in: the identity link and the refusal of an unknown `AUTHZ_MODE` now work together | Migrations 0080, 0081 |
| #1509 | `main` merged in. Without the bucket nothing is queued and no job runs | Migration 0076 |
| #1703 (new, draft) | Fixes from the review of #1690, with #1618 inside. Base: the branch of #1690 | After #1689 and #1690 |
| #1600 | Fully inside #1480, no commit of its own | Can be closed |

**Merge order.** Now, in any order: #1612, #1618, #1625, #1638, #1654, #1664, #1683, #1590.
Then #1689, #1690, #1703. After the migration hold on #200: #1509, #1480, #1665 (with
#1585), #1576, #1581, and last #1476.

**#1476 with #1539 and #1543.** The branch `claude/wizardly-albattani-44tkze-s02d-alerts-all`
holds them together with #1690, #1618, #1703 and `main` at `541c5be0`, all conflicts resolved.

## Tests

- Alert branches: 22 suites on #1703, 24 on the combination, all pass. Browser:
  `alert-channels-ui` 238/238 on both, `s38-ui-fixes` 334/334 and `alert-inbox-a11y`
  48/48 on the combination.
- One run of all 588 suites outside the browser, on the alert combination before the
  last merges of `main`. Two failures came from this work (a fixture without content,
  the line limit of `worker/index.js`) and are fixed. `api-keys` and `sanctions` fail
  when run alone because they need the runner's offline fixture; `sanctions` does the
  same on `main`. `role-name-guards` waits for #1585. `intel-negative-knowledge`
  fails on `main` in the same way (95/100, deferred, Session 10), `migration-readiness-scenarios` is a tool that needs an
  argument, `build-isolation` passes alone 20/20, `risk-pro-prototype` passes on `main`.
- Privacy in the browser (#1612, #1638, #1683 and the other pull requests without a migration, together): sign-out, an expired session,
  Back and an account change in another tab leave nothing of the earlier person.
  `s38-ui-fixes` 161/161, `account-login-ui` passes, `states-a11y` 231/231,
  `consent-live-a11y` 36/36. `pro-shell` passes on `main` at `541c5be0`.
- Identity: `admin-identity-a11y` 56/56, `admin-step-up-a11y` 42/42, and the permission suites.
- Review queue: `review-queue-a11y` 59/59, `review-incidents-a11y` 72/72.

**Not tested:** a real mailbox, chat, endpoint, phone, passkey device or screen reader,
the live site, a real restore.

## Open for the owner

The numbered list on #547 has these. Numbers are from there.

- 14 to 17: passkey host, link lifetime, recovery wait, role rollout.
- 18: which admin changes need a second confirmation. **How long it counts is decided: 5 minutes.**
- 19, 20: who acts on which queue item, incident codes, export of incident content.
- 25: alerts of a lapsed plan, the hourly limit, the end of quiet hours.
- 28: how long reports are kept.
- 13: the revocation bucket. After a restore, end every session until it exists.
- **New:** `docs/decisions/privacy-alert-destinations-2026-12-26.md`, before #1690 goes live.

Each stays unset, and the code refuses until it is set.

## Issues

- **#1043** stays open: it needs #1612 on `main` and a look at the live site.
- **#816** and the purpose policy wait for #1438, which is not merged. `decide()` in the
  read, report, partner and assistant routes is not started.
- **#244:** the console stays read-only by owner decision, so its rehearsals of changing
  actions can't be done there.
- **#238 with #1665:** once 0081 is in, `personRef()` should take the linked person and not the
  account, before the first real registration. Rows written earlier would not match.
- Epics #106, #117, #127 stay open with their children.

## Next

1. After the merges: runner lines for `security-config`, `member-route-matrix`,
   `account-storage-faults` (Session 01).
2. After the hold: merge the prepared alert branch into #1476.
3. After #1438: connect the purpose policy.
4. Look at the live site for #1043 once #1612 is deployed.
