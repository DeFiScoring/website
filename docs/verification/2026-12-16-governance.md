# Governance batch verification, 2026-12-16

**Scope:** #236–#240, #242–#244, #255 and #744–#752. Verified by S14 with test identities and fixture-only data.

**Bases:**
- `main` @ `580e24bb`.
- Carrier PR #359 @ `c0bdeeca`, merged locally with that `main`. The merge was not pushed. Conflicts in `test/run.mjs`, `docs/contract-index.json` and `docs/ops/enrollment-rehearsal.md` were resolved locally for the run only.
- #875 @ `60e89387`, #895 @ `312dcdcb` and #899 @ `2dd70ba4`, each merged locally with `main`.

**Data and environment:**
- Every key, principal and value is synthetic.
- No record names, addresses or contacts a real person.
- No production setting, secret, DNS record, billing setting or provider was touched.

The record has two kinds of evidence:
1. The authors' suites, run again at those heads.
2. Independent probes, `scripts/verification/governance-probes.mjs`, written apart from those suites. They check load-bearing acceptance statements directly against the modules and the database guards.

To reproduce the probes:

```bash
node scripts/verification/governance-probes.mjs --root <checkout>
```

A probe whose module is missing reports **not run**, never pass. On `main` alone, every probe that needs #359 reports not run.

## Results by task

| # | Issue | Where the work is | Verdict |
|---|---|---|---|
| 1 | #236 audit | `main` (#357, migration 0028); the null-actor fix is in #359 | **Verified on main** for actor, scope, action, before/after, reason, request id, outcome and timestamp. Open items are in the gap list below. |
| 2 | #237 identity hygiene | `main` (policy, check, suite); #359 (`docs/CONTRIBUTING.md`, `docs/process/*` templates) | **Verified for repository artifacts and public issues.** The required-CI step and the private record are open. |
| 3 | #238 identity binding | #359 (`identity-link.js`, `authz-identity-fields`) | **Email grants nothing: verified.** The binding is option-neutral and refuses to link until the owner records the option. One defect found (gap list). |
| 4 | #239–#240 roles and matrix | #359 (`permissions.js`, `roles.js`, `admin-authz` 835 cells) | **Verified**, fixture-level. |
| 5 | #242 step-up | #359 (`step-up.js`, migration `0030`) | **Verified**: all five classes, plus recovery and identity-link activation. |
| 6 | #243 owner lifecycle | #359 (`owner.js`, migration `0031`, runbook) | **Verified**: last-owner guard at the database, revocation and recovery refusals. |
| 7 | #244 history views | #359 (`*-read.js` handlers, `admin-*-view.js` renderers) | **Built, not mounted.** No admin page loads the three renderers, so the desktop and 390 px keyboard acceptance cannot run. |
| 8 | #255 accounts | `main` (#686, #651); #840 merged into #686's branch after #686 landed, so its unlink, sign-out-all and deletion work is recovered by #875 (open) | **Verified** in the browser on `main`, plus the #875 suites. Staging Google and real email delivery are owner-only. |
| 9 | #744–#747 | #744: **this branch**. #745: #895. #746, #747: `main` | **#744 completed here** (below). #745–#747 verified at their heads. |
| 10 | #748–#752 | #748: #899. #749, #750: `main`. #751, #752: not built | #748–#750 **verified**. **#751 and #752 blocked** (below). |

## Suites re-run

### At #359 merged with `main` (24 suites, all pass)

| Suite | Result |
|---|---|
| admin-audit | 115/115 |
| roles | 177/177 |
| admin-authz | 835/835 |
| step-up | 91/91 |
| owner-lifecycle | 104/104 |
| authz-identity-fields | 36/36 |
| identity-hygiene | 38/38 |
| roles-restore | 18/18 |
| admin-universe-view | 47/47 |
| admin-models-view | 38/38 |
| admin-incidents-view | 35/35 |
| admin-session | 41/41 |
| restore-guards | 32/32 |
| restore-rehearsal | 23/23 |
| node-ops-payloads | 41/41 |
| admin-nodes-view | 91/91 |
| failover-rehearsal | 27/27 |
| admin-acceptance-s08 | 28/28 |
| admin-stack-upgrade | 28/28 |
| account-matrix | 165/165 |
| account-export | 21/21 |
| account-migration | 1/1 |
| auth-email | 1/1 |
| auth-google | 1/1 |

