# Owner lifecycle rehearsal runbook (#243)

This file is the runbook for the owner lifecycle rehearsal and the record of one run against fixtures. The issue asks
for a rehearsal on a non-production environment with synthetic identities. That run has not happened. It needs the
routes, the recovery migration slot, and the waiting-period and step-up-freshness decisions. Until it happens, this
file records the same steps run against the test fixtures. Each step names the suite check that stands in for it.

People are named by role only. Every identity in the run is synthetic: keys come from fixed test seeds, and record
references start with `test-record-`. No real person, wallet, contact or private-record entry appears here or in the
suites.

## Run against fixtures: 2026-12-15

- **Commit:** `0ef3cdb0` on `claude/nice-lamport-y3bjdl-s09-c`, offline, in the node:sqlite D1 shim over the real
  migrations plus the proposed request table, which is migration 0077 since 2026-12-24.
- **Commands:**
  - `node --no-warnings --import ./test/lib/net-guard.mjs test/owner-lifecycle.mjs`: **104/104 passed**
  - `node --no-warnings --import ./test/lib/net-guard.mjs test/restore-guards.mjs`: **31/31 passed**
- **Fixture values, not decisions:**
  - `OWNER_RECOVERY_WAIT_MS` = 3600000 in owner-lifecycle and 60000 in restore-guards;
  - `STEP_UP_FRESHNESS_MS` = 300000.
- **Result:** every step below behaved as the runbook expects. The run proves the contract on fixtures, not that a
  deployed environment meets it.

## Before a real run (non-production environment)

1. Confirm the environment is not production: `AUDIT_ENV` names the rehearsal environment, and its D1 is a fresh
   database or a restored copy, never the production binding.
2. Check that these exist: the recovery migration (slot requested on #200), the `/api/admin/owner/*` and
   `/api/admin/step-up/*` routes, and the recovery audit actions in `audit.js`.
3. Set fixture values for `STEP_UP_FRESHNESS_MS` and `OWNER_RECOVERY_WAIT_MS` in the rehearsal environment only.
   Write them in the result as fixture values. They are not the owner's decisions.
4. Create synthetic principals with throwaway wallets: nominee A, second owner V, beneficiary N, delegate D and a
   bystander X. Set `ADMIN_BOOTSTRAP_ADDRESS` in the rehearsal environment to A's throwaway address.
5. Prepare a synthetic private-record reference for N, for example `test-record-rehearsal-0001`. Keep it in the
   rehearsal notes, not in the repository.

## Steps and expected results

| # | Step | Expected | Fixture check |
| --- | --- | --- | --- |
| 1 | X asks for the bootstrap ceremony | 403 `not_nominated`, audited | owner-lifecycle "a principal who is not nominated is refused" |
| 2 | A completes the ceremony with step-up | 201; one owner; `owner.bootstrap` row with `step_up_json` | "ceremony completes once" |
| 3 | A repeats the ceremony | 409 `already_bootstrapped`, audited | "a second ceremony is refused" |
| 4 | Every path that removes the last owner | 409 `last_owner`, audited | the "path …" checks |
| 5 | Two concurrent revocations of the last two owners | one 200, one 409; exactly one owner left | "two concurrent revocations …" |
| 6 | Revoke D (single role, then all roles) | D's sessions gone (401); D's grants unusable | "revoked principal's old session is gone", "revoke-all …" |
| 7 | With the waiting period unset, N requests recovery | 503 `recovery_waiting_period_unset`; nothing stored | "waiting period unset: a recovery request is refused" |
| 8 | N requests recovery (lost key, subject = current owner) | 201; one notice per privileged principal; notice has no credential | "every active privileged principal is notified", "notice text carries no credential …" |
| 9 | V verifies against the private record; completes early | verified; completion 409 `recovery_waiting`, audited | "REFUSAL before the waiting period ends" |
| 10 | The current owner cancels during the waiting period | cancelled; completing afterwards is refused | "the existing owner cancels during the waiting period" |
| 11 | New request; complete with no verification | 409 `recovery_not_verified` | "REFUSAL with no verification at all, e.g. on an email message alone" |
| 12 | Verify with an email method | 403 `email_only_not_sufficient`, audited | "REFUSAL of an email message as the verification" |
| 13 | Verify with a different record reference | 403 `private_record_mismatch`, audited | "REFUSAL without a matching private-record verification" |
| 14 | V verifies; after the period, V completes with step-up | N is owner; the subject's owner role revoked and sessions ended | "two concurrent completions …", "lost key: the subject's owner assignment is revoked" |
| 15 | Back up D1 before step 14, restore it, run the restore guards | subject revoked again; the cancelled request is not reopened; nothing re-granted | restore-guards "recovery restore: …" |
| 16 | Verify the audit chain | chain verifies; no row holds a signature, raw nonce or record reference | "audit chain verifies …", "completion audited … no record reference" |

## Recording a real run

Add a dated section above "Run against fixtures" with the following:
- the environment name (never production);
- the commit;
- the fixture values used;
- each step's observed status code and the audit row ids. Ids only: no wallet, reference or contact.

Mark any step that differs from "Expected" as a failure and open an issue for it. Security-sensitive findings go to
private triage (see `SECURITY.md`), not here.
