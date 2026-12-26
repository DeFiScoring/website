# DFS-20261225-S10: local AI, financial intelligence and specialist qualification

**Claim:** [#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8073302851). **Branch:** `claude/inspiring-turing-x5jzab` (#1418), with `main` at `bab31889` merged in. Continues `docs/handoffs/2026-12-23/S10N-local-ai-qualification.md`.

Nothing is qualified, admitted, merged or deployed. No model was downloaded or run. All data is synthetic.

## Pull requests

| PR | State | Do |
|---|---|---|
| #1418 | Contains every commit of #1325, and tonight's work | Review and merge |
| #1325 | Nothing of its own left | Close after #1418 merges |
| #1282 | Every commit reached `main` through #1414 | Close |

## Done tonight

- **A local HTTP runtime (#1117).** `tools/intel/runtime/http-provider.mjs` talks to a model server on the same machine. It was tested against a real child process over TCP, over a Unix socket and inside the sandbox with no network. That server speaks the protocol and holds no model.
- **The improvement cycle as a checked record (#1135, #1136).** `tools/intel/eval/cycle.mjs` recomputes each step from the originals: gap, evaluation, correction, independent tests, measurement, and whether the gap closed. It does not promote anything; that stays with the promotion rules.
- **Review fixes.** Three review agents of this session tried to break the code. They are **not** the independent review the issues ask for. Each finding was reproduced, fixed and given a test. The changelog notes list them.

The serious findings:

| Issue | Before |
|---|---|
| #1129 | A file left open by the caller's own parent could be read and written from inside the sandbox |
| #1129 | A command that never started was reported as a completed run; a run outlived its deadline if the caller was killed |
| #1137 | A learner that errored on 80 of 100 tasks could count as having mastered the skill |
| #1135 | Taking the broken tasks out of the next cohort turned a regression into an improvement, with no trace |
| #1136 | A later mock report hid a measured regression |
| #1121, #1122 | A late answer from a runtime that blocked the thread counted as on time |
| #1116 | A role or hash inside a list passed the checks for independence and duplicates; an empty calibration counted as executed |
| #1125 | A misspelt `previous_finalized` switched off the finality check without notice |
| #1106, #1108 | A failure that came back after its cause was confirmed could be left out; a fixture could claim a repair that was already there |
| #1107 | A change to comments only could count as a repair |
| #1130 | The held-out answers of the specialist suites were in the index |

## Issues

Each issue has two criteria. The first is technical and met on this branch. The second asks for test results, limitations and an **independent review**. That review is missing on all 32, so none is closed.

| Issue | First criterion | Evidence | Owner decision |
|---|---|---|---|
| #1099 | Two revisions give distinct indexes; excluded paths are never indexed | `intel-repo-index` 60/60 | — |
| #1100 | Aliases, cycles and unresolved imports match a synthetic oracle | `intel-code-graph` 52/52 | — |
| #1101 | Breaking API changes and incompatible migrations are detected | `intel-api-surface` 101/101 | — |
| #1102 | Known mappings pass; ambiguous links stay unresolved | `intel-test-map` 48/48 | requirements |
| #1103 | Incremental equals clean rebuild; deleted symbols cannot be retrieved | `intel-code-index` 75/75 | — |
| #1104 | Recall and citation accuracy are reported; revoked content is excluded | `intel-retrieval` 42/42 | — |
| #1106 | A hypothesis cannot be marked confirmed | `intel-root-causes` 105/105 | — |
| #1107 | Unreviewed or passing-only pull requests give no pattern | `intel-repair-patterns` 95/95 | — |
| #1108 | A fixture fails before the fix and passes after it | `intel-regression-fixtures` 84/84 | — |
| #1109 | Rejected solutions stay apart from guidance | `intel-negative-knowledge` 104/104 | — |
| #1110 | Held-out replay reports a baseline and contamination checks | `intel-repair-replay` 78/78 | — |
| #1111 | Boundary fixtures; unsupported methods stay pending | `intel-finmath` 191/191 | methods |
| #1112 | Known answers and adversarial cases within stated tolerances | `intel-numref` 42/42 | methods |
| #1113 | Conservation and double counting, no live funds | `intel-chainacct` 191/191 | methods |
| #1114 | Known mutants are detected; assumptions are explicit | `intel-financial-invariants` 241/241 | methods |
| #1115 | Small-network oracles and sensitivity checks | `intel-stress-benchmarks` 238/238 | methods |
| #1116 | Reproducible report; no unqualified model is promoted | `intel-model-validation` 357/357 | gate policy |
| #1117 | Mock runtimes pass the contract; no remote fallback without approval | `intel-runtime` 149/149 | remote |
| #1118 | Safe budgets for synthetic hosts; unknown hardware is refused | `intel-hardware` 96/96 | hardware |
| #1119 | Unapproved or revoked models cannot be selected; no downloads | `intel-model-registry` 138/138 | licences |
| #1120 | Budget and provenance hold; revoked and quarantined records are excluded | `intel-context` 161/161 | — |
| #1121 | Overload and unsupported tasks fail safely | `intel-routing` 103/103 | — |
| #1122 | The harness works with mocks; no model result is reported | `intel-bench` 146/146 | model, held-out |
| #1123 | Correct citations; abstains without evidence | `intel-repository-comprehension` 47/47 | release |
| #1124 | Numerical fixtures pass; unsupported methods are refused | `intel-financial-risk-specialist` 42/42 | release |
| #1129 | Escape, network and secret canaries fail closed | `intel-sandbox` 301/301 | docker |
| #1132 | Missing or failing gates prevent promotion | `intel-qualification` 95/95 | levels |
| #1133 | Unauthorized writes and protected-branch changes are rejected (mock GitHub) | `intel-pr-submit` 118/118 | identity |
| #1134 | Mandatory negative tests pass before qualification | `intel-negative-suite` 33/33 | — |
| #1135 | Changed cohorts are told apart from improvement | `intel-longitudinal-eval` 90/90 | levels, held-out |
| #1136 | Known synthetic gaps surface without invented evidence | `intel-research-gaps` 65/65 | — |
| #1137 | Progress stops at a failed prerequisite; no evaluator leakage | `intel-curriculum` 78/78 | held-out |

Also run: `intel-http-provider` 42/42, `intel-improvement-cycle` 61/61, `intel-failure-dossier` 46/46. As an unprivileged user, `intel-sandbox` passes 300/300. The whole runner list passes: 551 of 551 suites, `risk-pro-prototype` on a second run because the first used a linked `node_modules` folder, which changes paths in a generated page. All 78 `intel-*` suites pass.

One suite: `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/<suite>.mjs`

## Owner decisions

Each stays unset, and the code refuses until it is made.

| Name above | Decide | Until then |
|---|---|---|
| remote | Whether a remote model provider may ever be approved (#1117) | Refused |
| hardware | The memory reserve and budget numbers in `hardware.v1.json` (#1118) | Provisional |
| licences | Acceptable model licences (#1119) | Non-permissive licences need a recorded owner decision |
| model | One exact model revision for local evaluation (#1122) | Mock results only, never evidence |
| held-out | Who writes and seals the held-out tasks; they must be independent of the operator (#1130) | Gates report `heldout_not_registered` |
| release | A first admitted, signed release (#1093, #1095) | Specialists answer from synthetic releases only |
| levels | One set of L0 to L5 levels, and `measured` or `measured-local` as the evidence label (#1132, #1135) | Every promotion is refused |
| identity | A `pr-submitter` identity, approver public keys, branch protection and a least-privilege token (#1133) | Mock GitHub only |
| docker | Accept or close the two canaries Docker fails (`docs/intel/sandbox.md`) | Docker is refused by default |
| gate policy | The model-validation thresholds (#1116) | Provisional |
| methods | A reviewer qualified in the methods (#1111 to #1115) | Pending methods stay refused |
| requirements | Fill the requirements tab of the Master Register (#1102) | Links come from the runner, manifest and contracts |
| replay | Whether to freeze the replay corpus again without the comment-only commits, which changes the published figures (#1110) | Stated as a known limit |
| window | The shortest span an evaluation window may cover (#1132) | Any span counts |

## What was not run

- **A real model.** There is no model runtime, GPU or approved model here. Every model result is from a mock or a protocol server.
- **Docker and Podman in the sandbox.** Not run tonight. Only the Linux namespaces backend was, as root and as an ordinary user.
- **Real GitHub writes.** The submission code has only met the mock.

## Known limits

- At least 7 of the 321 frozen replay cases are commits that change only comments. 55 could not be checked in a clone with limited history.
- A change inside an OpenAPI `callbacks` object, or of `nullable` beside `allOf`, is not reported.
- `verifyAudit` cannot tell that the last entries of a log are missing. Keep the newest hash elsewhere.
- Started by an ordinary user, a sandboxed command keeps that user's groups.
- After a killed caller, an empty mount folder stays in the temporary directory.
- Node's HTTP client needs `address_space_bytes` of at least 16 GiB in the sandbox.

## Next actions

1. A reviewer who did not write this: #1418, then record the review on each issue above.
2. Session 01 (#200): runner lines for `intel-http-provider`, `intel-improvement-cycle` and `intel-failure-dossier`. They are `deferred`, so CI does not run them.
3. After merging: rebuild stored repository manifests and code indexes. The exclusion policy is now version 4, so old ones do not verify.