### On `main` @ `580e24bb`

| Suite | Result |
|---|---|
| admin-audit | 88/88 |
| account-matrix | 165/165 |
| account-export | 21/21 |
| account-migration | 1/1 |
| auth-email | 1/1 |
| auth-google | 1/1 |
| history-selectors | 38/38 |
| economic-admission | 39/39 |
| lookthrough-graph | 39/39 |
| correction-cases | 45/45 |
| licence-register | 45/45 |

### Browser, on `main`

The site was built with `node scripts/build-site.mjs` into `dist/`.

| Suite | Result |
|---|---|
| `onboarding-a11y.cjs` | 67/67, including the account-login run below |
| `google-signin-e2e.cjs --site dist` | 27/27, every Google call stubbed, 15 outbound requests refused |

The account-login run inside `onboarding-a11y.cjs` covered:
- email retry;
- the walletless session and logout;
- Google return;
- research return;
- blocked external and look-alike returns;
- unavailable providers;
- provider-selected wallet sign-in.

### Other PR heads

| PR | Suite | Result |
|---|---|---|
| #875 | account-matrix (unlink, sign-out-all, complete deletion) | 315/315 |
| #875 | account-export, account-migration, auth-email, auth-google, account-login-ui | pass |
| #895 | purpose-policy | 62/62 |
| #899 | outcome-cohort | 40/40 |

## Independent probes

