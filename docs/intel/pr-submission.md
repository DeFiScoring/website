# Human-approved pull request submission (INT-065, #1133)

**Status: provisional.** Session `DFS-20261219-INT-S22`, audited at `main` `681edb54f7464e1d98710e9273fdd44efe4f5d99`.

| | |
|---|---|
| Code | `tools/intel/github/submit.mjs` (submission, restricted client, audit), `tools/intel/github/mock-github.mjs` (in-memory GitHub for tests) |
| Contract | `tools/intel/contracts/pr-submission.v1.json` (`intel.pr-submission.v1`) |
| Test | `test/intel-pr-submit.mjs` |

**No real GitHub write is made by this change.** There is no transport to GitHub's API; every test runs against the in-memory mock. Connecting a real transport needs three owner actions, listed under "Owner actions" below.

## What the submitter can do

It can open **one draft pull request** from a **new branch under `intel/`** against **`main`** of **`DeFiScoring/website`**. That is all. It has **no merge right**, and no force-push, branch deletion, base-branch write or settings change. These limits are enforced in three places:

1. **Policy** (`checkPolicy`), before anything else.
2. **The restricted client** (`restrictedClient`):
   - Only `getRef`, `createRef`, `createCommit`, `updateRef` and `createPull` exist. Any other property, `mergePull` included, throws `operation_not_allowed`.
   - `createRef` and `updateRef` refuse `main` and anything outside `intel/`.
   - `updateRef` always sends `force: false`.
   - `createPull` always sends `draft: true`.
3. **GitHub itself.** The mock enforces the following rules independently of the client, and the real repository should do the same (see "Owner actions"):
   - token scope (repositories and permissions);
   - branch protection on `main`: no direct push, force update or deletion;
   - fast-forward only;
   - the `workflows` permission is needed for `.github/workflows/`;
   - a submitter token marked `no_merge` cannot merge.

## Submission steps

`submitPullRequest(request, ctx)` returns `{ ok, reason, pull?, commit?, head_created?, failed_step? }`. The request is `{ repository, base, base_sha, head, files: [{ path, content | null }], title, body, patch_digest }`. The steps run in order, and the first refusal stops the submission.

1. **Policy:**
   - the repository and base are allowed, and the head matches `^intel/[a-z0-9][a-z0-9._-]{2,80}$`;
   - no path is denied, at most 50 files and 512 KiB;
   - the title is non-empty and at most 120 characters, without control characters, an `@mention` or a marker that switches CI off (`[skip ci]` and its variants, `skip-checks:`), because it is also the commit message;
   - the body is at most 20,000 characters and has **no `@mention`**, so nobody is notified by the agent. Only the exact name `@example` is allowed.

   Denied paths:
   - `.github/`, `CODEOWNERS`, `.claude/`;
   - `wrangler.json(c)`, `tools/intel/infra/`, `tools/intel/contracts/` (so the submitter cannot edit its own policy);
   - `migrations/`, `SECRETS.md`, `.env*`, `.npmrc`;
   - `package(-lock).json`, `test/run.mjs`, `test/manifest.json`.
