# S02N handoff: security, identity and governance

Session `DFS-20261223-S02N`, 2026-12-24, second edition. Checked against `main`
at `bb2d4cc4`. `main` is now `9b20e547` (#1400 moved the route handlers, #1373, #1408,
#1444). Every branch below merges cleanly with it.
It continues `docs/handoffs/2026-12-23/S02-security-identity-governance.md`
(#1444). The session merged, deployed and approved nothing, and closed no
issue. Everything new is off by default or waits for an owner setting. Open
findings about current access control are not listed here; they go through
private vulnerability reporting.

## Pull requests

Branches start with `claude/wizardly-albattani-44tkze-s02n-`.

| PR | Head | Branch | Issue | What it adds | Migration |
|---|---|---|---|---|---|
| #1475 | `1ce63190` | `1043-recovery` | #1043 | Pages recover after signing in again; the Alerts forms open; the welcome dialog keeps focus | none |
| #1476 | `29e3002b` | `subject-alerts` | #227, #228, #811 | Alert rules on assets, watchlists and portfolios: durable claim, grouping, escalation, correction | 0071 |
| #1500 | `cf628550` | `alert-inbox` | #721, #228, #811 | Alert inbox, acknowledgement, quiet hours. **Stacked on #1476** | 0075 |
| #1480 | `80de16ee` | `review-queue` | #235 | Research review queue routes and page | none |
| #1489 | `e3d9b6e3` | `incidents` | #232 | Reviewer incidents, and takeover from someone who lost access. **Stacked on #1480** | 0073 |
| #1494 | `d83aaf45` | `console-history` | #244, #241 | Routes and pages for the read-only console | none |
| #1504 | `6fbc90f4` | `console-step-up` | #242 | Confirm a console change with a wallet signature | none |
| #1509 | `f0b93d50` | `revocation-writer` | #751, #531 | Queues each revocation for the R2 ledger | 0076 |
| #1515 | `52f6d21a` | `alert-reconcile` | #757 | A stopped scan no longer silences a rule; staff record whether an unconfirmed alert arrived | none |
| #1529 | `e20e594e` | `1043-account` | #1043, #255 | Settings and Account say when a session has ended; two Settings buttons work again | none |
| #1542 | `efb45659` | `role-routes` | #239, #240, #243 | Routes for roles and the owner's lifecycle, off by default. **Stacked on #1504** | none |
| #1576 | `553b6f9d` | `owner-recovery` | #243 | Recovery request table and notices. **Stacked on #1542** | 0080 |
| #1581 | `abd6d54e` | `identity-link` | #238 | Passkey link for staff, the 403 and a console section, off by default. **Stacked on #1576** | 0081 |

**Merge order.** #1579 (another session), #1475, #1529, #1476, #1500, #1480, #1489, #1494, #1504, #1542,
#1576, #1581, #1509, #1515. Only the three stacks need their order. Apply each
migration before the deploy that uses it. Migration slots come from
session 03 on #200; the next free one is 0082.

**`main` is red again.** `entry-parity` and `worker-schema-compat` fail since
#1400, #1373 and #1408 met. #1579, by another session, fixes both; #1580 was a
duplicate and is closed.

**Rules that came with #1400.** A new route needs a row in
`docs/worker-routes.json`, and new lines in `worker/index.js` need an entry in
`docs/worker-entry-ratchet.json`. The branches above carry one identical entry
(1,099 lines) so that they merge in any order. A new account table changes the
export or deletion answer: run `node test/entry-parity.mjs --record` and check
that only the new table names differ. After each merge that touches
`test/fixtures/entry-parity.json`, record it again instead of merging by hand.

#1513 fixed the expired date. #1456, #1468 and #1517
are merged too.

**Integrator requests** are on #200 (comments 8014588589 and 8015440052). The
new suites are `deferred` in `test/manifest.json` until `test/run.mjs` names them.

**All together, first edition, now out of date.** It does not contain #1529, #1542 or `owner-recovery`. Branch `claude/wizardly-albattani-44tkze-s02n-combined`
(`cf76dcea`, no pull request) merges #1513 and the nine above into `main` at
`aed0ebd7`. Its full `npm test` passed 543 of 546 suites; the other three fail
because of the container (see below). The six browser suites and five deferred
suites passed too. Use it to copy the conflict resolutions: keep both sides in
`docs/contract-index.json`, `worker/index.js`, `assets/css/admin.css` and
`worker/lib/account-delete.js`, and merge by hand in `test/admin-audit.mjs`,
`test/site-build.mjs`, `test/api-legacy-shapes.mjs` and
`assets/js/dashboard-alerts.js`.

## Tests, as run in this session

Node suites: `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/<name>.mjs`.
Browser suites: `SITE_OUT=<new folder> node scripts/build-site.mjs`, then
`SITE_DIR=<that folder> node test/<name>.cjs`.

| PR | Focused suites | Full `npm test` |
|---|---|---|
| #1475 | `s38-ui-fixes` 138/138, `onboarding-a11y` 91/91 | 442 of 443 suites, before `52de2656` |
| #1476 | `subject-alert-scan` 86/86 | 441 of 443 suites; `error-exposure` is fixed and passes |
| #1500 | `subject-alert-scan` 99/99, `alert-inbox-a11y` 48/48, `account-matrix` 328/328 | 439 of 443 suites |
| #1480 | `review-queue-routes` 66/66, `review-queue-a11y` 59/59 | 543 of 546 suites; its two real failures are fixed and pass |
| #1489 | `review-queue-routes` 83/83, `review-incidents` 92/92, `admin-authz` 835/835 | 545 of 546 suites |
| #1494 | `admin-console-read` 28/28, `admin-audit` 127/127, `roles` 178/178 | 541 of 546 suites; its two real failures are fixed and pass |
| #1504 | `admin-step-up-a11y` 42/42, `admin-authz` 854/854, `step-up` 91/91 | 542 of 546 suites |
| #1509 | `revocation-outbox` 18/18, `migrations-order`, `restore-rehearsal` 52/52, `workerd-runtime` 88/88 | not run |
| #1515 | `alert-claim-cron` 49/49, `admin-audit` 140/140, `admin-authz` 876/876, `admin-session` 47/47 | 542 of 546 suites |
| #1529 | `onboarding-a11y` 103/103, `security-authz-identity` 90/90 | 542 of 546 suites; its one real failure is fixed and passes |
| #1542 | `admin-authz` 1,135/1,135, `roles` 177/177 | 543 of 546 suites; only the container failures |
| #1576 | `owner-lifecycle` 115/115, `admin-authz` 1,149/1,149, `restore-guards` 32/32 | 543 of 546 suites; only the container failures. Run before the slot number changed; the suites it touches were run again |
| #1581 | `identity-link` 120/120, `admin-identity-a11y` 52/52 (virtual device), `admin-authz` 1,326/1,326, `authz-identity-fields` 37/37 | 545 of 550 suites; its two real failures are fixed and pass |

**Session ended, every page (#1043).** Every page of the built site was opened with
the API answering 401, 403 and 503: 576 page loads with default settings, 576
with all previews on. None showed a refusal as empty data. The two pages that
were wrong about the session are fixed in #1529.

On `main` at `bb2d4cc4`: `owner-lifecycle` 111/111, `roles` 177/177, `admin-authz`
835/835, `step-up` 91/91, `admin-audit` 127/127, `admin-session` 44/44,
`restore-guards` 32/32, `account-matrix` 328/328, `security-authz-routes` 138/138.

`release-evidence` is one of the failures in the runs of #1500, #1504 and #1515.
Failures that belong to the container, not to the changes: `risk-pro-prototype`
(linked `node_modules`), `browser-env` and `crypto-known-answers` (older
installed packages). `worker-schema-compat` fails three checks with and without
these changes.

## Where each issue stands

| Issue | State | What is missing | Who |
|---|---|---|---|
| #1043 | #1397 and #1459 merged; #1475 and #1529 open | Merge both, look at the pages on the live site, then close | Integrator |
| #106, #117 | Open epics | Their children | Several |
| #127 | Code met: both findings are fixed on `main` | File the advisory, alert dispositions, handling note, a date for S39-F3 | Owner |
| #225 | Journey design | Not changed by this session | Design, reviewer |
| #227, #228, #811 | #1476, #1500 | Merge; switch on; a delivery channel approved for real recipients | Integrator, owner |
| #721 | #1500 | Merge; tests with people and assistive technology | Integrator, owner |
| #232, #235 | #1489, #1480 | Merge; the decisions below | Integrator, owner |
| #236 | Partly | How to store an absent wallet: decision packet in its comment 8014581628 | Owner |
| #237 | Partly | Private owner record; the check in CI | Owner, integrator |
| #239 | Code met | Cut-over: `AUTHZ_MODE` and the role mapping | Owner |
| #240 | #1504, #1542 | Merge. The identity cell needs #238; node and credential routes belong to #214 and #210 | Integrator, owner |
| #238 | Reopened by the owner. Passkey chosen; link, routes, 403 and console section are built | Merge #1581; set the link lifetime and the passkey host; try a real device | Integrator, owner |
| #243 | Reopened by the owner. #1542, #1576 | Merge both; waiting period; a way to send notices; a rehearsal outside production | Owner, integrator |
| #242 | #1504 | Merge; set the 5-minute window; which actions (`STEP_UP_ENFORCE`); the usability test; a second method (#238) | Integrator, owner |
| #244 | #1494 | Merge; see "For the next engineer" | Integrator |
| #255 | Partly | Recovery period, staging check | Owner |
| #719 | Design boards merged (#993) | "What changed since you last looked" in the product; FX source | Engineering, owner |
| #735, #810 | Prototype met | Participants, devices, screen readers | Owner |
| #745 | Rules met, nothing calls them | #1438 changes the same handlers; #544 and #545 | Owner, then engineering |
| #751 | #1509 | Merge; create and bind the ledger bucket; holds and deadlines | Owner |
| #757 | #906 merged; #1515 open | Merge; the design frames of the last criterion | Integrator, design |
| #816 | Fixtures met; storage in #1467 | Connect the workspace screens | Engineering |
| #818, #819, #822 | Fixtures met or reference only | Source admission; finance role; tenant model, region, reviewer | Owner |

## Decisions for the owner

1. Is an analyst also a reviewer, and may a reviewer assign work to someone else? Today: only to themselves (#232, #235).
2. Which incident severities exist, and which permission does each queue item need (#232, #235)?
3. When do roles replace the admin flag: `AUTHZ_MODE` (#239)?
4. Which actions need a wallet confirmation, and what do staff without a wallet use (#242, #238)?
5. How long does customer account recovery wait (#255), and how long does owner recovery wait (#243)?
6. Create the bucket `defiscoring-revocation-ledger` (#751). Until it is bound, end every session after a restore.
7. Which purposes are allowed for identity links (#544, #545)?
8. Who validates models (#1368)?
9. How long does a verified identity link last before the person is checked again (#238)?

**Answered on 2026-12-24:** #238 and #243 are reopened; a passkey is the way a person with admin power is verified; the step-up window starts at 5 minutes, to be checked in the usability test. The owner recovery wait is still undecided.

Nothing was guessed. Unset values stay unset and the code refuses.

## For the next engineer

1. Watch CI on the pull requests above and fix what fails. A failed `Tests result`
   that says `cancelled cancelled` is an older run that a newer push replaced.
2. When a route first records a model review, it must compare the signed-in
   people, not only the roles. `reviewChange` in `worker/lib/model-change.js`
   compares roles, so one person with two roles would pass. No route calls it today.
3. After #1438 merges, call `decide()` from `worker/lib/purpose-policy.js` in the
   read, report, partner and assistant handlers, and run its fixture through each.
4. When the ledger bucket is bound, add the job to `JOB_CATALOG`
   (`docs/architecture/recovery.md`, "R2 revocation ledger binding").