| Checkout | Pass | Fail | Not run |
|---|---|---|---|
| #359 merged with `main` | 67 | **1** | 0 |
| `main` | 14 | 0 | 9 (each needs #359 modules) |

Load-bearing statements each probe checked:

- **#236**
  - A built row carries every contract field.
  - A fake credential in before/after is stored only as `redacted:<hash>`.
  - All critical actions refuse an empty reason (22 at #359).
  - An unclassified action and an actor-less row are refused.
  - With the audit insert forced to fail, the paired mutation is rolled back and the call returns `audit_unavailable`.
  - The chain verifies, and detects an edited and a deleted row.
  - The store refuses UPDATE and DELETE.
- **#238**
  - Across all 40 actions, changing a principal's email changes no decision.
  - A principal sharing an owner's email is granted nothing.
  - The five authorization modules read no email, display name, alert channel or lead.
  - Each link state is refused with its stable code.
  - No link can be created before the owner records the option.
  - Activation needs a step-up grant and a second party.
- **#239**
  - The auditor can perform none of 29 mutating actions.
  - Each named separation (analyst, infrastructure operator, publisher, steward) holds.
  - Unknown action, expired assignment, scope mismatch and self-promotion are each denied.
  - The legacy flag grants nothing in `roles` mode.
- **#240:** every `/api/admin` route literal in `worker/index.js` appears in `admin-authz`.
- **#242**
  - The policy lists all 40 permissions.
  - Credentials, routing, model promotion and rollback, overrides, role grants and revocations, and recovery all require step-up.
  - It fails closed with no freshness window or no method.
  - A grant is refused for a wrong signer, another action, an altered payload, another principal, after its window, and on replay.
  - The database refuses a second consumption and a rewritten binding.
  - The audit record holds no signature.
- **#243**
  - The last durable owner cannot be revoked, deleted, suspended, scoped or user-deleted. An expiring owner does not count.
  - One batch revoking both owners is rolled back.
  - Bootstrap is once per environment, and its record cannot be erased.
- **#244**
  - The nodes section offers no action.
  - The auditor's console view has no actions.
  - The three history handlers contain no write statement.

**#237, issues scan.** All 376 open issues (titles and bodies) were scanned with `scanLines` from `scripts/identity-hygiene-check.mjs` and the public allowlist:
- **0** email addresses outside reserved example domains.
- **0** EVM addresses.
- **0** internal hostnames.

A planted synthetic value was detected, so the zero is meaningful. The scan cannot recognise a personal name; that part stays with the designated owner's private review. No matched value was printed or recorded.

## Gaps found

1. **#238 (defect, in #359).** `identity-link.js` returns audit objects with actions `identity.link_propose`, `identity.link_activate`, `identity.link_expire`, `identity.link_suspend` and `identity.link_revoke`. `worker/lib/audit.js` `ACTIONS` classifies none of them.
   - `buildAuditRow` therefore throws `unknown_action`.
   - The #238 acceptance "link activation, expiry and revocation each produce a durable audit row" cannot be met until those five actions are classified (critical; fields `status`, `option`, `method_class`, `expires_at`, `step_up`).
   - Reported on #200 for S09. I did not edit #359.
2. **#244 (in #359).** `assets/js/admin-{universe,models,incidents}-view.js` are not loaded by any page in `admin/`.
   - The read handlers are unrouted.
   - The "desktop and 390 px keyboard-only" acceptance therefore has no surface to run on.
   - Remaining steps: S03 wires `/api/admin/{universe,models,incidents}`; S09 mounts the renderers in the console; then a keyboard check at 1440 and 390 px.
3. **#237.**
   - The hygiene check runs in required CI only as its own test suite (`identity-hygiene` in `test/run.mjs`). No workflow step runs `scripts/identity-hygiene-check.mjs` over a PR's added lines.
   - `.github/pull_request_template.md` on `main` does not state the rule. #359 carries the text in `docs/process/` for S03 to copy.
4. **#236.** `POST /api/account/retention/run` (shared secret, no actor) is still routed in `worker/index.js` on `main`. `docs/admin-audit.md` records the decision to retire it, but the edit is S03's.
5. **#240.** Only the 8 admin route literals already on `main` are routed. The roles, step-up, owner, credentials and node routes wait for S03, so their route-level cells run through handlers, not the router.

## #744 completed on this branch

| Item | Detail |
|---|---|
| Evaluator | `worker/lib/field-permissions.js` |
| Contract | `docs/data-contracts/field-permissions.md` |
| Tests | `test/field-permissions.mjs` **236/236**; `test/field-permissions-ui.cjs` **21/21** (Chromium; 390, 320, 1440) |
| Mutation checks | each of six (subtotal always full; register class ignored; no re-check at render; synthetic counted in production; exit keeps raw; derivative path dropped) turns the suite red |
| Matrix | `docs/data-contracts/field-permissions-matrix.json` (redacted, generated, drift-checked) |
| Frames | `prototype/744/permissions-step.html` |

Owner items:
- the actual terms per register licence (all 10 pending owner review);
- the migration slot for `test/fixtures/field-permissions/proposed-field-policies.sql`;
- wiring into the Pro composer (#774–#782 branch, not on main).

## Blocked

- **#751.** Revoked links and restricted reports after replay and restore. Waiting on:
  - #745 (#895, open);
  - #359's `restore-guards` and `roles-restore`;
  - #531's data-class recovery objectives (open).

  Available now and reusable by #751:
  - #744's revocation re-check between enqueue and render;
  - #744's source-exit reconciliation;
  - #895's purpose suspension;
  - #359's restore guard for revocations, which re-applies revocations from the audit log.
- **#752.** The challenge and blind-review journey UI. Waiting on:
  - #751;
  - Claude Design frames with screen-reader evidence.

  #750's library (on main) supplies the states.

## Owner-only

- **#236:**
  - Approve the retirement of the shared-secret route.
  - Allocate a migration slot for the nullable actor wallet (S03).
- **#237:**
  - Create the private owner identity record and attest to it on the issue, with content only as the issue allows.
  - Privately review any pre-existing matches.
- **#238:**
  - Choose the identity option (passkey, second signer, external provider) and the link lifetime.
  - Have the design reviewed.
- **#239:**
  - Make the initial role mapping.
  - Perform the `AUTHZ_MODE` cut-over.
- **#242:**
  - Set the freshness window.
  - Enable `STEP_UP_ENFORCE` per class.
- **#243:**
  - Set the recovery waiting period and the break-glass policy.
  - Perform the real bootstrap ceremony.
- **#255:**
  - Verify Google configuration and real email delivery in an authorized staging environment.
- **#744:**
  - Record the actual terms and their private decision records for each register licence.
- **#745:** Answer the jurisdiction and product questions for #544 and #545.
- **#747:** Decide the owner-operated-node and hosted-RPC prerequisites.
- **#748:** Name the two qualified reviewers.