2. **Patch:**
   - `patchDigest(request)` (over the repository, base, base commit and each path with its content's SHA-256) must equal `patch_digest`;
   - an `intel.patch-verification.v1` record for that digest must say `verified: true` and `status: passed`, come from the `linux-namespaces` engine, and name this submitter and `base_sha`;
   - the record's own digest must match;
   - neither the verifier nor the author of its test suite may be the submitter. Case does not make a different person, here or for the approver. A name must be plain ASCII, with single spaces at most; with any other name independence cannot be shown, so it is refused.

   The record is sealed with a digest, not signed. The caller must take it from the verifier directly, never from the model or a tool's output. The human signature below is the control that a forged record cannot pass.
3. **Approval:** an `intel.pr-approval.v2` record, checked as follows:
   - it is **signed with Ed25519** by an approver in the registry who has the `pr-approver` role;
   - the approver is not the submitter;
   - it is signed over exactly the repository, base, `base_sha`, head, patch digest and `text_digest`, the digest of the title and body, so neither can change after a person has read them;
   - it is valid for a positive interval of at most 60 minutes, starting at `approved_at` and ending just before `expires_at`. The caller supplies a valid timestamp;
   - it is **single-use**: its id is consumed before any write, so a failure later cannot be replayed.
4. **GitHub:**
   - `main` must still be at `base_sha`;
   - the head branch must not exist (it is never overwritten);
   - then one commit, one branch and one draft pull request are created.

   The pull request body names the approver, the approval id and the patch digest.

   A transport failure records the step that failed, plus the commit SHA and branch creation when the transport acknowledged those operations. Without acknowledgment, the affected operation may require inspection. The caller can inspect the named head before authorizing further work. The original approval stays consumed. Receipts and audit entries retain recognized transport error codes or the generic `transport_error` category.

Every attempt, allowed or refused, is appended to a **hash-chained audit log** (`intel.pr-audit.v1`). Each entry records `seq`, `prev`, the actor, the approver, the approval id, the patch digest, the outcome and the reason. `verifyAudit` detects an entry that was edited, reordered, or removed from the start or the middle. It cannot detect that the last entries are missing: for that, keep the newest hash and the number of entries somewhere else. Token values appear neither in the audit log nor in the mock's call log.

## Reasons

| Reason | Step |
|---|---|
| `submitted` | Success |
| `repository_not_allowed`, `base_not_allowed`, `head_not_allowed`, `head_is_protected`, `path_denied`, `path_invalid`, `too_many_files`, `too_large`, `title_invalid`, `body_invalid`, `no_changes` | Policy |
| `patch_digest_mismatch`, `not_verified`, `verification_digest_mismatch`, `verifier_not_independent` | Patch |
| `approval_missing`, `approval_schema`, `approval_clock_invalid`, `approver_unknown`, `approver_not_authorized`, `approver_is_submitter`, `approval_signature_invalid`, `approval_mismatch`, `approval_expired`, `approval_not_yet_valid`, `approval_reused` | Approval |
| `stale_base`, `head_exists`, `operation_not_allowed`, `github_error` | GitHub and client |
| `token_scope_excessive`, `token_scope_missing` | `checkTokenScope`. A token must hold exactly `contents: write` and `pull_requests: write`, plus read-only metadata. `administration`, `workflows`, `secrets`, `actions`, `environments`, `deployments` or any other write permission is excessive. |

## Mock GitHub tests

The acceptance criterion is that mock GitHub tests reject unauthorized writes and protected-branch changes. The mock is checked to reject each of the following on its own, without the client in front of it:
- a direct push, a force update and a deletion of `main`;
- a branch-protection change by the submitter;
- a merge by the submitter;
- a workflow-file commit without `workflows`;
- writes with a read-only token;
- a token for another repository, and an unknown token.

`submitPullRequest` checks `token_permissions` before it spends the approval or calls GitHub. A token that declares more than it holds still fails at the mock and is audited as `github_error`.

## Owner actions (not done here)

1. **Identity.** Add a `pr-submitter` identity to `intel.identities.v1` (INT-004). The contract's `proposed_identity` suggests a GitHub App installation on this repository with `contents: write` and `pull_requests: write` only. No credential is created by this PR.
2. **Branch protection on `main`.** It must forbid that app from pushing, force-pushing and deleting. Merging stays with humans through the existing required checks.
3. **Approver registry.** List the humans who may approve, with their Ed25519 public keys, and say where approvals are produced (for example a local CLI on the reviewer's machine). Private keys are never held by the agent.
4. **A real transport.** Write it after (1) to (3), and test it against the same assertions as the mock.

## Limitations

- **The patch is a set of whole-file contents.** Applying an INT-063 diff format is the verifier's job, and only its verified digest is trusted here.
- **Approval freshness uses the caller's clock.**
- **The used-approval set and the audit log are in memory.** The caller must persist both, and a lost used-set would allow a replay within the 60-minute window.
- **The mock checks the rules this repository depends on.** It is not GitHub; rulesets and required reviews are out of its scope.
- **Not wired into CI.** The suite is a manifest `deferred` entry.
