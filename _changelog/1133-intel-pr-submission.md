## Unreleased — Human-approved pull request submission (#1133)

- `tools/intel/github/submit.mjs` opens one draft pull request from a new `intel/` branch, and only for a patch whose digest an independent verifier passed. A registered human approver must sign it with Ed25519 over the exact repository, base commit, head and patch. Approvals expire within an hour and are single-use.
- The client has no merge, force-push, delete or settings operation and never writes `main`. CI workflows, migrations, secrets, packages and the policy file itself are denied paths. Every attempt is recorded in a hash-chained audit log.
- Tests run against an in-memory GitHub that rejects unauthorized writes and protected-branch changes on its own side. No real GitHub write is made, and the identity, branch protection and approver keys are owner actions.
- Approval and clock times must be real UTC timestamps; anything else is refused.
- The approval signature (now `intel.pr-approval.v2`) also covers the title and body. The verification record must come from the real sandbox and name the submitter and base commit. Titles cannot mention people or switch CI off. The names of the verifier and approver are compared ignoring case.
- The list of files a pull request may not touch ignores letter case. `.GitHub/workflows` is the same folder as `.github/workflows` on macOS and Windows.
- A file put in place of a protected folder, a mention of a team, and a branch name that leaves `intel/` again are refused. The request is copied before it is checked, so what was approved is what is sent.
- The author of the test suite is checked for independence as well, under other spellings of the name too.
- Names made of several words are accepted and compared.
- A verifier or approver that is the submitter in another version or under a service prefix is refused. The verification must still name the submitter exactly, apart from case.
- A submission is refused, before its approval is used, when the token can do more than the policy lists or its permissions are not stated.
