# DFS-20261226-S10: one intelligence branch, checked again

**Claim:** [#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8094635643). **Branch:** `claude/inspiring-turing-x5jzab` (#1418). It contains every commit of #1677 and #1325, and `main` at `541c5be0`. Merge only #1418. Continues `docs/handoffs/2026-12-25/S10B-intelligence-qualification.md`.

Nothing is qualified, admitted, promoted or deployed. No model was run. No issue is closed: each still needs a review by an independent person.

## The reported defects, reproduced

The tests of the finished branch were run on the tools from before the fixes (`9780a692e~1`). 18 of 23 suites fail there, and all pass now. With the tools from just before the second review (`23b44bb66~1`), 7 of 23 fail.

| Defect | Suites that fail on the old tools |
|---|---|
| Held-out answers in the index | `intel-repo-index`, `intel-code-index`. Also by hand: the tools on `main` (policy version 1) index 11 held-out files, answer keys included |
| Missing tasks hide a regression | `intel-longitudinal-eval`, `intel-improvement-cycle`, `intel-curriculum` |
| Weaker settings hide failures | `intel-research-gaps` |
| Reviewer aliases | `intel-qualification`, `intel-promotion`, `intel-improvement-cycle` |
| Approval before the evidence | `intel-promotion` |
| Nested credential files | `intel-sandbox` |
| A run that never started counts as completed | `intel-sandbox`, `intel-patch-verification` |
| Test-only changes count as repairs | `intel-repair-patterns`, `intel-regression-fixtures` |

Of the 12 fixes from the second review, the re-run shows those in `intel-http-provider`, `intel-improvement-cycle`, `intel-repair-patterns`, `intel-repo-index`, `intel-research-gaps`, `intel-root-causes` and `intel-sandbox`. The rest have no test that fails on the older tools, so they were only read: identities with a space in `submit.mjs`, `report_outdated` in `curriculum.mjs`, `tree_paths` in `replay.mjs`, and the message of `cli.mjs symbol`.

## Three more holes, found and fixed

- **Aliases.** `agent@v2` counted as independent of `agent@v1`, and `github:jane` of `jane`. A mock pull request was submitted on such a verification. All comparisons for independence now go through `sameActor`; `sameName` is for binding.
- **Credential files.** The sandbox still showed `id_rsa`, `*.pem`, `*.key`, `credentials.json`, `terraform.tfstate`, `.envrc`, `.ENV` and 12 other names. It now uses the secret-file list of the repository index.
- **Test-only repairs.** A fixture whose fixing commit loosened a test and edited a comment was reproduced. Replay now compares the JavaScript tokens.

## Measured

- **Index** under policy version 5: 4,124 files, 2,431 excluded, 4,782 edges. The build equals a clean build, and the manifest verifies. A store and a manifest made by `main` are refused. All 35,298 symbols were read back with plain git: every blob matches, and 21 names in destructuring that spans lines carry the line of the statement.
- **Lending arithmetic:** 20,000 random positions against a separate calculation in Python fractions: no difference. Four deliberate faults gave 381 to 4,126 differences each.
- **Mutants:** 66 of 66 in `intel-financial-invariants`. Both sides of the merge are kept.
- **Path rule:** 272 of 285 real paths right, 236 with the rule on `main` (45 fixed, 9 broken). Test files 75 of 77, before 64.

## Open

- **Session 09, `tools/intel/lib/admission.mjs` (on `main`):** a reviewer named `x@v2` or `agent:x` approves what `x` submitted. `sameId` there should be `sameActor`. The same goes for `same` in `reviewer-authz.mjs`.
- **Session 01:** runner lines for `intel-http-provider`, `intel-improvement-cycle` and `intel-failure-dossier`. One CI job with `fetch-depth: 0` for `intel-regression-fixtures` (fails at depth 1) and `intel-repair-replay` (skips its rebuild there and says so).
- A pull request without a fixture can still pass the test-only rule by editing a comment: that record holds line counts, not text.
- `.env~` has no path rule in the index, only the content screen. Adding one means policy version 6.
- Two people whose names are equal before the `@` count as one. That is on purpose.
- Owner decisions: unchanged, listed in `docs/handoffs/2026-12-25/S10-local-ai-financial-intelligence.md`.

Not run: a real model, Docker or Podman, real GitHub writes. The HTTP server in the tests holds no model; its results are labelled as mock and refused as evidence.
