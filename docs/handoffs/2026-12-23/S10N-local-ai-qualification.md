# DFS-20261223-S10N: local AI, engineering intelligence and specialist qualification

**Base:** `main` @ `89ee1cf5`, then `aed0ebd7`. **Claim:** [#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-8012315480). **Branches:** `claude/serene-ptolemy-ptkoz0` (#1414) and `claude/inspiring-turing-x5jzab` (#1418), continued without rewriting history.

Nothing is qualified, admitted, merged or deployed. No model was downloaded or run. All data is synthetic.

## Pull requests

| PR | State | Do |
|---|---|---|
| #1414 | Contains every commit of #1274, #1275 and #1282. | Review and merge |
| #1418 | Contains every commit of #1325 | Review and merge |
| #1271 | Merged on 2026-12-23 as `35c95247`. #1414 has that merge and its fixes on top | Done |
| #1274, #1275, #1282, #1325 | Nothing left to land once the two above merge | Close after that |

Either can land first. They conflict only in `test/manifest.json`: keep every entry of both. #1386 edits the same invariant entries as #1418: for `PM-11` to `PM-13`, take "no known divergences" from #1386 and the PM-13 statement and generator from #1418. That merge was tried: 229/229, 58 of 58 mutants detected.

Checked on `main` at `aed0ebd7`, where #1271, #1367 and #1413 have merged:

- #1414 + #1418 in a scratch tree: **78 of 78** suites pass. That is every `intel-*` suite plus `changelog`, `contract-index` and `test-manifest`.
- `npm test` on each branch alone, before its last small commit: 546 of 546 suites (35,773 checks on #1414, 35,768 on #1418).
- `intel-sandbox` as an unprivileged user: 296/296, the same as root.
- On `main` alone, `intel-model-validation` (289/293) and `intel-negative-knowledge` (95/100) fail. In a shallow clone, `intel-repair-replay` (76/77) does too. #1418 fixes all three. They are `deferred`, so CI does not show it.

## Issues

Every issue has two acceptance criteria. The second is the same for all: test commands and results, limitations and an **independent review**. Only that review is missing everywhere, and no author can supply it. Counts are from the combined tree.

| Issue | In | First criterion | Evidence | Owner decision |
|---|---|---|---|---|
| #1099 | #1418 | Two revisions give distinct indexes; excluded paths are never indexed | `intel-repo-index` 58/58 | — |
| #1100 | #1418 | Aliases, cycles and unresolved imports match a synthetic oracle | `intel-code-graph` 52/52 | — |
| #1101 | #1418 | Breaking API changes and incompatible migrations are detected | `intel-api-surface` 99/99 | — |
| #1102 | #1418 | Known mappings pass; ambiguous links stay unresolved | `intel-test-map` 48/48 | requirements |
| #1103 | #1418 | Incremental equals clean rebuild; deleted symbols cannot be retrieved | `intel-code-index` 75/75 | — |
| #1104 | #1418 | Recall and citation accuracy are reported; revoked content is excluded | `intel-retrieval` 41/41 | — |
| #1106 | #1418 | A hypothesis cannot be marked confirmed | `intel-root-causes` 101/101 | — |
| #1107 | #1418 | Unreviewed or passing-only pull requests give no pattern | `intel-repair-patterns` 92/92 | — |
| #1108 | #1418 | A fixture fails before the fix and passes after it | `intel-regression-fixtures` 80/80 | — |
| #1109 | #1418 | Rejected solutions stay apart from guidance | `intel-negative-knowledge` 103/103 | — |
| #1110 | #1418 | Held-out replay reports a baseline and contamination checks | `intel-repair-replay` 78/78 | — |
| #1111 | #1418 | Boundary fixtures; unsupported methods stay pending | `intel-finmath` 188/188 | methods |
| #1112 | #1418 | Known answers and adversarial cases within stated tolerances | `intel-numref` 40/40 | methods |
| #1113 | #1418 | Conservation and double counting, no live funds | `intel-chainacct` 191/191 | methods |
| #1114 | #1418 | Known mutants are detected; assumptions are explicit | `intel-financial-invariants` 229/229 | methods |
| #1115 | #1418 | Small-network oracles and sensitivity checks | `intel-stress-benchmarks` 238/238 | methods |
| #1116 | #1418 | Reproducible report; no unqualified model is promoted | `intel-model-validation` 348/348 | gate policy |
| #1117 | #1414, #1418 | Mock runtimes pass the contract; no remote fallback without approval | `intel-runtime` 149/149 | remote |
| #1118 | #1414 | Safe budgets for synthetic hosts; unknown hardware is refused | `intel-hardware` 96/96 | hardware |
| #1119 | #1414 | Unapproved or revoked models cannot be selected; no downloads | `intel-model-registry` 138/138 | licences |
| #1120 | #1418, #1414 | Budget and provenance hold; revoked and quarantined records are excluded | `intel-context` 161/161 | — |
| #1121 | #1414 | Overload and unsupported tasks fail safely | `intel-routing` 99/99 | — |
| #1122 | #1414 | The harness works with mocks; no model result is reported | `intel-bench` 145/145 | model, held-out |
| #1123 | #1414 | Correct citations; abstains without evidence | `intel-repository-comprehension` 47/47 | release |
| #1124 | #1414 | Numerical fixtures pass; unsupported methods are refused | `intel-financial-risk-specialist` 42/42 | release |
| #1126 | #1414 | Seeded defects found without evaluator answers | `intel-testing-verification-specialist` 52/52 | — |
| #1127 | #1414 | Synthetic regressions found; unauthorized actions denied | `intel-secure-coding-specialist` 48/48 | — |
| #1129 | #1414 | Escape, network and secret canaries fail closed | `intel-sandbox` 296/296 | docker |
| #1132 | #1414 | Missing or failing gates prevent promotion | `intel-qualification` 94/94 | levels |
| #1133 | #1414 | Unauthorized writes and protected-branch changes are rejected (mock GitHub) | `intel-pr-submit` 107/107 | identity |
| #1134 | #1414 | Mandatory negative tests pass before qualification | `intel-negative-suite` 33/33 | — |
| #1135 | #1414 | Changed cohorts are told apart from improvement | `intel-longitudinal-eval` 88/88 | levels, held-out |
| #1136 | #1414 | Known synthetic gaps surface without invented evidence | `intel-research-gaps` 63/63 | — |
| #1137 | #1414 | Progress stops at a failed prerequisite; no evaluator leakage | `intel-curriculum` 75/75 | held-out |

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

## What the review found

Three review agents of this session, working without its notes, tried to break the code. They are not the independent review the issues ask for. Each finding was reproduced before it was fixed; the changelog notes list them. The serious ones:

- **Sandbox (#1129):** a Unix socket in a mounted folder reached the host process behind it, and the caller's kernel keyring was readable. Both are refused before launch.
- **Pull request approval (#1133):** the title and body were not covered by the signature, and a hand-made verification record was accepted.
- **Promotion (#1132):** an assessment made under another contract could be used, and one run counted as three windows.
- **Accounting fixtures (#1113):** lending pools could lose value without an owner, or raise the share price on a write-off.
- **Context (#1120):** text written in invisible Unicode characters reached the prompt.
- **Data leakage report (#1116):** the gate accepted data collected after the run.

## Known limits

- The sandbox checks sockets and keys once, before launch. `/out` has no total size limit. There is no seccomp filter.
- The verification record is sealed, not signed. The human signature is what stops a forged one.
- The dependents check of #1123 on this repository was written with the code it checks.

## Next actions

1. A reviewer who did not write this: #1414 and #1418, then record the review on each issue.
2. Session 01 (#200): runner lines for the suites still `deferred`, `intel-failure-dossier` included.
3. After merging: rebuild stored code indexes, API surfaces and repository manifests. Extractor and policy versions changed, so old ones do not verify.
